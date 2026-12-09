#!/usr/bin/env node
/**
 * DEPRECATED – JSON seeding is retired.
 *
 * Application data now lives in CouchDB. Seeding the old JSON files would
 * create data that the running application never reads, so this script no
 * longer writes anything (and no longer contains default credentials).
 *
 * Use instead:
 *   node server/scripts/init-db.js --seed-admin   first administrator account
 *                                                 (ADMIN_USERNAME / ADMIN_PASSWORD)
 *   node server/scripts/migrate.js                inspect/import legacy JSON data
 *   node server/scripts/migrate.js --apply        perform the import
 *
 * Existing sample images referenced by seeded records are served from the
 * uploads volume and are preserved with the rest of the data.
 */
console.error(`This project no longer seeds JSON files.

Application data is stored in CouchDB. Use one of:

  node server/scripts/init-db.js --seed-admin   # create the first admin account
  node server/scripts/migrate.js               # dry-run import of server/data/*.json
  node server/scripts/migrate.js --apply       # import legacy JSON data
  docker compose --env-file .env --profile ops run --rm migrate --apply

See INFRASTRUCTURE.md for the full deployment procedure.`);

process.exit(1);
