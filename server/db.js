/**
 * CouchDB data-access layer.
 *
 * This module replaces the previous whole-file JSON store while preserving the
 * exact interface used by the routes:
 *
 *   db.init()
 *   db.DB_NAMES
 *   db.getEntity(name).list(orderBy, limit) / .filter(obj) / .get(id)
 *                              .create(payload) / .update(id, updates) / .delete(id)
 *
 * Storage model
 * -------------
 * One CouchDB database holds every entity, discriminated by `doc.entity`.
 * The original record id becomes the CouchDB `_id`, and is mirrored back into
 * the `id` field so existing API consumers see the same shape.
 *
 * Concurrency
 * -----------
 * Updates read the current revision and write with it. If another writer wins
 * the race, CouchDB answers 409 and we surface a conflict instead of
 * overwriting: concurrent changes are never silently lost.
 */
const couch = require('./lib/couch');
const errors = require('./lib/errors');
const {
  ENTITY_DEFS,
  DB_NAMES,
  sanitizeForWrite,
  coerceFields,
  validateEntity,
} = require('./lib/schema');
const { intEnv } = require('./lib/config');

const VIEW_DESIGN_DOC = 'app';
const VIEW_NAME = 'by_entity';

let cachedDb = null;

function couchDb() {
  if (!cachedDb) {
    cachedDb = couch.createClient('app').use(couch.databaseName());
  }
  return cachedDb;
}

function generateId() {
  return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;
}

function now() {
  return new Date().toISOString();
}

function assertEntity(name) {
  if (!DB_NAMES.includes(name)) {
    throw new errors.NotFoundError(`Unknown entity: ${name}`);
  }
}

function assertDocId(id) {
  if (typeof id !== 'string' || !id.trim() || id.startsWith('_')) {
    throw new errors.ValidationError('Invalid document id');
  }
  if (Buffer.byteLength(id) > 512) {
    throw new errors.ValidationError('Document id is too long');
  }
}

/** Strip CouchDB metadata and secrets before returning a document to clients. */
function toApiDoc(doc) {
  if (!doc) return null;
  const { _id, _rev, entity, password_hash, password, ...rest } = doc;
  return { ...rest, id: rest.id || _id, _rev };
}

function isDesignDoc(doc) {
  return doc && typeof doc._id === 'string' && doc._id.startsWith('_design/');
}

async function readCollection(entity) {
  const response = await couch.withTimeout(
    couchDb().view(VIEW_DESIGN_DOC, VIEW_NAME, { key: entity, include_docs: true }),
    `list ${entity}`
  );
  return (response.rows || [])
    .map((row) => row.doc)
    .filter((doc) => doc && !isDesignDoc(doc) && doc.entity === entity);
}

function legacyParseValue(val) {
  if (typeof val === 'string') {
    const lower = val.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
  }
  return val;
}

/** Same matching semantics as the legacy JSON store. */
function matchFilter(item, filter) {
  if (typeof filter !== 'object' || filter === null) return true;
  return Object.entries(filter).every(([key, val]) => {
    const itemVal = item[key];
    const parsedVal = legacyParseValue(val);
    if (parsedVal === true || parsedVal === false) {
      return itemVal === parsedVal || itemVal === val;
    }
    if (typeof val === 'string' && typeof itemVal === 'string') {
      return itemVal.toLowerCase().includes(val.toLowerCase());
    }
    return itemVal === val;
  });
}

function sortBy(items, orderBy) {
  if (!orderBy) return items;
  const desc = orderBy.startsWith('-');
  const field = desc ? orderBy.slice(1) : orderBy;
  return items.slice().sort((a, b) => {
    const va = a[field] || '';
    const vb = b[field] || '';
    return desc ? (va < vb ? 1 : va > vb ? -1 : 0) : va < vb ? -1 : va > vb ? 1 : 0;
  });
}

async function assertUniqueUser(doc, excludeId = null) {
  if (doc.entity !== 'users') return;
  const users = await readCollection('users');
  const username = typeof doc.username === 'string' ? doc.username.toLowerCase() : '';
  const email = typeof doc.email === 'string' ? doc.email.toLowerCase() : '';
  const clash = users.find((u) => {
    if (excludeId && (u._id === excludeId || u.id === excludeId)) return false;
    const sameUsername =
      username && typeof u.username === 'string' && u.username.toLowerCase() === username;
    const sameEmail = email && typeof u.email === 'string' && u.email.toLowerCase() === email;
    return Boolean(sameUsername || sameEmail);
  });
  if (clash) {
    const sameUsername =
      username && typeof clash.username === 'string' && clash.username.toLowerCase() === username;
    throw new errors.ConflictError(
      sameUsername ? 'Username already taken' : 'Email already registered'
    );
  }
}

async function getRaw(entity, id) {
  assertEntity(entity);
  assertDocId(id);
  let doc;
  try {
    doc = await couch.withTimeout(couchDb().get(id), `get ${entity}/${id}`);
  } catch (err) {
    throw errors.normalizeCouchError(err, `get ${entity}/${id}`);
  }
  if (!doc || doc.entity !== entity) {
    throw new errors.NotFoundError(`Entity ${entity} with id ${id} not found`);
  }
  return doc;
}

function getEntity(name) {
  assertEntity(name);

  return {
    async list(orderBy, limit) {
      const items = (await readCollection(name)).map(toApiDoc);
      const sorted = sortBy(items, orderBy);
      if (limit) return sorted.slice(0, limit);
      return sorted;
    },

    async filter(filterObj) {
      const items = (await readCollection(name)).map(toApiDoc);
      return items.filter((item) => matchFilter(item, filterObj));
    },

    async get(id) {
      const doc = await getRaw(name, id);
      return toApiDoc(doc);
    },

    async create(payload) {
      const clean = coerceFields(name, sanitizeForWrite(payload));
      const requestedId =
        typeof clean.id === 'string' && clean.id.trim() && !clean.id.startsWith('_')
          ? clean.id
          : generateId();
      const doc = {
        ...clean,
        _id: requestedId,
        id: requestedId,
        entity: name,
        created_date: typeof clean.created_date === 'string' ? clean.created_date : now(),
      };
      delete doc._rev;

      const problems = validateEntity(name, doc);
      if (problems.length) throw new errors.ValidationError(problems[0], problems);
      await assertUniqueUser(doc);

      let result;
      try {
        result = await couch.withTimeout(couchDb().insert(doc), `create ${name}`);
      } catch (err) {
        throw errors.normalizeCouchError(err, `create ${name}`);
      }
      return toApiDoc({ ...doc, _rev: result.rev });
    },

    async update(id, updates) {
      const current = await getRaw(name, id);
      const clean = coerceFields(name, sanitizeForWrite(updates || {}));
      const expectedRev = clean._rev || current._rev;
      delete clean._rev;

      const doc = {
        ...current,
        ...clean,
        _id: id,
        id,
        entity: name,
        created_date: current.created_date || now(),
      };

      const problems = validateEntity(name, doc);
      if (problems.length) throw new errors.ValidationError(problems[0], problems);
      await assertUniqueUser(doc, id);

      let result;
      try {
        result = await couch.withTimeout(
          couchDb().insert({ ...doc, _rev: expectedRev }),
          `update ${name}/${id}`
        );
      } catch (err) {
        const normalized = errors.normalizeCouchError(err, `update ${name}/${id}`);
        if (normalized instanceof errors.ConflictError) {
          const latest = await getRaw(name, id).catch(() => null);
          throw new errors.ConflictError(
            'Document was modified by another request. Reload and retry.',
            latest?._rev || null
          );
        }
        throw normalized;
      }
      return toApiDoc({ ...doc, _rev: result.rev });
    },

    async delete(id) {
      const current = await getRaw(name, id);
      try {
        await couch.withTimeout(
          couchDb().destroy(id, current._rev),
          `delete ${name}/${id}`
        );
      } catch (err) {
        const normalized = errors.normalizeCouchError(err, `delete ${name}/${id}`);
        if (normalized instanceof errors.ConflictError) {
          throw new errors.ConflictError('Document was modified by another request. Reload and retry.');
        }
        throw normalized;
      }
      return true;
    },
  };
}

async function getUserByUsername(username) {
  if (typeof username !== 'string' || !username.trim()) return null;
  const users = await readCollection('users');
  const needle = username.trim().toLowerCase();
  return (
    users.find((u) => typeof u.username === 'string' && u.username.toLowerCase() === needle) ||
    null
  );
}

async function getUserByEmail(email) {
  if (typeof email !== 'string' || !email.trim()) return null;
  const users = await readCollection('users');
  const needle = email.toLowerCase();
  return users.find((u) => typeof u.email === 'string' && u.email.toLowerCase() === needle) || null;
}

async function getUserById(id) {
  try {
    return await getRaw('users', id);
  } catch (err) {
    if (err instanceof errors.NotFoundError) return null;
    throw err;
  }
}

/**
 * Replace a user's password with a bcrypt hash. Used by the login upgrade path
 * and by the credential rotation script.
 */
async function setUserPassword(user, passwordHash) {
  const current = await getRaw('users', user._id || user.id);
  const doc = {
    ...current,
    password_hash: passwordHash,
    password_updated_date: now(),
  };
  delete doc.password;
  const result = await couch.withTimeout(
    couchDb().insert(doc),
    `set password ${doc._id}`
  );
  return toApiDoc({ ...doc, _rev: result.rev });
}

/** Verify the backend can reach its database (used by /api/health/ready). */
async function health() {
  const info = await couch.withTimeout(couchDb().info(), 'health');
  return { database: info.db_name, documents: info.doc_count };
}

/** Wait for CouchDB, then confirm the configured database is reachable. */
async function init() {
  const attempts = intEnv('COUCHDB_STARTUP_ATTEMPTS', 30);
  const delay = intEnv('COUCHDB_STARTUP_DELAY_MS', 2000);
  let lastError = null;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const info = await health();
      console.log(
        `CouchDB connected (database "${info.database}", ${info.documents} documents)`
      );
      return info;
    } catch (err) {
      lastError = err;
      console.warn(
        `CouchDB not ready (attempt ${attempt}/${attempts}): ${err.message}`
      );
      if (attempt < attempts) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  throw new errors.ServiceUnavailableError(
    `Could not connect to CouchDB database "${couch.databaseName()}" after ${attempts} attempts: ${
      lastError ? lastError.message : 'unknown error'
    }`
  );
}

module.exports = {
  init,
  health,
  DB_NAMES,
  ENTITY_DEFS,
  getEntity,
  getUserByUsername,
  getUserByEmail,
  getUserById,
  setUserPassword,
  toApiDoc,
};
