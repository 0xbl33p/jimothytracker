// Zero-dependency fetch helpers: timeout, retry with backoff, browser-ish UA.
// Several of our upstreams (Reddit, Google News) reject default Node UAs,
// so every request here carries one.

import { opFetch } from "../engine/ops.mjs";

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// Wikimedia asks for a descriptive UA with contact info rather than a spoofed one.
export const POLITE_UA =
  "JimothyTracker/0.1 (https://jimothytracker.xyz; open-source neighbourhood wildlife tracker)";

class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status} for ${url}`);
    this.status = status;
    this.url = url;
  }
}

/**
 * fetch with an abort timeout and bounded retries.
 * Retries on network errors and 5xx only. A 403 means we are blocked, and a
 * 429 means a rate budget is spent — a sub-second retry against either only
 * digs the hole deeper, so both surface immediately and the caller's own
 * cooldown logic decides when to come back.
 */
export async function get(url, { timeout = 15000, retries = 2, ua = BROWSER_UA, accept, headers } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    const t0 = Date.now();
    let host = url;
    try { host = new URL(url).host; } catch {}
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        redirect: "follow",
        headers: {
          "User-Agent": ua,
          "Accept-Language": "en-US,en;q=0.9",
          ...(accept ? { Accept: accept } : {}),
          ...(headers || {}),
        },
      });
      if (!res.ok) {
        // Only the final outcome is reported. Emitting per attempt turned one
        // rate-limited Reddit call into three identical console lines.
        if (attempt === retries || res.status < 500) {
          opFetch(host, Date.now() - t0, 0, res.status);
        }
        // Drain the unused body so undici can release the connection instead
        // of holding the socket until GC.
        res.body?.cancel().catch(() => {});
        const err = new HttpError(res.status, url);
        if (res.status < 500) throw err;
        lastErr = err;
      } else {
        const body = await res.text();
        // Every outbound request is reported to the ops console — this is what
        // makes the live feed real rather than decorative.
        opFetch(host, Date.now() - t0, body.length, res.status);
        return body;
      }
    } catch (e) {
      lastErr = e;
      if (e instanceof HttpError && e.status < 500) throw e;
    } finally {
      clearTimeout(timer);
    }
    if (attempt < retries) await sleep(400 * 2 ** attempt);
  }
  throw lastErr;
}

export async function getJson(url, opts = {}) {
  const body = await get(url, { accept: "application/json", ...opts });
  return JSON.parse(body);
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
