#!/usr/bin/env node
/**
 * CouchDB restore.
 *
 * Restores a snapshot produced by backup.js:
 *   - creates the database if it does not exist
 *   - restores the `_security` object (database permissions)
 *   - restores design documents (views + validate_doc_update)
 *   - restores every document with its original revision (new_edits=false)
 *   - recreates Mango indexes
 *   - verifies counts and document content
 *
 * Restoring into a database that already contains documents requires --yes;
 * nothing is ever overwritten silently.
 *
 * Usage:
 *   node server/scripts/restore.js --file <archive.json.gz> [--yes] [--include-users]
 *                                  [--database <name>]
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const couch = require('../lib/couch');
const { NotFoundError } = require('../lib/errors');
const { canonicalJson } = require('../lib/schema');

const INDEXES = [
  { name: 'entity', fields: ['entity'] },
  { name: 'entity-created', fields: ['entity', 'created_date'] },
  { name: 'entity-key', fields: ['entity', 'key'] },
  { name: 'entity-username', fields: ['entity', 'username'] },
  { name: 'entity-email', fields: ['entity', 'email'] },
  { name: 'entity-enabled', fields: ['entity', 'is_enabled'] },
];

function parseArgs(argv) {
  const options = { file: null, yes: false, includeUsers: false, database: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--file') options.file = path.resolve(argv[++i]);
    else if (arg === '--yes') options.yes = true;
    else if (arg === '--include-users') options.includeUsers = true;
    else if (arg === '--database') options.database = argv[++i];
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!options.help && !options.file) throw new Error('--file <archive.json.gz> is required');
  return options;
}

function printHelp() {
  console.log(`Usage: node server/scripts/restore.js --file <archive.json.gz> [options]

  --yes            required when the target database already contains documents
  --include-users  also restore CouchDB's _users database
  --database NAME  restore the application database under a different name
                   (useful for rehearsing a restore before switching over)`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function readArchive(file) {
  const buffer = fs.readFileSync(file);

  const checksumFile = `${file}.sha256`;
  if (fs.existsSync(checksumFile)) {
    const expected = fs.readFileSync(checksumFile, 'utf8').trim().split(/\s+/)[0];
    const actual = sha256(buffer);
    if (expected !== actual) {
      throw new Error(`Archive checksum mismatch (expected ${expected}, got ${actual})`);
    }
    console.log('Checksum: verified against .sha256 file');
  } else {
    console.warn('Checksum: no .sha256 sidecar found; verifying archive structure only');
  }

  const parsed = JSON.parse(zlib.gunzipSync(buffer).toString('utf8'));
  if (parsed.format !== 'philmanpower-couchdb-backup/v1') {
    throw new Error(`Unsupported backup format: ${parsed.format}`);
  }
  return parsed;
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

async function databaseDocCount(name) {
  try {
    const info = await couch.rawRequest('admin', { db: name });
    return info.doc_count;
  } catch (err) {
    if (err instanceof NotFoundError) return 0;
    throw err;
  }
}

async function putDesignDoc(database, doc) {
  let current = null;
  try {
    current = await couch.rawRequest('admin', {
      db: database,
      path: encodeURIComponent(doc._id),
    });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
  const body = { ...doc };
  delete body._rev;
  if (current) body._rev = current._rev;
  await couch.rawRequest('admin', {
    method: 'PUT',
    db: database,
    path: encodeURIComponent(doc._id),
    body,
  });
}

async function bulkRestore(database, docs) {
  const batchSize = 500;
  let written = 0;
  const errors = [];

  for (let i = 0; i < docs.length; i += batchSize) {
    const batch = docs.slice(i, i + batchSize);
    const response = await couch.rawRequest('admin', {
      method: 'POST',
      db: database,
      path: '_bulk_docs',
      body: { docs: batch, new_edits: false },
    });

    // With new_edits=false CouchDB returns only the documents that failed, so
    // successes are counted from the batch size rather than from the response.
    const failed = Array.isArray(response) ? response.filter((item) => item.error) : [];
    for (const item of failed) {
      errors.push({ id: item.id, error: item.error, reason: item.reason });
    }
    written += batch.length - failed.length;
  }
  return { written, errors };
}

async function verifyDatabase(database, snapshot) {
  const docsResponse = await couch.rawRequest('admin', {
    db: database,
    path: '_all_docs',
    query: { include_docs: 'true' },
  });
  const stored = new Map(
    (docsResponse?.rows || [])
      .map((row) => row.doc)
      .filter((doc) => doc && !doc._id.startsWith('_design/'))
      .map((doc) => [doc._id, doc])
  );

  const missing = [];
  const mismatched = [];
  for (const doc of snapshot.docs) {
    const found = stored.get(doc._id);
    if (!found) {
      missing.push(doc._id);
      continue;
    }
    if (canonicalJson(found) !== canonicalJson(doc)) mismatched.push(doc._id);
  }

  const security = await couch.rawRequest('admin', { db: database, path: '_security' });
  const designDocs = await couch.rawRequest('admin', {
    db: database,
    path: '_all_docs',
    query: {
      include_docs: 'true',
      startkey: JSON.stringify('_design/'),
      endkey: JSON.stringify('_design0'),
    },
  });

  return {
    expected: snapshot.docs.length,
    stored: stored.size,
    missing,
    mismatched,
    security_restored:
      JSON.stringify(security || {}) === JSON.stringify(snapshot.security || {}),
    design_docs_restored: (designDocs?.rows || []).length === snapshot.design_docs.length,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const archive = readArchive(options.file);
  const primaryDatabase = couch.databaseName();

  const targets = [];
  for (const [name, snapshot] of Object.entries(archive.databases)) {
    if (name === '_users' && !options.includeUsers) {
      console.log('Skipping CouchDB "_users" database (use --include-users to restore it)');
      continue;
    }
    const targetName = name === archive.primary_database && options.database ? options.database : name;
    targets.push({ sourceName: name, targetName, snapshot });
  }

  if (targets.length === 0) throw new Error('Archive contains no restorable databases');

  console.log(`Restoring snapshot from ${archive.created_at}`);
  console.log(`CouchDB version at backup time: ${archive.couchdb_version}`);

  for (const target of targets) {
    console.log(`\nRestoring "${target.targetName}" (${target.snapshot.docs.length} documents)`);

    const exists = await databaseExists(target.targetName);
    if (!exists) {
      await couch.rawRequest('admin', { method: 'PUT', db: target.targetName });
      console.log('  database created');
    } else {
      const count = await databaseDocCount(target.targetName);
      if (count > 0 && !options.yes) {
        throw new Error(
          `Target database "${target.targetName}" already contains ${count} document(s). ` +
            'Refusing to restore automatically. Re-run with --yes to merge this snapshot into it.'
        );
      }
      console.log(`  database exists (${count} document(s))`);
    }

    if (target.snapshot.security) {
      await couch.rawRequest('admin', {
        method: 'PUT',
        db: target.targetName,
        path: '_security',
        body: target.snapshot.security,
      });
      console.log('  _security restored');
    }

    for (const doc of target.snapshot.design_docs || []) {
      await putDesignDoc(target.targetName, doc);
    }
    console.log(`  ${(target.snapshot.design_docs || []).length} design document(s) restored`);

    const result = await bulkRestore(target.targetName, target.snapshot.docs);
    console.log(`  ${result.written} document(s) written`);
    if (result.errors.length) {
      console.warn(`  ${result.errors.length} document(s) reported errors (first: ${JSON.stringify(result.errors[0])})`);
    }

    if (target.targetName === primaryDatabase) {
      for (const index of INDEXES) {
        await couch.rawRequest('admin', {
          method: 'POST',
          db: target.targetName,
          path: '_index',
          body: { index: { fields: index.fields }, name: index.name, type: 'json' },
        });
      }
      console.log('  indexes recreated');
    }

    const verification = await verifyDatabase(target.targetName, target.snapshot);
    console.log('  verification:');
    console.log(`    documents expected:   ${verification.expected}`);
    console.log(`    documents present:    ${verification.stored}`);
    console.log(`    missing:              ${verification.missing.length}`);
    console.log(`    content mismatches:   ${verification.mismatched.length}`);
    console.log(`    _security restored:   ${verification.security_restored}`);
    console.log(`    design docs restored: ${verification.design_docs_restored}`);

    if (
      verification.missing.length > 0 ||
      verification.mismatched.length > 0 ||
      !verification.security_restored
    ) {
      throw new Error(`Restore verification failed for "${target.targetName}"`);
    }
  }

  console.log('\nRestore verified successfully.');
  console.log('Next steps: restart the application container so it reconnects, then run');
  console.log('  node server/scripts/init-db.js');
  console.log('to confirm database security, views and indexes.');
  console.log(`Application database: ${options.database || primaryDatabase}`);
}

main().catch((err) => {
  console.error(`\nRestore failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
