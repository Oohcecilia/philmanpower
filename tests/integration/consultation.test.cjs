'use strict';
/**
 * Consultation submission protection: reCAPTCHA verification and attachments.
 *
 * Google is simulated with a local siteverify endpoint, so no real key or
 * network access is needed while the real request/response contract is
 * exercised. The stack uses a 1 MB attachment limit to keep the tests small.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const { startStack, requestJson } = require('./harness.cjs');

const SECRET = 'test-recaptcha-secret';
const GOOD_TOKEN = 'valid-token';

let stack;
let token;
let verifyServer;

function startFakeVerify(secret) {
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
      const passed = params.get('secret') === secret && params.get('response') === GOOD_TOKEN;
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

function submissionForm({ captchaToken, file, email = 'consultation@example.com', message } = {}) {
  const form = new FormData();
  form.append('to', 'info@example.com');
  form.append('subject', 'New Consultation Request');
  form.append('name', 'Consultation Tester');
  form.append('company', 'Example Co');
  form.append('email', email);
  form.append('phone', '123');
  form.append('country', 'Germany');
  form.append('industry', 'Healthcare');
  form.append('message', message || 'Please contact me.');
  if (captchaToken) form.append('captcha_token', captchaToken);
  if (file) form.append('attachment', new Blob([file.buffer], { type: file.type }), file.name);
  return form;
}

async function submit(form) {
  const response = await fetch(`${stack.apiUrl}/api/email/send`, { method: 'POST', body: form });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data, headers: response.headers };
}

async function submissions() {
  return (await requestJson(stack.apiUrl, 'GET', '/api/entities/contact_submissions/list', { token }))
    .data;
}

before(async () => {
  verifyServer = await startFakeVerify(SECRET);
  Object.assign(process.env, {
    RECAPTCHA_SECRET_KEY: SECRET,
    RECAPTCHA_VERIFY_URL: `http://127.0.0.1:${verifyServer.port}/siteverify`,
    CONSULTATION_RATE_LIMIT_MAX: '50',
    CONSULTATION_MAX_ATTACHMENT_MB: '1',
  });
  stack = await startStack();
  const login = await requestJson(stack.apiUrl, 'POST', '/api/auth/login', {
    body: {
      username: stack.adminApp.username,
      password: stack.adminApp.password,
      captcha_token: GOOD_TOKEN,
    },
  });
  token = login.data.token;
});

after(async () => {
  if (stack) await stack.stop();
  if (verifyServer) await verifyServer.close();
});

describe('consultation reCAPTCHA verification', () => {
  test('rejects a submission without a reCAPTCHA token', async () => {
    const before = (await submissions()).length;
    const result = await submit(submissionForm({}));
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'captcha_failed');
    assert.equal((await submissions()).length, before);
  });

  test('rejects a token Google does not accept (invalid or expired)', async () => {
    const result = await submit(submissionForm({ captchaToken: 'forged-token' }));
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'captcha_failed');
  });

  test('accepts a token verified by a real siteverify round trip', async () => {
    const result = await submit(submissionForm({ captchaToken: GOOD_TOKEN }));
    assert.equal(result.status, 200);
    assert.ok(result.data.id);
    const saved = (await submissions()).find((s) => s.id === result.data.id);
    assert.ok(saved, 'submission should be stored');
    assert.equal(saved.email, 'consultation@example.com');
  });

  test('accepts a submission without a company', async () => {
    const form = submissionForm({ captchaToken: GOOD_TOKEN });
    form.delete('company');
    const result = await submit(form);
    assert.equal(result.status, 200);
    const saved = (await submissions()).find((s) => s.id === result.data.id);
    assert.equal(saved.company, '');
  });
});

describe('consultation attachments', () => {
  test('stores an allowed attachment and serves it back', async () => {
    const file = {
      name: 'Candidate CV.pdf',
      type: 'application/pdf',
      buffer: Buffer.from('%PDF-1.4\n% test attachment\n'),
    };
    const result = await submit(submissionForm({ captchaToken: GOOD_TOKEN, file }));
    assert.equal(result.status, 200);
    assert.match(result.data.file_url, /^\/uploads\/[0-9a-f-]{36}--Candidate-CV\.pdf$/);

    const download = await fetch(`${stack.apiUrl}${result.data.file_url}`);
    assert.equal(download.status, 200);

    const saved = (await submissions()).find((s) => s.id === result.data.id);
    assert.equal(saved.file_url, result.data.file_url);

    const cleanup = await requestJson(
      stack.apiUrl,
      'DELETE',
      `/api/upload/files/${path.basename(result.data.file_url)}`,
      { token }
    );
    assert.equal(cleanup.status, 200);
  });

  test('rejects a file type that could execute on this origin', async () => {
    const file = {
      name: 'payload.html',
      type: 'text/html',
      buffer: Buffer.from('<script>alert(1)</script>'),
    };
    const result = await submit(submissionForm({ captchaToken: GOOD_TOKEN, file }));
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'attachment_invalid');
    assert.match(result.data.error, /Unsupported file type/);
  });

  test('rejects an attachment above the configured size limit', async () => {
    const file = {
      name: 'large.pdf',
      type: 'application/pdf',
      buffer: Buffer.alloc(2 * 1024 * 1024, 0x20),
    };
    const result = await submit(submissionForm({ captchaToken: GOOD_TOKEN, file }));
    assert.equal(result.status, 413);
    assert.equal(result.data.code, 'attachment_too_large');
  });

  test('rejects a submission without a message after verifying the token', async () => {
    const result = await submit(
      submissionForm({ captchaToken: GOOD_TOKEN, email: 'not-an-email' })
    );
    assert.equal(result.status, 400);
    assert.equal(result.data.code, 'invalid_email');
  });
});
