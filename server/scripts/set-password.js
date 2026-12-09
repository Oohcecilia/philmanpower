#!/usr/bin/env node
/**
 * Rotate an application user's password.
 *
 * Usage:
 *   NEW_PASSWORD='...' node server/scripts/set-password.js <username>
 *   NEW_PASSWORD_FILE=/run/secrets/new_password node server/scripts/set-password.js <username>
 *
 * Requires the CouchDB admin identity so the operation does not depend on the
 * user being able to log in.
 */
const fs = require('fs');
const couch = require('../lib/couch');
const passwords = require('../lib/passwords');
const { canonicalJson } = require('../lib/schema');

const DESIGN_DOC_ID = '_design/app';

function readNewPassword() {
  if (process.env.NEW_PASSWORD_FILE) {
    return fs.readFileSync(process.env.NEW_PASSWORD_FILE, 'utf8').trim();
  }
  return process.env.NEW_PASSWORD;
}

async function main() {
  const username = process.argv[2];
  const newPassword = readNewPassword();
  if (!username) throw new Error('Usage: NEW_PASSWORD=... node server/scripts/set-password.js <username>');
  if (!newPassword) throw new Error('NEW_PASSWORD (or NEW_PASSWORD_FILE) is required');

  const problems = passwords.strengthErrors(newPassword);
  if (problems.length) throw new Error(problems.join('; '));

  const database = couch.databaseName();
  const users = await couch.rawRequest('admin', {
    db: database,
    path: `${encodeURIComponent(DESIGN_DOC_ID)}/_view/by_entity`,
    query: { key: JSON.stringify('users'), include_docs: 'true' },
  });

  const match = (users?.rows || [])
    .map((row) => row.doc)
    .find((doc) => doc && doc.username === username);

  if (!match) throw new Error(`User "${username}" not found`);

  const passwordHash = await passwords.hash(newPassword);
  const before = canonicalJson(match.password_hash || '');
  const doc = {
    ...match,
    password_hash: passwordHash,
    password_updated_date: new Date().toISOString(),
  };
  delete doc.password;

  await couch.rawRequest('admin', {
    method: 'PUT',
    db: database,
    path: encodeURIComponent(doc._id),
    body: doc,
  });

  console.log(
    `Password updated for "${username}" (hash changed: ${before !== canonicalJson(passwordHash)}).`
  );
}

main().catch((err) => {
  console.error(`Failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
