'use strict';
/**
 * API integration tests.
 *
 * Exercises the real Express server (spawned as a child process) against a
 * disposable CouchDB container provisioned by the harness.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { startStack, requestJson, TEST_CAPTCHA_TOKEN } = require('./harness.cjs');

let stack;
let token;
let adminUser;

before(async () => {
  // Several tests deliberately post to /api/email/send; keep the per-IP
  // consultation limit out of their way (it has its own dedicated suite).
  process.env.CONSULTATION_RATE_LIMIT_MAX = '50';
  stack = await startStack();
  const login = await requestJson(stack.apiUrl, 'POST', '/api/auth/login', {
    body: {
      username: stack.adminApp.username,
      password: stack.adminApp.password,
      captcha_token: TEST_CAPTCHA_TOKEN,
    },
  });
  assert.equal(login.status, 200, `admin login failed: ${login.text}`);
  token = login.data.token;
  adminUser = login.data.user;
}, { timeout: 180000 });

after(async () => {
  await stack?.stop();
});

const api = (method, route, options = {}) => requestJson(stack.apiUrl, method, route, options);

describe('health', () => {
  test('liveness keeps its original response shape', async () => {
    const response = await api('GET', '/api/health');
    assert.equal(response.status, 200);
    assert.equal(response.data.status, 'ok');
    assert.ok(!Number.isNaN(Date.parse(response.data.timestamp)));
  });

  test('readiness reports the database connection', async () => {
    const response = await api('GET', '/api/health/ready');
    assert.equal(response.status, 200);
    assert.equal(response.data.status, 'ready');
    assert.equal(response.data.database, 'ok');
  });
});

describe('authentication', () => {
  test('invalid credentials are rejected', async () => {
    const response = await api('POST', '/api/auth/login', {
      body: {
        username: stack.adminApp.username,
        password: 'definitely-wrong',
        captcha_token: TEST_CAPTCHA_TOKEN,
      },
    });
    assert.equal(response.status, 401);
  });

  test('missing fields are rejected', async () => {
    const response = await api('POST', '/api/auth/login', { body: { username: 'admin' } });
    assert.equal(response.status, 400);
  });

  test('login requires a successful CAPTCHA token', async () => {
    const missing = await api('POST', '/api/auth/login', {
      body: { username: stack.adminApp.username, password: stack.adminApp.password },
    });
    assert.equal(missing.status, 400, missing.text);
    assert.equal(missing.data.code, 'captcha_failed');

    const invalid = await api('POST', '/api/auth/login', {
      body: {
        username: stack.adminApp.username,
        password: stack.adminApp.password,
        captcha_token: 'expired-or-replayed',
      },
    });
    assert.equal(invalid.status, 400, invalid.text);
    assert.equal(invalid.data.code, 'captcha_failed');
  });

  test('valid credentials return a token and a safe user', async () => {
    assert.ok(token);
    assert.equal(adminUser.username, 'admin');
    assert.equal(adminUser.role, 'admin');
    assert.equal(adminUser.password, undefined);
    assert.equal(adminUser.password_hash, undefined);
  });

  test('/me requires a token and omits secret material', async () => {
    const anonymous = await api('GET', '/api/auth/me');
    assert.equal(anonymous.status, 401);

    const response = await api('GET', '/api/auth/me', { token });
    assert.equal(response.status, 200);
    assert.equal(response.data.username, 'admin');
    assert.equal(response.data.password, undefined);
    assert.equal(response.data.password_hash, undefined);
  });

  test('anonymous registration is rejected', async () => {
    const response = await api('POST', '/api/auth/register', {
      body: { email: `anon-${Date.now()}@example.com`, password: 'a-strong-password' },
    });
    assert.equal(response.status, 401);
  });

  test('an admin can create users; duplicates and weak passwords are rejected', async () => {
    const stamp = Date.now();
    const email = `editor-${stamp}@example.com`;
    const created = await api('POST', '/api/auth/register', {
      token,
      body: { username: `editor-${stamp}`, email, password: 'a-strong-password', name: 'Editor' },
    });
    assert.equal(created.status, 200, created.text);
    assert.ok(created.data.user.id);
    assert.equal(created.data.user.username, `editor-${stamp}`);

    const duplicate = await api('POST', '/api/auth/register', {
      token,
      body: { username: `editor-dup-${stamp}`, email, password: 'another-strong-password' },
    });
    assert.equal(duplicate.status, 409);

    const weak = await api('POST', '/api/auth/register', {
      token,
      body: {
        username: `weak-${stamp}`,
        email: `weak-${stamp}@example.com`,
        password: 'short',
      },
    });
    assert.equal(weak.status, 400);
    assert.match(weak.data.error, /at least 12 characters/);
  });

  test('creating a user requires a valid, unique username', async () => {
    const stamp = Date.now();

    const missing = await api('POST', '/api/auth/register', {
      token,
      body: { email: `no-username-${stamp}@example.com`, password: 'plainpassword' },
    });
    assert.equal(missing.status, 400, missing.text);
    assert.match(missing.data.error, /username/i);

    const invalid = await api('POST', '/api/auth/register', {
      token,
      body: {
        username: 'no spaces allowed',
        email: `invalid-username-${stamp}@example.com`,
        password: 'plainpassword',
      },
    });
    assert.equal(invalid.status, 400, invalid.text);

    const first = await api('POST', '/api/auth/register', {
      token,
      body: {
        username: `taken-${stamp}`,
        email: `taken-a-${stamp}@example.com`,
        password: 'plainpassword',
      },
    });
    assert.equal(first.status, 200, first.text);

    // Uniqueness is case-insensitive and reports a clear message.
    const duplicate = await api('POST', '/api/auth/register', {
      token,
      body: {
        username: `TAKEN-${stamp}`,
        email: `taken-b-${stamp}@example.com`,
        password: 'plainpassword',
      },
    });
    assert.equal(duplicate.status, 409, duplicate.text);
    assert.match(duplicate.data.error, /Username already taken/i);
  });

  test('a user added with name, username, email and password can log in by email or username', async () => {
    const stamp = Date.now();
    const email = `email-login-${stamp}@example.com`;
    const username = `email-login-${stamp}`;
    const created = await api('POST', '/api/auth/register', {
      token,
      body: { name: 'Email Login', username, email, password: 'x1root99-Strong' },
    });
    assert.equal(created.status, 200, created.text);
    assert.equal(created.data.user.email, email);
    assert.equal(created.data.user.username, username);
    assert.equal(created.data.user.name, 'Email Login');

    // The email is accepted case-insensitively as the login identifier.
    const byEmail = await api('POST', '/api/auth/login', {
      body: { email: email.toUpperCase(), password: 'x1root99-Strong', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(byEmail.status, 200, byEmail.text);
    assert.equal(byEmail.data.user.email, email);

    // The username works too, case-insensitively.
    const byUsername = await api('POST', '/api/auth/login', {
      body: { username: username.toUpperCase(), password: 'x1root99-Strong', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(byUsername.status, 200, byUsername.text);
    assert.equal(byUsername.data.user.username, username);

    const users = await api('GET', '/api/auth/users', { token });
    assert.equal(users.status, 200, users.text);
    assert.ok(users.data.some((user) => user.email === email));
    for (const user of users.data) {
      assert.equal(user.password, undefined);
      assert.equal(user.password_hash, undefined);
    }

    const anonymous = await api('GET', '/api/auth/users');
    assert.equal(anonymous.status, 401);
  });

  test('the user list is administrator-only', async () => {
    const stamp = Date.now();
    const email = `plain-editor-${stamp}@example.com`;
    const created = await api('POST', '/api/auth/register', {
      token,
      body: { username: `plain-editor-${stamp}`, email, password: 'x1root99-Strong' },
    });
    assert.equal(created.status, 200, created.text);
    assert.equal(created.data.user.role, 'editor');

    const login = await api('POST', '/api/auth/login', {
      body: { username: email, password: 'x1root99-Strong', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(login.status, 200, login.text);

    const forbidden = await api('GET', '/api/auth/users', { token: login.data.token });
    assert.equal(forbidden.status, 403);
  });

  test('an administrator can deactivate, reactivate and remove users', async () => {
    const stamp = Date.now();
    const email = `managed-${stamp}@example.com`;
    const password = 'a-strong-password';
    const created = await api('POST', '/api/auth/register', {
      token,
      body: { name: 'Managed User', username: `managed-${stamp}`, email, password },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.data.user.id;

    // Logging in records last_login, which the Users list displays.
    const firstLogin = await api('POST', '/api/auth/login', { body: { email, password, captcha_token: TEST_CAPTCHA_TOKEN } });
    assert.equal(firstLogin.status, 200, firstLogin.text);
    const sessionToken = firstLogin.data.token;

    let list = await api('GET', '/api/auth/users', { token });
    let row = list.data.find((user) => user.id === id);
    assert.equal(row.is_active, true);
    assert.ok(Number.isFinite(Date.parse(row.last_login)), 'expected a last_login timestamp');

    const off = await api('PATCH', `/api/auth/users/${id}`, {
      token,
      body: { is_active: false },
    });
    assert.equal(off.status, 200, off.text);
    assert.equal(off.data.user.is_active, false);

    const blocked = await api('POST', '/api/auth/login', { body: { email, password, captcha_token: TEST_CAPTCHA_TOKEN } });
    assert.equal(blocked.status, 403, blocked.text);
    assert.equal(blocked.data.code, 'account_deactivated');

    // A session that was already signed in loses access as well.
    const staleSession = await api('GET', '/api/entities/users/list', {
      token: sessionToken,
    });
    assert.equal(staleSession.status, 403, staleSession.text);
    assert.equal(staleSession.data.code, 'account_deactivated');

    const on = await api('PATCH', `/api/auth/users/${id}`, {
      token,
      body: { is_active: true },
    });
    assert.equal(on.status, 200, on.text);
    const allowed = await api('POST', '/api/auth/login', { body: { email, password, captcha_token: TEST_CAPTCHA_TOKEN } });
    assert.equal(allowed.status, 200, allowed.text);

    // An administrator cannot lock themselves out.
    const selfOff = await api('PATCH', `/api/auth/users/${adminUser.id}`, {
      token,
      body: { is_active: false },
    });
    assert.equal(selfOff.status, 400, selfOff.text);
    const selfDelete = await api('DELETE', `/api/auth/users/${adminUser.id}`, { token });
    assert.equal(selfDelete.status, 400, selfDelete.text);

    const removed = await api('DELETE', `/api/auth/users/${id}`, { token });
    assert.equal(removed.status, 200, removed.text);

    list = await api('GET', '/api/auth/users', { token });
    assert.ok(!list.data.some((user) => user.id === id));

    const gone = await api('POST', '/api/auth/login', { body: { email, password, captcha_token: TEST_CAPTCHA_TOKEN } });
    assert.equal(gone.status, 401, gone.text);
  });

  test('an administrator can edit a user; usernames stay unique', async () => {
    const stamp = Date.now();
    const created = await api('POST', '/api/auth/register', {
      token,
      body: {
        name: 'Edit Me',
        username: `edit-me-${stamp}`,
        email: `edit-me-${stamp}@example.com`,
        // No uppercase, digits or symbols required.
        password: 'plainpassword',
      },
    });
    assert.equal(created.status, 200, created.text);
    const id = created.data.user.id;

    const updated = await api('PATCH', `/api/auth/users/${id}`, {
      token,
      body: {
        name: 'Edited Name',
        username: `edited-${stamp}`,
        email: `edited-${stamp}@example.com`,
        password: 'anotherplainpassword',
      },
    });
    assert.equal(updated.status, 200, updated.text);
    assert.equal(updated.data.user.name, 'Edited Name');
    assert.equal(updated.data.user.username, `edited-${stamp}`);
    assert.equal(updated.data.user.email, `edited-${stamp}@example.com`);
    assert.equal(updated.data.user.password_hash, undefined);

    // The old credentials stop working and the new ones sign in.
    const oldLogin = await api('POST', '/api/auth/login', {
      body: { username: `edit-me-${stamp}`, password: 'plainpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(oldLogin.status, 401, oldLogin.text);
    const newLogin = await api('POST', '/api/auth/login', {
      body: { username: `edited-${stamp}`, password: 'anotherplainpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(newLogin.status, 200, newLogin.text);

    // Another account cannot take an existing username.
    const other = await api('POST', '/api/auth/register', {
      token,
      body: {
        username: `other-${stamp}`,
        email: `other-${stamp}@example.com`,
        password: 'plainpassword',
      },
    });
    assert.equal(other.status, 200, other.text);
    const clash = await api('PATCH', `/api/auth/users/${other.data.user.id}`, {
      token,
      body: { username: `EDITED-${stamp}` },
    });
    assert.equal(clash.status, 409, clash.text);
    assert.match(clash.data.error, /Username already taken/i);

    // Editing without a password keeps the current one.
    const profileOnly = await api('PATCH', `/api/auth/users/${id}`, {
      token,
      body: { name: 'Edited Again' },
    });
    assert.equal(profileOnly.status, 200, profileOnly.text);
    const stillWorks = await api('POST', '/api/auth/login', {
      body: { username: `edited-${stamp}`, password: 'anotherplainpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(stillWorks.status, 200, stillWorks.text);
  });

  test('a signed-in user can change their own password', async () => {
    const stamp = Date.now();
    const username = `password-user-${stamp}`;
    const email = `password-user-${stamp}@example.com`;
    const created = await api('POST', '/api/auth/register', {
      token,
      body: { name: 'Password User', username, email, password: 'firstpassword' },
    });
    assert.equal(created.status, 200, created.text);

    const login = await api('POST', '/api/auth/login', {
      body: { username, password: 'firstpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(login.status, 200, login.text);
    const userToken = login.data.token;

    const anonymous = await api('POST', '/api/auth/change-password', {
      body: { current_password: 'firstpassword', new_password: 'secondpassword' },
    });
    assert.equal(anonymous.status, 401, anonymous.text);

    const wrongCurrent = await api('POST', '/api/auth/change-password', {
      token: userToken,
      body: { current_password: 'not-my-password', new_password: 'secondpassword' },
    });
    assert.equal(wrongCurrent.status, 400, wrongCurrent.text);
    assert.equal(wrongCurrent.data.code, 'invalid_current_password');
    assert.match(wrongCurrent.data.error, /incorrect/i);

    const short = await api('POST', '/api/auth/change-password', {
      token: userToken,
      body: { current_password: 'firstpassword', new_password: 'short' },
    });
    assert.equal(short.status, 400, short.text);
    assert.match(short.data.error, /at least 12 characters/);

    const unchanged = await api('POST', '/api/auth/change-password', {
      token: userToken,
      body: { current_password: 'firstpassword', new_password: 'firstpassword' },
    });
    assert.equal(unchanged.status, 400, unchanged.text);

    const changed = await api('POST', '/api/auth/change-password', {
      token: userToken,
      body: { current_password: 'firstpassword', new_password: 'secondpassword' },
    });
    assert.equal(changed.status, 200, changed.text);
    assert.ok(changed.data.token, 'expected a fresh session token');

    // Tokens issued before the change are rejected, including the one used.
    const staleSession = await api('GET', '/api/auth/me', { token: userToken });
    assert.equal(staleSession.status, 401, staleSession.text);
    const freshSession = await api('GET', '/api/auth/me', { token: changed.data.token });
    assert.equal(freshSession.status, 200, freshSession.text);

    const oldLogin = await api('POST', '/api/auth/login', {
      body: { username, password: 'firstpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(oldLogin.status, 401, oldLogin.text);

    const newLogin = await api('POST', '/api/auth/login', {
      body: { email, password: 'secondpassword', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(newLogin.status, 200, newLogin.text);
  });
});

describe('file uploads', () => {
  const uploadFile = async (name, content, type = 'text/plain') => {
    const form = new FormData();
    form.append('file', new Blob([content], { type }), name);
    const response = await fetch(`${stack.apiUrl}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    return { status: response.status, data: await response.json() };
  };

  test('an uploaded file is stored, listed and downloadable', async () => {
    const created = await uploadFile('Sample Brief.txt', 'hello world');
    assert.equal(created.status, 200, JSON.stringify(created.data));
    assert.equal(created.data.original_name, 'Sample-Brief.txt');
    assert.match(created.data.file_name, /^[0-9a-f-]{36}--Sample-Brief\.txt$/);

    const download = await fetch(`${stack.apiUrl}${created.data.file_url}`);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), 'hello world');

    const list = await api('GET', '/api/upload/files', { token });
    assert.equal(list.status, 200, list.text);
    const entry = list.data.find((file) => file.name === created.data.file_name);
    assert.ok(entry, 'uploaded file should be listed');
    assert.equal(entry.original_name, 'Sample-Brief.txt');
    assert.equal(entry.url, created.data.file_url);
    assert.ok(entry.size > 0);

    const anonymous = await api('GET', '/api/upload/files');
    assert.equal(anonymous.status, 401);

    const removed = await api(
      'DELETE',
      `/api/upload/files/${encodeURIComponent(created.data.file_name)}`,
      { token }
    );
    assert.equal(removed.status, 200, removed.text);
    const gone = await fetch(`${stack.apiUrl}${created.data.file_url}`);
    assert.equal(gone.status, 404);
    const again = await api(
      'DELETE',
      `/api/upload/files/${encodeURIComponent(created.data.file_name)}`,
      { token }
    );
    assert.equal(again.status, 404);
  });

  test('executable types are rejected with a clear message', async () => {
    const rejected = await uploadFile('payload.html', '<script>alert(1)</script>', 'text/html');
    assert.equal(rejected.status, 400);
    assert.match(rejected.data.error, /Unsupported file type/);
  });
});

describe('entity reads and access control', () => {
  test('public content collections are readable without a token', async () => {
    for (const entity of ['services', 'industries', 'process_steps', 'faqs', 'testimonials', 'announcements', 'site_content']) {
      const response = await api('GET', `/api/entities/${entity}/list`);
      assert.equal(response.status, 200, `${entity}: ${response.text}`);
      assert.ok(Array.isArray(response.data));
    }
  });

  test('private collections require a token', async () => {
    for (const entity of ['users', 'audit_logs', 'contact_submissions']) {
      const anonymous = await api('GET', `/api/entities/${entity}/list`);
      assert.equal(anonymous.status, 401, `${entity} should be private`);

      const authenticated = await api('GET', `/api/entities/${entity}/list`, { token });
      assert.equal(authenticated.status, 200, `${entity}: ${authenticated.text}`);
    }
  });

  test('user listings never expose password hashes', async () => {
    const response = await api('GET', '/api/entities/users/list', { token });
    assert.equal(response.status, 200);
    assert.ok(response.data.length >= 1);
    for (const user of response.data) {
      assert.equal(user.password, undefined);
      assert.equal(user.password_hash, undefined);
    }
  });

  test('unknown entities and ids return 404', async () => {
    const entity = await api('GET', '/api/entities/not_a_collection/list');
    assert.equal(entity.status, 404);

    const id = await api('GET', '/api/entities/services/does-not-exist');
    assert.equal(id.status, 404);
  });
});

describe('entity writes', () => {
  test('anonymous writes are rejected', async () => {
    const response = await api('POST', '/api/entities/services', { body: { title: 'nope' } });
    assert.equal(response.status, 401);
  });

  test('create, read, order, filter and delete', async () => {
    const marker = `API-${Date.now()}`;
    const created = [];
    for (const [index, order] of [[0, 20], [1, 5], [2, 10]]) {
      const response = await api('POST', '/api/entities/services', {
        token,
        body: { title: `${marker}-${index}`, display_order: order, is_active: true },
      });
      assert.equal(response.status, 201, response.text);
      assert.ok(response.data.id);
      assert.ok(response.data._rev);
      created.push(response.data);
    }

    const list = await api('GET', '/api/entities/services/list');
    const mine = list.data.filter((doc) => doc.title.startsWith(marker));
    assert.equal(mine.length, 3);

    const ordered = await api(
      'GET',
      `/api/entities/services/list?orderBy=display_order&limit=2`
    );
    assert.equal(ordered.status, 200);
    assert.ok(ordered.data.length <= 2);
    assert.deepEqual(
      ordered.data.map((doc) => doc.display_order),
      ordered.data.map((doc) => doc.display_order).slice().sort((a, b) => a - b)
    );

    const filtered = await api('POST', '/api/entities/services/filter', {
      body: { title: marker.toLowerCase() },
    });
    assert.equal(filtered.status, 200);
    assert.equal(filtered.data.filter((doc) => doc.title.startsWith(marker)).length, 3);

    const single = await api('GET', `/api/entities/services/${created[0].id}`);
    assert.equal(single.status, 200);
    assert.equal(single.data.id, created[0].id);

    const removed = await api('DELETE', `/api/entities/services/${created[0].id}`, { token });
    assert.equal(removed.status, 200);

    const gone = await api('GET', `/api/entities/services/${created[0].id}`);
    assert.equal(gone.status, 404);
  });

  test('invalid documents are rejected with 422', async () => {
    const response = await api('POST', '/api/entities/services', {
      token,
      body: { description: 'missing a title' },
    });
    assert.equal(response.status, 422);
    assert.equal(response.data.code, 'validation_failed');
  });

  test('stale revisions return 409 and do not overwrite', async () => {
    const created = await api('POST', '/api/entities/announcements', {
      token,
      body: { title: 'Conflict API test', message: 'initial', color: 'info' },
    });
    assert.equal(created.status, 201);

    const stale = await api('PUT', `/api/entities/announcements/${created.data.id}`, {
      token,
      body: { message: 'stale write', _rev: '1-not-a-real-revision' },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.code, 'conflict');

    const updated = await api('PUT', `/api/entities/announcements/${created.data.id}`, {
      token,
      body: { message: 'current write' },
    });
    assert.equal(updated.status, 200);
    assert.notEqual(updated.data._rev, created.data._rev);

    const readBack = await api('GET', `/api/entities/announcements/${created.data.id}`);
    assert.equal(readBack.data.message, 'current write');
  });
});

describe('login rate limiting', () => {
  test('repeated failures are blocked with 429 and Retry-After', async () => {
    const username = `rate-${Date.now()}`;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const response = await api('POST', '/api/auth/login', {
        body: { username, password: 'wrong-password', captcha_token: TEST_CAPTCHA_TOKEN },
      });
      assert.equal(response.status, 401, `attempt ${attempt + 1}: ${response.text}`);
    }

    const blocked = await api('POST', '/api/auth/login', {
      body: { username, password: 'wrong-password', captcha_token: TEST_CAPTCHA_TOKEN },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.data.code, 'rate_limited');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  });

  test('a locked account does not block other accounts', async () => {
    const response = await api('POST', '/api/auth/login', {
      body: {
      username: stack.adminApp.username,
      password: stack.adminApp.password,
      captcha_token: TEST_CAPTCHA_TOKEN,
    },
    });
    assert.equal(response.status, 200);
    token = response.data.token;
  });

  test('a successful login resets the counter', async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const failure = await api('POST', '/api/auth/login', {
        body: {
          username: stack.adminApp.username,
          password: 'wrong-password',
          captcha_token: TEST_CAPTCHA_TOKEN,
        },
      });
      assert.equal(failure.status, 401);
    }

    const success = await api('POST', '/api/auth/login', {
      body: {
      username: stack.adminApp.username,
      password: stack.adminApp.password,
      captcha_token: TEST_CAPTCHA_TOKEN,
    },
    });
    assert.equal(success.status, 200);

    const afterReset = await api('POST', '/api/auth/login', {
      body: {
        username: stack.adminApp.username,
        password: 'wrong-password',
        captcha_token: TEST_CAPTCHA_TOKEN,
      },
    });
    assert.equal(afterReset.status, 401, 'counter should have been reset by the success');
  });
});

