const express = require('express');
const db = require('../db');
const { authMiddleware, adminOnly } = require('../middleware/auth');

const router = express.Router();

/**
 * Collections that may be read without authentication (public site content).
 * Everything else – users, audit logs and contact submissions – requires a
 * valid token.
 */
const PUBLIC_READ_ENTITIES = new Set([
  'services',
  'industries',
  'process_steps',
  'faqs',
  'testimonials',
  'announcements',
  'site_content',
]);

/**
 * Campaign/contact data is administrator-only. The dedicated /api/crm router
 * enforces this too; the guard here closes the generic entity routes so they
 * cannot be used to bypass it.
 */
const ADMIN_ONLY_ENTITIES = new Set([
  'contacts',
  'contact_groups',
  'email_templates',
  'campaigns',
  'campaign_deliveries',
  'campaign_events',
]);

function isKnown(entity) {
  return db.DB_NAMES.includes(entity);
}

function sendError(res, err, fallback) {
  const status = err.statusCode || 500;
  if (status >= 500) {
    console.error(`${fallback}:`, err.message);
  }
  const body = { error: status >= 500 ? fallback : err.message };
  if (err.code) body.code = err.code;
  if (err.currentRev) body.current_rev = err.currentRev;
  return res.status(status).json(body);
}

/** Authenticate only for collections that are not public. */
function requireAuthForPrivate(entity) {
  return (req, res, next) => {
    if (PUBLIC_READ_ENTITIES.has(entity)) return next();
    return authMiddleware(req, res, (err) => {
      if (err) return next(err);
      if (ADMIN_ONLY_ENTITIES.has(entity)) return adminOnly(req, res, next);
      return next();
    });
  };
}

/** Admin-only guard for writes to the CRM collections. */
function adminGuardForEntity(req, res, next) {
  if (ADMIN_ONLY_ENTITIES.has(req.params.entity)) return adminOnly(req, res, next);
  return next();
}

// PUBLIC (content) / AUTHENTICATED (private): List entities
router.get('/:entity/list', async (req, res, next) => {
  const { entity } = req.params;
  if (!isKnown(entity)) return res.status(404).json({ error: `Unknown entity: ${entity}` });
  return requireAuthForPrivate(entity)(req, res, next);
}, async (req, res) => {
  try {
    const { entity } = req.params;
    const orderBy = req.query.orderBy || null;
    const limit = req.query.limit ? Number.parseInt(req.query.limit, 10) : null;
    const docs = await db.getEntity(entity).list(orderBy, Number.isFinite(limit) ? limit : null);
    res.json(docs);
  } catch (err) {
    sendError(res, err, 'Failed to list records');
  }
});

// PUBLIC (content) / AUTHENTICATED (private): Filter entities
router.post('/:entity/filter', async (req, res, next) => {
  const { entity } = req.params;
  if (!isKnown(entity)) return res.status(404).json({ error: `Unknown entity: ${entity}` });
  return requireAuthForPrivate(entity)(req, res, next);
}, async (req, res) => {
  try {
    const { entity } = req.params;
    const docs = await db.getEntity(entity).filter(req.body || {});
    res.json(docs);
  } catch (err) {
    sendError(res, err, 'Failed to filter records');
  }
});

// PUBLIC (content) / AUTHENTICATED (private): Get single entity by ID
router.get('/:entity/:id', async (req, res, next) => {
  const { entity } = req.params;
  if (!isKnown(entity)) return res.status(404).json({ error: `Unknown entity: ${entity}` });
  return requireAuthForPrivate(entity)(req, res, next);
}, async (req, res) => {
  try {
    const { entity, id } = req.params;
    const doc = await db.getEntity(entity).get(id);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    res.json(doc);
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: 'Not found' });
    sendError(res, err, 'Failed to load record');
  }
});

// PROTECTED: Create entity
router.post('/:entity', authMiddleware, adminGuardForEntity, async (req, res) => {
  try {
    const { entity } = req.params;
    if (!isKnown(entity) || entity === 'users' || ADMIN_ONLY_ENTITIES.has(entity)) {
      return res.status(400).json({
        error: ADMIN_ONLY_ENTITIES.has(entity)
          ? 'Campaign and contact records must be written through /api/crm'
          : `Cannot create: ${entity}`,
      });
    }
    const doc = await db.getEntity(entity).create(req.body || {});
    res.status(201).json(doc);
  } catch (err) {
    sendError(res, err, 'Failed to create record');
  }
});

// PROTECTED: Update entity
router.put('/:entity/:id', authMiddleware, adminGuardForEntity, async (req, res) => {
  try {
    const { entity, id } = req.params;
    if (!isKnown(entity) || entity === 'users' || ADMIN_ONLY_ENTITIES.has(entity)) {
      return res.status(400).json({
        error: ADMIN_ONLY_ENTITIES.has(entity)
          ? 'Campaign and contact records must be written through /api/crm'
          : `Cannot update: ${entity}`,
      });
    }
    const doc = await db.getEntity(entity).update(id, req.body || {});
    res.json(doc);
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: 'Not found' });
    sendError(res, err, 'Failed to update record');
  }
});

// PROTECTED: Delete entity
router.delete('/:entity/:id', authMiddleware, adminGuardForEntity, async (req, res) => {
  try {
    const { entity, id } = req.params;
    if (!isKnown(entity) || entity === 'users' || ADMIN_ONLY_ENTITIES.has(entity)) {
      return res.status(400).json({
        error: ADMIN_ONLY_ENTITIES.has(entity)
          ? 'Campaign and contact records must be written through /api/crm'
          : `Cannot delete: ${entity}`,
      });
    }
    await db.getEntity(entity).delete(id);
    res.json({ message: 'Deleted' });
  } catch (err) {
    if (err.statusCode === 404) return res.status(404).json({ error: 'Not found' });
    sendError(res, err, 'Failed to delete record');
  }
});

module.exports = router;
