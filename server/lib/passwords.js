/**
 * Password hashing helpers (bcrypt).
 *
 * Legacy records stored plaintext passwords; migration hashes them, and the
 * login route transparently upgrades any record that still holds plaintext.
 */
const crypto = require('crypto');
const bcrypt = require('bcryptjs');

const BCRYPT_ROUNDS = Number.parseInt(process.env.BCRYPT_ROUNDS || '12', 10);
const MIN_PASSWORD_LENGTH = 12;

async function hash(plain) {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/**
 * Verify a password against a user record.
 * Returns { ok, needsUpgrade } – needsUpgrade is true when a legacy plaintext
 * password matched and should be replaced with a bcrypt hash.
 */
async function verify(plain, user) {
  if (!user || typeof plain !== 'string' || plain.length === 0) {
    return { ok: false, needsUpgrade: false };
  }

  if (typeof user.password_hash === 'string' && user.password_hash) {
    return { ok: await bcrypt.compare(plain, user.password_hash), needsUpgrade: false };
  }

  if (typeof user.password === 'string' && user.password) {
    const supplied = Buffer.from(plain);
    const stored = Buffer.from(user.password);
    const ok = supplied.length === stored.length && crypto.timingSafeEqual(supplied, stored);
    return { ok, needsUpgrade: ok };
  }

  return { ok: false, needsUpgrade: false };
}

function strengthErrors(password) {
  if (typeof password !== 'string' || password.length === 0) return ['password is required'];
  const errors = [];
  if (password.length < MIN_PASSWORD_LENGTH) {
    errors.push(`password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return errors;
}

module.exports = { hash, verify, strengthErrors, MIN_PASSWORD_LENGTH, BCRYPT_ROUNDS };
