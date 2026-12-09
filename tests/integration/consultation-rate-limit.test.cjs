'use strict';
/**
 * Per-IP rate limiting for public consultation submissions.
 *
 * The limit is configured to 3 for this stack; failed CAPTCHA attempts count
 * too, so a bot cannot brute-force the challenge from one address.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { startStack } = require('./harness.cjs');

let stack;
const MAX = 3;

before(async () => {
  Object.assign(process.env, {
    CONSULTATION_RATE_LIMIT_MAX: String(MAX),
    CONSULTATION_RATE_LIMIT_WINDOW_MS: '60000',
  });
  stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
});

async function submit() {
  const form = new FormData();
  form.append('name', 'Rate Limit Tester');
  form.append('email', 'rate@example.com');
  form.append('message', 'Too many of these.');
  return fetch(`${stack.apiUrl}/api/email/send`, { method: 'POST', body: form });
}

describe('consultation rate limiting', () => {
  test(`allows ${MAX} attempts per IP then answers 429 with Retry-After`, async () => {
    for (let i = 0; i < MAX; i += 1) {
      const response = await submit();
      assert.notEqual(response.status, 429, `attempt ${i + 1} should not be limited`);
      await response.text();
    }

    const limited = await submit();
    const body = await limited.json();
    assert.equal(limited.status, 429);
    assert.equal(body.code, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
  });
});
