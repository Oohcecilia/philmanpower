#!/usr/bin/env node
/**
 * CouchDB initialisation.
 *
 * Safe to run repeatedly: it creates what is missing, reconciles the design
 * document, and never deletes or overwrites application documents.
 *
 * Usage:
 *   node server/scripts/init-db.js [--seed-admin] [--rotate-app-password]
 *
 * Requires (admin identity): COUCHDB_URL, COUCHDB_ADMIN_USER, COUCHDB_ADMIN_PASSWORD
 * Requires (backend identity): COUCHDB_USER, COUCHDB_PASSWORD, COUCHDB_DATABASE
 * Optional (first admin):      ADMIN_USERNAME, ADMIN_PASSWORD (>= 12 chars)
 *
 * --seed-admin is opt-in. It is only for brand-new installations: deploying on
 * top of migrated data must not create an account that would collide with the
 * imported records.
 */
const couch = require('../lib/couch');
const bootstrap = require('../lib/bootstrap');
const { DB_NAMES } = require('../lib/schema');

function parseArgs(argv) {
  const options = { rotateAppPassword: false, seedAdmin: false };
  for (const arg of argv) {
    if (arg === '--rotate-app-password') options.rotateAppPassword = true;
    else if (arg === '--seed-admin') options.seedAdmin = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node server/scripts/init-db.js [--seed-admin] [--rotate-app-password]

Creates the CouchDB database, backend user, security object, design document
and indexes. Idempotent.

  --seed-admin          create the first administrator from ADMIN_USERNAME /
                        ADMIN_PASSWORD when the users collection is empty
  --rotate-app-password update the backend CouchDB account password to match
                        COUCHDB_PASSWORD`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const database = couch.databaseName();
  console.log(`Initialising CouchDB database "${database}"`);

  await bootstrap.ensureDatabase(database);
  // CouchDB's own user store must exist before the backend account is created.
  await bootstrap.ensureDatabase('_users');
  await bootstrap.ensureAppUser({ rotatePassword: options.rotateAppPassword });
  await bootstrap.ensureSecurity(database);
  await bootstrap.ensureDesignDoc(database);
  await bootstrap.ensureIndexes(database);

  if (options.seedAdmin) {
    await bootstrap.seedAdminIfEmpty(database, {
      username: process.env.ADMIN_USERNAME,
      password: process.env.ADMIN_PASSWORD,
    });
  } else {
    console.log('  admin seed: skipped (pass --seed-admin for a brand-new installation)');
  }

  const verification = await bootstrap.verify(database);
  console.log('\nVerification:');
  for (const check of verification.checks) {
    console.log(`  [${check.ok ? 'PASS' : 'FAIL'}] ${check.check}${check.detail ? ` (${check.detail})` : ''}`);
  }

  if (!verification.ok) {
    throw new Error('Initialisation verification failed');
  }

  console.log(`\nInitialisation complete for database "${database}" (${DB_NAMES.length} entity types).`);
}

main().catch((err) => {
  console.error(`\nInitialisation failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
