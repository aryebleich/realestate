'use strict';
// HTTP for MLS providers: timeouts, retries with exponential backoff and
// jitter, Retry-After on 429/503, and errors that never contain credentials,
// tokens or query strings (feed URLs often carry access tokens).

class MlsError extends Error {
  constructor(message, { retryable = false, status = null } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.retryable = retryable;
    this.status = status;
  }
}
/** Credentials missing, rejected or expired. Not retried; needs a person. */
class MlsAuthError extends MlsError {}
/** Still rate limited after every retry. */
class MlsRateLimitError extends MlsError {}
/** The feed answered with data we cannot read (the provider changed its schema). */
class MlsSchemaError extends MlsError {}
/** Network failures and server errors after every retry. */
class MlsFeedError extends MlsError {}

/** A URL safe to show in logs: origin and path, no query, no user info. */
function safeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return '[invalid url]';
  }
}

const sleepFor = (ms) => new Promise((r) => setTimeout(r, ms));

function retryAfterMs(res, fallback) {
  const v = res.headers.get('retry-after');
  if (!v) return fallback;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : fallback;
}

/**
 * fetch() with retries. `auth` is an object with `headers()` (current auth
 * headers) and optional `refresh()` (called once after a 401).
 */
async function request(url, {
  method = 'GET', headers = {}, body, auth = null, accept = 'application/json',
  timeoutMs = 30000, maxAttempts = 5, baseDelayMs = 500, maxDelayMs = 60000,
  sleep = sleepFor, fetchImpl = fetch, raw = false,
} = {}) {
  let refreshed = false;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5);
    let res;
    try {
      const h = { accept, ...headers, ...(auth ? await auth.headers() : {}) };
      res = await fetchImpl(url, { method, headers: h, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow' });
    } catch (err) {
      if (err instanceof MlsError) throw err;
      const why = err.name === 'TimeoutError' ? `timed out after ${timeoutMs} ms` : 'network error';
      lastError = new MlsFeedError(`${method} ${safeUrl(url)}: ${why}`, { retryable: true });
      if (attempt < maxAttempts) { await sleep(backoff); continue; }
      throw lastError;
    }

    if (res.ok) {
      if (raw) return res;
      const text = await res.text();
      try {
        return JSON.parse(text);
      } catch {
        throw new MlsSchemaError(`${method} ${safeUrl(url)}: response is not JSON`);
      }
    }

    await res.body?.cancel().catch(() => {});
    if (res.status === 401 && auth && auth.refresh && !refreshed) {
      refreshed = true;
      await auth.refresh();
      attempt--; // a token refresh is not a failed attempt
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new MlsAuthError(`${method} ${safeUrl(url)}: credentials rejected (HTTP ${res.status}). Check the feed's client ID, secret or token; they may have expired.`, { status: res.status });
    }
    if (res.status === 429 || res.status === 503) {
      lastError = new MlsRateLimitError(`${method} ${safeUrl(url)}: rate limited (HTTP ${res.status})`, { retryable: true, status: res.status });
      if (attempt < maxAttempts) { await sleep(Math.min(maxDelayMs, retryAfterMs(res, backoff))); continue; }
      throw lastError;
    }
    if (res.status >= 500 || res.status === 408) {
      lastError = new MlsFeedError(`${method} ${safeUrl(url)}: server error (HTTP ${res.status})`, { retryable: true, status: res.status });
      if (attempt < maxAttempts) { await sleep(backoff); continue; }
      throw lastError;
    }
    // 400, 404 and other client errors: usually a field or resource the feed does not have.
    throw new MlsSchemaError(`${method} ${safeUrl(url)}: rejected (HTTP ${res.status}); the feed may not support a field or resource we asked for`, { status: res.status });
  }
  throw lastError || new MlsFeedError(`${method} ${safeUrl(url)}: failed`);
}

module.exports = { request, safeUrl, MlsError, MlsAuthError, MlsRateLimitError, MlsSchemaError, MlsFeedError };
