#!/usr/bin/env node
/**
 * CouchDB backup.
 *
 * Produces a gzipped, checksummed, timestamped snapshot of the application
 * database (and optionally CouchDB's own `_users` database) using CouchDB's
 * HTTP API. Each snapshot contains:
 *   - database info (doc count, update sequence)
 *   - the `_security` object
 *   - design documents (views, validate_doc_update)
 *   - every document with its current revision
 *
 * The archive is re-read and verified before the script reports success.
 *
 * Usage:
 *   node server/scripts/backup.js [--out-dir <path>] [--no-retention]
 *
 * Environment:
 *   COUCHDB_ADMIN_USER / COUCHDB_ADMIN_PASSWORD (or _FILE)
 *   BACKUP_RETENTION_COUNT (default 14)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const couch = require('../lib/couch');

const PROJECT_ROOT = path.join(__dirname, '..', '..');
const ARCHIVE_PREFIX = 'couchdb-backup-';

function parseArgs(argv) {
  const options = {
    outDir: process.env.BACKUP_DIR || path.join(PROJECT_ROOT, 'backups'),
    retention: process.env.BACKUP_RETENTION_COUNT !== 'false',
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out-dir') options.outDir = path.resolve(argv[++i]);
    else if (arg === '--no-retention') options.retention = false;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function printHelp() {
  console.log(`Usage: node server/scripts/backup.js [--out-dir <path>] [--no-retention]

Writes couchdb-backup-<timestamp>.json.gz plus a .sha256 checksum file.
Retention keeps the newest BACKUP_RETENTION_COUNT archives (default 14).`);
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function fetchAllDocuments(database) {
  const docs = [];
  let lastId = null;
  const pageSize = 1000;

  for (;;) {
    const query = { include_docs: 'true', limit: pageSize };
    if (lastId) {
      query.startkey = JSON.stringify(lastId);
      query.startkey_docid = lastId;
      query.skip = 1;
    }
    const response = await couch.rawRequest('admin', {
      db: database,
      path: '_all_docs',
      query,
    });
    const rows = response?.rows || [];
    for (const row of rows) {
      if (row.doc && !row.doc._id.startsWith('_design/')) docs.push(row.doc);
    }
    if (rows.length < pageSize) break;
    lastId = rows[rows.length - 1].id;
    if (!lastId) break;
  }

  return docs;
}

async function fetchDesignDocs(database) {
  const response = await couch.rawRequest('admin', {
    db: database,
    path: '_all_docs',
    query: {
      include_docs: 'true',
      startkey: JSON.stringify('_design/'),
      endkey: JSON.stringify('_design0'),
    },
  });
  return (response?.rows || []).map((row) => row.doc).filter(Boolean);
}

async function snapshotDatabase(database) {
  const info = await couch.rawRequest('admin', { db: database });
  const security = await couch.rawRequest('admin', { db: database, path: '_security' });
  const designDocs = await fetchDesignDocs(database);
  const docs = await fetchAllDocuments(database);

  // doc_count includes design documents, so compare the combined total.
  const readTotal = docs.length + designDocs.length;
  if (readTotal !== info.doc_count) {
    console.warn(
      `  warning: ${database} reported ${info.doc_count} docs but ${readTotal} were read ` +
        `(${docs.length} documents + ${designDocs.length} design documents)`
    );
  }

  return {
    info: {
      db_name: info.db_name,
      doc_count: info.doc_count,
      update_seq: info.update_seq,
      compact_running: info.compact_running,
    },
    security,
    design_docs: designDocs,
    docs,
  };
}

function verifyArchive(buffer, parsed) {
  const problems = [];

  for (const [database, snapshot] of Object.entries(parsed.databases || {})) {
    if (!Array.isArray(snapshot.docs)) {
      problems.push(`${database}: missing document array`);
      continue;
    }
    const recordedTotal = snapshot.docs.length + (snapshot.design_docs?.length || 0);
    if (recordedTotal !== snapshot.info?.doc_count) {
      problems.push(
        `${database}: document count mismatch (${recordedTotal} read vs ${snapshot.info?.doc_count} reported)`
      );
    }
    for (const doc of snapshot.docs) {
      if (!doc._id || !doc._rev) {
        problems.push(`${database}: document without _id/_rev`);
        break;
      }
    }
    if (!snapshot.security) problems.push(`${database}: missing _security object`);
  }

  if (!parsed.created_at) problems.push('missing created_at');
  if (problems.length) throw new Error(`Backup integrity check failed: ${problems.join('; ')}`);

  // Confirm the gzip payload round-trips and matches the recorded payload hash.
  // The recorded hash covers the archive without the hash field itself.
  const withoutHash = { ...parsed };
  delete withoutHash.__payload_sha256;
  if (sha256(Buffer.from(JSON.stringify(withoutHash))) !== parsed.__payload_sha256) {
    throw new Error('Backup integrity check failed: payload checksum mismatch');
  }
  if (zlib.gunzipSync(buffer).length === 0) {
    throw new Error('Backup integrity check failed: empty payload');
  }

  return true;
}

function applyRetention(directory, keep) {
  const archives = fs
    .readdirSync(directory)
    .filter((name) => name.startsWith(ARCHIVE_PREFIX) && name.endsWith('.json.gz'))
    .map((name) => ({ name, mtime: fs.statSync(path.join(directory, name)).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);

  const expired = archives.slice(keep);
  for (const item of expired) {
    fs.rmSync(path.join(directory, item.name), { force: true });
    fs.rmSync(path.join(directory, `${item.name}.sha256`), { force: true });
    console.log(`  retention: removed ${item.name}`);
  }
  return { kept: archives.length - expired.length, removed: expired.length };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }

  const database = couch.databaseName();
  const databases = [database, '_users'];
  const stamp = timestamp();

  console.log(`Backing up CouchDB: ${databases.join(', ')}`);

  const root = await couch.rawRequest('admin', {});
  const archive = {
    format: 'philmanpower-couchdb-backup/v1',
    created_at: new Date().toISOString(),
    couchdb_version: root?.version || 'unknown',
    primary_database: database,
    databases: {},
  };

  for (const name of databases) {
    console.log(`  snapshotting "${name}"...`);
    archive.databases[name] = await snapshotDatabase(name);
    console.log(
      `    ${archive.databases[name].docs.length} document(s), ` +
        `${archive.databases[name].design_docs.length} design document(s)`
    );
  }

  const payload = Buffer.from(JSON.stringify(archive));
  archive.__payload_sha256 = sha256(payload);
  const finalPayload = Buffer.from(JSON.stringify(archive));
  const gzipped = zlib.gzipSync(finalPayload, { level: 9 });

  fs.mkdirSync(options.outDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(options.outDir, 0o700);
  } catch {
    // best effort (e.g. on filesystems without POSIX permissions)
  }

  const baseName = `${ARCHIVE_PREFIX}${stamp}.json.gz`;
  const archivePath = path.join(options.outDir, baseName);
  const checksumPath = `${archivePath}.sha256`;
  const checksum = sha256(gzipped);

  fs.writeFileSync(archivePath, gzipped, { mode: 0o600 });
  fs.writeFileSync(checksumPath, `${checksum}  ${baseName}\n`, { mode: 0o600 });

  // Verify by reading the file back from disk.
  const readBack = fs.readFileSync(archivePath);
  if (sha256(readBack) !== checksum) {
    throw new Error('Backup verification failed: checksum mismatch after write');
  }
  const parsed = JSON.parse(zlib.gunzipSync(readBack).toString('utf8'));
  verifyArchive(readBack, parsed);

  console.log(`\nBackup written: ${archivePath}`);
  console.log(`Checksum:       ${checksumPath}`);
  console.log(`Size:           ${(gzipped.length / 1024).toFixed(1)} KiB`);
  console.log('Integrity:      verified (gzip, checksum, document counts)');

  if (options.retention) {
    const retentionCount = Number.parseInt(process.env.BACKUP_RETENTION_COUNT || '14', 10);
    if (Number.isFinite(retentionCount) && retentionCount > 0) {
      const result = applyRetention(options.outDir, retentionCount);
      console.log(`Retention:      kept ${result.kept}, removed ${result.removed}`);
    }
  }
}

main().catch((err) => {
  console.error(`\nBackup failed: ${err.message}`);
  if (process.env.DEBUG) console.error(err);
  process.exitCode = 1;
});
