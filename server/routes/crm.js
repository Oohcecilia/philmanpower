/**
 * Campaign & contact management API.
 *
 * Everything under /api/crm is administrator-only. Validation, normalisation
 * and duplicate prevention are enforced here (and again by the CouchDB
 * validate_doc_update guard), so the browser cannot bypass them.
 *
 * Contacts use a deterministic `_id` derived from the normalised email. A
 * second document for the same address therefore cannot exist, even if two
 * imports run concurrently.
 */
const express = require('express');
const fs = require('fs');
const db = require('../db');
const { authMiddleware, adminOnly } = require('../middleware/auth');
const { NotFoundError, ConflictError, ValidationError } = require('../lib/errors');
const { normalizeEmail, isValidEmail, contactIdForEmail } = require('../lib/emailAddress');
const mailer = require('../lib/mailer');
const campaignSender = require('../lib/campaignSender');
const campaignLog = require('../lib/campaignLog');
const { resolveUpload, originalNameOf } = require('../lib/uploads');

const router = express.Router();
const MAX_IMPORT_ROWS = 5000;
const MAX_RECIPIENTS = 5000;

router.use(authMiddleware, adminOnly);

const contacts = () => db.getEntity('contacts');
const groups = () => db.getEntity('contact_groups');
const templates = () => db.getEntity('email_templates');
const campaigns = () => db.getEntity('campaigns');
const deliveries = () => db.getEntity('campaign_deliveries');

function sendError(res, err, fallback) {
  const status = err.statusCode || 500;
  if (status >= 500) console.error(`${fallback}:`, err.message);
  const body = { error: status >= 500 ? fallback : err.message };
  if (err.code) body.code = err.code;
  return res.status(status).json(body);
}

function cleanString(value, max = 500) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}

function sameName(a, b) {
  return cleanString(a).toLowerCase() === cleanString(b).toLowerCase();
}

async function getOrNull(entity, id) {
  try {
    return await entity.get(id);
  } catch (err) {
    if (err instanceof NotFoundError || err.statusCode === 404) return null;
    throw err;
  }
}

function cleanCustomFields(value) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ValidationError('custom_fields must be an object');
  }
  const entries = Object.entries(value);
  if (entries.length > 30) throw new ValidationError('custom_fields may contain at most 30 fields');
  const out = {};
  for (const [rawKey, rawValue] of entries) {
    const key = cleanString(rawKey, 60);
    if (!key) continue;
    out[key] = cleanString(rawValue, 500);
  }
  return out;
}

/**
 * Normalise the single file attached to a template or campaign.
 * An empty value detaches it; anything else must exist in the uploads store
 * (the browser cannot point a template at an arbitrary path).
 */
function attachmentFields(input) {
  const name = cleanString(input?.attachment_name, 300);
  if (!name) return { attachment_name: '', attachment_original_name: '' };
  const fullPath = resolveUpload(name);
  if (!fullPath || !fs.existsSync(fullPath)) {
    throw new ValidationError('The attached file could not be found. Please upload it again.');
  }
  return {
    attachment_name: name,
    attachment_original_name:
      cleanString(input?.attachment_original_name, 300) || originalNameOf(name),
  };
}

/** Remove an upload once no template or campaign references it any more. */
async function releaseAttachment(name) {
  if (!name) return;
  const [allTemplates, allCampaigns] = await Promise.all([
    templates().list(),
    campaigns().list(),
  ]);
  const stillUsed = allTemplates.some((item) => item.attachment_name === name) ||
    allCampaigns.some((item) => item.attachment_name === name);
  if (stillUsed) return;
  const fullPath = resolveUpload(name);
  if (!fullPath) return;
  await fs.promises.unlink(fullPath).catch(() => {
    // Already gone: the template is detached either way.
  });
}

async function assertGroupsExist(ids) {
  if (ids === undefined) return;
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || !id)) {
    throw new ValidationError('group_ids must be an array of group ids');
  }
  const all = await groups().list();
  const known = new Set(all.map((g) => g.id));
  const unknown = ids.filter((id) => !known.has(id));
  if (unknown.length) throw new ValidationError(`Unknown contact group: ${unknown[0]}`);
}

/** Build and validate the stored shape of a contact. */
function buildContactFields(input) {
  const name = cleanString(input.name, 200);
  const email = normalizeEmail(input.email);

  if (!name) throw new ValidationError('Name is required');
  if (!isValidEmail(email)) throw new ValidationError('A valid email address is required');

  return {
    name,
    email,
    email_normalized: email,
    company: cleanString(input.company, 200),
    position: cleanString(input.position, 200),
    phone: cleanString(input.phone, 60),
    department: cleanString(input.department, 120),
    source: cleanString(input.source, 300),
    notes: cleanString(input.notes, 2000),
    custom_fields: cleanCustomFields(input.custom_fields),
  };
}

async function findGroupByName(name) {
  const target = cleanString(name, 120);
  if (!target) return null;
  return (await groups().list()).find((g) => sameName(g.name, target)) || null;
}

async function resolveImportGroup(input, { create }) {
  if (input.group_id) {
    const group = await getOrNull(groups(), String(input.group_id));
    if (!group) throw new ValidationError('Unknown contact group');
    return group;
  }

  const name = cleanString(input.group_name, 120) || 'Imported contacts';
  const existing = await findGroupByName(name);
  if (existing) return existing;
  if (!create) return { id: null, name };
  return groups().create({ name });
}

/** Keep campaign references valid when groups are merged or deleted. */
async function remapCampaignGroups(sourceIds, targetId) {
  const all = await campaigns().list();
  let updated = 0;
  for (const campaign of all) {
    const current = Array.isArray(campaign.group_ids) ? campaign.group_ids : [];
    const next = targetId
      ? [...new Set(current.map((id) => (sourceIds.includes(id) ? targetId : id)))]
      : current.filter((id) => !sourceIds.includes(id));
    if (next.length === current.length && next.every((id, i) => id === current[i])) continue;
    await campaigns().update(campaign.id, { group_ids: next });
    updated += 1;
  }
  return updated;
}

/** Keep direct campaign recipient selections valid after an email change. */
async function remapCampaignContacts(oldId, newId) {
  const all = await campaigns().list();
  let updated = 0;
  for (const campaign of all) {
    const current = Array.isArray(campaign.contact_ids) ? campaign.contact_ids : [];
    if (!current.includes(oldId)) continue;
    const next = [...new Set(current.map((id) => (id === oldId ? newId : id)))];
    await campaigns().update(campaign.id, { contact_ids: next });
    updated += 1;
  }
  return updated;
}

async function assignContactToGroup(contact, groupId) {
  if (!groupId) return false;
  // Re-read so repeated rows (or a concurrent import) see the latest revision
  // and the assignment is only counted once.
  const fresh = await contacts().get(contact.id);
  const current = Array.isArray(fresh.group_ids) ? fresh.group_ids : [];
  if (current.includes(groupId)) return false;
  await contacts().update(contact.id, { group_ids: [...current, groupId] });
  return true;
}

function normalizeImportRows(rawRows) {
  if (!Array.isArray(rawRows)) throw new ValidationError('rows must be an array');
  if (rawRows.length > MAX_IMPORT_ROWS) {
    throw new ValidationError(`A single import may contain at most ${MAX_IMPORT_ROWS} rows`);
  }
  return rawRows.map((row, index) => {
    const source = row && typeof row === 'object' ? row : {};
    const candidate = {
      row_number: Number.isInteger(source.row_number) ? source.row_number : index + 1,
      name: cleanString(source.name, 200),
      email: normalizeEmail(source.email),
      company: cleanString(source.company, 200),
      position: cleanString(source.position, 200),
      phone: cleanString(source.phone, 60),
      department: cleanString(source.department, 120),
      custom_fields: cleanCustomFields(source.custom_fields),
    };
    const blank =
      !candidate.name &&
      !candidate.email &&
      !candidate.company &&
      !candidate.position &&
      !candidate.phone &&
      !candidate.department &&
      Object.keys(candidate.custom_fields).length === 0;
    return {
      ...candidate,
      blank,
      valid: !blank && Boolean(candidate.name) && isValidEmail(candidate.email),
      reason: !candidate.name
        ? 'Missing name'
        : !isValidEmail(candidate.email)
          ? 'Invalid or missing email'
          : null,
    };
  });
}

/**
 * Shared classification for preview and import.
 * Returns rows annotated with status: new | existing | duplicate | invalid | skipped.
 */
async function classifyImport(rawRows, { group, source, apply, assignExisting }) {
  const rows = normalizeImportRows(rawRows);
  const allContacts = await contacts().list();
  const byEmail = new Map(
    allContacts.map((c) => [normalizeEmail(c.email_normalized || c.email), c])
  );
  const seenInFile = new Set();

  const stats = {
    total: rows.length,
    successful: 0,
    existing: 0,
    file_duplicate: 0,
    duplicate: 0,
    invalid: 0,
    skipped: 0,
    assigned: 0,
  };
  const results = [];

  for (const row of rows) {
    if (row.blank) {
      stats.skipped += 1;
      results.push({ ...row, status: 'skipped', contact_id: null });
      continue;
    }

    if (!row.valid) {
      stats.invalid += 1;
      results.push({ ...row, status: 'invalid', contact_id: null });
      continue;
    }

    const duplicateInFile = seenInFile.has(row.email);

    if (duplicateInFile) {
      stats.file_duplicate += 1;
      stats.duplicate += 1;
      results.push({
        ...row,
        status: 'duplicate',
        reason: 'Duplicate within this file',
        contact_id: null,
      });
      continue;
    }
    seenInFile.add(row.email);

    const existing = byEmail.get(row.email);
    if (existing) {
      stats.existing += 1;
      stats.duplicate += 1;
      if (apply && assignExisting) {
        const assigned = await assignContactToGroup(existing, group.id);
        if (assigned) stats.assigned += 1;
      }
      results.push({
        ...row,
        status: 'existing',
        reason: 'Already in contacts',
        contact_id: existing.id,
      });
      continue;
    }

    if (!apply) {
      stats.successful += 1;
      results.push({ ...row, status: 'new', contact_id: null });
      continue;
    }

    const payload = {
      id: contactIdForEmail(row.email),
      ...buildContactFields(row),
      group_ids: group.id ? [group.id] : [],
      source: cleanString(source, 300) || `CSV import: ${group.name}`,
    };

    let created;
    try {
      created = await contacts().create(payload);
    } catch (err) {
      if (err instanceof ConflictError || err.statusCode === 409) {
        // Lost a race with another writer: treat as an existing contact.
        stats.existing += 1;
        stats.duplicate += 1;
        const current = await getOrNull(contacts(), contactIdForEmail(row.email));
        if (current && assignExisting && (await assignContactToGroup(current, group.id))) {
          stats.assigned += 1;
        }
        results.push({
          ...row,
          status: 'existing',
          reason: 'Already in contacts',
          contact_id: current ? current.id : null,
        });
        continue;
      }
      throw err;
    }

    stats.successful += 1;
    results.push({ ...row, status: 'new', contact_id: created.id });
  }

  return { stats, rows: results, allContacts };
}

// ── Contacts ───────────────────────────────────────────────────────────────

router.get('/contacts', async (req, res) => {
  try {
    const search = cleanString(req.query.search, 200).toLowerCase();
    const groupId = cleanString(req.query.group_id, 200);
    let items = await contacts().list();

    if (groupId) items = items.filter((c) => (c.group_ids || []).includes(groupId));
    if (search) {
      items = items.filter((c) =>
        [c.name, c.email, c.company, c.position, c.phone, c.department]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(search))
      );
    }

    items.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    res.json(items);
  } catch (err) {
    sendError(res, err, 'Failed to load contacts');
  }
});

router.get('/contacts/:id', async (req, res) => {
  try {
    const contact = await contacts().get(req.params.id);
    res.json(contact);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    sendError(res, err, 'Failed to load contact');
  }
});

router.post('/contacts', async (req, res) => {
  try {
    const body = req.body || {};
    const fields = buildContactFields(body);
    const id = contactIdForEmail(fields.email);
    if (await getOrNull(contacts(), id)) {
      throw new ConflictError('A contact with this email already exists');
    }
    await assertGroupsExist(body.group_ids);
    const created = await contacts().create({
      ...fields,
      id,
      group_ids: Array.isArray(body.group_ids) ? body.group_ids : [],
      source: cleanString(body.source, 300) || 'Manual entry',
    });
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err, 'Failed to create contact');
  }
});

router.put('/contacts/:id', async (req, res) => {
  try {
    const current = await contacts().get(req.params.id);
    const body = req.body || {};
    if (body.group_ids !== undefined) await assertGroupsExist(body.group_ids);

    if (body.email === undefined) {
      const updated = await contacts().update(req.params.id, body);
      return res.json(updated);
    }

    const nextEmail = normalizeEmail(body.email);
    if (!isValidEmail(nextEmail)) throw new ValidationError('A valid email address is required');
    const nextId = contactIdForEmail(nextEmail);

    if (nextId !== current.id) {
      if (await getOrNull(contacts(), nextId)) {
        throw new ConflictError('A contact with this email already exists');
      }
      const merged = {
        ...current,
        ...body,
        id: nextId,
        email: nextEmail,
        email_normalized: nextEmail,
      };
      delete merged._rev;
      const created = await contacts().create(merged);
      await remapCampaignContacts(current.id, created.id);
      await contacts().delete(current.id);
      return res.json(created);
    }

    const updated = await contacts().update(req.params.id, {
      ...body,
      email: nextEmail,
      email_normalized: nextEmail,
    });
    res.json(updated);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    sendError(res, err, 'Failed to update contact');
  }
});

router.delete('/contacts/:id', async (req, res) => {
  try {
    await contacts().delete(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Contact not found' });
    }
    sendError(res, err, 'Failed to delete contact');
  }
});

// ── CSV import (rows parsed in the browser, validated and deduplicated here) ─

router.post('/contacts/import/preview', async (req, res) => {
  try {
    const body = req.body || {};
    const group = await resolveImportGroup(body, { create: false });
    const result = await classifyImport(body.rows, {
      group,
      source: body.source,
      apply: false,
      assignExisting: false,
    });
    res.json({
      group,
      stats: result.stats,
      rows: result.rows,
      existing_total: result.allContacts.length,
    });
  } catch (err) {
    sendError(res, err, 'Failed to preview import');
  }
});

router.post('/contacts/import', async (req, res) => {
  try {
    const body = req.body || {};
    const group = await resolveImportGroup(body, { create: true });
    const result = await classifyImport(body.rows, {
      group,
      source: body.source,
      apply: true,
      assignExisting: body.assign_existing !== false,
    });
    res.json({
      group,
      stats: result.stats,
      rows: result.rows,
      contacts_total: result.allContacts.length + result.stats.successful,
    });
  } catch (err) {
    sendError(res, err, 'Failed to import contacts');
  }
});

// ── Contact groups ─────────────────────────────────────────────────────────

router.get('/groups', async (req, res) => {
  try {
    const [allGroups, allContacts] = await Promise.all([groups().list(), contacts().list()]);
    const counts = new Map();
    for (const contact of allContacts) {
      for (const id of contact.group_ids || []) {
        counts.set(id, (counts.get(id) || 0) + 1);
      }
    }
    const items = allGroups
      .map((g) => ({ ...g, contact_count: counts.get(g.id) || 0 }))
      .sort((a, b) => String(a.name).localeCompare(String(b.name)));
    res.json(items);
  } catch (err) {
    sendError(res, err, 'Failed to load groups');
  }
});

router.post('/groups', async (req, res) => {
  try {
    const name = cleanString(req.body?.name, 120);
    if (!name) throw new ValidationError('Group name is required');
    if (await findGroupByName(name)) throw new ConflictError('A group with this name already exists');
    const created = await groups().create({
      name,
      description: cleanString(req.body?.description, 500),
    });
    res.status(201).json({ ...created, contact_count: 0 });
  } catch (err) {
    sendError(res, err, 'Failed to create group');
  }
});

router.put('/groups/:id', async (req, res) => {
  try {
    const current = await groups().get(req.params.id);
    if (req.body?.name !== undefined) {
      const name = cleanString(req.body.name, 120);
      if (!name) throw new ValidationError('Group name is required');
      const clash = await findGroupByName(name);
      if (clash && clash.id !== current.id) {
        throw new ConflictError('A group with this name already exists');
      }
    }
    const updated = await groups().update(req.params.id, req.body || {});
    res.json(updated);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Group not found' });
    }
    sendError(res, err, 'Failed to update group');
  }
});

router.delete('/groups/:id', async (req, res) => {
  try {
    const group = await groups().get(req.params.id);
    const all = await contacts().list();
    let affected = 0;
    for (const contact of all) {
      if (!(contact.group_ids || []).includes(group.id)) continue;
      await contacts().update(contact.id, {
        group_ids: contact.group_ids.filter((id) => id !== group.id),
      });
      affected += 1;
    }
    const campaigns_updated = await remapCampaignGroups([group.id], null);
    await groups().delete(group.id);
    res.json({ message: 'Deleted', contacts_updated: affected, campaigns_updated });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Group not found' });
    }
    sendError(res, err, 'Failed to delete group');
  }
});

router.post('/groups/merge', async (req, res) => {
  try {
    const targetId = cleanString(req.body?.target_id, 200);
    const sourceIds = Array.isArray(req.body?.source_ids)
      ? [...new Set(req.body.source_ids.map((id) => cleanString(id, 200)).filter(Boolean))]
      : [];
    if (!targetId) throw new ValidationError('target_id is required');
    if (sourceIds.length === 0) throw new ValidationError('Select at least one group to merge');

    const target = await getOrNull(groups(), targetId);
    if (!target) throw new ValidationError('Target group not found');
    if (sourceIds.includes(targetId)) {
      throw new ValidationError('The target group cannot also be a source');
    }

    const sourceGroups = [];
    for (const id of sourceIds) {
      const group = await getOrNull(groups(), id);
      if (!group) throw new ValidationError(`Group not found: ${id}`);
      sourceGroups.push(group);
    }

    const all = await contacts().list();
    let moved = 0;
    for (const contact of all) {
      const current = Array.isArray(contact.group_ids) ? contact.group_ids : [];
      if (!current.some((id) => sourceIds.includes(id))) continue;
      const next = [...new Set(current.filter((id) => !sourceIds.includes(id)).concat(targetId))];
      await contacts().update(contact.id, { group_ids: next });
      moved += 1;
    }

    const campaigns_updated = await remapCampaignGroups(sourceIds, targetId);
    for (const group of sourceGroups) await groups().delete(group.id);
    res.json({
      message: 'Groups merged',
      moved,
      deleted: sourceGroups.length,
      campaigns_updated,
      target,
    });
  } catch (err) {
    sendError(res, err, 'Failed to merge groups');
  }
});

// ── Email templates ────────────────────────────────────────────────────────

router.get('/templates', async (req, res) => {
  try {
    res.json(await templates().list('-created_date'));
  } catch (err) {
    sendError(res, err, 'Failed to load templates');
  }
});

router.get('/templates/:id', async (req, res) => {
  try {
    res.json(await templates().get(req.params.id));
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Template not found' });
    }
    sendError(res, err, 'Failed to load template');
  }
});

router.post('/templates', async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanString(body.name, 120);
    const subject = cleanString(body.subject, 300);
    const content = typeof body.body === 'string' ? body.body.trim() : '';
    if (!name) throw new ValidationError('Template name is required');
    if (!subject) throw new ValidationError('Subject is required');
    if (!content) throw new ValidationError('Template content is required');
    if (body.sender_email && !isValidEmail(body.sender_email)) {
      throw new ValidationError('Sender email must be valid');
    }
    const created = await templates().create({
      name,
      subject,
      body: content,
      sender_name: cleanString(body.sender_name, 120),
      sender_email: normalizeEmail(body.sender_email),
      ...attachmentFields(body),
    });
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err, 'Failed to create template');
  }
});

router.put('/templates/:id', async (req, res) => {
  try {
    const current = await templates().get(req.params.id);
    const body = req.body || {};
    if (body.sender_email && !isValidEmail(body.sender_email)) {
      throw new ValidationError('Sender email must be valid');
    }
    const updated = await templates().update(req.params.id, {
      ...body,
      ...(body.sender_email !== undefined
        ? { sender_email: normalizeEmail(body.sender_email) }
        : {}),
      ...(body.attachment_name !== undefined ? attachmentFields(body) : {}),
    });
    if (current.attachment_name && current.attachment_name !== updated.attachment_name) {
      await releaseAttachment(current.attachment_name);
    }
    res.json(updated);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Template not found' });
    }
    sendError(res, err, 'Failed to update template');
  }
});

router.delete('/templates/:id', async (req, res) => {
  try {
    const template = await templates().get(req.params.id);
    await templates().delete(template.id);
    await releaseAttachment(template.attachment_name);
    res.json({ message: 'Deleted' });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Template not found' });
    }
    sendError(res, err, 'Failed to delete template');
  }
});

router.post('/templates/:id/duplicate', async (req, res) => {
  try {
    const source = await templates().get(req.params.id);
    const created = await templates().create({
      name: `${source.name} (copy)`.slice(0, 120),
      subject: source.subject,
      body: source.body,
      sender_name: source.sender_name || '',
      sender_email: source.sender_email || '',
      attachment_name: source.attachment_name || '',
      attachment_original_name: source.attachment_original_name || '',
    });
    res.status(201).json(created);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Template not found' });
    }
    sendError(res, err, 'Failed to duplicate template');
  }
});

// ── Campaigns ──────────────────────────────────────────────────────────────

async function resolveRecipients(groupIds, contactIds) {
  const all = await contacts().list();
  const selectedGroups = new Set(groupIds || []);
  const selectedContacts = new Set(contactIds || []);
  const chosen = [];
  let selectionRefs = 0;

  for (const contact of all) {
    const groupHits = (contact.group_ids || []).filter((id) => selectedGroups.has(id)).length;
    const directHit = selectedContacts.has(contact.id) ? 1 : 0;
    if (groupHits + directHit === 0) continue;
    chosen.push(contact);
    selectionRefs += groupHits + directHit;
  }

  const byEmail = new Map();
  let duplicates = 0;
  for (const contact of chosen) {
    const email = normalizeEmail(contact.email_normalized || contact.email);
    if (!email) continue;
    if (byEmail.has(email)) {
      duplicates += 1;
      continue;
    }
    byEmail.set(email, {
      id: contact.id,
      name: contact.name,
      email,
      company: contact.company || '',
      group_ids: contact.group_ids || [],
    });
  }
  // Every contact is unique, so `duplicates` reports redundant selections
  // (the same contact reached through several groups and/or directly) that
  // were collapsed into one email.
  return {
    recipients: [...byEmail.values()],
    duplicates: Math.max(duplicates, selectionRefs - byEmail.size),
    matched: chosen.length,
  };
}

router.get('/mail/status', (req, res) => {
  res.json(mailer.status());
});

/**
 * Send one real test email through the configured transport.
 *
 * The response only reports success when the SMTP server accepted the message;
 * configuration, connection and authentication failures are returned with an
 * actionable message and the failing provider details (never the password).
 */
router.post('/mail/test', async (req, res) => {
  const to = normalizeEmail(req.body?.to);
  try {
    if (!isValidEmail(to)) {
      throw new ValidationError('Enter a valid recipient email address for the test message');
    }

    const info = await mailer.sendTestEmail({ to });
    res.json({ success: true, ...info });
  } catch (err) {
    if (err.statusCode) return sendError(res, err, 'Failed to send test email');

    const status =
      {
        smtp_not_configured: 503,
        smtp_from_missing: 503,
        smtp_timeout: 504,
      }[err.code] || 502;
    console.error(`SMTP test email to ${to || '(none)'} failed [${err.code || 'smtp_error'}]: ${err.message}`);
    return res.status(status).json({
      error: err.message,
      code: err.code || 'smtp_error',
    });
  }
});

router.get('/campaigns', async (req, res) => {
  try {
    res.json(await campaigns().list('-created_date'));
  } catch (err) {
    sendError(res, err, 'Failed to load campaigns');
  }
});

router.get('/campaigns/:id', async (req, res) => {
  try {
    res.json(await campaigns().get(req.params.id));
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to load campaign');
  }
});

router.get('/campaigns/:id/deliveries', async (req, res) => {
  try {
    const campaign = await campaigns().get(req.params.id);
    const all = await deliveries().list();
    const items = all
      .filter((item) => item.campaign_id === campaign.id)
      .sort((a, b) => String(a.email).localeCompare(String(b.email)));
    const sent = items.filter((item) => item.status === 'sent').length;
    const failed = items.filter((item) => item.status === 'failed').length;
    res.json({
      campaign_id: campaign.id,
      summary: campaign.delivery_summary || {
        total: items.length,
        sent,
        failed,
        pending: 0,
      },
      deliveries: items,
    });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to load delivery results');
  }
});

/**
 * Delivery log for one campaign.
 *
 * Merges the stored campaign events (send start/finish, retries, per-attempt
 * failures, sender substitution) with the events of a send running right now
 * and with the persisted per-recipient delivery documents. Stored events mean
 * the log of an earlier send is still complete after a restart.
 */
router.get('/campaigns/:id/logs', async (req, res) => {
  try {
    const campaign = await campaigns().get(req.params.id);
    const rows = (await deliveries().list())
      .filter((item) => item.campaign_id === campaign.id)
      .sort((a, b) => String(a.sent_at || '').localeCompare(String(b.sent_at || '')));

    const { entries: logEntries, persisted: storedEvents } = await campaignLog.load(campaign.id);
    const summary = campaign.delivery_summary || {};

    const deliveryEntries = rows.map((item) => ({
      id: `delivery-${item.id}`,
      at: item.sent_at || '',
      level: item.status === 'failed' ? 'error' : 'info',
      event: 'delivery',
      message:
        item.status === 'failed'
          ? `delivery failed for ${item.email}: ${item.error || 'unknown error'}`
          : `delivered to ${item.email}`,
      email: item.email,
      status: item.status,
      code: item.status === 'failed' ? 'delivery_failed' : 'delivery_sent',
      message_id: item.message_id || '',
    }));

    // Campaigns sent before event logging existed have no stored events; show
    // the campaign lifecycle instead so the log is still readable.
    const storedLifecycle = [];
    if (campaign.send_started_at) {
      storedLifecycle.push({
        id: 'stored-start',
        at: campaign.send_started_at,
        level: 'info',
        event: 'send_started',
        message: `send started: ${
          Number(summary.total ?? campaign.recipient_count) || 0
        } recipient(s), from ${
          campaign.send_from || campaign.sender_email || 'the configured sender'
        }`,
      });
    }
    if (campaign.sender_warning) {
      storedLifecycle.push({
        id: 'stored-sender-warning',
        at: campaign.send_started_at || '',
        level: 'warn',
        event: 'sender_override',
        message: campaign.sender_warning,
      });
    }
    if (summary.error) {
      storedLifecycle.push({
        id: 'stored-error',
        at: summary.finished_at || campaign.sent_at || '',
        level: 'error',
        event: 'send_error',
        message: summary.error,
      });
    }
    if (summary.finished_at) {
      storedLifecycle.push({
        id: 'stored-finish',
        at: summary.finished_at,
        level: 'info',
        event: 'send_finished',
        message: `send finished: ${summary.sent || 0} sent, ${summary.failed || 0} failed → status=${
          campaign.status
        }`,
      });
    }

    const entries = [...(logEntries.length ? logEntries : storedLifecycle), ...deliveryEntries].sort(
      (a, b) => {
        const byTime = String(a.at || '').localeCompare(String(b.at || ''));
        return byTime !== 0
          ? byTime
          : String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
      }
    );

    res.json({
      campaign_id: campaign.id,
      status: campaign.status,
      sending: campaignSender.isRunning(campaign.id) || campaign.status === 'sending',
      entries,
      live_entries: campaignLog.liveCount(campaign.id),
      persisted_events: storedEvents,
      persisted_deliveries: rows.length,
      server_started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to load campaign logs');
  }
});

router.post('/campaigns/recipients', async (req, res) => {
  try {
    const groupIds = Array.isArray(req.body?.group_ids) ? req.body.group_ids : [];
    const contactIds = Array.isArray(req.body?.contact_ids) ? req.body.contact_ids : [];
    const result = await resolveRecipients(groupIds, contactIds);
    res.json({
      count: result.recipients.length,
      matched: result.matched,
      duplicates: result.duplicates,
      recipients: result.recipients.slice(0, 1000),
      truncated: result.recipients.length > 1000,
    });
  } catch (err) {
    sendError(res, err, 'Failed to resolve recipients');
  }
});

router.post('/campaigns', async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanString(body.name, 120);
    if (!name) throw new ValidationError('Campaign name is required');
    if (body.template_id) {
      const template = await getOrNull(templates(), String(body.template_id));
      if (!template) throw new ValidationError('Selected template does not exist');
    }
    if (body.sender_email && !isValidEmail(body.sender_email)) {
      throw new ValidationError('Sender email must be valid');
    }
    const created = await campaigns().create({
      name,
      subject: cleanString(body.subject, 300),
      body: typeof body.body === 'string' ? body.body : '',
      sender_name: cleanString(body.sender_name, 120),
      sender_email: normalizeEmail(body.sender_email),
      ...attachmentFields(body),
      template_id: cleanString(body.template_id, 200),
      status: 'draft',
      group_ids: Array.isArray(body.group_ids) ? body.group_ids : [],
      contact_ids: Array.isArray(body.contact_ids) ? body.contact_ids : [],
      recipient_count: Number.isFinite(Number(body.recipient_count))
        ? Number(body.recipient_count)
        : 0,
    });
    res.status(201).json(created);
  } catch (err) {
    sendError(res, err, 'Failed to create campaign');
  }
});

router.put('/campaigns/:id', async (req, res) => {
  try {
    const current = await campaigns().get(req.params.id);
    if (current.status === 'sending') {
      throw new ConflictError('This campaign is currently sending. Wait for it to finish before editing.');
    }
    const body = req.body || {};
    if (body.sender_email && !isValidEmail(body.sender_email)) {
      throw new ValidationError('Sender email must be valid');
    }
    // Status and delivery metadata only change through /send.
    const {
      status: _status,
      sent_at: _sentAt,
      recipients: _recipients,
      delivery_summary: _deliverySummary,
      send_started_at: _sendStartedAt,
      send_finished_at: _sendFinishedAt,
      ...editable
    } = body;
    const updated = await campaigns().update(req.params.id, {
      ...editable,
      ...(body.sender_email !== undefined
        ? { sender_email: normalizeEmail(body.sender_email) }
        : {}),
      ...(body.attachment_name !== undefined ? attachmentFields(body) : {}),
      status: current.status || 'draft',
    });
    res.json(updated);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to update campaign');
  }
});

router.delete('/campaigns/:id', async (req, res) => {
  try {
    const campaign = await campaigns().get(req.params.id);
    if (campaign.status === 'sending') {
      throw new ConflictError('This campaign is currently sending and cannot be deleted.');
    }
    const allDeliveries = await deliveries().list();
    for (const item of allDeliveries) {
      if (item.campaign_id === campaign.id) await deliveries().delete(item.id);
    }
    await campaignLog.removeCampaign(campaign.id);
    await campaigns().delete(req.params.id);
    await releaseAttachment(campaign.attachment_name);
    res.json({ message: 'Deleted' });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to delete campaign');
  }
});

router.post('/campaigns/:id/duplicate', async (req, res) => {
  try {
    const source = await campaigns().get(req.params.id);
    const created = await campaigns().create({
      name: `${source.name} (copy)`.slice(0, 120),
      subject: source.subject || '',
      body: source.body || '',
      sender_name: source.sender_name || '',
      sender_email: source.sender_email || '',
      template_id: source.template_id || '',
      attachment_name: source.attachment_name || '',
      attachment_original_name: source.attachment_original_name || '',
      status: 'draft',
      group_ids: source.group_ids || [],
      contact_ids: source.contact_ids || [],
      recipient_count: 0,
    });
    res.status(201).json(created);
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    sendError(res, err, 'Failed to duplicate campaign');
  }
});

/**
 * Start a campaign send over SMTP.
 *
 * The job runs in the background: this returns 202 immediately and records one
 * campaign_deliveries document per recipient. Failed recipients can be retried;
 * already-delivered addresses are skipped.
 */
router.post('/campaigns/:id/send', async (req, res) => {
  try {
    const campaign = await campaigns().get(req.params.id);
    if (campaignSender.isRunning(campaign.id)) {
      throw new ConflictError('A send for this campaign is already in progress');
    }
    // A resend deliberately delivers to every recipient again, including the
    // addresses that already received the campaign.
    const resend = req.body?.resend === true;
    if (campaign.status === 'sent' && !resend) {
      throw new ConflictError('This campaign has already been sent');
    }
    const mail = mailer.status();
    if (!mail.configured) {
      return res.status(503).json({
        error:
          mail.problem ||
          'SMTP is not configured. Set SMTP_PROVIDER (or SMTP_HOST) and sender details before sending.',
        code: 'smtp_not_configured',
      });
    }
    if (!campaign.subject?.trim() || !campaign.body?.trim()) {
      throw new ValidationError('Subject and content are required before sending');
    }

    // Resolve the sender before queueing: a campaign sender on a domain the
    // provider has not authorized is replaced by SMTP_FROM (and reported)
    // instead of being sent and rejected for every recipient.
    let resolvedFrom;
    try {
      resolvedFrom = mailer.resolveFrom(campaign);
    } catch (err) {
      throw new ValidationError(err.message);
    }
    if (resolvedFrom.overridden) {
      console.warn(
        `[campaign ${campaign.id}] campaign sender ${resolvedFrom.requested} is not authorized by the provider; using ${resolvedFrom.fromLabel}`
      );
      campaignLog.append({
        campaign_id: campaign.id,
        level: 'warn',
        event: 'sender_override',
        message: resolvedFrom.warning,
      });
    }

    const result = await resolveRecipients(campaign.group_ids, campaign.contact_ids);
    const existing = await deliveries().list();
    const deliveredEmails = new Set(
      resend
        ? []
        : existing
            .filter((item) => item.campaign_id === campaign.id && item.status === 'sent')
            .map((item) => normalizeEmail(item.email))
    );
    const remaining = result.recipients.filter((r) => !deliveredEmails.has(r.email));

    if (remaining.length === 0) {
      if (deliveredEmails.size > 0) {
        throw new ConflictError('All recipients have already received this campaign');
      }
      throw new ValidationError('This campaign has no recipients');
    }
    if (remaining.length > MAX_RECIPIENTS) {
      throw new ValidationError(`A campaign may target at most ${MAX_RECIPIENTS} recipients`);
    }

    const startedAt = new Date().toISOString();
    const previouslySent = deliveredEmails.size;
    const initialTotal = previouslySent + remaining.length;
    // Count every send attempt, including the first one. Campaigns sent before
    // this field existed start from 1 so a resend reports two sends.
    const previousSends =
      Number(campaign.send_count) ||
      (['sent', 'partial', 'failed'].includes(campaign.status) ? 1 : 0);
    const snapshot = remaining.map((r) => ({
      id: r.id,
      name: r.name,
      email: r.email,
    }));
    const updated = await campaigns().update(campaign.id, {
      status: 'sending',
      send_started_at: startedAt,
      send_count: previousSends + 1,
      recipient_count: initialTotal,
      recipients: snapshot,
      send_from: resolvedFrom.fromLabel,
      sender_warning: resolvedFrom.warning || '',
      delivery_summary: {
        total: initialTotal,
        sent: previouslySent,
        failed: 0,
        pending: remaining.length,
        started_at: startedAt,
      },
    });

    const queuedMessage =
      `queued ${remaining.length} recipient(s) from ${resolvedFrom.fromLabel}` +
      (previouslySent ? `; ${previouslySent} already delivered` : '') +
      (resend ? ' (resend)' : '');
    console.log(`[campaign ${campaign.id}] ${queuedMessage}`);
    campaignLog.append({
      campaign_id: campaign.id,
      level: 'info',
      event: 'send_queued',
      message: queuedMessage,
      total: remaining.length,
    });

    campaignSender.launch(updated, remaining, { from: resolvedFrom.from });

    res.status(202).json({
      status: 'sending',
      queued: remaining.length,
      duplicates_avoided: result.duplicates,
      from: resolvedFrom.fromLabel,
      sender_warning: resolvedFrom.warning || null,
      campaign: updated,
    });
  } catch (err) {
    if (err.statusCode === 404 || err instanceof NotFoundError) {
      return res.status(404).json({ error: 'Campaign not found' });
    }
    if (err.statusCode && err.statusCode < 500) {
      console.warn(`[campaign ${req.params.id}] send refused: ${err.message}`);
      return res.status(err.statusCode).json({ error: err.message, code: err.code || 'validation_failed' });
    }
    console.error(`[campaign ${req.params.id}] send request failed: ${err.stack || err.message}`);
    sendError(res, err, 'Failed to send campaign');
  }
});

module.exports = router;
