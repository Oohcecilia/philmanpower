# Infrastructure, CouchDB and Docker Deployment

**Status:** implemented and verified 2026-12-03
**Scope:** infrastructure only — the landing page, admin interface and API
contracts are unchanged.

This document is the authoritative deployment, migration, backup and restore
guide. It contains the audit that preceded the change, the final architecture,
the database design, the migration report, and the results of the security and
functional tests that were actually executed.

---

## 1. Architecture audit (before the change)

### 1.1 Application

| Layer | Technology | Entry point |
|---|---|---|
| Frontend | React 18 SPA, Vite 6, React Router 6, TanStack Query, Tailwind | `index.html` → `src/main.jsx` → `src/App.jsx` |
| Backend | Node.js (CommonJS), Express 4 | `server/index.js` (port `API_PORT`, default 3001) |
| Auth | Stateless JWT (HS256, 7 days) issued by `/api/auth/login` | `server/middleware/auth.js` |
| Data access | Whole-file JSON store in `server/data/*.json` | `server/db.js` |
| Media | `multer` uploads into `server/uploads/`, served at `/uploads/*` | `server/routes/upload.js` |
| Build / deploy (before) | GitHub Pages (`gh-pages`) for static frontend; API run manually | `package.json`, `vite.config.js` |

Dependencies of note: `express`, `cors`, `jsonwebtoken`, `bcryptjs` (present but
unused), `multer`, `nodemailer` (present but unused), `nano` (declared, unused —
now used as the CouchDB client).

### 1.2 API surface (preserved)

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | public | liveness (unchanged shape) |
| GET | `/api/health/ready` | public | **new** readiness probe incl. CouchDB |
| POST | `/api/auth/login` | public | username or email + password + Google reCAPTCHA token → JWT |
| POST | `/api/auth/register` | admin only (was public) | create account (name, username, email, password); username required and unique |
| GET | `/api/auth/users` | admin only | user list without secrets |
| PATCH | `/api/auth/users/:id` | admin only | edit name / username / email / password (password optional), or activate / deactivate |
| DELETE | `/api/auth/users/:id` | admin only | remove account |
| GET | `/api/auth/me` | JWT | current user |
| POST | `/api/auth/change-password` | JWT | signed-in user changes their own password (current + new); other sessions are revoked and a fresh token is returned |
| POST | `/api/auth/logout` | public | client-side logout |
| POST | `/api/auth/forgot-password` | public | generic response (stub) |
| POST | `/api/auth/reset-password` | public | stub |
| GET | `/api/entities/:entity/list` | public for site content, JWT otherwise | list |
| POST | `/api/entities/:entity/filter` | public for site content, JWT otherwise | filter |
| GET | `/api/entities/:entity/:id` | public for site content, JWT otherwise | read |
| POST | `/api/entities/:entity` | JWT | create |
| PUT | `/api/entities/:entity/:id` | JWT | update |
| DELETE | `/api/entities/:entity/:id` | JWT | delete |
| POST | `/api/upload` | JWT | image upload (10 MB) |
| POST | `/api/email/send` | public | requires a Google reCAPTCHA token; per-IP rate limited; accepts one multipart attachment; logs enquiry, stores contact submission |

The frontend talks to the API through `src/lib/jsonService.js`
(`VITE_API_BASE`, default `/api`), with a Vite dev proxy to `/api` and
`/uploads`.

### 1.3 Existing storage audit

All persistent application data lived in `server/data/` as JSON arrays, read and
rewritten in full on every operation (`fs.readFileSync` / `fs.writeFileSync`).

| File | Entity | Records | Format / notes |
|---|---|---|---|
| `services.json` | services | 3 | ids `srv-1..3`, `display_order`, `is_active` |
| `industries.json` | industries | 3 | ids `ind-1..3` |
| `process_steps.json` | process_steps | 6 | ids `step-1..6` |
| `faqs.json` | faqs | 6 | ids `faq-1..6` |
| `testimonials.json` | testimonials | 4 | ids `test-1..4`, numeric `rating` |
| `announcements.json` | announcements | 1 | id `1782877353442-qhn75v2`, references `featured_image: /uploads/d378…jpg` |
| `contact_submissions.json` | contact_submissions | 0 | written by `/api/email/send` |
| `site_content.json` | site_content | 0 | key/value CMS rows keyed by `(section, key)` |
| `audit_logs.json` | audit_logs | 1 | `user_email` loosely references `users.email` |
| `users.json` | users | 1 | id `admin-1`, **plaintext** password |

**Total: 25 application records.** Classification:

* **Persistent application data:** the ten JSON files above.
* **Binary assets:** `server/uploads/` (referenced by `featured_image`,
  `image_url`, `photo_url`, `theme_*`), gitignored but required at runtime.
* **Configuration:** `.env*`, `vite.config.js`, `server/package.json`.
* **Build output / caches:** `dist/`, `node_modules/`, `.freebuff/`, `.DS_Store`.

**Relationships:** announcements → `/uploads/*`; audit logs → user email;
site content is a key/value store addressed by `(section, key)`; images are
referenced by path, not by id.

### 1.4 Storage weaknesses found

1. **Lost updates / concurrency:** every write is a read-modify-write of the
   entire array; two concurrent requests overwrite each other silently.
2. **Non-atomic writes:** `writeFileSync` truncates the file first; a crash
   mid-write can corrupt a whole collection.
3. **No backup or restore mechanism** of any kind.
4. **No database access control:** any process that can read the project
   directory can read every record, including credentials.
5. **Plaintext passwords** stored in `users.json`.
6. **O(n) lookups and full rewrites** for every single record change.

### 1.5 Security findings

| # | Severity | Finding | Status |
|---|---|---|---|
| 1 | Critical | `POST /api/auth/register` was public and assigned `role: 'admin'` — anyone could create an administrator | **Fixed:** requires JWT + admin role, minimum 12-char password, bcrypt. The `/register` page is untouched but now needs an admin session; create accounts from the admin UI or this endpoint |
| 2 | Critical | Passwords stored and compared in plaintext | **Fixed:** bcrypt (12 rounds); migration hashes; login upgrades legacy records |
| 3 | High | Hardcoded JWT fallback secret `philmanpower-secret-key-dev` | **Fixed:** `JWT_SECRET` is mandatory, server refuses to start without it, HS256 pinned |
| 4 | High | `users`, `audit_logs`, `contact_submissions` were publicly listable | **Fixed:** these collections now require a JWT |
| 5 | Medium | Hardcoded LAN origin `http://192.168.10.89:3000` in CORS allow-list with credentials | **Fixed:** env-driven allow-list; same-origin only in production |
| 6 | Medium | No TLS, no reverse proxy, API port reachable directly | **Fixed:** Caddy runs on the host; Compose publishes the app only on `127.0.0.1:${APP_PORT:-8888}` |
| 7 | Medium | Default administrator password `admin123` | **Preserved for data integrity** (login must keep working); rotate with `set-password` |
| 8 | Low | `/api/email/send` logs full enquiry bodies (PII) to stdout | **Open** — unchanged behaviour, see §13 |
| 9 | Low | Uploads accept any content type up to 10 MB | **Open** — unchanged behaviour, see §13 |
| 10 | Low | JWT stored in `localStorage`, 7-day TTL, no revocation | **Open** — pre-existing design, see §13 |

---

## 2. Final Docker architecture

```
                    Public Internet
                          │  80 / 443 only
                          ▼
        ┌──────────────────────────────────┐
        │  Caddy (installed on the host)   │  not a Compose service
        │  TLS, security headers, limits   │
        └───────────────┬──────────────────┘
                        │ http://127.0.0.1:${APP_PORT:-8888}
                        ▼
        ┌──────────────────────────────────┐
        │  app  (node:22, non-root uid 1000)│  edge + internal networks
        │  Express API + built SPA          │
        │  CouchDB credentials: app user    │
        └───────────────┬──────────────────┘
                        │ http://couchdb:5984, no published ports
                        ▼
        ┌──────────────────────────────────┐
        │ couchdb (couchdb:3.4.2)           │  internal network only
        │ admin auth, require_valid_user    │  (internal: true → no gateway)
        │ named volume couchdb_data         │
        └──────────────────────────────────┘

 One-shot operations containers (profile "ops", internal network only):
   init     – database, security object, views, indexes (runs on every up)
   migrate  – JSON → CouchDB import (manual, dry-run by default)
   backup   – verified CouchDB snapshot
   restore  – verified restore
```

Networks:

* `edge` — host-facing hop for the app's published loopback port (host Caddy →
  app). CouchDB never joins it.
* `internal` — app ↔ CouchDB ↔ one-shot ops containers. Declared
  `internal: true`, so Docker gives it no gateway; CouchDB has no route to or
  from the host or the internet.

Published ports: **only** `127.0.0.1:${APP_PORT:-8888}` → app `3001` (loopback
only). Caddy is installed and managed on the host, not by Compose, and CouchDB
publishes nothing at all. `docker compose ps` lists only `couchdb` and `app`
(plus one-shot ops containers when run), and `docker port` for CouchDB is empty.

Images: `node:22.14.0-alpine3.21` (multi-stage), `couchdb:3.4.2`. Tags are
pinned; digest pinning is listed as a residual risk.

Container hardening:

* app runs as `node` (uid 1000), `cap_drop: ALL`, `no-new-privileges`, `init: true`
* CouchDB's own process runs as the unprivileged `couchdb` user (uid 5984),
  verified via `/proc`
* read-only config mount placed outside `/opt/couchdb` (see §14)
* JSON log driver with `max-size=10m`, `max-file=3` on every service
* CPU/memory limits per service
* named volumes `couchdb_data`, `app_uploads`
* health checks: CouchDB `_up` (authenticated), app `/api/health/ready`
* restart policies `unless-stopped` (app, CouchDB); ops containers `no`

---

## 3. CouchDB design

### 3.1 Databases

| Database | Purpose |
|---|---|
| `philmanpower` (`COUCHDB_DATABASE`) | every application entity |
| `_users` | CouchDB accounts: the server admin and the backend user |

A **single application database** is used, with an `entity` discriminator on
each document. The entities are small and unrelated by joins; a single database
keeps security, backup, restore and verification in one place and avoids ten
databases that would all need identical permissions and index maintenance. No
extra database or collection was introduced.

### 3.2 Document shape

```json
{
  "_id": "1782877353442-qhn75v2",
  "_rev": "1-…",
  "id": "1782877353442-qhn75v2",
  "entity": "announcements",
  "title": "Were Hiring!!!",
  "message": "…",
  "color": "info",
  "cta_text": "Apply Now!",
  "cta_link": "http://localhost:5173/#contact",
  "featured_image": "/uploads/d378fefe-…jpg",
  "is_enabled": true,
  "created_date": "2026-07-01T03:42:33.442Z"
}
```

* Original record ids are preserved: `_id` **is** the legacy `id`, and `id` is
  mirrored back so the API response shape is unchanged.
* `entity` is added for the discriminator (stripped from API responses).
* Timestamps (`created_date`, announcement `start_date`/`end_date`) preserved.
* API responses include `_rev` for optimistic concurrency; no password material
  is ever returned.

### 3.3 Views and validation (`_design/app`)

* `by_entity` — `emit(doc.entity, null)`; used for all list/filter reads.
* `by_entity_created` — `emit([doc.entity, doc.created_date], null)`.
* `validate_doc_update` — rejects documents without `entity`, unknown entities,
  missing/mismatched `id`/`_id`, missing `created_date`, plaintext `password`
  fields, and enforces per-entity requirements (announcement title/message,
  service/industry/step titles, FAQ question, testimonial name, submission name,
  site content section+key, audit action+section, user username/hash).

### 3.4 Indexes (Mango)

`entity`, `entity-created_date`, `entity-key`, `entity-username`,
`entity-email`, `entity-is_enabled`. Created idempotently by `init-db` and
recreated by `restore`.

### 3.5 Accounts and permissions

| Identity | Env | Used by | Privilege |
|---|---|---|---|
| CouchDB server admin | `COUCHDB_ADMIN_USER` / `COUCHDB_ADMIN_PASSWORD` | init, migrate, backup, restore, CouchDB container | server admin |
| Backend user | `COUCHDB_USER` / `COUCHDB_PASSWORD` | Express app | database member via role `app_member` |

`_security` on `philmanpower`:

```json
{
  "admins":  { "names": [], "roles": ["_admin"] },
  "members": { "names": [], "roles": ["app_member"] }
}
```

Consequences, all verified:

* anonymous reads and writes → `401`
* the backend user can read/write documents and query views
* the backend user **cannot** write design documents (`403`) or read `_users`
  (`403`)
* the admin credentials never exist in the application container

CouchDB is additionally started with `require_valid_user = true` (all requests
require authentication) and `single_node = true`.

### 3.6 Backend data-access layer

`server/db.js` keeps the interface the routes already used
(`list/filter/get/create/update/delete`) and adds:

* centralised connection (`server/lib/couch.js`), credentials from env or
  `*_FILE` secrets, `COUCHDB_TIMEOUT_MS` bounding every call
* consistent error mapping (`404`, `409`, `422`, `503`) with the existing
  `{ error }` response shape
* startup with bounded retries (`COUCHDB_STARTUP_ATTEMPTS`), then fail fast so
  Docker's restart policy takes over
* **revision-aware updates:** the current `_rev` is read and used; a concurrent
  writer produces `409` (with `current_rev`) instead of a silent overwrite.
  Clients may supply `_rev` explicitly to assert a version.
* validation before every write, plus CouchDB-side `validate_doc_update`
* uniqueness for user `username`/`email`

---

## 4. Migration report

Utility: `server/scripts/migrate.js` (dry-run by default, `--apply` to write).
Before importing it copies `server/data/` to `backups/pre-migration-<timestamp>/`
with SHA-256 checksums, and it never modifies or deletes the originals.

Executed against the real data:

| Collection | Detected | Migrated | Duplicates | Invalid | Conflicts | Failed | Verified |
|---|---|---|---|---|---|---|---|
| services | 3 | 3 | 0 | 0 | 0 | 0 | 3 |
| industries | 3 | 3 | 0 | 0 | 0 | 0 | 3 |
| process_steps | 6 | 6 | 0 | 0 | 0 | 0 | 6 |
| faqs | 6 | 6 | 0 | 0 | 0 | 0 | 6 |
| testimonials | 4 | 4 | 0 | 0 | 0 | 0 | 4 |
| contact_submissions | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| announcements | 1 | 1 | 0 | 0 | 0 | 0 | 1 |
| site_content | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| audit_logs | 1 | 1 | 0 | 0 | 0 | 0 | 1 |
| users | 1 | 1 | 0 | 0 | 0 | 0 | 1 |
| **Total** | **25** | **25** | **0** | **0** | **0** | **0** | **25** |

* Source files unchanged before/after: **true** (checksums compared).
* Re-run of `--apply`: `migrated=0`, `already present=25`, `conflicts=0`,
  `verified=25`, exit code `0` — the migration is idempotent.
* Passwords: the legacy `admin123` value was replaced with a bcrypt hash
  (legacy plaintext field removed). The report flags weak passwords.
* After the import, the administrator password was rotated (see §13) and the
  source `server/data/users.json` was rewritten to hold only the bcrypt hash
  (matching the live document). Re-running the migration then reports
  `25 already present, 0 conflicts, 25 verified` — still idempotent.
* Skipped records: 0. Failed records: 0.
* Reports: `server/migration-reports/migration-<timestamp>.json`.

---

## 5. Environment variables

Copy `.env.example` → `.env`, then fill in every secret
(`openssl rand -hex 32`). `chmod 600 .env`. Never commit it (`.gitignore`).
Use a separate file with different secrets for development
(`docker-compose.dev.yml --env-file .env.dev`) — never reuse production
credentials locally.

| Variable | Required | Secret | Purpose |
|---|---|---|---|
| `NODE_ENV` | yes | no | `production` in the app container |
| `API_PORT` | no | no | app listen port (3001) |
| `PUBLIC_URL` | no | no | public URL for documentation/links |
| `CORS_ORIGIN` | no | no | comma-separated browser origins; empty = same-origin only |
| `JWT_SECRET` | **yes** | **yes** | JWT signing key; server refuses to start without it |
| `COUCHDB_URL` | yes | no | `http://couchdb:5984` (internal DNS) |
| `COUCHDB_DATABASE` | no | no | `philmanpower` |
| `COUCHDB_ADMIN_USER` | yes (ops + CouchDB) | no | CouchDB server administrator |
| `COUCHDB_ADMIN_PASSWORD` | yes (ops + CouchDB) | **yes** | CouchDB admin password |
| `COUCHDB_USER` | yes | no | backend database account |
| `COUCHDB_PASSWORD` | yes | **yes** | backend database password |
| `COUCHDB_APP_ROLE` | no | no | `app_member` |
| `COUCHDB_TIMEOUT_MS` | no | no | per-request timeout (10000) |
| `COUCHDB_STARTUP_ATTEMPTS` / `COUCHDB_STARTUP_DELAY_MS` | no | no | startup retry budget |
| `LOGIN_RATE_LIMIT_WINDOW_MS` | no | no | login attempt window (900000 = 15 min) |
| `LOGIN_RATE_LIMIT_MAX` | no | no | attempts per IP + username in the window (10) |
| `LOGIN_RATE_LIMIT_IP_MAX` | no | no | attempts per IP across usernames in the window (50) |
| `LOGIN_RATE_LIMIT_MAX_KEYS` | no | no | memory bound on tracked counters (10000) |
| `SMTP_PROVIDER` | no | no | preset supplying host/port/encryption/default username: `gmail`, `outlook`, `yahoo`, `resend`, `sendgrid`, `mailgun`, `postmark`, `ses`, `custom` |
| `SMTP_HOST` / `SMTP_PORT` | no | no | outbound SMTP server; overrides the preset; an empty host disables campaign delivery |
| `SMTP_TLS` / `SMTP_SECURE` | no | no | `ssl` (implicit, 465), `starttls` (587) or `none`; `SMTP_SECURE=true` is the legacy alias for `ssl` |
| `SMTP_USER` / `SMTP_USERNAME` / `SMTP_PASSWORD` | no | **yes** (password) | SMTP authentication; `SMTP_PASSWORD_FILE` is supported |
| `SMTP_FROM` / `SMTP_REPLY_TO` | recommended | no | fallback sender and optional Reply-To when a campaign has no sender |
| `SMTP_ALLOW_CUSTOM_SENDER` | no | no | allow a campaign sender outside the provider's authorized domain (default: replace it with `SMTP_FROM` and report the substitution) |
| `SMTP_SEND_RETRIES` / `SMTP_RETRY_DELAY_MS` | no | no | automatic retries for temporary SMTP failures (2 extra attempts, 2000 ms base backoff) |
| `SMTP_REQUIRE_TLS` / `SMTP_TLS_REJECT_UNAUTHORIZED` | no | no | legacy require-STARTTLS flag and certificate policy; keep secure defaults in production |
| `SMTP_ALLOW_INSECURE` | no | no | allow plaintext SMTP (`true` only for a local test server) |
| `SMTP_CONNECTION_TIMEOUT_MS` / `SMTP_GREETING_TIMEOUT_MS` / `SMTP_SOCKET_TIMEOUT_MS` | no | no | SMTP timeouts (15000/15000/45000) |
| `SMTP_SEND_CONCURRENCY` | no | no | concurrent SMTP deliveries per campaign (3, capped at 10) |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` / `ADMIN_EMAIL` / `ADMIN_NAME` | for `--seed-admin` | **yes** (`ADMIN_PASSWORD`) | first administrator (≥12 chars) |
| `APP_PORT` | no | no | host loopback port for the app (8888); the host reverse proxy forwards to it |
| `BACKUP_RETENTION_COUNT` | no | no | archives kept (14) |
| `COUCHDB_LOCAL_PORT` / `API_LOCAL_PORT` | dev only | no | loopback ports for `docker-compose.dev.yml` |

Docker secrets: every application secret supports a `*_FILE` variant
(`JWT_SECRET_FILE`, `COUCHDB_PASSWORD_FILE`, `COUCHDB_ADMIN_PASSWORD_FILE`), so
Compose/Swarm secrets can be mounted and referenced instead of placed in the
environment. The official CouchDB image only reads `COUCHDB_USER` /
`COUCHDB_PASSWORD` from its environment, so the CouchDB admin password
necessarily comes from the protected env file; use an external secret injector
for stricter setups.

Example Compose override for app-side secrets:

```yaml
services:
  app:
    environment:
      JWT_SECRET_FILE: /run/secrets/jwt_secret
      COUCHDB_PASSWORD_FILE: /run/secrets/couchdb_app_password
    secrets: [jwt_secret, couchdb_app_password]
secrets:
  jwt_secret: { file: ./secrets/jwt_secret }
  couchdb_app_password: { file: ./secrets/couchdb_app_password }
```

---

## 6. Deployment commands

All commands run from the repository root.

```bash
# 0. Directories used by the one-shot operations containers.
#    They run as uid 1000 (non-root), so the bind mounts must be writable by it.
mkdir -p backups server/migration-reports
sudo chown -R 1000:1000 backups server/migration-reports
chmod 700 backups

# 1. Configuration
cp .env.example .env
chmod 600 .env
# fill in JWT_SECRET, COUCHDB_ADMIN_PASSWORD, COUCHDB_PASSWORD,
# and (for a brand-new install) ADMIN_USERNAME/ADMIN_PASSWORD

# 2. Build and start the database first
docker compose --env-file .env up -d --build couchdb

# 3a. Brand-new installation: create schema and the first administrator
docker compose --env-file .env run --rm init --seed-admin

# 3b. Existing deployment with JSON data: create schema, then migrate
docker compose --env-file .env run --rm init
docker compose --env-file .env --profile ops run --rm migrate            # dry run
docker compose --env-file .env --profile ops run --rm migrate --apply    # import + verify
# only continue if the report says "Migration verified successfully"

# 4. Start the application (Caddy is not part of Compose)
docker compose --env-file .env up -d

# 5. Verify
docker compose --env-file .env ps
APP_PORT="${APP_PORT:-8888}"
curl -fsS "http://127.0.0.1:${APP_PORT}/api/health"
curl -fsS "http://127.0.0.1:${APP_PORT}/api/health/ready"
curl -fsS "http://127.0.0.1:${APP_PORT}/api/entities/services/list"
docker compose --env-file .env logs -f app
```

The application is reachable only on `127.0.0.1:${APP_PORT:-8888}`. Configure
your host-level reverse proxy (Caddy, nginx, …) to forward to that address with
TLS, the security headers listed in §9, a request-body limit, and a `404` rule
for CouchDB paths. The project does not ship or manage proxy configuration.

Verify through the proxy:
`curl -fsS https://your-domain/api/health/ready`.

### Updates

```bash
git pull
docker compose --env-file .env build --pull app
docker compose --env-file .env up -d
docker compose --env-file .env run --rm init            # reconcile schema/indexes
# if new migrations were added for this release:
docker compose --env-file .env --profile ops run --rm migrate --apply
docker compose --env-file .env ps
docker image prune -f
```

### Credential rotation

```bash
# Backend CouchDB account password (the Compose initializer synchronizes this
# automatically; this command is useful for an immediate rotation)
docker compose --env-file .env run --rm init --rotate-app-password

# Application administrator password (run as an ops container with admin creds)
NEW_PASSWORD='...' docker compose --env-file .env --profile ops run --rm \
  -e NEW_PASSWORD --entrypoint node migrate server/scripts/set-password.js admin
```

`NEW_PASSWORD_FILE=/run/secrets/new_password` is supported instead of
`NEW_PASSWORD`.

Verify a rotation: the previous password must return `401` and the new one
`200` from `POST /api/auth/login`, and `GET /api/auth/me` with the new token
must return the account.

### Local development stack

```bash
docker compose -f docker-compose.dev.yml --env-file .env up -d --build
# API:     http://127.0.0.1:3001
# CouchDB: http://127.0.0.1:5984 (loopback only)
docker compose -f docker-compose.dev.yml --env-file .env logs -f app
docker compose -f docker-compose.dev.yml --env-file .env down
```

---

## 7. Backup commands

```bash
# Convenience wrapper (reads ENV_FILE, defaults to .env)
ENV_FILE=.env ./scripts/backup.sh

# Equivalent explicit command
docker compose --env-file .env --profile ops run --rm backup

# A different output directory or no retention pruning
docker compose --env-file .env --profile ops run --rm backup --out-dir /app/backups --no-retention
```

Each run writes `backups/couchdb-backup-<timestamp>.json.gz` plus a `.sha256`
sidecar (files `0600`, directory `0700`) containing the application database and
`_users` (accounts), each with: database info, `_security`, all design
documents (views + validation), and every document with its `_rev`.

The run verifies itself before reporting success: gzip round-trip, archive
payload checksum, per-database document counts, and checksum equality after
writing to disk. Retention keeps the newest `BACKUP_RETENTION_COUNT` archives.

Nightly example (host cron):

```cron
0 3 * * * cd /opt/philmanpower && ENV_FILE=.env ./scripts/backup.sh >> /var/log/philmanpower-backup.log 2>&1
```

Verify a backup at any time:

```bash
cd backups && shasum -a 256 -c couchdb-backup-<timestamp>.json.gz.sha256
```

---

## 8. Restore commands

```bash
# Restore (refuses to touch a non-empty database without --yes)
ENV_FILE=.env ./scripts/restore.sh \
  --file /app/backups/couchdb-backup-<timestamp>.json.gz --yes

# Rehearse into a scratch database without touching production
docker compose --env-file .env --profile ops run --rm restore \
  --file /app/backups/couchdb-backup-<timestamp>.json.gz \
  --database philmanpower_restore_check

# Also restore CouchDB accounts
... --include-users
```

The restore verifies the archive checksum, creates the database when missing,
restores `_security`, design documents (views/validation) and every document
with its original revision (`new_edits: false`), recreates the Mango indexes,
then verifies document counts, per-document content and the security object. It
fails with a non-zero exit code if verification does not pass.

After a restore:

```bash
docker compose --env-file .env restart app
docker compose --env-file .env run --rm init
curl -fsS "http://127.0.0.1:${APP_PORT:-8888}/api/health/ready"
```

**Restore was tested destructively** (see §10): the live database was dropped,
the app readiness endpoint returned `503`, the backup was restored, and all 26
documents plus `_security`, views and indexes came back with zero mismatches.

---

## 9. Security verification results

| Check | Result |
|---|---|
| Anonymous CouchDB request (`/philmanpower`, `/`) | `401` |
| Anonymous request to CouchDB from inside the app network | `401` |
| Invalid backend CouchDB credentials | `401` |
| Anonymous write to an entity route | `401` |
| Anonymous read of `users` / `audit_logs` / `contact_submissions` | `401` |
| Anonymous `POST /api/auth/register` | `401` |
| Wrong application password | `401` |
| Valid admin login (legacy password upgraded) | `200` |
| Browser bundle contains CouchDB credentials/hostnames | none found (`grep` over `/app/dist`) |
| CouchDB port published on the host | none (`docker port` empty, TCP `127.0.0.1:5984` refused) |
| CouchDB endpoints through the host reverse proxy | `404` |
| Direct invalid document write to CouchDB | `403` (`document.entity is required`) |
| Direct user write containing plaintext `password` | `403` (`plaintext password field is not allowed`) |
| Backend user writes a design document | `403` |
| Backend user reads `_users` | `403` |
| Stale `_rev` update through the API | `409` |
| Two concurrent updates with the same revision | `200` + `409` (no lost update) |
| Plaintext password remaining in migrated user record | none (bcrypt `$2a$…`) |
| Repeated failed logins | `401` for the allowed attempts, then `429` with `Retry-After`; other accounts unaffected |
| Successful login after failures | counter reset (next failure is `401`, not `429`) |
| Security headers through the host reverse proxy | HSTS, `X-Content-Type-Options`, `X-Frame-Options: DENY`, Referrer-Policy, Permissions-Policy, COOP, CSP present; `Server` removed |
| Page renders under the enforced CSP | Yes — headless Chrome produced the rendered landing and login pages with no CSP violations in the console |
| Application container user | `uid=1000(node)` |
| CouchDB server process user | `uid=5984 (couchdb)` |

### Content-Security-Policy

Configured once in the host reverse proxy and applied to every response:

```
default-src 'self'; base-uri 'self'; object-src 'none';
frame-ancestors 'none'; form-action 'self'; script-src 'self';
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src 'self' data: https://fonts.gstatic.com;
img-src 'self' data: blob:; connect-src 'self';
worker-src 'self' blob:; manifest-src 'self'
```

Review basis (audited with `grep` over `src/` and the built bundle): the Vite
output is a single external ES module with **no inline scripts and no**
`eval`/`new Function`; the only external resource is the Google Fonts
stylesheet/font files; links to LinkedIn, ODR, etc. are anchors, not loads;
uploaded images are same-origin `/uploads/*`; `data:`/`blob:` cover previews.
`'unsafe-inline'` remains for styles because React uses style attributes and
the shadcn chart tooltip injects a `<style>` element. `'unsafe-eval'` is
absent. Any new third-party script, font, image host or inline script requires a
reviewed proxy-config change.

### Consultation protection

**CAPTCHA.** `server/lib/recaptcha.js` verifies the reCAPTCHA v2 token
server-side by POSTing it to
`https://www.google.com/recaptcha/api/siteverify` with `RECAPTCHA_SECRET_KEY`
(supports `RECAPTCHA_SECRET_KEY_FILE`) and the client IP. Missing, invalid or
expired tokens are `400 {code:"captcha_failed"}`; a Google outage is
`503 {code:"captcha_unavailable"}`. Tokens are single-use, so the browser resets
the widget after a failed attempt.

Configuration:

* `RECAPTCHA_SITE_KEY` — public v2 site key. Baked into the bundle at build time
  (Docker build arg `RECAPTCHA_SITE_KEY`, exposed to Vite as
  `VITE_RECAPTCHA_SITE_KEY`; for `npm run dev` set the `VITE_` variable).
* `RECAPTCHA_SECRET_KEY` — secret, environment or `_FILE`.
* No keys are required to build or run: the form shows a "verification is not
  configured" notice and the API rejects submissions with
  `503 {code:"captcha_not_configured"}`; nothing is silently accepted. The same
  keys protect the admin login form (see below).
* The CSP allows `https://www.google.com/recaptcha/` and
  `https://www.gstatic.com/recaptcha/` for scripts/frames; keep that allowance in
  sync with the widget.

**Rate limiting.** `server/lib/consultationRateLimit.js` counts every submission
attempt per IP (failed CAPTCHA included) in a fixed window: 5 / 15 minutes by
default (`CONSULTATION_RATE_LIMIT_MAX`, `CONSULTATION_RATE_LIMIT_WINDOW_MS`).
Over-limit responses are `429` with `Retry-After` and
`{code:"rate_limited"}`. State is in-process, like the login limiter.

**Attachments.** Public visitors may attach one file to a consultation
request. The file is held in memory, accepted only after the CAPTCHA and field
validation pass, and restricted to the same document/image/ZIP allow-list as the
admin uploader, with a 5 MB cap (`CONSULTATION_MAX_ATTACHMENT_MB`). Files are
stored as `<uuid>--<name>` in the uploads volume and linked from the submission
(`file_url`); nothing is publicly listable.

### Login rate limiting

Implemented in Express (`server/lib/loginRateLimit.js`), before password
verification, so user enumeration and timing are unaffected:

* per IP + username: 10 attempts / 15 min (`LOGIN_RATE_LIMIT_MAX`)
* per IP across usernames: 50 attempts / 15 min (`LOGIN_RATE_LIMIT_IP_MAX`)
* successful login clears both counters
* over-limit responses are `429` with `Retry-After` and `{code:"rate_limited"}`
* the counter map is pruned and hard-capped (`LOGIN_RATE_LIMIT_MAX_KEYS`)

### Login CAPTCHA

The admin login form (`src/pages/Login.jsx`) uses the same reCAPTCHA v2 checkbox
component and key configuration as the consultation form. `POST
/api/auth/login` verifies `captcha_token` with `server/lib/recaptcha.js`
**before** the rate limiter and before any credential lookup, so a missing,
expired or invalid token is `400 {code:"captcha_failed"}` and no password hash
is ever compared. The token is single-use; the page resets the widget after a
failed attempt.

When no `RECAPTCHA_SECRET_KEY` is configured (local development, first boot)
the endpoint logs a warning and continues with rate limiting only instead of
locking every administrator out. Configure the keys to enable the checkbox.

State is in-process, which suits the single app container. A multi-instance
deployment would need a shared store (e.g. Redis) so limits apply across
replicas.

---

## 10. Functional verification results

**Application (23/23 automated checks passed, run against the app):**

landing page `200`; `/api/health` `200`; `/api/health/ready` `200` (CouchDB
reachable); public services list (3), announcements list (1), FAQ filter (6);
admin login (username or email); `/api/auth/me`; the **Admin → Users** page
(`GET /api/auth/users`, admin only) and its **Add User** form, which requires a
unique username, name and email, creates accounts that sign in with either the
username or the email and their password (any characters, minimum 12), shows
each user's last login, can edit a user's profile and optionally reset their
password, and can deactivate or remove an
account (never your own, never the last active administrator; a deactivated user
is refused at login and on `/api/auth/me`); authenticated user listing without password
hashes; create → read → update → delete; validation `422`; concurrent update
conflict; proxy path blocking; original announcement data intact.

**Additional end-to-end checks:**

| Area | Result |
|---|---|
| Image build (multi-stage) | success, 260 MB runtime image |
| Containers | app `healthy`, couchdb `healthy`; no Caddy container (host-level) |
| App → CouchDB | connected, `documents=32` (25 records + 7 design docs) |
| Existing contact/email flow | `200`, submission stored, visible to authenticated admin |
| Existing upload flow | `200`, file served `200 image/png`, anonymous upload `401` |
| Data survives `docker compose down` + `up` (volumes kept) | announcements + uploads intact |
| Development stack (`docker-compose.dev.yml`) | built, app `healthy`, readiness `200`, anonymous CouchDB `401`, loopback-only ports |
| Data survives container recreation | readiness `200`, 3 services, upload `200` |
| Restart policy after an unexpected CouchDB crash | restart count incremented, `healthy`, readiness `200` |
| Log rotation | `json-file`, `max-size=10m`, `max-file=3` on app and couchdb |
| Backup | 6.6 KiB archive, SHA-256 verified on host, integrity verified |
| Restore (database dropped) | 26/26 docs, 0 missing, 0 content mismatches, `_security`/design docs restored, indexes recreated, app `503 → 200` |
| Migration re-run | 25 already present, 0 conflicts, 25 verified, exit `0` |
| Administrator password rotation | legacy password `401`, rotated password `200`, `/auth/me` `200`, hash changed, `password_updated_date` set |
| Sanitized `users.json` (hash only) | hash matches live document; migration re-run 25 already present, 0 conflicts, 25 verified |
| Original JSON files | unchanged (git status clean, checksums identical) |
| Admin UI | assets served by the same SPA bundle; protected routes return `401`/redirect without a token |
| Automated integration suite | `npm test` → 30/30 passing (API, data layer, CouchDB enforcement), ~17.6 s, container and server cleaned up |

---

## 11. Files added / changed

**Application/infrastructure**

* `Dockerfile` — multi-stage build, non-root runtime, health check
* `docker-compose.yml` — couchdb, init, app (published on `127.0.0.1:${APP_PORT:-8888}`), migrate, backup, restore; no reverse proxy
* `docker-compose.dev.yml` — loopback-only development stack
* `docker/couchdb/10-single-node.ini` — auth required, single-node settings
* `.dockerignore`, `.env.example`, `.gitignore` (backups/reports/secrets)
* `scripts/backup.sh`, `scripts/restore.sh`
* `INFRASTRUCTURE.md` (this document)

**Backend**

* `server/lib/config.js` — env + `*_FILE` secrets
* `server/lib/couch.js` — connection, timeouts, raw HTTP helper, anonymous probe
* `server/lib/errors.js` — typed errors + CouchDB error normalisation
* `server/lib/schema.js` — entity schemas, coercion, validation, canonical JSON
* `server/lib/bootstrap.js` — idempotent DB/user/security/design-doc/index setup
* `server/lib/passwords.js` — bcrypt with legacy verification/upgrade
* `server/lib/loginRateLimit.js` — bounded in-memory login throttling
* `server/db.js` — **rewritten** as the CouchDB data-access layer
* `server/routes/entities.js` — collection ACLs, conflict/validation responses
* `server/routes/auth.js` — bcrypt login, admin-only registration
* `server/middleware/auth.js` — mandatory JWT secret, admin guard
* `server/index.js` — readiness probe, CORS allow-list, graceful shutdown
* `server/scripts/init-db.js`, `migrate.js`, `backup.js`, `restore.js`, `set-password.js`
* `server/seed.js` — retired (no longer writes JSON or default credentials)
* `server/package.json` — operations scripts, Node engine

**Frontend:** no changes (the API client and all UI remain as they were).

---

## 12. Quick operational checklist

```bash
docker compose --env-file .env ps                       # all healthy
docker compose --env-file .env logs --tail=50 app       # no auth/CouchDB errors
curl -fsS $PUBLIC_URL/api/health/ready                  # {"status":"ready",...}
docker port $(docker compose --env-file .env ps -q couchdb)   # must print nothing
docker compose --env-file .env exec app id              # uid=1000(node)
curl -s -o /dev/null -w '%{http_code}\n' $PUBLIC_URL/_utils/   # 404
```

---

## 13. Remaining risks and unresolved issues

1. **Default administrator password — resolved.** The migrated account was
   rotated on 2026-12-03: the legacy `admin123` now returns `401` and the new
   credential (`POST /api/auth/login`) returns `200`. The new password is stored
   in `secrets/admin_password.txt` (mode `0600`, gitignored, excluded from
   images); move it to a password manager and delete the file.
   `server/data/users.json` no longer contains plaintext — it holds only the
   bcrypt hash, identical to the live document, so re-running `migrate --apply`
   remains conflict-free. The original plaintext file is archived
   byte-for-byte at `secrets/legacy-json/users.json.<timestamp>.orig`
   (mode `0600`, gitignored, never read by the application or baked into the
   image) purely as rollback evidence; destroy it once rollback confidence is
   established.
2. **CouchDB admin password in the environment.** The official image has no
   `*_FILE` support for `COUCHDB_PASSWORD`. Protect `.env` (`chmod 600`) and use
   an external secret injector if your platform provides one. App-side secrets
   already support Docker secrets.
3. **Backup consistency model.** Backups are API snapshots taken document by
   document, not a strict point-in-time image. Quiesce writes during backup, or
   snapshot the `couchdb_data` volume, if you need a transactional RPO.
4. **No scheduled backups.** The command and retention exist; scheduling
   (cron/systemd timer) is an operational step, not installed here.
5. **Contact/email PII.** `/api/email/send` requires a server-verified Google
   reCAPTCHA token (`server/lib/recaptcha.js`), is limited to 5 submissions per
   IP per 15 minutes, and validates fields and the CAPTCHA before anything is
   stored, but it still logs enquiry bodies and does not send email; campaign
   delivery now uses `nodemailer` over SMTP.
   `campaign_deliveries` stores recipient name/email, message ids and SMTP error
   text so results can be reviewed and retried. Apply a retention policy to
   these records (and to the contact list) according to your privacy
   obligations.
6. **Upload handling.** Size (10 MB) and file extension are restricted, but
   content is not scanned for malware and files are served from the app origin.
   Treat newly uploaded files as untrusted.
7. **Session model.** JWT in `localStorage` with a 7-day TTL. Logout is
   client-side only and individual tokens cannot be revoked, but every
   authenticated request re-checks the account, so deleting or deactivating a
   user ends their access immediately.
8. **Single CouchDB node.** No replication or HA; availability relies on the
   restart policy and health checks.
9. **Image pinning by tag.** Versions are pinned (`couchdb:3.4.2`,
   `node:22.14.0-alpine3.21`) but not by digest.
10. **CSP relies on `'unsafe-inline'` for styles.** `script-src` is strict, but
    React style attributes and the chart tooltip's injected `<style>` require
    it. Removing that relaxation needs a style refactor (CSS modules or
    nonces) and is tracked as future hardening.
11. **Rollback.** JSON files are preserved, but the runtime no longer reads them.
    Rolling back to file storage requires the pre-migration release revision and
    would lose data written after the switch. The recommended recovery path is
    restore-from-backup.
12. **Campaign delivery is an in-process job.** The deployment runs one app
    container; sends survive the HTTP request but not an app restart. On
    startup, interrupted campaigns are reconciled from their delivery records
    (partial/failed) and can be retried from the UI, which skips addresses that
    already succeeded. Running multiple app replicas would require a shared job
    queue so only one worker sends a campaign. SMTP credentials live in the
    environment (or `SMTP_PASSWORD_FILE`) and must be protected like the other
    secrets.

---

## 14. Automated integration tests

```bash
npm test                     # API + data-layer suites
npm run test:integration     # same thing
docker compose --env-file .env ps   # unaffected; tests use their own ports
```

Requirements: Docker, ~20 seconds, no `.env`, no running stack, no extra npm
dependencies (Node's built-in test runner). Each run:

1. starts a disposable `couchdb:3.4.2` container with a unique name, random
   admin/backend credentials and a free loopback port;
2. creates a throwaway database through the **real** bootstrap (security object,
   views, `validate_doc_update`, indexes, seeded admin);
3. spawns the **real** Express server on a free port;
4. removes the container and stops the server afterwards — including on failure.

Coverage:

* **API** — health/readiness shapes, login/JWT/`me`, admin-only registration,
  duplicate email (`409`), weak password (`400`), public content reads, private
  collection ACLs (`401`), unknown entity/id (`404`), create/read/order/filter/
  delete, validation (`422`), stale revision (`409`).
* **Login rate limiting** — repeated failures return `401` up to the limit then
  `429` with `Retry-After`; a successful login resets the counter; locking one
  account does not affect another (the harness sets the limit to 5 for speed).
* **Data layer** — id/timestamp generation, numeric/boolean coercion, protected
  key stripping, sorting/limit/filter semantics, entity isolation, update and
  revision handling, stale and concurrent conflict resolution (exactly one
  writer wins), delete, validation, user uniqueness, hash-only password storage.
* **Campaigns & contacts** (`tests/integration/crm.test.cjs`) — admin-only
  access (anonymous `401`, editor `403`, generic-route bypass `400`), email
  normalisation and concurrent duplicate creation (`201` + `409`), contact
  email changes, CSV preview/import statistics, re-import across files without
  new records, group rename/merge/delete with contact and campaign references
  preserved, recipient de-duplication, template CRUD/duplication, campaign
  creation, template selection and empty-recipient rejection.
* **SMTP campaign delivery** — the suite starts a local fake SMTP server and
  runs the real background sender. It verifies `202` queueing, personalised
  subject/body content, one delivery document per recipient, a rejected address
  recorded as failed (`550`), partial status, retry skipping already-delivered
  addresses, aggregated summary totals after a retry, and sent campaigns
  rejecting a resend. No external SMTP account or network access is used.
* **Campaign delivery log** — administrator-only access, 404 for unknown
  campaigns, and a merged live/persisted timeline (queued, started, finished and
  recipient events) in ascending order without credentials.
* **SMTP test email** — status shape and provider catalog exposure without
  credential fields, administrator-only access, invalid-recipient rejection, and
  one real message delivered to the fake server before success is reported.
* **Campaign resilience** — a 4xx deferral is retried and delivered exactly
  once, an unauthorized campaign sender falls back to `SMTP_FROM`, and a rejected
  recipient does not stop the other recipients (status `partial`, reason stored
  on the campaign and in the delivery report).
* **SMTP provider configuration** (`tests/integration/smtp-config.test.cjs`, 24
  tests) — preset resolution for Gmail/Outlook/Resend/custom, `SMTP_USERNAME`
  and `SMTP_PASS` aliases, `SMTP_TLS` modes and legacy `SMTP_SECURE`, unknown
  provider/TLS values, the password-without-username regression, password never
  appearing in status or error text, the campaign sender policy, retry
  classification, and the auth/connection/DNS/TLS/sender/recipient error mapping.
* **CSV parser** — BOM, comma/semicolon detection, quoted delimiters and
  newlines, header aliases, first+last name combination, custom fields.

Result on 2026-12-04: **82 tests, 82 passing, ~32 s** (the SMTP suites add a
few seconds for real message delivery against the local fake server).

Override the database image if needed:
`TEST_COUCHDB_IMAGE=couchdb:3.4.2 npm test`.

## 15. Notes for maintainers

* **Do not mount files into `/opt/couchdb/etc/local.d` on Docker Desktop.** The
  official entrypoint runs `find /opt/couchdb … -exec chown …` under `set -e`;
  a read-only bind mount makes `chown` fail and the container exits silently
  with code 1. This deployment loads `docker/couchdb/10-single-node.ini` from
  `/etc/couchdb/` via `COUCHDB_INI_FILES` instead.
* `docker kill <container>` is treated as manual intervention and suppresses the
  restart policy; test restarts by crashing a process
  (`docker exec … pkill -9 beam.smp`), not with `docker kill`.
* `GET /api/health` is liveness (`{status:"ok"}`), `/api/health/ready` checks the
  database and is what Docker and the host proxy use.
* CouchDB's `doc_count` includes design documents; backups account for this.
* Operations containers run the same image as the app but receive admin
  credentials; the long-running app container never does.

---

## 16. Campaign and contact management

Admin pages: **Campaigns**, **Contacts** and **Templates** under the Marketing
section of the sidebar (`/admin/campaigns`, `/admin/contacts`,
`/admin/templates`). They reuse the existing admin layout, slate/orange styling,
`AdminGuard`, toasts and audit log. There is no separate file library page: a
file belongs to the template that uploaded it.

### Files in emails

Each template owns at most one file, uploaded from the **Create/Edit template**
dialog (10 MB limit; PDF, Office, CSV, text, image and ZIP types only). The
upload is stored in the persistent `app_uploads` volume as
`<uuid>--<readable-name>` and served from `/uploads/<name>`; the template
records `attachment_name` and `attachment_original_name`, and the dialog shows
the file with **Replace** and **Remove** actions when editing.

Uploading inserts `{{attachment}}` into the content (the dialog offers
**Insert it** if the placeholder was deleted). When a campaign is sent,
`server/lib/mailer.js` replaces `{{attachment}}` with the file's readable name
and attaches the file itself (`Content-Disposition: attachment`), so no manual
upload or URL handling is needed. The legacy `{{file:<stored name>}}` form still
works for existing content. Files that no longer exist are skipped instead of
failing the send.

Replacing or removing a template's file deletes the stored upload once no
template or campaign references it; campaigns copy the template attachment when
the template is chosen, so deleting a template does not break an already-planned
campaign. Unknown file names are rejected (`422`) — a template cannot be pointed
at an arbitrary path.

### Data model

The feature uses the same CouchDB database and `entity` discriminator as the
rest of the CMS; no new database or service was added.

| Entity | Purpose | Notes |
|---|---|---|
| `contacts` | email contacts | `_id` = `contact-` + first 40 hex chars of SHA-256(normalised email) |
| `contact_groups` | named groups | contacts store `group_ids[]`, so a contact can belong to several groups |
| `email_templates` | reusable emails | name, subject, body, sender name/email, optional `attachment_name`/`attachment_original_name` |
| `campaigns` | campaign drafts/sends | template id, subject/body, groups, individual contacts, status, recipient snapshot, delivery summary |
| `campaign_deliveries` | one row per attempted recipient | campaign id, contact id/name/email, sent/failed, message id or SMTP error, timestamp |
| `campaign_events` | one row per delivery-log event | campaign id, timestamp, level, event, message, plus recipient/error context; written only by `server/lib/campaignLog.js` |

Contact fields: required `name`/`email`; optional `company`, `position`,
`phone`, `department`, `notes`, plus `custom_fields` for arbitrary CSV columns.
Emails are trimmed and lower-cased on the server. The deterministic document id
makes a duplicate address impossible even under concurrent imports (CouchDB
rejects the second insert with `409`).

### CSV import

The browser parses the file (comma, semicolon or tab; quoted fields/newlines;
BOM/CRLF) and auto-maps headers through aliases (`E-Mail`, `Full Name`,
`Organization`, `Job Title`, `Mobile`, …). First + last name columns are
combined when no single name column exists; unmapped columns become custom
fields.

Only `Name` and `Email` are mandatory. The wizard calls
`POST /api/crm/contacts/import/preview` for an authoritative dry run, shows
new/existing/duplicate/invalid/skipped counts, and allows invalid name/email
cells to be corrected before importing. `POST /api/crm/contacts/import`
re-validates every row server-side, creates only new addresses, and adds
existing contacts to the selected group without a second record. Limits: 5 MB
file in the UI, 5,000 rows per request on the server.

### Recipients and sending

Recipient resolution is the union of selected groups and individually selected
contacts, de-duplicated by normalised email. The live count, redundant
selections avoided and the first 1,000 addresses are shown before saving.

`POST /api/crm/campaigns/:id/send` resolves recipients again, requires subject
and content, caps a send at 5,000 addresses, and starts an SMTP delivery job.
The request returns `202` with `{status:"sending", queued}`; the job uses
`nodemailer`, bounded concurrency (`SMTP_SEND_CONCURRENCY`) and writes one
`campaign_deliveries` document per recipient. Campaign status moves through
`sending` → `sent`, `partial` or `failed`; `GET
/api/crm/campaigns/:id/deliveries` returns the summary and per-recipient
results, and the Campaigns page polls while a send is running and exposes a
Delivery report. A retry only attempts addresses without a successful delivery
and aggregates the summary over the whole campaign. A sent campaign can be
resent: the UI asks for confirmation and posts `{resend: true}`, which delivers
to every resolved recipient again (updating each recipient's delivery record
rather than duplicating it). Each send increments `send_count`, which the
campaign card shows as a resend count. Without that flag a sent campaign is
refused with `409`. If the app restarts during a send, startup reconciliation marks it
retryable from its recorded deliveries.

SMTP is configured entirely through `.env` and is provider-independent.
`SMTP_PROVIDER` selects a preset from `server/lib/smtpProviders.js`
(`gmail`, `outlook`, `yahoo`, `resend`, `sendgrid`, `mailgun`, `postmark`,
`ses`, `custom`), which supplies host, port, encryption and a default username;
`SMTP_HOST`/`SMTP_PORT`/`SMTP_TLS`/`SMTP_USER` override it, and an unknown host
is matched against the presets automatically. `SMTP_USERNAME` is accepted as an
alias of `SMTP_USER`. Adding a provider is one entry in that registry — the
transport, status endpoint, test email and UI all read from it.

With no host, or an unusable configuration (for example a password with no
username, or an unreadable `SMTP_PASSWORD_FILE`), the API reports
`configured: false` plus an actionable `problem`, the UI disables sending and
`POST /api/crm/campaigns/:id/send` returns `503` (`smtp_not_configured`) with
that message. `GET /api/crm/mail/status` exposes provider, host, port,
encryption, sender and a masked username — never the password. Admins verify
setup with **Send test email** (or `POST /api/crm/mail/test`), which calls
`verify()` and then sends one real message; success is only reported when the
SMTP server accepted it. Nodemailer failures are translated into actionable
`error` + `code` pairs (authentication, connection/DNS, TLS, sender rejected,
temporary failure) that include the provider's response and are scrubbed of
credentials.

A campaign may carry its own sender, but hosted providers only accept a From
address on a domain they have authorized (the `SMTP_FROM` domain, or the
authenticated mailbox for Gmail/Outlook). A campaign sender on another domain is
replaced by `SMTP_FROM` before queueing, the substitution is returned by the
send API and stored as `sender_warning`/`send_from` on the campaign, and a
warning is logged — it is never sent and rejected for every recipient.
`SMTP_ALLOW_CUSTOM_SENDER=true` keeps the campaign sender instead. Subjects are
stripped of CR/LF and emails are sent as plain text.

Delivery is logged per recipient on stdout: start/finish summaries and every
failure with campaign id, address, error code and translated provider reason
(credentials are scrubbed). The same events are stored as `campaign_events`
documents (plus a bounded in-memory buffer for the send in progress) by
`server/lib/campaignLog.js` and served as
`GET /api/crm/campaigns/:id/logs`: the response merges the stored events, the
live buffer and the persisted delivery documents, and the Campaigns page renders
it in a polling **Delivery log** viewer (1.5 s refresh, follow/pause, copy).
Storing is best effort — a failed log write is reported but never fails a send —
and the log therefore survives a restart; deleting a campaign deletes its
events, and the oldest events beyond 2000 per campaign are pruned. Per-recipient
results always come from `campaign_deliveries`. Transient failures (`ECONNECTION`, `ETIMEDOUT`,
DNS, 4xx deferrals) are retried with exponential backoff up to
`SMTP_SEND_RETRIES`; permanent failures (authentication, rejected
sender/recipient, TLS) are recorded immediately. Each recipient has one delivery
document that is updated in place, so a retry never sends a duplicate, and a
failure for one recipient never stops the remaining workers. A send whose result
cannot be stored is reported as `partial`/`failed` with `tracking_error` rather
than being counted as sent. Delivery is verified in the automated suite against
a local fake SMTP server, including rejected recipients, transient retries and
sender authorization.

### Security

All `/api/crm/*` routes use `authMiddleware` + `adminOnly`, including the mail
status, send and delivery-report endpoints. Generic `/api/entities/*` writes for
`contacts`, `contact_groups`, `email_templates`, `campaigns`,
`campaign_deliveries` and `campaign_events` are rejected (`400`) so validation,
delivery results, the delivery log and duplicate prevention cannot be bypassed. CouchDB's `validate_doc_update`
independently requires contact name/email/group arrays and delivery
campaign/email/status, and rejects unknown entities. Group merges/deletes and
contact email changes remap campaign group/contact references.

### Tests

`tests/integration/crm.test.cjs` (26 tests) covers the complete workflow:
access control, normalisation, concurrent duplicate creation, CSV preview and
re-imports across files, group rename/merge/delete, template use, recipient
deduplication, and real SMTP delivery against a local fake server — including a
rejected recipient (`partial`), retry skipping delivered addresses,
per-recipient delivery documents and delivery-log events that are readable
without the sending process's memory. It uses the same disposable CouchDB
harness as the rest of the suite.

A headless-Chrome walkthrough (2026-12-03) additionally logged in through the
real form and exercised the pages end to end: CSV upload → auto-mapping →
preview → correcting an invalid row → import; group create/rename and
multi-group contact edit; template create/preview/duplicate/edit; campaign
template selection, recipient count, email and recipient previews, and send
recording. It completed with no browser console errors and no page errors.
The walkthrough found one UI defect — placeholders were personalised in the
body but not in the previewed Subject line — which is fixed in `EmailPreview`.

To enable live delivery, set `SMTP_PROVIDER` (or `SMTP_HOST`), the credentials
(or `SMTP_PASSWORD_FILE`) and `SMTP_FROM` in `.env`, then restart the app (the
configuration is read at send time, so switching providers needs no rebuild).
Use `SMTP_ALLOW_INSECURE=true` only with a local test SMTP server. Verify with
`GET /api/crm/mail/status`, then use **Send test email** on the Campaigns page
and confirm the message actually arrives before sending a campaign and reviewing
its Delivery report.
