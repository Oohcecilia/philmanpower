/**
 * Per-IP rate limit for public consultation submissions.
 *
 * Fixed window (default 5 submissions / 15 minutes) recorded before any work is
 * done, so failed CAPTCHA attempts count too. State is per process, matching
 * the login limiter; the map is pruned and hard-capped.
 */
const { intEnv } = require('./config');

const windowMs = intEnv('CONSULTATION_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000);
const max = intEnv('CONSULTATION_RATE_LIMIT_MAX', 5);
const maxKeys = intEnv('CONSULTATION_RATE_LIMIT_MAX_KEYS', 10000);

const entries = new Map(); // ip -> { count, resetAt }

function prune(now) {
  for (const [key, entry] of entries) {
    if (entry.resetAt <= now) entries.delete(key);
  }
  while (entries.size > maxKeys) entries.delete(entries.keys().next().value);
}

function consume(req, now = Date.now()) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  prune(now);
  let entry = entries.get(ip);
  if (!entry) {
    entry = { count: 0, resetAt: now + windowMs };
    entries.set(ip, entry);
  }
  entry.count += 1;
  if (entry.count > max) {
    return { allowed: false, retryAfterMs: Math.max(0, entry.resetAt - now) };
  }
  return { allowed: true, retryAfterMs: 0 };
}

module.exports = { consume, settings: { windowMs, max, maxKeys }, _internal: { entries } };
