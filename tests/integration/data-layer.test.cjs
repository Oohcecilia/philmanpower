'use strict';
/**
 * CouchDB data-access layer integration tests.
 *
 * Runs against a real CouchDB container with the real bootstrap, design
 * document, validation function and least-privilege account.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { startStack, basicAuth } = require('./harness.cjs');

let stack;
let db;
let passwords;

before(async () => {
  stack = await startStack();
  db = require('../../server/db');
  passwords = require('../../server/lib/passwords');
}, { timeout: 180000 });

after(async () => {
  await stack?.stop();
});

async function couchRequest(method, route, { role = 'admin', body } = {}) {
  const credentials = role === 'admin' ? stack.admin : stack.app;
  const headers = {
    accept: 'application/json',
    authorization: basicAuth(credentials.username, credentials.password),
  };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${stack.couchUrl}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

describe('data layer', () => {
  test('create assigns ids/timestamps, coerces fields and drops protected keys', async () => {
    const services = db.getEntity('services');
    const doc = await services.create({
      title: 'Layer Test Service',
      description: 'created by tests',
      display_order: '7',
      is_active: 'true',
      _id: 'hijacked',
      id: 'hijacked',
      entity: 'users',
      password: 'should-be-dropped',
    });

    assert.equal(typeof doc.id, 'string');
    assert.ok(doc.id.length > 0);
    assert.match(doc._rev, /^1-/);
    assert.equal(doc.entity, undefined);
    assert.equal(doc.password, undefined);
    assert.equal(doc.display_order, 7);
    assert.equal(doc.is_active, true);
    assert.ok(!Number.isNaN(Date.parse(doc.created_date)));

    const raw = await couchRequest('GET', `/${stack.database}/${encodeURIComponent(doc.id)}`);
    assert.equal(raw.status, 200);
    assert.equal(raw.data._id, doc.id);
    assert.equal(raw.data.entity, 'services');
  });

  test('list supports ordering and limits; filter matches legacy semantics', async () => {
    const industries = db.getEntity('industries');
    const marker = `Order-${Date.now()}`;
    const created = [];
    for (const [index, order] of [[0, 30], [1, 10], [2, 20]]) {
      created.push(
        await industries.create({
          title: `${marker}-${index}`,
          display_order: order,
          is_active: index !== 2,
        })
      );
    }

    const listed = await industries.list('display_order');
    const mine = listed.filter((doc) => doc.title.startsWith(marker));
    assert.deepEqual(mine.map((doc) => doc.display_order), [10, 20, 30]);

    const limited = await industries.list('display_order', 2);
    assert.ok(limited.length <= 2);

    const descending = await industries.list('-display_order');
    const mineDesc = descending.filter((doc) => doc.title.startsWith(marker));
    assert.deepEqual(mineDesc.map((doc) => doc.display_order), [30, 20, 10]);

    const active = await industries.filter({ is_active: 'true' });
    assert.ok(active.every((doc) => doc.is_active !== false));
    assert.ok(active.some((doc) => doc.title === `${marker}-0`));
    assert.ok(!active.some((doc) => doc.title === `${marker}-2`));

    const substring = await industries.filter({ title: marker.toLowerCase() });
    assert.equal(substring.filter((doc) => doc.title.startsWith(marker)).length, 3);
  });

  test('get enforces entity isolation', async () => {
    const services = db.getEntity('services');
    const doc = await services.create({ title: 'Isolation check' });

    await assert.rejects(
      () => db.getEntity('faqs').get(doc.id),
      (err) => err.statusCode === 404 && err.code === 'not_found'
    );
  });

  test('update merges changes and advances the revision', async () => {
    const services = db.getEntity('services');
    const created = await services.create({ title: 'Before update', description: 'keep me' });

    const updated = await services.update(created.id, { title: 'After update' });
    assert.equal(updated.title, 'After update');
    assert.equal(updated.description, 'keep me');
    assert.notEqual(updated._rev, created._rev);
    assert.equal(updated.id, created.id);

    const reread = await services.get(created.id);
    assert.equal(reread.title, 'After update');
    assert.equal(reread._rev, updated._rev);
  });

  test('stale revisions are rejected, never overwritten', async () => {
    const services = db.getEntity('services');
    const created = await services.create({ title: 'Conflict base' });
    const updated = await services.update(created.id, { title: 'Conflict winner' });

    await assert.rejects(
      () => services.update(created.id, { title: 'stale write', _rev: created._rev }),
      (err) =>
        err.statusCode === 409 &&
        err.code === 'conflict' &&
        typeof err.currentRev === 'string'
    );

    const reread = await services.get(created.id);
    assert.equal(reread.title, 'Conflict winner');
    assert.equal(reread._rev, updated._rev);
  });

  test('concurrent updates produce exactly one winner', async () => {
    const services = db.getEntity('services');
    const created = await services.create({ title: 'Concurrent base' });

    const results = await Promise.allSettled([
      services.update(created.id, { title: 'writer A' }),
      services.update(created.id, { title: 'writer B' }),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.statusCode, 409);

    const reread = await services.get(created.id);
    assert.ok(['writer A', 'writer B'].includes(reread.title));
  });

  test('delete removes the document', async () => {
    const services = db.getEntity('services');
    const created = await services.create({ title: 'Delete me' });
    await services.delete(created.id);

    await assert.rejects(
      () => services.get(created.id),
      (err) => err.statusCode === 404
    );
  });

  test('validation rejects incomplete documents', async () => {
    const services = db.getEntity('services');
    await assert.rejects(
      () => services.create({ description: 'no title here' }),
      (err) => err.statusCode === 422 && err.code === 'validation_failed'
    );

    const users = db.getEntity('users');
    await assert.rejects(
      () =>
        users.create({
          username: 'bad-role',
          password_hash: '$2a$12$abcdefghijklmnopqrstuv',
          role: 'superuser',
        }),
      (err) => err.statusCode === 422
    );
  });

  test('users require a hash, never store plaintext, and are unique', async () => {
    const users = db.getEntity('users');
    const hash = await passwords.hash('integration-password');

    const created = await users.create({
      username: `unique-${Date.now()}`,
      email: `unique-${Date.now()}@example.com`,
      role: 'editor',
      password: 'plaintext-should-be-dropped',
      password_hash: hash,
    });
    assert.equal(created.password, undefined);
    assert.equal(created.password_hash, undefined);

    const raw = await couchRequest('GET', `/${stack.database}/${encodeURIComponent(created.id)}`);
    assert.equal(raw.data.password, undefined);
    assert.equal(raw.data.password_hash, hash);

    await assert.rejects(
      () =>
        users.create({
          username: created.username,
          email: `other-${Date.now()}@example.com`,
          password_hash: hash,
        }),
      (err) => err.statusCode === 409 && /username/i.test(err.message)
    );

    await assert.rejects(
      () =>
        users.create({
          username: `other-${Date.now()}`,
          email: created.email,
          password_hash: hash,
        }),
      (err) => err.statusCode === 409 && /email/i.test(err.message)
    );
  });
});

describe('CouchDB-enforced security', () => {
  test('anonymous access to the database is rejected', async () => {
    const response = await fetch(`${stack.couchUrl}/${stack.database}`);
    assert.equal(response.status, 401);
  });

  test('the design document rejects invalid documents server-side', async () => {
    const response = await couchRequest('POST', `/${stack.database}`, {
      body: { _id: `invalid-${Date.now()}`, foo: 'bar' },
    });
    assert.equal(response.status, 403);
    assert.equal(response.data.reason, 'document.entity is required');
  });

  test('plaintext password fields are rejected server-side', async () => {
    const id = `plaintext-${Date.now()}`;
    const response = await couchRequest('PUT', `/${stack.database}/${encodeURIComponent(id)}`, {
      body: {
        _id: id,
        id,
        entity: 'users',
        username: 'plaintext-probe',
        created_date: new Date().toISOString(),
        password: 'plaintext',
      },
    });
    assert.equal(response.status, 403);
    assert.match(response.data.reason, /plaintext password/i);
  });

  test('the backend account cannot write design documents', async () => {
    const response = await couchRequest('PUT', `/${stack.database}/_design/evil`, {
      role: 'app',
      body: { views: {} },
    });
    assert.equal(response.status, 403);
  });

  test('the backend account cannot read the CouchDB user database', async () => {
    const response = await couchRequest('GET', '/_users', { role: 'app' });
    assert.ok([401, 403].includes(response.status), `unexpected status ${response.status}`);
  });
});
