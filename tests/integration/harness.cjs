'use strict';
/**
 * Integration-test harness.
 *
 * Every suite gets its own disposable environment:
 *   - a dedicated CouchDB container (unique name, random credentials, free port)
 *   - a unique database created through the real bootstrap code
 *   - a real Express server process on a free port
 *
 * Nothing here reads the project's .env, the working database or the default
 * ports, so tests can run while a development stack is up.
 */
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const COUCHDB_IMAGE = process.env.TEST_COUCHDB_IMAGE || 'couchdb:3.4.2';
const INI_FILE = path.join(ROOT, 'docker', 'couchdb', '10-single-node.ini');

// Local stand-in for Google's siteverify endpoint used by the login CAPTCHA.
const TEST_CAPTCHA_SECRET = 'test-recaptcha-secret';
const TEST_CAPTCHA_TOKEN = 'valid-token';

function randomSecret(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function dockerAvailable() {
  const result = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
    encoding: 'utf8',
  });
  return result.status === 0;
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${args.join(' ')} exited ${code}\n${stderr || stdout}`));
    });
  });
}

async function waitFor(check, { timeout = 90000, interval = 400, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let lastError = null;

  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }

  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`
  );
}

function basicAuth(username, password) {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** Fake siteverify: accepts TEST_CAPTCHA_TOKEN for TEST_CAPTCHA_SECRET only. */
function startFakeCaptcha() {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/siteverify') {
      res.writeHead(404).end();
      return;
    }
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const params = new URLSearchParams(raw);
      const passed =
        params.get('secret') === TEST_CAPTCHA_SECRET &&
        params.get('response') === TEST_CAPTCHA_TOKEN;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          passed ? { success: true } : { success: false, 'error-codes': ['invalid-input-response'] }
        )
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(done)),
      })
    );
  });
}

async function requestJson(baseUrl, method, route, { token, body, headers = {} } = {}) {
  const requestHeaders = { accept: 'application/json', ...headers };
  if (body !== undefined) requestHeaders['content-type'] = 'application/json';
  if (token) requestHeaders.authorization = `Bearer ${token}`;

  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, text, headers: response.headers };
}

/**
 * Provision and start a disposable stack.
 * @returns {Promise<{apiUrl, couchUrl, database, admin, app, adminApp, stop}>}
 */
async function startStack() {
  if (!dockerAvailable()) {
    throw new Error(
      'Docker is required for the integration tests. Start Docker and re-run: npm test'
    );
  }

  const unique = `${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
  const containerName = `philmanpower-test-${unique}`;
  const database = `philmanpower_test_${crypto.randomBytes(3).toString('hex')}`;

  const couchPort = await getFreePort();
  const apiPort = await getFreePort();
  const couchUrl = `http://127.0.0.1:${couchPort}`;
  const apiUrl = `http://127.0.0.1:${apiPort}`;

  const admin = { username: 'test_admin', password: randomSecret() };
  const app = { username: 'test_app', password: randomSecret() };
  const adminApp = { username: 'admin', password: randomSecret() };
  let server = null;
  let serverLog = '';
  let captchaServer = null;

  const stop = async () => {
    if (captchaServer) {
      await captchaServer.close();
      captchaServer = null;
    }
    if (server && server.exitCode === null) {
      server.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => server.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 5000)),
      ]);
      if (server.exitCode === null) server.kill('SIGKILL');
    }
    await run('docker', ['rm', '-f', containerName]).catch(() => {});
  };

  try {
    await run('docker', [
      'run',
      '--rm',
      '-d',
      '--name',
      containerName,
      '-e',
      `COUCHDB_USER=${admin.username}`,
      '-e',
      `COUCHDB_PASSWORD=${admin.password}`,
      '-e',
      `COUCHDB_INI_FILES=/opt/couchdb/etc/default.ini /opt/couchdb/etc/local.ini /opt/couchdb/etc/local.d/*.ini /etc/couchdb/10-single-node.ini`,
      '-v',
      `${INI_FILE}:/etc/couchdb/10-single-node.ini:ro`,
      '-p',
      `127.0.0.1:${couchPort}:5984`,
      COUCHDB_IMAGE,
    ]);

    await waitFor(
      async () => {
        const probe = await fetch(`${couchUrl}/_up`, {
          headers: { authorization: basicAuth(admin.username, admin.password) },
          signal: AbortSignal.timeout(3000),
        });
        return probe.status === 200;
      },
      { label: `CouchDB (${containerName})` }
    );

    // Configuration for the in-process bootstrap and the server child.
    // Login CAPTCHA runs against the same local fake the consultation tests use
    // unless a suite already provided its own verifier.
    if (!process.env.RECAPTCHA_VERIFY_URL) {
      captchaServer = await startFakeCaptcha();
    }
    Object.assign(process.env, {
      COUCHDB_URL: couchUrl,
      COUCHDB_DATABASE: database,
      COUCHDB_ADMIN_USER: admin.username,
      COUCHDB_ADMIN_PASSWORD: admin.password,
      COUCHDB_USER: app.username,
      COUCHDB_PASSWORD: app.password,
      COUCHDB_APP_ROLE: 'app_member',
      COUCHDB_TIMEOUT_MS: '5000',
      COUCHDB_STARTUP_ATTEMPTS: '20',
      COUCHDB_STARTUP_DELAY_MS: '500',
      RECAPTCHA_SECRET_KEY: process.env.RECAPTCHA_SECRET_KEY || TEST_CAPTCHA_SECRET,
      RECAPTCHA_VERIFY_URL:
        process.env.RECAPTCHA_VERIFY_URL ||
        (captchaServer ? `http://127.0.0.1:${captchaServer.port}/siteverify` : ''),
      LOGIN_RATE_LIMIT_WINDOW_MS: '60000',
      LOGIN_RATE_LIMIT_MAX: '5',
      LOGIN_RATE_LIMIT_IP_MAX: '25',
      LOGIN_RATE_LIMIT_MAX_KEYS: '1000',
      JWT_SECRET: randomSecret(32),
      ADMIN_USERNAME: adminApp.username,
      ADMIN_PASSWORD: adminApp.password,
      NODE_ENV: 'production',
    });

    // Real initialisation path: database, app user, security, views, indexes.
    const bootstrap = require('../../server/lib/bootstrap');
    await bootstrap.ensureDatabase(database);
    await bootstrap.ensureDatabase('_users');
    await bootstrap.ensureAppUser();
    await bootstrap.ensureSecurity(database);
    await bootstrap.ensureDesignDoc(database);
    await bootstrap.ensureIndexes(database);
    await bootstrap.seedAdminIfEmpty(database, adminApp);

    server = spawn(process.execPath, [path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        API_PORT: String(apiPort),
        CORS_ORIGIN: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (chunk) => {
      serverLog += chunk;
    });
    server.stderr.on('data', (chunk) => {
      serverLog += chunk;
    });

    await waitFor(
      async () => {
        if (server.exitCode !== null) {
          throw new Error(`API process exited with code ${server.exitCode}\n${serverLog}`);
        }
        const response = await fetch(`${apiUrl}/api/health/ready`, {
          signal: AbortSignal.timeout(3000),
        });
        return response.status === 200;
      },
      { label: 'API readiness (CouchDB connection)' }
    );

    return { apiUrl, couchUrl, database, admin, app, adminApp, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

module.exports = {
  startStack,
  requestJson,
  basicAuth,
  waitFor,
  randomSecret,
  TEST_CAPTCHA_TOKEN,
  TEST_CAPTCHA_SECRET,
};
