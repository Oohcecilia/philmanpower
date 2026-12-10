require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { listEnv, requireSecret } = require('./lib/config');

const app = express();
const PORT = Number.parseInt(process.env.API_PORT || '3001', 10);
const isProduction = process.env.NODE_ENV === 'production';

app.disable('x-powered-by');
// Behind a host-level reverse proxy (Caddy/nginx): trust exactly one proxy hop
// for client IP / protocol.
app.set('trust proxy', 1);

// CORS: explicit allow-list only. In production, an empty list means
// same-origin requests only (the normal deployment behind the reverse proxy).
const configuredOrigins = listEnv('CORS_ORIGIN');
const allowedOrigins =
  configuredOrigins.length > 0
    ? configuredOrigins
    : isProduction
      ? []
      : ['http://localhost:5173', 'http://localhost:3000'];

app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : false,
    credentials: true,
  })
);
app.use(express.json({ limit: '10mb' }));

// ──────────────────────────────────────────────
//  ORDER MATTERS: static routes BEFORE SPA fallback
// ──────────────────────────────────────────────

// 1. Uploaded files — served statically at /uploads/*
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
// A missing file must 404 rather than fall through to the SPA index page.
app.use('/uploads', (req, res) => res.status(404).json({ error: 'File not found' }));

// 2. API Routes
app.use('/api/auth', require('./routes/auth'));
app.use('/api/entities', require('./routes/entities'));
app.use('/api/crm', require('./routes/crm'));
app.use('/api/upload', require('./routes/upload'));
app.use('/api/email', require('./routes/email'));

// Liveness: process is up. Shape preserved for existing consumers.
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Readiness: can this process actually serve data?
app.get('/api/health/ready', async (req, res) => {
  try {
    const info = await db.health();
    res.json({
      status: 'ready',
      database: 'ok',
      documents: info.documents,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    res.status(503).json({
      status: 'unavailable',
      database: 'unreachable',
      error: err.message,
      timestamp: new Date().toISOString(),
    });
  }
});

// 3. Production-only: serve the built frontend from ../dist
if (isProduction) {
  const distPath = path.join(__dirname, '..', 'dist');
  if (fs.existsSync(distPath)) {
    app.use(express.static(distPath));

    // ⚠️  SPA catch-all — must be the LAST route registered.
    // React Router handles client-side routing from here.
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });

    console.log(`   Frontend: serving from ${distPath}`);
  } else {
    console.warn(`   ⚠️  dist/ not found at ${distPath}. Run "npm run build" first.`);
  }
}

// Error handler
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err.message);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Internal server error' });
});

let server = null;

async function start() {
  // Fail fast on missing configuration rather than falling back to a default.
  requireSecret('JWT_SECRET', 'Generate one with: openssl rand -hex 32.');

  await db.init();
  console.log('Server data layer initialized (CouchDB)');

  const { recoverInterruptedCampaigns } = require('./lib/campaignSender');
  const recovered = await recoverInterruptedCampaigns().catch((err) => {
    console.error(`Could not reconcile interrupted campaign sends: ${err.message}`);
    return 0;
  });
  if (recovered > 0) {
    console.log(`Reconciled ${recovered} campaign send(s) interrupted by a restart`);
  }

  server = app.listen(PORT, () => {
    console.log(`\n🎯 PhilManPower API running on http://0.0.0.0:${PORT}`);
    console.log(`   Mode:   ${isProduction ? 'PRODUCTION' : 'DEVELOPMENT'}`);
    console.log(`   CORS:   ${allowedOrigins.length ? allowedOrigins.join(', ') : 'same-origin only'}`);
    console.log(`   Health: /api/health  Ready: /api/health/ready`);
    console.log('');
  });
}

function shutdown(signal) {
  console.log(`\n${signal} received: shutting down`);
  if (!server) process.exit(0);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

start().catch((err) => {
  console.error(`\nFailed to start API: ${err.message}`);
  process.exit(1);
});
