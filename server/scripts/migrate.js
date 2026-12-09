#!/usr/bin/env node
/**
 * Safe migration: server/data/*.json -> CouchDB.
 *
 * Safety guarantees
 * -----------------
 *  - Dry run by default; writes require --apply.
 *  - Original files are never modified or deleted (checksums compared before
 *    and after the run).
 *  - A timestamped backup of the JSON files is written before any import.
 *  - Existing CouchDB documents are never overwritten by default: if a document
 *    with the same id but different content exists, it is reported as a
 *    conflict and skipped. --update-existing opts in to replacing it.
 *  - Re-running the migration is idempotent: identical documents are skipped and
 *    verification is performed against the source files.
 *
 * Usage:
 *   node server/scripts/migrate.js                 # dry run + report
 *   node server/scripts/migrate.js --apply         # import + verify
 *   node server/scripts/migrate.js --apply --update-existing
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const couch = require('../lib/couch');
const passwords = require('../lib/passwords');
const {
  DB_NAMES,
  sanitizeForWrite,
  coerceFields,
  validateEntity,
  canonicalJson,
} = require('../lib/schema');
const { NotFoundError } = require('../lib/errors');

const SERVER_ROOT = path.join(__dirname, '..');
const PROJECT_ROOT = path.join(SERVER_ROOT, '..');

function parseArgs(argv) {
  const options = {
    apply: false,
    updateExisting: false,
    dataDir: path.join(SERVER_ROOT, 'data'),
    backupDir: path.join(PROJECT_ROOT, 'backups'),
    reportDir: path.join(SERVER_ROOT, 'migration-reports'),
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') options.apply = true;
    else if (arg === '--update-existing') options.updateExisting = true;
    else if (arg === '--data-dir') options.dataDir = path.resolve(argv[++i]);
    else if (arg === '--backup-dir') options.backupDir = path.resolve(argv[++i]);
    else if (arg === '--report-dir') options.reportDir = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node server/scripts/migrate.js [--apply] [--update-existing]

  --apply             write documents into CouchDB (default is a dry run)
  --update-existing   overwrite documents whose id exists with different content
  --data-dir <path>   source directory containing the JSON files
  --backup-dir <path> where the pre-migration backup is written
  --report-dir <path> where the JSON report is written`);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function fileChecksums(dir) {
  const out = {};
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir).sort()) {
    const full = path.join(dir, name);
    if (fs.statSync(full).isFile()) out[name] = sha256(fs.readFileSync(full));
  }
  return out;
}

function backupSources(dataDir, backupDir, stamp) {
  const destination = path.join(backupDir, `pre-migration-${stamp}`);
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const files = {};
  for (const name of fs.readdirSync(dataDir)) {
    const source = path.join(dataDir, name);
    if (!fs.statSync(source).isFile()) continue;
    const target = path.join(destination, name);
    fs.copyFileSync(source, target);
    files[name] = sha256(fs.readFileSync(target));
  }
  fs.writeFileSync(
    path.join(destination, 'checksums.json'),
    JSON.stringify({ created_at: new Date().toISOString(), files }, null, 2),
    { mode: 0o600 }
  );
  return { path: destination, files };
}

function generateFallbackId(collection, canonical) {
  return `migrated-${collection}-${sha256(Buffer.from(canonical)).slice(0, 16)}`;
}

/** Map a legacy record to a CouchDB document, preserving its id and timestamps. */
async function mapRecord(collection, record, createdAtFallback, warnings) {
  let legacyPassword = null;
  const clean = coerceFields(collection, sanitizeForWrite(record));
  const canonicalSource = canonicalJson(clean);
  const id =
    typeof clean.id === 'string' && clean.id.trim() && !clean.id.startsWith('_')
      ? clean.id
      : generateFallbackId(collection, canonicalSource);

  if (!record.id) warnings.push(`record without id was assigned "${id}"`);

  const doc = {
    ...clean,
    _id: id,
    id,
    entity: collection,
    created_date:
      typeof clean.created_date === 'string' && clean.created_date
        ? clean.created_date
        : createdAtFallback,
  };
  delete doc._rev;

  if (collection === 'users') {
    const existingHash = typeof record.password_hash === 'string' ? record.password_hash : null;
    legacyPassword = typeof record.password === 'string' ? record.password : null;

    if (existingHash) {
      doc.password_hash = existingHash;
    } else if (legacyPassword) {
      doc.password_hash = await passwords.hash(legacyPassword);
      if (legacyPassword.length < passwords.MIN_PASSWORD_LENGTH) {
        warnings.push(
          `user "${doc.username || id}" had a weak password (${legacyPassword.length} chars) that was hashed; rotate it after migration`
        );
      }
    }
    delete doc.password;
  }

  return { doc, legacyPassword };
}

async function fetchDocument(database, id) {
  try {
    return await couch.rawRequest('admin', {
      db: database,
      path: encodeURIComponent(id),
    });
  } catch (err) {
    if (err instanceof NotFoundError) return null;
    throw err;
  }
}

async function putDocument(database, doc, existing) {
  const body = existing ? { ...doc, _rev: existing._rev } : doc;
  return couch.rawRequest('admin', {
    method: 'PUT',
    db: database,
    path: encodeURIComponent(doc._id),
    body,
  });
}

function stripMeta(doc) {
  const { _rev, ...rest } = doc;
  return rest;
}

/**
 * Compare a stored document with its mapped source.
 * bcrypt hashes are salted, so a legacy password is compared by verifying it
 * against the stored hash rather than by comparing hash strings. This keeps
 * re-running the migration idempotent.
 */
async function isEquivalent(existing, doc, legacyPassword) {
  if (canonicalJson(stripMeta(existing)) === canonicalJson(stripMeta(doc))) return true;
  if (doc.entity !== 'users' || !legacyPassword) return false;

  const { password_hash: _existingHash, ...existingRest } = stripMeta(existing);
  const { password_hash: _docHash, ...docRest } = stripMeta(doc);
  if (canonicalJson(existingRest) !== canonicalJson(docRest)) return false;

  const result = await passwords.verify(legacyPassword, existing);
  return result.ok;
}

async function fetchCollectionDocuments(database, entity) {
  const response = await couch.rawRequest('admin', {
    db: database,
    path: '_all_docs',
    query: { include_docs: 'true' },
  });
  return (response?.rows || [])
    .map((row) => row.doc)
    .filter((doc) => doc && !doc._id.startsWith('_design/') && doc.entity === entity);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const database = couch.databaseName();
  const startedAt = new Date().toISOString();
  const stamp = timestamp();
  const beforeChecksums = fileChecksums(options.dataDir);

  const report = {
    tool: 'philmanpower-migrate-to-couchdb',
    version: 1,
    started_at: startedAt,
    mode: options.apply ? 'apply' : 'dry-run',
    update_existing: options.updateExisting,
    database,
    source_directory: options.dataDir,
    backup: null,
    collections: {},
    totals: {
      detected: 0,
      migrated: 0,
      skipped: 0,
      already_migrated: 0,
      duplicates: 0,
      invalid: 0,
      conflicts: 0,
      failed: 0,
      verified: 0,
      verification_failures: 0,
    },
    invalid_records: [],
    failed_records: [],
    conflicts: [],
    source_unchanged: null,
  };

  console.log(`Migrating JSON data -> CouchDB database "${database}"`);
  console.log(`Mode: ${report.mode}${options.updateExisting ? ' (overwrite existing)' : ''}`);

  let backup = null;
  if (options.apply) {
    backup = backupSources(options.dataDir, options.backupDir, stamp);
    report.backup = { path: backup.path, files: Object.keys(backup.files).length };
    console.log(`Backup of source files: ${backup.path}`);
  } else {
    console.log('Dry run: no backup written, no documents written.');
  }

  const pendingVerification = [];

  for (const collection of DB_NAMES) {
    const filePath = path.join(options.dataDir, `${collection}.json`);
    const summary = {
      file: `${collection}.json`,
      present: fs.existsSync(filePath),
      detected: 0,
      migrated: 0,
      skipped: 0,
      already_migrated: 0,
      duplicates: 0,
      invalid: 0,
      conflicts: 0,
      failed: 0,
      verified: 0,
      verification_failures: 0,
      warnings: [],
    };

    if (!summary.present) {
      report.collections[collection] = summary;
      continue;
    }

    let records;
    try {
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
      records = JSON.parse(raw);
    } catch (err) {
      summary.invalid += 1;
      summary.warnings.push(`file could not be parsed: ${err.message}`);
      report.collections[collection] = summary;
      report.totals.invalid += 1;
      report.invalid_records.push({ collection, id: null, errors: [`unparseable file: ${err.message}`] });
      continue;
    }

    if (!Array.isArray(records)) {
      summary.invalid += 1;
      summary.warnings.push('file does not contain a JSON array');
      report.collections[collection] = summary;
      report.totals.invalid += 1;
      report.invalid_records.push({ collection, id: null, errors: ['root value is not an array'] });
      continue;
    }

    summary.detected = records.length;
    report.totals.detected += records.length;

    const seenIds = new Set();
    const seenContent = new Map();
    const createdAtFallback = startedAt;

    for (const record of records) {
      if (typeof record !== 'object' || record === null || Array.isArray(record)) {
        summary.invalid += 1;
        report.totals.invalid += 1;
        report.invalid_records.push({ collection, id: null, errors: ['record is not an object'] });
        continue;
      }

      let doc;
      let legacyPassword = null;
      try {
        const mapped = await mapRecord(collection, record, createdAtFallback, summary.warnings);
        doc = mapped.doc;
        legacyPassword = mapped.legacyPassword;
      } catch (err) {
        summary.failed += 1;
        report.totals.failed += 1;
        report.failed_records.push({ collection, id: record.id || null, error: err.message });
        continue;
      }

      if (seenIds.has(doc._id)) {
        summary.duplicates += 1;
        report.totals.duplicates += 1;
        continue;
      }
      seenIds.add(doc._id);

      const contentKey = canonicalJson(stripMeta(doc));
      if (seenContent.has(contentKey)) {
        summary.warnings.push(
          `record "${doc._id}" duplicates the content of "${seenContent.get(contentKey)}"`
        );
      } else {
        seenContent.set(contentKey, doc._id);
      }

      const problems = validateEntity(collection, doc);
      if (problems.length) {
        summary.invalid += 1;
        report.totals.invalid += 1;
        report.invalid_records.push({ collection, id: doc._id, errors: problems });
        continue;
      }

      if (!options.apply) {
        summary.skipped += 1;
        report.totals.skipped += 1;
        pendingVerification.push({ collection, doc, legacyPassword });
        continue;
      }

      try {
        const existing = await fetchDocument(database, doc._id);
        if (existing) {
          if (await isEquivalent(existing, doc, legacyPassword)) {
            summary.already_migrated += 1;
            summary.skipped += 1;
            report.totals.already_migrated += 1;
            report.totals.skipped += 1;
            pendingVerification.push({ collection, doc, legacyPassword });
            continue;
          }

          if (!options.updateExisting) {
            summary.conflicts += 1;
            summary.skipped += 1;
            report.totals.conflicts += 1;
            report.totals.skipped += 1;
            report.conflicts.push({
              collection,
              id: doc._id,
              reason: 'document exists with different content; not overwritten',
            });
            continue;
          }

          await putDocument(database, doc, existing);
          summary.migrated += 1;
          report.totals.migrated += 1;
          pendingVerification.push({ collection, doc, legacyPassword });
          continue;
        }

        await putDocument(database, doc, null);
        summary.migrated += 1;
        report.totals.migrated += 1;
        pendingVerification.push({ collection, doc, legacyPassword });
      } catch (err) {
        summary.failed += 1;
        report.totals.failed += 1;
        report.failed_records.push({ collection, id: doc._id, error: err.message });
      }
    }

    report.collections[collection] = summary;
  }

  // Verification: read every candidate back and compare with the mapped source.
  if (options.apply) {
    console.log(`\nVerifying ${pendingVerification.length} document(s) against the source files...`);
    for (const item of pendingVerification) {
      const stored = await fetchDocument(database, item.doc._id);
      const summary = report.collections[item.collection];
      if (!stored) {
        summary.verification_failures += 1;
        report.totals.verification_failures += 1;
        report.failed_records.push({
          collection: item.collection,
          id: item.doc._id,
          error: 'verification: document missing after import',
        });
        continue;
      }
      if (await isEquivalent(stored, item.doc, item.legacyPassword)) {
        summary.verified += 1;
        report.totals.verified += 1;
      } else {
        summary.verification_failures += 1;
        report.totals.verification_failures += 1;
        report.failed_records.push({
          collection: item.collection,
          id: item.doc._id,
          error: 'verification: stored document differs from source mapping',
        });
      }
    }

    // Cross-check counts per collection.
    for (const collection of DB_NAMES) {
      const summary = report.collections[collection];
      if (!summary || !summary.present) continue;
      summary.stored_count = (await fetchCollectionDocuments(database, collection)).length;
    }
  }

  const afterChecksums = fileChecksums(options.dataDir);
  report.source_unchanged = JSON.stringify(beforeChecksums) === JSON.stringify(afterChecksums);
  report.finished_at = new Date().toISOString();

  const verificationOk =
    options.apply && report.totals.verification_failures === 0 && report.totals.failed === 0;
  report.verification = {
    performed: options.apply,
    ok: options.apply ? verificationOk : null,
    verified: report.totals.verified,
    failures: report.totals.verification_failures,
    source_files_unchanged: report.source_unchanged,
  };

  fs.mkdirSync(options.reportDir, { recursive: true });
  const reportPath = path.join(options.reportDir, `migration-${stamp}.json`);
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), { mode: 0o600 });

  // Human-readable summary
  console.log('\nPer collection:');
  for (const [collection, summary] of Object.entries(report.collections)) {
    if (!summary.present) continue;
    console.log(
      `  ${collection.padEnd(20)} detected=${summary.detected} migrated=${summary.migrated} ` +
        `already=${summary.already_migrated} dup=${summary.duplicates} invalid=${summary.invalid} ` +
        `conflict=${summary.conflicts} failed=${summary.failed} verified=${summary.verified}`
    );
  }

  console.log('\nTotals:');
  console.log(`  detected:            ${report.totals.detected}`);
  console.log(`  migrated:            ${report.totals.migrated}`);
  console.log(`  already present:     ${report.totals.already_migrated}`);
  console.log(`  duplicates skipped:  ${report.totals.duplicates}`);
  console.log(`  invalid:             ${report.totals.invalid}`);
  console.log(`  conflicts:           ${report.totals.conflicts}`);
  console.log(`  failed:              ${report.totals.failed}`);
  console.log(`  verified:            ${report.totals.verified}`);
  console.log(`  verification fails:  ${report.totals.verification_failures}`);
  console.log(`  source unchanged:    ${report.source_unchanged}`);
  console.log(`\nReport: ${reportPath}`);

  if (!options.apply) {
    console.log('\nDry run complete. Re-run with --apply to import.');
    if (report.totals.invalid > 0) {
      console.log('WARNING: invalid records were detected; they will not be imported.');
      process.exitCode = 1;
    }
    return;
  }

  if (!report.source_unchanged) {
    throw new Error('Source JSON files changed during migration; aborting');
  }
  if (report.totals.invalid > 0 || report.totals.conflicts > 0 || report.totals.failed > 0 || !verificationOk) {
    console.error(
      '\nMigration finished with problems. The application must not be switched to CouchDB until these are resolved.'
    );
    process.exitCode = 1;
    return;
  }

  console.log('\nMigration verified successfully.');
}

main().catch((err) => {
  console.error(`\nMigration failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
