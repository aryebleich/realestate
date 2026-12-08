'use strict';
// Sessions, login guards and request-forgery protection.
//
// Sessions are random 256-bit tokens kept in an HttpOnly, Secure, SameSite=Lax
// cookie. Only a SHA-256 hash of the token is stored in the database, so a
// leaked database cannot be used to hijack sessions.

const crypto = require('node:crypto');
const store = require('../db');
const { currentContext } = require('./audit');

function parseCookies(header) {
  const out = {};
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) {
      try { out[k] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* ignore malformed */ }
    }
  }
  return out;
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

/** Only allow redirects to local paths, never to another site. */
function safeReturnTo(value) {
  const v = String(value || '/');
  return v.startsWith('/') && !v.startsWith('//') && !v.startsWith('/\\') ? v.slice(0, 500) : '/';
}

function createAuth({ cookieSecure = true, adminUser = 'admin', adminPassword = '' } = {}) {
  // The __Host- prefix makes browsers refuse the cookie unless it is Secure,
  // host-only and Path=/, so a subdomain can never overwrite it.
  const SESSION_COOKIE = cookieSecure ? '__Host-sid' : 'sid';
  const OAUTH_COOKIE = cookieSecure ? '__Host-oauth' : 'oauth';
  const base = { httpOnly: true, secure: cookieSecure, sameSite: 'lax', path: '/' };

  function setSessionCookie(res, token) {
    res.cookie(SESSION_COOKIE, token, { ...base, maxAge: 30 * 24 * 3600 * 1000 });
  }
  function clearSessionCookie(res) {
    res.clearCookie(SESSION_COOKIE, base);
  }
  function setOAuthCookie(res, state) {
    res.cookie(OAUTH_COOKIE, state, { ...base, maxAge: 10 * 60 * 1000 });
  }
  function readOAuthCookie(req) {
    return parseCookies(req.headers.cookie)[OAUTH_COOKIE];
  }
  function clearOAuthCookie(res) {
    res.clearCookie(OAUTH_COOKIE, base);
  }

  /** Attaches req.user (or null) and exposes it to templates. */
  function loadUser(req, res, next) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    req.sessionToken = token;
    req.user = store.getSessionUser(token);
    res.locals.user = req.user;
    res.locals.theme = req.user ? store.getSettings(req.user.id).theme : 'system';
    next();
  }

  function basicAuthOk(req) {
    if (!adminPassword) return false;
    const [scheme, encoded] = (req.headers.authorization || '').split(' ');
    if (scheme !== 'Basic' || !encoded) return false;
    const decoded = Buffer.from(encoded, 'base64').toString();
    const i = decoded.indexOf(':');
    return i > -1 && safeEqual(decoded.slice(0, i), adminUser) && safeEqual(decoded.slice(i + 1), adminPassword);
  }

  function wantsJson(req) {
    return req.originalUrl.startsWith('/api/') || (req.get('accept') || '').includes('application/json');
  }

  /** Pages and endpoints that need a signed-in user. */
  function requireUser(req, res, next) {
    if (req.user) return next();
    if (wantsJson(req)) return res.status(401).json({ error: 'Sign in required' });
    res.redirect(303, `/?next=${encodeURIComponent(safeReturnTo(req.originalUrl))}#sign-in`);
  }

  /**
   * Admin-only area. Accepts a signed-in admin, or the legacy admin password
   * (HTTP Basic, ADMIN_PASSWORD) which acts as the default owner account.
   */
  function requireAdmin(req, res, next) {
    if (req.user && req.user.role === 'admin') return next();
    if (basicAuthOk(req)) {
      req.user = store.getUser(store.defaultOwnerId());
      res.locals.user = req.user;
      currentContext().userId = req.user.id; // attribute audited changes to the owner account
      return next();
    }
    if (req.user) {
      if (wantsJson(req)) return res.status(403).json({ error: 'Admins only' });
      return res.status(403).render('error', { title: 'Admins only', message: 'Your account does not have access to this page.' });
    }
    return requireUser(req, res, next);
  }

  /**
   * Blocks state-changing requests coming from other websites. Together with
   * SameSite=Lax cookies this stops cross-site request forgery.
   */
  function sameOrigin(req, res, next) {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const origin = req.get('origin') || req.get('referer');
    if (!origin) return next();
    try {
      if (new URL(origin).host === req.get('host')) return next();
    } catch { /* fall through */ }
    res.status(403).type('text').send('Cross-site request blocked');
  }

  return {
    loadUser, requireUser, requireAdmin, sameOrigin, basicAuthOk,
    setSessionCookie, clearSessionCookie, setOAuthCookie, readOAuthCookie, clearOAuthCookie,
  };
}

module.exports = { createAuth, parseCookies, safeReturnTo, safeEqual };
