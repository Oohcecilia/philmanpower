/**
 * In-memory login rate limiter.
 *
 * Two fixed windows are enforced per attempt:
 *   - per client IP + username (default 10 attempts / 15 minutes)
 *   - per client IP across all usernames (default 50 attempts / 15 minutes),
 *     which blunts spraying many accounts from one address.
 *
 * Successful logins clear both counters. The map is pruned on every call and
 * hard-capped so an attacker cannot grow memory without bound.
 *
 * Single-instance scope: state lives in the process. A multi-instance
 * deployment needs a shared store (see INFRASTRUCTURE.md).
 */
const { intEnv } = require('./config');

function createLimiter({ windowMs, max, maxKeys, name }) {
  const entries = new Map(); // key -> { count, resetAt }

  function prune(now) {
    for (const [key, entry] of entries) {
      if (entry.resetAt <= now) entries.delete(key);
    }
    while (entries.size > maxKeys) {
      // Map preserves insertion order: drop the oldest entry first.
      entries.delete(entries.keys().next().value);
    }
  }

  function consume(key, now = Date.now()) {
    prune(now);
    let entry = entries.get(key);
    if (!entry) {
      entry = { count: 0, resetAt: now + windowMs };
      entries.set(key, entry);
    }

    entry.count += 1;
    if (entry.count > max) {
      return {
        allowed: false,
        retryAfterMs: Math.max(0, entry.resetAt - now),
        limiter: name,
      };
    }
    return { allowed: true, limiter: name };
  }

  function reset(key) {
    entries.delete(key);
  }

  return { consume, reset, size: () => entries.size };
}

const windowMs = intEnv('LOGIN_RATE_LIMIT_WINDOW_MS', 15 * 60 * 1000);
const max = intEnv('LOGIN_RATE_LIMIT_MAX', 10);
const ipMax = intEnv('LOGIN_RATE_LIMIT_IP_MAX', 50);
const maxKeys = intEnv('LOGIN_RATE_LIMIT_MAX_KEYS', 10000);

const accountLimiter = createLimiter({
  windowMs,
  max,
  maxKeys,
  name: 'login-account',
});

const ipLimiter = createLimiter({
  windowMs,
  max: ipMax,
  maxKeys,
  name: 'login-ip',
});

function keysFor(req, username) {
  const ip = req.ip || req.socket?.remoteAddress || 'unknown';
  const account = typeof username === 'string' ? username.trim().toLowerCase() : '';
  return {
    accountKey: `account:${ip}|${account}`,
    ipKey: `ip:${ip}`,
  };
}

/**
 * Record one login attempt.
 * @returns {{allowed: boolean, retryAfterMs: number}}
 */
function consumeAttempt(req, username) {
  const { accountKey, ipKey } = keysFor(req, username);
  const account = accountLimiter.consume(accountKey);
  const byIp = ipLimiter.consume(ipKey);

  if (!account.allowed || !byIp.allowed) {
    return {
      allowed: false,
      retryAfterMs: Math.max(account.retryAfterMs || 0, byIp.retryAfterMs || 0),
    };
  }
  return { allowed: true, retryAfterMs: 0 };
}

function resetAttempts(req, username) {
  const { accountKey, ipKey } = keysFor(req, username);
  accountLimiter.reset(accountKey);
  ipLimiter.reset(ipKey);
}

module.exports = {
  consumeAttempt,
  resetAttempts,
  settings: { windowMs, max, ipMax, maxKeys },
  _internal: { accountLimiter, ipLimiter },
};
