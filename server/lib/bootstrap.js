/**
 * Idempotent CouchDB bootstrap:
 *   - application database
 *   - least-privilege CouchDB user for the backend
 *   - database security object (no anonymous access)
 *   - design document with views and a validate_doc_update guard
 *   - Mango indexes used by administrative queries
 *   - optional first admin user (never overwrites an existing account)
 *   - post-initialisation verification
 *
 * Every step is safe to rerun: existing documents are compared before being
 * written, and nothing is deleted.
 */
const couch = require('./couch');
const { NotFoundError, ConflictError } = require('./errors');
const { ENTITY_DEFS, DB_NAMES, validateEntity } = require('./schema');
const passwords = require('./passwords');

const APP_ROLE = process.env.COUCHDB_APP_ROLE || 'app_member';
const DESIGN_DOC_ID = '_design/app';

const MAP_BY_ENTITY = `function (doc) {
  if (doc.entity && doc._id.indexOf('_design/') !== 0) {
    emit(doc.entity, null);
  }
}`;

const MAP_BY_ENTITY_DATE = `function (doc) {
  if (doc.entity) {
    emit([doc.entity, doc.created_date || ''], null);
  }
}`;

const VALIDATE_DOC_UPDATE = `function (newDoc, oldDoc, userCtx) {
  if (newDoc._id && newDoc._id.indexOf('_design/') === 0) return;
  if (newDoc._deleted) return;

  var known = ${JSON.stringify(DB_NAMES.reduce((acc, name) => ({ ...acc, [name]: true }), {}))};

  if (!newDoc.entity) throw({ forbidden: 'document.entity is required' });
  if (!known[newDoc.entity]) throw({ forbidden: 'unknown entity: ' + newDoc.entity });
  if (typeof newDoc.id !== 'string' || newDoc.id.length === 0) {
    throw({ forbidden: 'document.id is required' });
  }
  if (newDoc.id !== newDoc._id) throw({ forbidden: 'document.id must equal _id' });
  if (!newDoc.created_date || typeof newDoc.created_date !== 'string') {
    throw({ forbidden: 'document.created_date is required' });
  }

  if (newDoc.entity === 'users') {
    if (!newDoc.username || typeof newDoc.username !== 'string') {
      throw({ forbidden: 'users require a username' });
    }
    if (newDoc.password) throw({ forbidden: 'plaintext password field is not allowed' });
    if (!newDoc.password_hash) throw({ forbidden: 'users require a password_hash' });
  }

  if (newDoc.entity === 'announcements') {
    var hasTitle = typeof newDoc.title === 'string' && newDoc.title.length > 0;
    var hasMessage = typeof newDoc.message === 'string' && newDoc.message.length > 0;
    if (!hasTitle && !hasMessage) {
      throw({ forbidden: 'announcements require a title or a message' });
    }
  }

  ['services', 'industries', 'process_steps'].forEach(function (entity) {
    if (newDoc.entity === entity && (typeof newDoc.title !== 'string' || newDoc.title.length === 0)) {
      throw({ forbidden: entity + ' require a title' });
    }
  });

  if (newDoc.entity === 'faqs' && !newDoc.question) throw({ forbidden: 'faqs require a question' });
  if (newDoc.entity === 'testimonials' && !newDoc.name) throw({ forbidden: 'testimonials require a name' });
  if (newDoc.entity === 'contact_submissions' && !newDoc.name) {
    throw({ forbidden: 'contact_submissions require a name' });
  }
  if (newDoc.entity === 'site_content' && (!newDoc.section || !newDoc.key)) {
    throw({ forbidden: 'site_content require section and key' });
  }
  if (newDoc.entity === 'audit_logs' && (!newDoc.action || !newDoc.section)) {
    throw({ forbidden: 'audit_logs require action and section' });
  }

  if (newDoc.entity === 'contacts') {
    if (typeof newDoc.name !== 'string' || newDoc.name.trim().length === 0) {
      throw({ forbidden: 'contacts require a name' });
    }
    if (typeof newDoc.email !== 'string' || newDoc.email.length === 0) {
      throw({ forbidden: 'contacts require an email' });
    }
    if (newDoc.email !== newDoc.email_normalized) {
      throw({ forbidden: 'contact email must equal email_normalized' });
    }
    if (!Array.isArray(newDoc.group_ids)) {
      throw({ forbidden: 'contacts require a group_ids array' });
    }
  }
  if (newDoc.entity === 'contact_groups' && !newDoc.name) {
    throw({ forbidden: 'contact_groups require a name' });
  }
  if (newDoc.entity === 'email_templates') {
    if (!newDoc.name || !newDoc.subject || !newDoc.body) {
      throw({ forbidden: 'email_templates require name, subject and body' });
    }
  }
  if (newDoc.entity === 'campaigns') {
    if (!newDoc.name) throw({ forbidden: 'campaigns require a name' });
    if (
      newDoc.status &&
      ['draft', 'ready', 'sending', 'sent', 'partial', 'failed'].indexOf(newDoc.status) === -1
    ) {
      throw({ forbidden: 'invalid campaign status' });
    }
  }
  if (newDoc.entity === 'campaign_deliveries') {
    if (!newDoc.campaign_id || !newDoc.email) {
      throw({ forbidden: 'campaign_deliveries require campaign_id and email' });
    }
    if (['sent', 'failed'].indexOf(newDoc.status) === -1) {
      throw({ forbidden: 'invalid delivery status' });
    }
  }
  if (newDoc.entity === 'campaign_events') {
    if (!newDoc.campaign_id || !newDoc.event || !newDoc.message) {
      throw({ forbidden: 'campaign_events require campaign_id, event and message' });
    }
    if (newDoc.level && ['info', 'warn', 'error'].indexOf(newDoc.level) === -1) {
      throw({ forbidden: 'invalid campaign log level' });
    }
  }
}`;

function designDoc() {
  return {
    _id: DESIGN_DOC_ID,
    language: 'javascript',
    views: {
      by_entity: { map: MAP_BY_ENTITY },
      by_entity_created: { map: MAP_BY_ENTITY_DATE },
    },
    validate_doc_update: VALIDATE_DOC_UPDATE,
  };
}

async function databaseExists(name) {
  try {
    await couch.rawRequest('admin', { db: name });
    return true;
  } catch (err) {
    if (err instanceof NotFoundError) return false;
    throw err;
  }
}

async function ensureDatabase(name) {
  if (await databaseExists(name)) {
    console.log(`  database "${name}": present`);
    return { created: false };
  }
  await couch.rawRequest('admin', { method: 'PUT', db: name });
  console.log(`  database "${name}": created`);
  return { created: true };
}

/**
 * Create (or reconcile) the CouchDB user the backend authenticates as.
 * The password is only rewritten when rotation is explicitly requested.
 */
async function ensureAppUser({ rotatePassword = false } = {}) {
  const name = process.env.COUCHDB_USER;
  const password = (function () {
    try {
      return couch.credentials('app').pass;
    } catch {
      return null;
    }
  })();

  if (!name || !password) {
    throw new Error(
      'COUCHDB_USER and COUCHDB_PASSWORD are required so the backend has a least-privilege database account.'
    );
  }

  const userId = `org.couchdb.user:${name}`;
  let existing = null;
  try {
    existing = await couch.rawRequest('admin', { db: '_users', path: encodeURIComponent(userId) });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }

  if (!existing) {
    await couch.rawRequest('admin', {
      method: 'PUT',
      db: '_users',
      path: encodeURIComponent(userId),
      body: {
        _id: userId,
        name,
        type: 'user',
        roles: [APP_ROLE],
        password,
      },
    });
    console.log(`  app user "${name}": created with role "${APP_ROLE}"`);
    return { created: true };
  }

  const roles = Array.isArray(existing.roles) ? existing.roles.slice() : [];
  const needsRole = !roles.includes(APP_ROLE);
  if (!needsRole && !rotatePassword) {
    console.log(`  app user "${name}": present with role "${APP_ROLE}"`);
    return { created: false };
  }

  if (needsRole) roles.push(APP_ROLE);
  const body = { ...existing, roles };
  if (rotatePassword) body.password = password;

  try {
    await couch.rawRequest('admin', {
      method: 'PUT',
      db: '_users',
      path: encodeURIComponent(userId),
      body,
    });
  } catch (err) {
    if (err instanceof ConflictError) {
      throw new Error(
        `Concurrent update while updating app user "${name}". Rerun the initialisation.`
      );
    }
    throw err;
  }

  console.log(
    `  app user "${name}": ${rotatePassword ? 'password rotated, ' : ''}role "${APP_ROLE}" ensured`
  );
  return { created: false, updated: true };
}

/** Restrict the database to the backend role; no anonymous or public access. */
async function ensureSecurity(database) {
  let current = {};
  try {
    current = await couch.rawRequest('admin', { db: database, path: '_security' });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }

  const security = {
    admins: {
      names: Array.from(new Set([...(current.admins?.names || [])])),
      roles: Array.from(new Set([...(current.admins?.roles || []), '_admin'])),
    },
    members: {
      names: Array.from(new Set([...(current.members?.names || [])])),
      roles: Array.from(new Set([...(current.members?.roles || []), APP_ROLE])),
    },
  };

  const unchanged = JSON.stringify(current) === JSON.stringify(security);
  if (!unchanged) {
    await couch.rawRequest('admin', {
      method: 'PUT',
      db: database,
      path: '_security',
      body: security,
    });
    console.log(`  security object: restricted to role "${APP_ROLE}" (anonymous denied)`);
  } else {
    console.log(`  security object: already restricted to role "${APP_ROLE}"`);
  }

  return { ...security, unchanged };
}

/** Create or update the design document (views + validation). */
async function ensureDesignDoc(database) {
  const wanted = designDoc();
  let existing = null;
  try {
    existing = await couch.rawRequest('admin', {
      db: database,
      path: encodeURIComponent(DESIGN_DOC_ID),
    });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }

  if (!existing) {
    await couch.rawRequest('admin', {
      method: 'PUT',
      db: database,
      path: encodeURIComponent(DESIGN_DOC_ID),
      body: wanted,
    });
    console.log('  design document "_design/app": created');
    return { created: true };
  }

  const sameViews = JSON.stringify(existing.views) === JSON.stringify(wanted.views);
  const sameValidator = existing.validate_doc_update === wanted.validate_doc_update;
  const sameLanguage = existing.language === wanted.language;

  if (sameViews && sameValidator && sameLanguage) {
    console.log('  design document "_design/app": up to date');
    return { created: false };
  }

  await couch.rawRequest('admin', {
    method: 'PUT',
    db: database,
    path: encodeURIComponent(DESIGN_DOC_ID),
    body: { ...wanted, _rev: existing._rev },
  });
  console.log('  design document "_design/app": updated');
  return { created: false, updated: true };
}

const INDEXES = [
  { name: 'entity', fields: ['entity'] },
  { name: 'entity-created', fields: ['entity', 'created_date'] },
  { name: 'entity-key', fields: ['entity', 'key'] },
  { name: 'entity-username', fields: ['entity', 'username'] },
  { name: 'entity-email', fields: ['entity', 'email'] },
  { name: 'entity-enabled', fields: ['entity', 'is_enabled'] },
];

async function ensureIndexes(database) {
  const results = [];
  for (const index of INDEXES) {
    const response = await couch.rawRequest('admin', {
      method: 'POST',
      db: database,
      path: '_index',
      body: { index: { fields: index.fields }, name: index.name, type: 'json' },
    });
    results.push({ name: index.name, result: response?.result || 'exists' });
  }
  console.log(
    `  indexes: ${results.filter((r) => r.result === 'created').length} created, ` +
      `${results.filter((r) => r.result !== 'created').length} already present`
  );
  return results;
}

async function countUsers(database) {
  const response = await couch.rawRequest('admin', {
    db: database,
    path: encodeURIComponent(DESIGN_DOC_ID) + '/_view/by_entity',
    query: { key: JSON.stringify('users') },
  });
  return (response?.rows || []).length;
}

/**
 * Create the first admin account when the users collection is empty.
 * Never modifies an existing account.
 */
async function seedAdminIfEmpty(database, { username, password }) {
  const userCount = await countUsers(database);
  if (userCount > 0) {
    console.log(`  admin seed: skipped (${userCount} user record(s) already exist)`);
    return { seeded: false, reason: 'users-exist' };
  }
  if (!username || !password) {
    console.log('  admin seed: skipped (ADMIN_USERNAME / ADMIN_PASSWORD not provided)');
    return { seeded: false, reason: 'no-credentials' };
  }

  const problems = passwords.strengthErrors(password);
  if (problems.length) {
    throw new Error(`ADMIN_PASSWORD rejected: ${problems.join('; ')}`);
  }

  const id = 'admin-1';
  const doc = {
    _id: id,
    id,
    entity: 'users',
    username,
    email: process.env.ADMIN_EMAIL || `${username}@localhost`,
    name: process.env.ADMIN_NAME || 'Administrator',
    role: 'admin',
    password_hash: await passwords.hash(password),
    created_date: new Date().toISOString(),
  };

  const issues = validateEntity('users', doc);
  if (issues.length) throw new Error(`Admin seed document invalid: ${issues.join('; ')}`);

  await couch.rawRequest('admin', {
    method: 'PUT',
    db: database,
    path: encodeURIComponent(id),
    body: doc,
  });
  console.log(`  admin seed: created user "${username}"`);
  return { seeded: true };
}

/** Post-initialisation verification. Throws when a security check fails. */
async function verify(database) {
  const checks = [];

  const adminInfo = await couch.rawRequest('admin', { db: database });
  checks.push({ check: 'admin can read database', ok: !!adminInfo?.db_name, detail: adminInfo?.db_name });

  const appInfo = await couch.rawRequest('app', { db: database });
  checks.push({ check: 'backend user can read database', ok: !!appInfo?.db_name, detail: appInfo?.db_name });

  const anon = await couch.anonymousProbe();
  checks.push({
    check: 'anonymous database access rejected',
    ok: anon.status === 401 || anon.status === 403,
    detail: `HTTP ${anon.status}`,
  });

  const security = await couch.rawRequest('admin', { db: database, path: '_security' });
  checks.push({
    check: 'database security restricts members to backend role',
    ok:
      Array.isArray(security?.members?.roles) &&
      security.members.roles.includes(APP_ROLE) &&
      (security?.members?.names || []).length === 0,
    detail: JSON.stringify(security?.members || {}),
  });

  const ddoc = await couch.rawRequest('admin', {
    db: database,
    path: encodeURIComponent(DESIGN_DOC_ID),
  });
  checks.push({
    check: 'views and validate_doc_update installed',
    ok: !!ddoc?.views?.by_entity?.map && typeof ddoc?.validate_doc_update === 'string',
    detail: Object.keys(ddoc?.views || {}).join(', '),
  });

  const viewResponse = await couch.rawRequest('app', {
    db: database,
    path: encodeURIComponent(DESIGN_DOC_ID) + '/_view/by_entity',
    query: { limit: 1 },
  });
  checks.push({
    check: 'backend user can query views',
    ok: Array.isArray(viewResponse?.rows),
    detail: `${(viewResponse?.rows || []).length} row(s) in sample`,
  });

  const failed = checks.filter((c) => !c.ok);
  return { checks, ok: failed.length === 0 };
}

module.exports = {
  APP_ROLE,
  DESIGN_DOC_ID,
  designDoc,
  ensureDatabase,
  ensureAppUser,
  ensureSecurity,
  ensureDesignDoc,
  ensureIndexes,
  seedAdminIfEmpty,
  verify,
  databaseExists,
  ENTITY_DEFS,
};
