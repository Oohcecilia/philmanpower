/**
 * Centralised CouchDB connection management.
 *
 * - Credentials are read from environment variables or *_FILE Docker secrets.
 * - Two identities exist:
 *     role 'admin' -> operational scripts (init, migrate, backup, restore)
 *     role 'app'   -> the Express backend (least privilege, DB member only)
 * - Every request is bounded by COUCHDB_TIMEOUT_MS so a hung database cannot
 *   hang an HTTP request indefinitely.
 * - Credentials are never logged.
 */
const nano = require('nano');
const { getSecret, intEnv } = require('./config');
const { ServiceUnavailableError, normalizeCouchError } = require('./errors');

const DEFAULT_DATABASE = 'philmanpower';

function databaseName() {
  return process.env.COUCHDB_DATABASE || DEFAULT_DATABASE;
}

function baseUrl() {
  const raw = (process.env.COUCHDB_URL || 'http://couchdb:5984').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(raw)) {
    throw new Error('COUCHDB_URL must start with http:// or https://');
  }
  return raw;
}

function credentials(role) {
  if (role === 'admin') {
    const user = process.env.COUCHDB_ADMIN_USER || '';
    const pass = getSecret('COUCHDB_ADMIN_PASSWORD');
    if (!user || !pass) {
      throw new Error(
        'CouchDB admin credentials are missing. Set COUCHDB_ADMIN_USER and ' +
          'COUCHDB_ADMIN_PASSWORD (or COUCHDB_ADMIN_PASSWORD_FILE).'
      );
    }
    return { user, pass };
  }

  const user = process.env.COUCHDB_USER || '';
  const pass = getSecret('COUCHDB_PASSWORD');
  if (!user || !pass) {
    throw new Error(
      'CouchDB application credentials are missing. Set COUCHDB_USER and ' +
        'COUCHDB_PASSWORD (or COUCHDB_PASSWORD_FILE).'
    );
  }
  return { user, pass };
}

function authUrl(role) {
  const url = new URL(baseUrl());
  const { user, pass } = credentials(role);
  url.username = encodeURIComponent(user);
  url.password = encodeURIComponent(pass);
  return url.toString();
}

function createClient(role = 'app') {
  // The URL carries credentials for nano; nano scrubs them from its own logs.
  return nano({ url: authUrl(role) });
}

function timeoutMs() {
  return intEnv('COUCHDB_TIMEOUT_MS', 10000);
}

/**
 * Bound a promise with a timeout. The underlying socket is not force-closed,
 * but callers (HTTP requests, scripts) always get a deterministic answer.
 */
function withTimeout(promise, context = 'couchdb request', ms = timeoutMs()) {
  // Prevent an unhandled rejection if the request settles after the timeout.
  promise.catch(() => {});

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new ServiceUnavailableError(`Database request timed out after ${ms}ms (${context})`));
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Direct HTTP request for endpoints nano does not wrap (e.g. _security, _index)
 * and for scripts that need precise control over paths and query parameters.
 */
async function rawRequest(role, { method = 'GET', db, path = '', body, query } = {}) {
  const { user, pass } = credentials(role);
  const base = baseUrl();
  const suffix = db ? `${encodeURIComponent(db)}/${path}` : path;
  const url = new URL(`${base}/${suffix}`);

  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null) continue;
      url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
  }

  const headers = {
    accept: 'application/json',
    authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
  };
  if (body !== undefined) headers['content-type'] = 'application/json';

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs()),
    });
  } catch (err) {
    throw normalizeCouchError(err, `${method} ${db || ''}/${path}`);
  }

  const text = await response.text();
  let parsed = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!response.ok) {
    const err = new Error(
      (parsed && (parsed.reason || parsed.error)) || `CouchDB responded with ${response.status}`
    );
    err.statusCode = response.status;
    throw normalizeCouchError(err, `${method} ${db || ''}/${path}`);
  }

  return parsed;
}

/** Thin alias kept for readability at call sites. */
function request(role, options) {
  return rawRequest(role, options);
}

async function ping(client = createClient('app')) {
  return withTimeout(client.info(), 'ping');
}

/** Unauthenticated probe: confirms anonymous access is rejected by CouchDB. */
async function anonymousProbe() {
  const url = `${baseUrl()}/${encodeURIComponent(databaseName())}`;
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs()),
  });
  return { status: res.status, ok: res.ok };
}

module.exports = {
  databaseName,
  baseUrl,
  createClient,
  credentials,
  withTimeout,
  request,
  rawRequest,
  ping,
  anonymousProbe,
  timeoutMs,
};
