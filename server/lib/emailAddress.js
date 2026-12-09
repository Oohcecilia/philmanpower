/**
 * Email normalisation and identity helpers.
 *
 * Contacts are stored with a normalised (trimmed, lower-cased) address, and
 * the CouchDB document id is derived from it. Deriving `_id` means CouchDB
 * itself rejects a second document for the same address, so duplicate
 * prevention also holds under concurrent imports – not just sequential checks.
 */
const crypto = require('crypto');

// Pragmatic validation: one @, no whitespace, a dot-separated domain.
const EMAIL_RE = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const MAX_EMAIL_LENGTH = 254;

function normalizeEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function isValidEmail(value) {
  const email = normalizeEmail(value);
  return email.length > 0 && email.length <= MAX_EMAIL_LENGTH && EMAIL_RE.test(email);
}

function contactIdForEmail(value) {
  const digest = crypto.createHash('sha256').update(normalizeEmail(value)).digest('hex');
  return `contact-${digest.slice(0, 40)}`;
}

module.exports = { normalizeEmail, isValidEmail, contactIdForEmail, MAX_EMAIL_LENGTH };
