/**
 * Document schema definitions and validation for the CouchDB data layer.
 *
 * The legacy JSON files used a loose shape, so validation here is deliberately
 * tolerant: it coerces known numeric/boolean fields sent as strings, and only
 * rejects documents that would be unusable by the application.
 *
 * Every document carries:
 *   _id     – the original record id (preserved during migration)
 *   id      – the same value, kept because the frontend/API uses `id`
 *   entity  – collection discriminator (services, users, ...)
 */

const { normalizeEmail, isValidEmail } = require('./emailAddress');

const ENTITY_DEFS = {
  services: {
    required: ['title'],
    fields: { description: 'string', icon: 'string', image_url: 'string', is_active: 'boolean', display_order: 'number' },
  },
  industries: {
    required: ['title'],
    fields: { description: 'string', icon: 'string', roles: 'string', is_active: 'boolean', display_order: 'number' },
  },
  process_steps: {
    required: ['title'],
    fields: { step_number: 'string', description: 'string', icon: 'string', is_active: 'boolean', display_order: 'number' },
  },
  faqs: {
    required: ['question'],
    fields: { answer: 'string', is_active: 'boolean', display_order: 'number' },
  },
  testimonials: {
    required: ['name'],
    fields: { role: 'string', company: 'string', text: 'string', rating: 'number', photo_url: 'string', is_active: 'boolean', display_order: 'number' },
  },
  contact_submissions: {
    required: ['name'],
    fields: {
      company: 'string',
      email: 'string',
      phone: 'string',
      country: 'string',
      industry: 'string',
      employees_needed: 'string',
      start_date: 'string',
      message: 'string',
      status: 'string',
      file_url: 'string',
    },
  },
  announcements: {
    required: [],
    fields: {
      title: 'string',
      message: 'string',
      color: 'string',
      cta_text: 'string',
      cta_link: 'string',
      author: 'string',
      featured_image: 'string',
      is_enabled: 'boolean',
      start_date: 'string',
      end_date: 'string',
    },
  },
  site_content: {
    required: ['section', 'key'],
    fields: { label: 'string', value: 'any' },
  },
  audit_logs: {
    required: ['action', 'section'],
    fields: { user_email: 'string', description: 'string', previous_value: 'string', new_value: 'string' },
  },
  contacts: {
    required: ['name', 'email', 'email_normalized'],
    fields: {
      email_normalized: 'string',
      company: 'string',
      position: 'string',
      phone: 'string',
      department: 'string',
      source: 'string',
      notes: 'string',
      group_ids: 'any',
      custom_fields: 'any',
    },
  },
  contact_groups: {
    required: ['name'],
    fields: { description: 'string' },
  },
  email_templates: {
    required: ['name', 'subject', 'body'],
    fields: {
      sender_name: 'string',
      sender_email: 'string',
      attachment_name: 'string',
      attachment_original_name: 'string',
    },
  },
  campaigns: {
    required: ['name'],
    fields: {
      subject: 'string',
      body: 'string',
      sender_name: 'string',
      sender_email: 'string',
      template_id: 'string',
      attachment_name: 'string',
      attachment_original_name: 'string',
      status: 'string',
      sent_at: 'string',
      send_started_at: 'string',
      send_finished_at: 'string',
      send_count: 'number',
      recipient_count: 'number',
      group_ids: 'any',
      contact_ids: 'any',
      recipients: 'any',
      delivery_summary: 'any',
    },
  },
  campaign_deliveries: {
    required: ['campaign_id', 'email', 'status'],
    fields: {
      campaign_id: 'string',
      contact_id: 'string',
      name: 'string',
      email: 'string',
      status: 'string',
      message_id: 'string',
      error: 'string',
      sent_at: 'string',
    },
  },
  // One document per campaign delivery-log event, so the admin Delivery log
  // survives a restart. Written by server/lib/campaignLog.js only.
  campaign_events: {
    required: ['campaign_id', 'event', 'message'],
    fields: {
      campaign_id: 'string',
      at: 'string',
      level: 'string',
      event: 'string',
      message: 'string',
      email: 'string',
      status: 'string',
      code: 'string',
      from: 'string',
      message_id: 'string',
    },
  },
  users: {
    required: ['username', 'password_hash'],
    fields: {
      email: 'string',
      name: 'string',
      role: 'string',
      last_login: 'string',
      is_active: 'boolean',
      token_version: 'number',
    },
  },
};

const DB_NAMES = Object.keys(ENTITY_DEFS);

const MAX_DOC_BYTES = 1024 * 1024; // 1 MiB – below CouchDB's default 8 MiB limit
const MAX_STRING_LENGTH = 20000;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Remove keys that must never come from a client payload, and guard against
 * prototype pollution. Underscore-prefixed keys (CouchDB metadata) are dropped
 * except `_rev`, which callers may supply for optimistic concurrency.
 */
function sanitizeForWrite(payload) {
  if (!isPlainObject(payload)) return {};

  const out = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key === '_rev') {
      if (typeof value === 'string' && value) out._rev = value;
      continue;
    }
    if (key.startsWith('_')) continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (key === 'entity' || key === 'password') continue;
    out[key] = sanitizeValue(value);
  }
  return out;
}

function sanitizeValue(value) {
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      out[k] = sanitizeValue(v);
    }
    return out;
  }
  return value;
}

/** Coerce known numeric/boolean fields sent as strings by HTML forms. */
function coerceFields(entity, doc) {
  const def = ENTITY_DEFS[entity];
  if (!def) return doc;

  const out = { ...doc };
  for (const [field, type] of Object.entries(def.fields)) {
    const value = out[field];
    if (value === undefined || value === null || value === '') continue;

    if (type === 'number' && typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value))) {
      out[field] = Number(value);
    }
    if (type === 'boolean' && typeof value === 'string') {
      const lower = value.toLowerCase();
      if (lower === 'true') out[field] = true;
      if (lower === 'false') out[field] = false;
    }
  }
  return out;
}

/**
 * Validate a fully-formed document (not a partial update).
 * Returns an array of human readable problems.
 */
function validateEntity(entity, doc) {
  const errors = [];
  const def = ENTITY_DEFS[entity];

  if (!def) return [`unknown entity "${entity}"`];
  if (!isPlainObject(doc)) return ['document must be an object'];

  if (typeof doc.id !== 'string' || !doc.id.trim()) {
    errors.push('id must be a non-empty string');
  }
  if (doc._id && doc.id && doc._id !== doc.id) {
    errors.push('id must match _id');
  }
  if (doc.created_date !== undefined && doc.created_date !== null && typeof doc.created_date !== 'string') {
    errors.push('created_date must be an ISO date string');
  }

  for (const field of def.required) {
    const value = doc[field];
    const missing = typeof value === 'string' ? !value.trim() : value === undefined || value === null;
    if (missing) errors.push(`${field} is required`);
  }

  for (const [field, type] of Object.entries(def.fields)) {
    const value = doc[field];
    if (value === undefined || value === null || value === '') continue;
    if (type === 'any') continue;

    if (type === 'string' && typeof value !== 'string') {
      errors.push(`${field} must be a string`);
    } else if (type === 'number' && (typeof value !== 'number' || Number.isNaN(value))) {
      errors.push(`${field} must be a number`);
    } else if (type === 'boolean' && typeof value !== 'boolean') {
      errors.push(`${field} must be a boolean`);
    }

    if (typeof value === 'string' && value.length > MAX_STRING_LENGTH) {
      errors.push(`${field} exceeds ${MAX_STRING_LENGTH} characters`);
    }
  }

  if (entity === 'announcements') {
    const hasTitle = typeof doc.title === 'string' && doc.title.trim();
    const hasMessage = typeof doc.message === 'string' && doc.message.trim();
    if (!hasTitle && !hasMessage) errors.push('announcements require a title or a message');
  }

  if (entity === 'contacts') {
    const normalized = normalizeEmail(doc.email);
    if (!isValidEmail(doc.email)) errors.push('email must be a valid email address');
    if (doc.email !== normalized) errors.push('email must be trimmed and lower-cased');
    if (doc.email_normalized !== normalized) errors.push('email_normalized must match email');
    if (typeof doc.name === 'string' && !doc.name.trim()) errors.push('name is required');
    if (doc.name && doc.name.length > 200) errors.push('name must be 200 characters or fewer');

    if (doc.group_ids !== undefined) {
      if (!Array.isArray(doc.group_ids) || doc.group_ids.some((id) => typeof id !== 'string' || !id)) {
        errors.push('group_ids must be an array of group ids');
      } else if (new Set(doc.group_ids).size !== doc.group_ids.length) {
        errors.push('group_ids must not contain duplicates');
      }
    }

    if (doc.custom_fields !== undefined) {
      if (!isPlainObject(doc.custom_fields)) {
        errors.push('custom_fields must be an object');
      } else {
        const keys = Object.keys(doc.custom_fields);
        if (keys.length > 30) errors.push('custom_fields may contain at most 30 fields');
        for (const key of keys) {
          const value = doc.custom_fields[key];
          if (typeof value !== 'string' || value.length > 500) {
            errors.push('custom_fields values must be strings of at most 500 characters');
            break;
          }
        }
      }
    }
  }

  if (entity === 'email_templates') {
    if (doc.sender_email && !isValidEmail(doc.sender_email)) {
      errors.push('sender_email must be a valid email address');
    }
  }

  if (entity === 'campaigns') {
    if (
      doc.status &&
      !['draft', 'ready', 'sending', 'sent', 'partial', 'failed'].includes(doc.status)
    ) {
      errors.push('status must be draft, ready, sending, sent, partial or failed');
    }
    if (doc.sender_email && !isValidEmail(doc.sender_email)) {
      errors.push('sender_email must be a valid email address');
    }
    for (const field of ['group_ids', 'contact_ids', 'recipients']) {
      if (doc[field] !== undefined && !Array.isArray(doc[field])) {
        errors.push(`${field} must be an array`);
      }
    }
  }

  if (entity === 'campaign_deliveries') {
    if (!['sent', 'failed'].includes(doc.status)) {
      errors.push('delivery status must be sent or failed');
    }
    if (!isValidEmail(doc.email)) errors.push('delivery email must be valid');
    if (doc.campaign_id && typeof doc.campaign_id !== 'string') {
      errors.push('campaign_id must be a string');
    }
  }

  if (entity === 'campaign_events') {
    if (doc.level && !['info', 'warn', 'error'].includes(doc.level)) {
      errors.push('log level must be info, warn or error');
    }
    if (typeof doc.message === 'string' && doc.message.length > 600) {
      errors.push('log message must be 600 characters or fewer');
    }
  }

  if (entity === 'users') {
    if (typeof doc.password === 'string' && doc.password) {
      errors.push('plaintext passwords are not allowed; store password_hash');
    }
    if (doc.password_hash && !/^\$2[aby]\$\d{2}\$/.test(doc.password_hash)) {
      errors.push('password_hash must be a bcrypt hash');
    }
    if (doc.role && !['admin', 'editor', 'user'].includes(doc.role)) {
      errors.push('role must be one of admin, editor, user');
    }
  }

  if (errors.length === 0) {
    let size = 0;
    try {
      size = Buffer.byteLength(JSON.stringify(doc));
    } catch {
      errors.push('document is not serialisable');
    }
    if (size > MAX_DOC_BYTES) errors.push(`document exceeds ${MAX_DOC_BYTES} bytes`);
  }

  return errors;
}

/** Deterministic JSON (sorted keys) – used for verification and duplicate detection. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

module.exports = {
  ENTITY_DEFS,
  DB_NAMES,
  sanitizeForWrite,
  coerceFields,
  validateEntity,
  canonicalJson,
  MAX_DOC_BYTES,
};
