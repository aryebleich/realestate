'use strict';
// Claude for the platform's AI features (listing copy, triage, report questions,
// document extraction, drafting). Off until ANTHROPIC_API_KEY is set; every
// feature has a rule-based fallback, so the app works the same without it.
//
// - Model: ANTHROPIC_MODEL. AI_PROVIDER=off turns it off.
// - Structured outputs (output_config.format json_schema) for anything parsed.
// - Server-side refusal fallback is on, so a declined request is retried on a
//   fallback model inside the same call.
// - Every call is logged to ai_runs (feature, user, model, tokens, status) with
//   no prompt or reply text, because those can hold residents' personal data.

const { db } = require('../db');

const DEFAULT_MODEL = 'claude-opus-5-5';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

class AiUnavailable extends Error {
  constructor(message = 'AI is not set up. Add the ANTHROPIC_API_KEY setting to turn it on.') { super(message); this.status = 503; }
}
class AiRefused extends Error {
  constructor() { super('The AI declined this request. Try rewording it, or do this step by hand.'); this.status = 422; }
}

let client = null;
let injected = null; // tests

function settings(env = process.env) {
  return {
    enabled: Boolean(injected) || (Boolean(env.ANTHROPIC_API_KEY) && env.AI_PROVIDER !== 'off'),
    model: env.ANTHROPIC_MODEL || DEFAULT_MODEL,
  };
}
const enabled = () => settings().enabled;

function getClient() {
  if (injected) return injected;
  if (!settings().enabled) throw new AiUnavailable();
  if (!client) {
    const { Anthropic } = require('@anthropic-ai/sdk');
    client = new Anthropic({ maxRetries: 2, timeout: 120_000 });
  }
  return client;
}

/** Tests replace the SDK client with a fake that has beta.messages.create(). */
function setClient(fake) { injected = fake; client = null; }

function log(feature, userId, fields) {
  try {
    db.prepare('INSERT INTO ai_runs (feature, user_id, model, status, input_tokens, output_tokens, duration_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(feature, userId ?? null, fields.model ?? null, fields.status, fields.input ?? null, fields.output ?? null, fields.ms ?? null, fields.error ?? null);
  } catch { /* logging must never break the feature */ }
}

/**
 * One Messages API call. content: a string or content blocks (text, image,
 * document). schema: JSON schema for structured output (returns the parsed
 * object), or omit for plain text. effort: low for classification, medium for
 * writing, high for extraction from long documents.
 */
async function call({ feature, userId, system, content, schema, effort = 'low', maxTokens = 16000 }) {
  const started = Date.now();
  const { model } = settings();
  let res;
  try {
    const c = getClient();
    res = await c.beta.messages.create({
      model,
      max_tokens: maxTokens,
      betas: [FALLBACK_BETA],
      fallbacks: 'default',
      system,
      messages: [{ role: 'user', content }],
      output_config: { effort, ...(schema && { format: { type: 'json_schema', schema } }) },
    });
  } catch (err) {
    if (err instanceof AiUnavailable) { log(feature, userId, { status: 'disabled' }); throw err; }
    // Log the error class and status only: messages can echo request content.
    log(feature, userId, { model, status: 'error', ms: Date.now() - started, error: `${err.constructor?.name || 'Error'}${err.status ? ` ${err.status}` : ''}` });
    const e = new Error('The AI service is unavailable right now. Try again in a minute, or do this step by hand.');
    e.status = 502;
    throw e;
  }
  const usage = res.usage || {};
  if (res.stop_reason === 'refusal') {
    log(feature, userId, { model: res.model, status: 'refused', input: usage.input_tokens, output: usage.output_tokens, ms: Date.now() - started });
    throw new AiRefused();
  }
  log(feature, userId, { model: res.model, status: 'ok', input: usage.input_tokens, output: usage.output_tokens, ms: Date.now() - started });
  const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  if (!schema) return text;
  try {
    return JSON.parse(text);
  } catch {
    const e = new Error('The AI returned an unreadable answer. Try again.');
    e.status = 502;
    throw e;
  }
}

const json = (opts) => call(opts);
const text = (opts) => call({ effort: 'medium', ...opts, schema: undefined });

/** A PDF or image attachment as a content block, for extraction. */
function fileBlock(buffer, mimeType) {
  const data = buffer.toString('base64');
  if (mimeType === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  if (/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) return { type: 'image', source: { type: 'base64', media_type: mimeType, data } };
  if (/^text\//.test(mimeType)) return { type: 'text', text: buffer.toString('utf8').slice(0, 400_000) };
  throw Object.assign(new Error('Upload a PDF, an image (PNG, JPG, WebP) or a text file.'), { status: 400 });
}

/** Usage for the integrations page. */
function usageSummary(days = 30) {
  return db.prepare(`SELECT feature, COUNT(*) AS calls, SUM(status = 'ok') AS ok, SUM(status = 'error') AS errors, SUM(status = 'refused') AS refused,
      COALESCE(SUM(input_tokens), 0) AS input_tokens, COALESCE(SUM(output_tokens), 0) AS output_tokens
    FROM ai_runs WHERE created_at >= datetime('now', ?) GROUP BY feature ORDER BY calls DESC`).all(`-${days} days`);
}

module.exports = { enabled, settings, json, text, fileBlock, setClient, usageSummary, AiUnavailable, AiRefused, DEFAULT_MODEL };
