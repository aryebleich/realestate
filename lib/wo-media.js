'use strict';
// Photos and videos on work orders. Residents add them when they report a
// problem, vendors add before / progress / after shots, staff add either and
// may keep a file internal. Files are checked by their first bytes (not only
// the name or the type the browser claims) and kept on disk next to the other
// attachments (DATA_DIR/attachments/work-orders), never in logs.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const multer = require('multer');
const store = require('../db');
const { db } = store;
const R = require('./resources');
const { ATTACH_DIR } = require('./ai-tools');

const DIR = path.join(ATTACH_DIR, 'work-orders');
const INCOMING = path.join(DIR, 'incoming');
fs.mkdirSync(INCOMING, { recursive: true });

const MB = 1024 * 1024;
const PHOTO_MAX = 15 * MB;
const VIDEO_MAX = Math.max(5, Math.min(500, Number(process.env.WO_VIDEO_MAX_MB) || 100)) * MB;
const PER_UPLOAD = 10;
const PER_ORDER = 60;

// Accepted types: what the first bytes must look like for each.
const at = (buf, off, s) => buf.length >= off + s.length && buf.toString('latin1', off, off + s.length) === s;
const isoBrand = (buf, brands) => at(buf, 4, 'ftyp') && brands.some((b) => at(buf, 8, b));
const TYPES = {
  'image/jpeg': { kind: 'photo', ext: '.jpg', sniff: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { kind: 'photo', ext: '.png', sniff: (b) => at(b, 0, '\x89PNG') },
  'image/webp': { kind: 'photo', ext: '.webp', sniff: (b) => at(b, 0, 'RIFF') && at(b, 8, 'WEBP') },
  'image/gif': { kind: 'photo', ext: '.gif', sniff: (b) => at(b, 0, 'GIF8') },
  'image/heic': { kind: 'photo', ext: '.heic', sniff: (b) => isoBrand(b, ['heic', 'heix', 'mif1', 'msf1', 'heif']) },
  'image/heif': { kind: 'photo', ext: '.heif', sniff: (b) => isoBrand(b, ['heic', 'heix', 'mif1', 'msf1', 'heif']) },
  'video/mp4': { kind: 'video', ext: '.mp4', sniff: (b) => at(b, 4, 'ftyp') },
  'video/quicktime': { kind: 'video', ext: '.mov', sniff: (b) => ['ftyp', 'moov', 'mdat', 'wide', 'free', 'skip'].some((t) => at(b, 4, t)) },
  'video/webm': { kind: 'video', ext: '.webm', sniff: (b) => b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
};
const ACCEPT = Object.keys(TYPES).join(',');
// Browsers play these inline; HEIC and QuickTime are offered as downloads where they cannot.
const INLINE = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'video/mp4', 'video/webm', 'video/quicktime']);

const STAGES = { report: 'Reported', before: 'Before', progress: 'During', after: 'After' };
const STAGE_KEYS = Object.keys(STAGES);

const upload = multer({
  storage: multer.diskStorage({ destination: INCOMING, filename: (req, file, cb) => cb(null, crypto.randomUUID()) }),
  limits: { fileSize: Math.max(PHOTO_MAX, VIDEO_MAX), files: PER_UPLOAD, fields: 40 },
});
// Multer errors (too big, too many) become a 400 with a plain message.
function receive(field) {
  const mw = upload.array(field, PER_UPLOAD);
  return (req, res, next) => mw(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      const why = err.code === 'LIMIT_FILE_SIZE' ? `A file is larger than ${Math.round(VIDEO_MAX / MB)} MB.`
        : err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE' ? `Add up to ${PER_UPLOAD} files at a time.` : 'The upload could not be read.';
      req.mediaError = why;
      discard(req.files);
      req.files = [];
      return next();
    }
    next(err);
  });
}

const discard = (files) => { for (const f of files || []) fs.rm(f.path, { force: true }, () => {}); };

function head(file) {
  const fd = fs.openSync(file.path, 'r');
  try { const b = Buffer.alloc(16); const n = fs.readSync(fd, b, 0, 16, 0); return b.subarray(0, n); } finally { fs.closeSync(fd); }
}

// Checks every file before anything is saved. Returns a list of problems.
function check(files) {
  const errors = [];
  for (const f of files || []) {
    const name = String(f.originalname || 'file').slice(0, 80);
    const t = TYPES[f.mimetype];
    if (!t) { errors.push(`${name}: upload photos (JPG, PNG, WebP, GIF, HEIC) or videos (MP4, MOV, WebM).`); continue; }
    if (!f.size) { errors.push(`${name}: the file is empty.`); continue; }
    if (t.kind === 'photo' && f.size > PHOTO_MAX) { errors.push(`${name}: photos can be up to ${PHOTO_MAX / MB} MB.`); continue; }
    if (t.kind === 'video' && f.size > VIDEO_MAX) { errors.push(`${name}: videos can be up to ${VIDEO_MAX / MB} MB.`); continue; }
    if (!t.sniff(head(f))) errors.push(`${name}: the file does not look like a ${t.kind === 'photo' ? 'photo' : 'video'} of that type.`);
  }
  return errors;
}

// How this person relates to the work order, for media.
function roleFor(ax, wo) {
  if (!wo) return null;
  if (R.manages(ax, wo.property_id, 'maintenance')) return 'staff';
  if (ax.roles.has('vendor') && wo.vendor_id && db.prepare('SELECT 1 FROM vendors WHERE id = ? AND user_id = ?').get(wo.vendor_id, ax.userId)) return 'vendor';
  if (ax.roles.has('resident') && wo.created_by === ax.userId) return 'resident';
  return null;
}
const isClosed = (wo) => ['completed', 'cancelled'].includes(wo.status);
function canAdd(ax, wo) {
  const role = roleFor(ax, wo);
  if (role === 'staff') return true;
  if (role === 'vendor') return wo.status !== 'cancelled';
  if (role === 'resident') return !isClosed(wo);
  return false;
}
const count = (woId) => db.prepare('SELECT COUNT(*) AS n FROM work_order_media WHERE work_order_id = ?').get(woId).n;

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function defaultStage(role, wo) {
  if (role === 'resident') return 'report';
  if (role === 'vendor') return wo.status === 'completed' ? 'after' : ['assigned', 'new'].includes(wo.status) ? 'before' : 'progress';
  return 'progress';
}

// Saves checked files on a work order. The caller has already confirmed the
// person may see it (R.get); this decides whether they may add to it.
function add(ax, wo, files, { stage, caption = '', visibility = 'shared' } = {}) {
  files = (files || []).filter(Boolean);
  try {
    const role = roleFor(ax, wo);
    if (!role || !canAdd(ax, wo)) throw Object.assign(new Error(isClosed(wo) ? 'This work order is closed; ask the property team to add files.' : 'You cannot add files to this work order.'), { status: 403 });
    if (!files.length) throw Object.assign(new Error('Choose at least one photo or video.'), { status: 400 });
    const errors = check(files);
    if (errors.length) throw Object.assign(new Error(errors.join(' ')), { status: 400 });
    if (count(wo.id) + files.length > PER_ORDER) throw Object.assign(new Error(`A work order can hold up to ${PER_ORDER} photos and videos.`), { status: 400 });
    const st = role === 'resident' ? 'report' : STAGE_KEYS.includes(stage) ? stage : defaultStage(role, wo);
    const vis = role === 'staff' && visibility === 'internal' ? 'internal' : 'shared';
    const cap = String(caption || '').trim().slice(0, 200);
    const ins = db.prepare(`INSERT INTO work_order_media (work_order_id, stage, kind, caption, visibility, storage_name, original_name, mime_type, size_bytes, sha256, uploaded_by, uploader_role)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`);
    const ids = [];
    const moved = [];
    try {
      db.exec('SAVEPOINT wo_media');
      for (const f of files) {
        const t = TYPES[f.mimetype];
        const name = `${crypto.randomUUID()}${t.ext}`;
        const sha = sha256File(f.path);
        fs.renameSync(f.path, path.join(DIR, name));
        fs.chmodSync(path.join(DIR, name), 0o600);
        moved.push(name);
        ids.push(ins.get(wo.id, st, t.kind, cap, vis, name, String(f.originalname || 'file').replace(/[\r\n]/g, ' ').slice(0, 200), f.mimetype, f.size, sha, ax.userId, role).id);
      }
      db.exec('RELEASE wo_media');
    } catch (err) {
      db.exec('ROLLBACK TO wo_media'); db.exec('RELEASE wo_media');
      unlinkFiles(moved);
      throw err;
    }
    if (role !== 'staff') tellTeam(wo, role, ids.length);
    return ids;
  } finally {
    discard(files.filter((f) => fs.existsSync(f.path)));
  }
}

// In-app note to the property's maintenance team when a resident or vendor adds files.
function tellTeam(wo, role, n) {
  const notify = require('./notify');
  const staff = db.prepare('SELECT user_id FROM property_staff WHERE property_id = ?').all(wo.property_id);
  for (const s of staff) {
    notify.notify(s.user_id, {
      kind: 'work_order', title: `${n} new ${n === 1 ? 'file' : 'files'} on “${String(wo.title).slice(0, 80)}”`,
      body: role === 'resident' ? 'Added by the resident.' : 'Added by the vendor.', link: `/app/work_orders/${wo.id}#media`,
    });
  }
}

const visibleWhere = (ax, wo) => (roleFor(ax, wo) === 'staff' ? { sql: '', params: [] } : { sql: " AND (visibility = 'shared' OR uploaded_by = ?)", params: [ax.userId] });

function list(ax, wo) {
  const w = visibleWhere(ax, wo);
  const rows = db.prepare(`SELECT m.*, u.display_name AS uploader_name FROM work_order_media m LEFT JOIN users u ON u.id = m.uploaded_by
    WHERE m.work_order_id = ?${w.sql} ORDER BY m.id`).all(wo.id, ...w.params);
  const role = roleFor(ax, wo);
  return rows.map((m) => ({ ...m, inline: INLINE.has(m.mime_type), canDelete: canDelete(ax, wo, m, role) }));
}
const grouped = (items) => STAGE_KEYS.map((k) => ({ key: k, label: STAGES[k], items: items.filter((m) => m.stage === k) })).filter((g) => g.items.length);

function get(ax, wo, mediaId) {
  const w = visibleWhere(ax, wo);
  return db.prepare(`SELECT * FROM work_order_media WHERE id = ? AND work_order_id = ?${w.sql}`).get(mediaId, wo.id, ...w.params) || null;
}

// Staff remove any file; others remove their own within a day of adding it.
function canDelete(ax, wo, m, role = roleFor(ax, wo)) {
  if (role === 'staff') return true;
  if (!role || m.uploaded_by !== ax.userId) return false;
  return Date.now() - Date.parse(`${m.created_at.replace(' ', 'T')}Z`) < 24 * 3600 * 1000;
}
function remove(ax, wo, mediaId) {
  const m = get(ax, wo, mediaId);
  if (!m) return false;
  if (!canDelete(ax, wo, m)) throw Object.assign(new Error('Only the property team can remove this file now.'), { status: 403 });
  db.prepare('DELETE FROM work_order_media WHERE id = ?').run(m.id);
  unlinkFiles([m.storage_name]);
  return true;
}

const filePath = (m) => path.join(DIR, path.basename(m.storage_name));
const storageNames = (woId) => db.prepare('SELECT storage_name FROM work_order_media WHERE work_order_id = ?').all(woId).map((r) => r.storage_name);
function unlinkFiles(names) { for (const n of names || []) fs.rm(path.join(DIR, path.basename(n)), { force: true }, () => {}); }

// Counts for lists and the portal: { [work_order_id]: { photos, videos } } within what the person sees.
function counts(ax, woIds) {
  if (!woIds.length) return {};
  const ids = woIds.filter(Number.isInteger);
  if (!ids.length) return {};
  const rows = db.prepare(`SELECT work_order_id, kind, visibility, uploaded_by FROM work_order_media WHERE work_order_id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const out = {};
  for (const r of rows) {
    if (r.visibility === 'internal' && r.uploaded_by !== ax.userId && !ax.isAdmin && !ax.roles.has('property_manager')) continue;
    const c = (out[r.work_order_id] ||= { photos: 0, videos: 0 });
    c[r.kind === 'video' ? 'videos' : 'photos'] += 1;
  }
  return out;
}

const sizeLabel = (b) => (b >= MB ? `${(b / MB).toFixed(b >= 10 * MB ? 0 : 1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

module.exports = {
  TYPES, ACCEPT, STAGES, STAGE_KEYS, PHOTO_MAX, VIDEO_MAX, PER_UPLOAD, PER_ORDER, DIR,
  receive, discard, check, roleFor, canAdd, add, list, grouped, get, remove, canDelete, filePath, storageNames, unlinkFiles, counts, sizeLabel,
};
