'use strict';
/**
 * Email personalization: recipient variables and uploaded-file placeholders
 * (which become attachments, not links).
 */
const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { personalize, referencedFiles, attachmentsFor } = require('../../server/lib/mailer');

const UPLOADS_DIR = path.join(__dirname, '..', '..', 'server', 'uploads');
const FILE = '3f0c9f1a-6a1e-4a0f-9c53-1f0a2b3c4d5e--Q3-Brief.pdf';
const FILE_PATH = path.join(UPLOADS_DIR, FILE);

after(() => {
  fs.rmSync(FILE_PATH, { force: true });
});

describe('email personalization', () => {
  test('recipient variables are filled per recipient', () => {
    const out = personalize('Hi {{first_name}} ({{company}} / {{email}})', {
      name: 'Jane Doe',
      company: 'Acme',
      email: 'jane@acme.test',
    });
    assert.equal(out, 'Hi Jane (Acme / jane@acme.test)');
  });

  test('a file placeholder becomes the attached file name, not a link', () => {
    const out = personalize(`Brochure: {{file:${FILE}}}`, { name: 'Jane' });
    assert.equal(out, 'Brochure: Q3-Brief.pdf');
    assert.ok(!out.includes('/uploads/'));
  });

  test('the template attachment placeholder becomes the file name', () => {
    const out = personalize(
      'Brochure: {{attachment}} / {{ attachment }}',
      { name: 'Jane' },
      FILE
    );
    assert.equal(out, 'Brochure: Q3-Brief.pdf / Q3-Brief.pdf');
  });

  test('an attachment placeholder without a file is empty, never literal', () => {
    assert.equal(personalize('Brochure: {{attachment}}', {}), 'Brochure: ');
  });

  test('placeholders are reduced to a single path segment', () => {
    const out = personalize('{{file:../../etc/passwd}}', {});
    assert.equal(out, 'passwd');
    assert.deepEqual(referencedFiles('{{file:../../etc/passwd}}'), ['passwd']);
  });

  test('referenced files are collected once per message', () => {
    const names = referencedFiles(
      `{{file:${FILE}}}`,
      `Again {{ file : ${FILE} }} and {{file:${FILE}}}`,
      '{{name}}'
    );
    assert.deepEqual(names, [FILE]);
  });

  test('existing uploads become nodemailer attachments', () => {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    fs.writeFileSync(FILE_PATH, 'pdf bytes');
    const attachments = attachmentsFor(referencedFiles(`{{file:${FILE}}} {{file:missing--Gone.pdf}}`));
    assert.deepEqual(attachments, [{ filename: 'Q3-Brief.pdf', path: FILE_PATH }]);
  });

  test('missing files are skipped instead of failing the send', () => {
    assert.deepEqual(attachmentsFor(['no-such--file.pdf']), []);
  });
});
