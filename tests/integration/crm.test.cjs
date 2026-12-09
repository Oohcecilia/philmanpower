'use strict';
/**
 * Campaign & contact management integration tests.
 *
 * Runs the real Express server and CouchDB (via the shared harness) through the
 * complete admin workflow: create contacts, import CSV rows, group and merge,
 * resolve deduplicated recipients, then record a campaign send.
 */
const { after, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const { startStack, requestJson, waitFor, TEST_CAPTCHA_TOKEN } = require('./harness.cjs');
const { startFakeSmtp } = require('./fake-smtp.cjs');

let stack;
let smtp;
let token;
let editorToken;
let loggedCampaignId;
const stamp = Date.now();

// Transient-failure simulation: the first delivery attempt to this address is
// answered with 451 and must be retried automatically.
const TRANSIENT_EMAIL = 'retry-once@example.com';

before(async () => {
  smtp = await startFakeSmtp({
    reject: (email) => email === 'bob@example.com',
    defer: (email, attempt) =>
      email === TRANSIENT_EMAIL && attempt === 1 ? '451 4.3.0 try again later' : null,
  });
  Object.assign(process.env, {
    // The server child loads the project .env (dotenv never overrides existing
    // keys), so explicitly pin the mail configuration to this fake server and
    // keep the real provider credentials out of the test run.
    SMTP_PROVIDER: 'custom',
    SMTP_USER: '',
    SMTP_USERNAME: '',
    SMTP_PASSWORD: '',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(smtp.port),
    SMTP_SECURE: 'false',
    SMTP_ALLOW_INSECURE: 'true',
    SMTP_FROM: 'PhilManPower <hello@example.com>',
    SMTP_SEND_CONCURRENCY: '2',
    SMTP_SEND_RETRIES: '2',
    SMTP_RETRY_DELAY_MS: '10',
    SMTP_CONNECTION_TIMEOUT_MS: '5000',
    SMTP_GREETING_TIMEOUT_MS: '5000',
    SMTP_SOCKET_TIMEOUT_MS: '10000',
  });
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

  const editorCreate = await requestJson(stack.apiUrl, 'POST', '/api/auth/register', {
    token,
    body: {
      email: `editor-${stamp}@example.com`,
      username: `editor-${stamp}`,
      password: 'EditorPassword123!',
      role: 'editor',
    },
  });
  assert.equal(editorCreate.status, 200, editorCreate.text);

  const editorLogin = await requestJson(stack.apiUrl, 'POST', '/api/auth/login', {
    body: {
      username: `editor-${stamp}`,
      password: 'EditorPassword123!',
      captcha_token: TEST_CAPTCHA_TOKEN,
    },
  });
  assert.equal(editorLogin.status, 200, editorLogin.text);
  editorToken = editorLogin.data.token;
}, { timeout: 180000 });

after(async () => {
  await stack?.stop();
  await smtp?.close();
});

const api = (method, route, options = {}) =>
  requestJson(stack.apiUrl, method, route, { token, ...options });

describe('CRM access control', () => {
  test('anonymous callers are rejected', async () => {
    const response = await requestJson(stack.apiUrl, 'GET', '/api/crm/contacts');
    assert.equal(response.status, 401);
  });

  test('non-admin users are forbidden on CRM and generic entity routes', async () => {
    const list = await requestJson(stack.apiUrl, 'GET', '/api/crm/contacts', { token: editorToken });
    assert.equal(list.status, 403);

    const create = await requestJson(stack.apiUrl, 'POST', '/api/crm/contacts', {
      token: editorToken,
      body: { name: 'Nope', email: 'nope@example.com' },
    });
    assert.equal(create.status, 403);

    const generic = await requestJson(stack.apiUrl, 'GET', '/api/entities/contacts/list', {
      token: editorToken,
    });
    assert.equal(generic.status, 403);

    const mailStatus = await requestJson(stack.apiUrl, 'GET', '/api/crm/mail/status', {
      token: editorToken,
    });
    assert.equal(mailStatus.status, 403);

    // Even an administrator cannot bypass the CRM validation via the generic route.
    const bypass = await requestJson(stack.apiUrl, 'POST', '/api/entities/contacts', {
      token,
      body: { name: 'Bypass', email: 'bypass@example.com' },
    });
    assert.equal(bypass.status, 400);
  });
});

describe('SMTP status and test email', () => {
  test('the test-email endpoint is administrator-only', async () => {
    const anonymous = await requestJson(stack.apiUrl, 'POST', '/api/crm/mail/test', {
      body: { to: 'alice@example.com' },
    });
    assert.equal(anonymous.status, 401);

    const editor = await requestJson(stack.apiUrl, 'POST', '/api/crm/mail/test', {
      token: editorToken,
      body: { to: 'alice@example.com' },
    });
    assert.equal(editor.status, 403);
  });

  test('rejects an invalid test recipient', async () => {
    const invalid = await api('POST', '/api/crm/mail/test', { body: { to: 'not-an-address' } });
    assert.equal(invalid.status, 422);
    assert.match(invalid.data.error, /valid recipient/i);
  });

  test('status reports the resolved provider without credentials', async () => {
    const status = await api('GET', '/api/crm/mail/status');
    assert.equal(status.status, 200, status.text);
    assert.equal(status.data.configured, true);
    assert.equal(status.data.provider, 'custom');
    assert.equal(status.data.host, '127.0.0.1');
    assert.equal(status.data.port, smtp.port);
    assert.equal(status.data.encryption, 'none');
    assert.equal(status.data.auth_configured, false);
    assert.equal(status.data.from, 'PhilManPower <hello@example.com>');
    assert.ok(Array.isArray(status.data.providers));
    assert.ok(status.data.providers.some((preset) => preset.key === 'gmail'));
    assert.ok(
      !Object.keys(status.data).some((key) => /password|secret|pass$/i.test(key)),
      'status must not expose credential fields'
    );
  });

  test('sends one real message and only reports success once accepted', async () => {
    const before = smtp.messages.length;
    const sent = await api('POST', '/api/crm/mail/test', { body: { to: 'ops@example.com' } });
    assert.equal(sent.status, 200, sent.text);
    assert.equal(sent.data.success, true);
    assert.equal(sent.data.to, 'ops@example.com');
    assert.ok(sent.data.message_id, 'expected a message id from the SMTP server');
    assert.equal(smtp.messages.length, before + 1);
    assert.ok(smtp.messages[before].to.includes('ops@example.com'));
    assert.match(smtp.messages[before].raw, /Subject: .*SMTP test/);
  });
});

describe('contacts', () => {
  let alice;

  test('normalises email addresses and enforces uniqueness', async () => {
    const created = await api('POST', '/api/crm/contacts', {
      body: { name: '  Alice Admin ', email: '  Alice@Example.COM  ', company: 'Acme' },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data.name, 'Alice Admin');
    assert.equal(created.data.email, 'alice@example.com');
    assert.equal(created.data.email_normalized, 'alice@example.com');
    alice = created.data;

    const duplicate = await api('POST', '/api/crm/contacts', {
      body: { name: 'Alice Again', email: 'ALICE@example.com' },
    });
    assert.equal(duplicate.status, 409);

    const invalid = await api('POST', '/api/crm/contacts', {
      body: { name: 'No At Sign', email: 'not-an-email' },
    });
    assert.equal(invalid.status, 422);
  });

  test('concurrent creation of the same email yields exactly one contact', async () => {
    const payload = { name: 'Race Condition', email: `race-${stamp}@example.com` };
    const [a, b] = await Promise.all([
      api('POST', '/api/crm/contacts', { body: payload }),
      api('POST', '/api/crm/contacts', { body: payload }),
    ]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    assert.deepEqual(statuses, [201, 409]);
  });

  test('changing a contact email keeps the record and rejects collisions', async () => {
    const group = await api('POST', '/api/crm/groups', { body: { name: `Email edits ${stamp}` } });
    assert.equal(group.status, 201, group.text);

    const carol = await api('POST', '/api/crm/contacts', {
      body: { name: 'Carol', email: `carol-${stamp}@example.com`, group_ids: [group.data.id] },
    });
    assert.equal(carol.status, 201, carol.text);

    const moved = await api('PUT', `/api/crm/contacts/${carol.data.id}`, {
      body: { email: `  CAROL.NEW-${stamp}@Example.com ` },
    });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(moved.data.email, `carol.new-${stamp}@example.com`);
    assert.notEqual(moved.data.id, carol.data.id);
    assert.deepEqual(moved.data.group_ids, [group.data.id]);

    const oldLookup = await api('GET', `/api/crm/contacts/${carol.data.id}`);
    assert.equal(oldLookup.status, 404);

    const other = await api('POST', '/api/crm/contacts', {
      body: { name: 'Other', email: `other-${stamp}@example.com` },
    });
    const collision = await api('PUT', `/api/crm/contacts/${moved.data.id}`, {
      body: { email: other.data.email },
    });
    assert.equal(collision.status, 409);

    await api('DELETE', `/api/crm/contacts/${moved.data.id}`);
    await api('DELETE', `/api/crm/contacts/${other.data.id}`);
    await api('DELETE', `/api/crm/groups/${group.data.id}`);
  });
});

describe('CSV import and groups', () => {
  let template;
  let groupA;
  let groupB;
  let bob;
  let importRows;

  test('templates can be created, duplicated and updated', async () => {
    const created = await api('POST', '/api/crm/templates', {
      body: {
        name: `Outreach ${stamp}`,
        subject: 'Hello {{name}}',
        body: 'Hi {{name}}, opportunities at {{company}}.',
        sender_name: 'PhilManPower',
        sender_email: 'team@example.com',
      },
    });
    assert.equal(created.status, 201, created.text);
    template = created.data;

    const duplicate = await api('POST', `/api/crm/templates/${template.id}/duplicate`);
    assert.equal(duplicate.status, 201, duplicate.text);
    assert.match(duplicate.data.name, /\(copy\)$/);

    const updated = await api('PUT', `/api/crm/templates/${duplicate.data.id}`, {
      body: { subject: 'Updated subject' },
    });
    assert.equal(updated.data.subject, 'Updated subject');
    assert.equal(updated.data.body, template.body);

    await api('DELETE', `/api/crm/templates/${duplicate.data.id}`);
  });

  test('a template owns its uploaded attachment and can replace or remove it', async () => {
    const form = new FormData();
    form.append(
      'file',
      new Blob([Buffer.from('%PDF-1.4\nQ3 brief\n')], { type: 'application/pdf' }),
      'Q3-Brief.pdf'
    );
    const uploadResponse = await fetch(`${stack.apiUrl}/api/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploadResponse.status, 200);
    const upload = await uploadResponse.json();
    assert.match(upload.file_name, /--Q3-Brief\.pdf$/);

    const created = await api('POST', '/api/crm/templates', {
      body: {
        name: `With file ${stamp}`,
        subject: 'Your brochure',
        body: 'Hello {{name}},\n\n{{attachment}}',
        attachment_name: upload.file_name,
        attachment_original_name: upload.original_name,
      },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data.attachment_name, upload.file_name);
    assert.equal(created.data.attachment_original_name, 'Q3-Brief.pdf');

    const duplicate = await api('POST', `/api/crm/templates/${created.data.id}/duplicate`);
    assert.equal(duplicate.status, 201, duplicate.text);
    assert.equal(duplicate.data.attachment_name, upload.file_name);

    // Unknown files can never be attached to a template.
    const bogus = await api('POST', '/api/crm/templates', {
      body: {
        name: `Bogus ${stamp}`,
        subject: 'Nope',
        body: 'Nope',
        attachment_name: 'not-an-upload.pdf',
      },
    });
    assert.equal(bogus.status, 422, bogus.text);

    // The file stays while the duplicate still references it...
    await api('DELETE', `/api/crm/templates/${duplicate.data.id}`);
    let files = await api('GET', '/api/upload/files');
    assert.ok(files.data.some((file) => file.name === upload.file_name));

    // ...and is released once the last template detaches it.
    const detached = await api('PUT', `/api/crm/templates/${created.data.id}`, {
      body: { attachment_name: '' },
    });
    assert.equal(detached.status, 200, detached.text);
    assert.equal(detached.data.attachment_name, '');
    files = await api('GET', '/api/upload/files');
    assert.ok(!files.data.some((file) => file.name === upload.file_name), 'file should be released');

    await api('DELETE', `/api/crm/templates/${created.data.id}`);
  });

  test('preview reports new, existing, duplicate, invalid and skipped rows', async () => {
    importRows = [
      { row_number: 2, name: 'Alice Again', email: ' ALICE@example.com ', company: 'Acme' },
      {
        row_number: 3,
        name: 'Bob Brown',
        email: 'bob@example.com',
        company: 'Beta GmbH',
        position: 'CTO',
        phone: '+49 123',
        department: 'Engineering',
        custom_fields: { Industry: 'Technology', 'Lead source': 'Trade fair' },
      },
      { row_number: 4, name: 'Bob Duplicate', email: 'BOB@example.com' },
      { row_number: 5, name: 'No Email', email: '' },
      { row_number: 6, name: '', email: 'missing-name@example.com' },
      { row_number: 7, name: '', email: '', company: '' },
    ];

    const preview = await api('POST', '/api/crm/contacts/import/preview', {
      body: { rows: importRows, group_name: `Trade Fair ${stamp}` },
    });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(preview.data.stats, {
      total: 6,
      successful: 1,
      existing: 1,
      file_duplicate: 1,
      duplicate: 2,
      invalid: 2,
      skipped: 1,
      assigned: 0,
    });
    assert.equal(preview.data.rows.filter((r) => r.status === 'new').length, 1);
  });

  test('import creates one contact per email, assigns existing contacts and keeps custom fields', async () => {
    const result = await api('POST', '/api/crm/contacts/import', {
      body: { rows: importRows, group_name: `Trade Fair ${stamp}`, source: 'CSV: fair.csv' },
    });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.data.stats.successful, 1);
    assert.equal(result.data.stats.existing, 1);
    assert.equal(result.data.stats.assigned, 1);
    assert.equal(result.data.group.name, `Trade Fair ${stamp}`);
    groupA = result.data.group;

    const { data: contacts } = await api('GET', '/api/crm/contacts?search=bob@example.com');
    assert.equal(contacts.length, 1);
    bob = contacts[0];
    assert.equal(bob.name, 'Bob Brown');
    assert.equal(bob.company, 'Beta GmbH');
    assert.equal(bob.position, 'CTO');
    assert.deepEqual(bob.custom_fields, { Industry: 'Technology', 'Lead source': 'Trade fair' });
    assert.deepEqual(bob.group_ids, [groupA.id]);

    const alice = await api('GET', '/api/crm/contacts?search=alice@example.com');
    assert.deepEqual(alice.data[0].group_ids, [groupA.id]);
  });

  test('re-importing the same emails from another file creates no new contacts', async () => {
    const beforeCount = (await api('GET', '/api/crm/contacts')).data.length;
    const result = await api('POST', '/api/crm/contacts/import', {
      body: { rows: importRows, group_name: `Second file ${stamp}`, source: 'CSV: second.csv' },
    });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.data.stats.successful, 0);
    assert.equal(result.data.stats.existing, 2);
    assert.equal(result.data.stats.file_duplicate, 1);
    assert.equal(result.data.stats.assigned, 2);

    groupB = result.data.group;
    const afterCount = (await api('GET', '/api/crm/contacts')).data.length;
    assert.equal(afterCount, beforeCount);

    const bobNow = (await api('GET', '/api/crm/contacts?search=bob@example.com')).data[0];
    assert.deepEqual(new Set(bobNow.group_ids), new Set([groupA.id, groupB.id]));
  });

  test('groups can be renamed, merged and deleted without losing contacts', async () => {
    const a = await api('POST', '/api/crm/groups', { body: { name: `Merge A ${stamp}` } });
    const b = await api('POST', '/api/crm/groups', { body: { name: `Merge B ${stamp}` } });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);

    const carol = await api('POST', '/api/crm/contacts', {
      body: { name: 'Carol Merge', email: `carol-merge-${stamp}@example.com`, group_ids: [a.data.id, b.data.id] },
    });
    const dave = await api('POST', '/api/crm/contacts', {
      body: { name: 'Dave Merge', email: `dave-merge-${stamp}@example.com`, group_ids: [b.data.id] },
    });
    assert.equal(carol.status, 201);
    assert.equal(dave.status, 201);

    const duplicateName = await api('POST', '/api/crm/groups', { body: { name: `merge b ${stamp}` } });
    assert.equal(duplicateName.status, 409);

    const referencingCampaign = await api('POST', '/api/crm/campaigns', {
      body: { name: `Group refs ${stamp}`, group_ids: [b.data.id] },
    });
    assert.equal(referencingCampaign.status, 201, referencingCampaign.text);

    const merged = await api('POST', '/api/crm/groups/merge', {
      body: { target_id: a.data.id, source_ids: [b.data.id] },
    });
    assert.equal(merged.status, 200, merged.text);
    assert.equal(merged.data.moved, 2);
    assert.equal(merged.data.deleted, 1);
    assert.equal(merged.data.campaigns_updated, 1);

    const remappedCampaign = await api('GET', `/api/crm/campaigns/${referencingCampaign.data.id}`);
    assert.deepEqual(remappedCampaign.data.group_ids, [a.data.id]);

    const groupsAfterMerge = await api('GET', '/api/crm/groups');
    assert.equal(groupsAfterMerge.status, 200);
    assert.ok(!groupsAfterMerge.data.some((g) => g.id === b.data.id));

    const renamed = await api('PUT', `/api/crm/groups/${a.data.id}`, {
      body: { name: `Renamed ${stamp}` },
    });
    assert.equal(renamed.status, 200, renamed.text);

    const carolAfter = await api('GET', `/api/crm/contacts/${carol.data.id}`);
    assert.deepEqual(carolAfter.data.group_ids, [a.data.id]);

    const deleted = await api('DELETE', `/api/crm/groups/${a.data.id}`);
    assert.equal(deleted.status, 200);
    assert.equal(deleted.data.contacts_updated, 2);

    const carolFinal = await api('GET', `/api/crm/contacts/${carol.data.id}`);
    assert.deepEqual(carolFinal.data.group_ids, []);
    assert.equal(carolFinal.data.email, `carol-merge-${stamp}@example.com`);

    const campaignAfterDelete = await api('GET', `/api/crm/campaigns/${referencingCampaign.data.id}`);
    assert.deepEqual(campaignAfterDelete.data.group_ids, []);
    assert.equal(campaignAfterDelete.data.status, 'draft');
  });

  test('recipient resolution deduplicates across groups and direct selections', async () => {
    const preview = await api('POST', '/api/crm/campaigns/recipients', {
      body: { group_ids: [groupA.id, groupB.id], contact_ids: [bob.id] },
    });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.data.count, 2);
    // Alice and Bob are each in both groups, and Bob is also selected directly:
    // five selections collapse into two unique emails.
    assert.equal(preview.data.duplicates, 3);
    assert.equal(preview.data.matched, 2);
    const emails = preview.data.recipients.map((r) => r.email).sort();
    assert.deepEqual(emails, ['alice@example.com', 'bob@example.com']);
    assert.equal(new Set(emails).size, emails.length);
  });

  test('campaigns use templates, resolve live recipients and deliver over SMTP', async () => {
    const beforeMessages = smtp.messages.length;
    const created = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Spring ${stamp}`,
        template_id: template.id,
        subject: 'Hello {{name}}',
        body: 'Hi {{name}}, opportunities at {{company}}.',
        sender_name: 'PhilManPower',
        sender_email: 'TEAM@Example.com',
        group_ids: [groupA.id, groupB.id],
        contact_ids: [bob.id],
      },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.data.status, 'draft');
    assert.equal(created.data.sender_email, 'team@example.com');

    const started = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    assert.equal(started.data.status, 'sending');
    assert.equal(started.data.queued, 2);
    assert.equal(started.data.duplicates_avoided, 3);

    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${created.data.id}`);
        return current.data.status === 'partial';
      },
      { label: 'campaign delivery to finish', timeout: 30000 }
    );

    const finalCampaign = (await api('GET', `/api/crm/campaigns/${created.data.id}`)).data;
    assert.equal(finalCampaign.status, 'partial');
    assert.equal(finalCampaign.recipient_count, 2);
    assert.equal(finalCampaign.recipients.length, 2);
    assert.equal(finalCampaign.delivery_summary.total, 2);
    assert.equal(finalCampaign.delivery_summary.sent, 1);
    assert.equal(finalCampaign.delivery_summary.failed, 1);
    assert.equal(finalCampaign.delivery_summary.pending, 0);

    const report = await api('GET', `/api/crm/campaigns/${created.data.id}/deliveries`);
    assert.equal(report.status, 200, report.text);
    assert.equal(report.data.deliveries.length, 2);
    const byEmail = new Map(report.data.deliveries.map((item) => [item.email, item]));
    assert.equal(byEmail.get('alice@example.com').status, 'sent');
    assert.ok(byEmail.get('alice@example.com').message_id);
    assert.equal(byEmail.get('bob@example.com').status, 'failed');
    assert.match(byEmail.get('bob@example.com').error, /550/);

    assert.equal(smtp.messages.length, beforeMessages + 1);
    const delivered = smtp.messages[beforeMessages];
    assert.match(delivered.raw, /Subject: Hello Alice Admin/);
    assert.match(delivered.raw, /Hi Alice Admin, opportunities at Acme\./);
    assert.match(delivered.raw, /X-Campaign-ID:/);

    // Retry skips the address that already succeeded and leaves one result per
    // recipient rather than accumulating duplicate delivery documents.
    const retry = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(retry.status, 202, retry.text);
    assert.equal(retry.data.queued, 1);
    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${created.data.id}`);
        return current.data.status === 'partial';
      },
      { label: 'campaign retry to finish', timeout: 30000 }
    );
    const retryCampaign = (await api('GET', `/api/crm/campaigns/${created.data.id}`)).data;
    assert.equal(retryCampaign.delivery_summary.total, 2);
    assert.equal(retryCampaign.delivery_summary.sent, 1);
    assert.equal(retryCampaign.delivery_summary.failed, 1);
    assert.equal(retryCampaign.recipient_count, 2);
    const retryReport = await api('GET', `/api/crm/campaigns/${created.data.id}/deliveries`);
    assert.equal(retryReport.data.deliveries.length, 2);
    assert.equal(smtp.messages.length, beforeMessages + 1);

    const edited = await api('PUT', `/api/crm/campaigns/${created.data.id}`, {
      body: { subject: 'Updated after send' },
    });
    assert.equal(edited.data.subject, 'Updated after send');
    assert.equal(edited.data.status, 'partial', 'editing must not reset a sent campaign');

    const copy = await api('POST', `/api/crm/campaigns/${created.data.id}/duplicate`);
    assert.equal(copy.status, 201, copy.text);
    assert.equal(copy.data.status, 'draft');
    assert.equal(copy.data.recipient_count, 0);
    assert.equal(copy.data.recipients, undefined);
  });

  test('a template attachment is named in the body and attached to the email', async () => {
    const form = new FormData();
    form.append(
      'file',
      new Blob([Buffer.from('%PDF-1.4\nrate card\n')], { type: 'application/pdf' }),
      'Rate-Card.pdf'
    );
    const uploadResponse = await fetch(`${stack.apiUrl}/api/upload`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploadResponse.status, 200);
    const upload = await uploadResponse.json();

    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'File Recipient', email: `files-${stamp}@example.com` },
    });
    assert.equal(contact.status, 201, contact.text);

    const campaign = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Attachment ${stamp}`,
        subject: 'Your rate card',
        body: 'Hello {{name}},\n\nPlease find {{attachment}} enclosed.',
        sender_email: 'team@example.com',
        contact_ids: [contact.data.id],
        attachment_name: upload.file_name,
        attachment_original_name: upload.original_name,
      },
    });
    assert.equal(campaign.status, 201, campaign.text);
    assert.equal(campaign.data.attachment_name, upload.file_name);

    const beforeMessages = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${campaign.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    await waitFor(
      async () =>
        (await api('GET', `/api/crm/campaigns/${campaign.data.id}`)).data.status === 'sent',
      { label: 'attachment campaign to finish', timeout: 30000 }
    );

    assert.equal(smtp.messages.length, beforeMessages + 1);
    const delivered = smtp.messages[beforeMessages];
    assert.match(delivered.raw, /Please find Rate-Card\.pdf enclosed\./);
    assert.match(delivered.raw, /filename="?Rate-Card\.pdf"?/i);

    // Deleting the campaign releases the upload it owned.
    await api('DELETE', `/api/crm/campaigns/${campaign.data.id}`);
    await api('DELETE', `/api/crm/contacts/${contact.data.id}`);
    const files = await api('GET', '/api/upload/files');
    assert.ok(!files.data.some((file) => file.name === upload.file_name));
  });

  test('a campaign where every recipient succeeds is marked sent and needs confirmation to resend', async () => {
    const alice = (await api('GET', '/api/crm/contacts?search=alice@example.com')).data[0];
    const created = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Alice only ${stamp}`,
        subject: 'Hi {{first_name}}',
        body: 'Only for {{name}} <{{email}}>.',
        sender_email: 'team@example.com',
        contact_ids: [alice.id],
      },
    });
    const beforeMessages = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    assert.equal(started.data.queued, 1);

    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${created.data.id}`);
        return current.data.status === 'sent';
      },
      { label: 'single-recipient campaign to finish', timeout: 30000 }
    );
    const finalCampaign = (await api('GET', `/api/crm/campaigns/${created.data.id}`)).data;
    assert.equal(finalCampaign.delivery_summary.sent, 1);
    assert.equal(finalCampaign.delivery_summary.failed, 0);
    assert.equal(smtp.messages.length, beforeMessages + 1);
    assert.match(smtp.messages[beforeMessages].raw, /Subject: Hi Alice/);

    const resend = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(resend.status, 409);
  });

  test('a sent campaign can be resent to every recipient', async () => {
    const email = `resend-${stamp}@example.com`;
    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'Resend Recipient', email },
    });
    assert.equal(contact.status, 201, contact.text);

    const created = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Resend ${stamp}`,
        subject: 'Again {{first_name}}',
        body: 'Hello {{name}} <{{email}}>.',
        sender_email: 'team@example.com',
        contact_ids: [contact.data.id],
      },
    });
    assert.equal(created.status, 201, created.text);

    const beforeMessages = smtp.messages.length;
    const first = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(first.status, 202, first.text);
    await waitFor(
      async () => smtp.messages.length === beforeMessages + 1,
      { label: 'first send to be delivered', timeout: 30000 }
    );
    const afterFirst = (await api('GET', `/api/crm/campaigns/${created.data.id}`)).data;
    assert.equal(afterFirst.send_count, 1);

    const resend = await api('POST', `/api/crm/campaigns/${created.data.id}/send`, {
      body: { resend: true },
    });
    assert.equal(resend.status, 202, resend.text);
    assert.equal(resend.data.queued, 1);

    await waitFor(
      async () => smtp.messages.length === beforeMessages + 2,
      { label: 'resend to be delivered', timeout: 30000 }
    );
    const finalCampaign = (await api('GET', `/api/crm/campaigns/${created.data.id}`)).data;
    assert.equal(finalCampaign.status, 'sent');
    assert.equal(finalCampaign.send_count, 2);
    assert.equal(finalCampaign.delivery_summary.sent, 1);
    assert.equal(finalCampaign.delivery_summary.failed, 0);

    // The recipient's delivery record is updated, not duplicated.
    const report = await api('GET', `/api/crm/campaigns/${created.data.id}/deliveries`);
    assert.equal(report.data.deliveries.filter((item) => item.email === email).length, 1);
  });

  test('sending a campaign without recipients is rejected', async () => {
    const empty = await api('POST', '/api/crm/campaigns', {
      body: { name: `Empty ${stamp}`, subject: 'Hi', body: 'Body' },
    });
    assert.equal(empty.status, 201, empty.text);
    const sent = await api('POST', `/api/crm/campaigns/${empty.data.id}/send`);
    assert.equal(sent.status, 422);
    assert.match(sent.data.error, /no recipients/i);
  });

  test('an uploaded file referenced in the body is sent as an attachment', async () => {
    const email = `attach-${stamp}@example.com`;
    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'Attach Recipient', email },
    });
    assert.equal(contact.status, 201, contact.text);

    const form = new FormData();
    form.append('file', new Blob(['attachment payload'], { type: 'text/plain' }), 'Price List.txt');
    const uploaded = await fetch(`${stack.apiUrl}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    assert.equal(uploaded.status, 200);
    const file = await uploaded.json();

    const created = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Attachment ${stamp}`,
        subject: 'Your price list',
        body: `Hello {{first_name}},\n\nOur price list is attached: {{file:${file.file_name}}}`,
        sender_email: 'team@example.com',
        contact_ids: [contact.data.id],
      },
    });
    assert.equal(created.status, 201, created.text);

    const beforeMessages = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${created.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${created.data.id}`);
        return current.data.status === 'sent';
      },
      { label: 'attachment campaign to finish', timeout: 30000 }
    );

    const delivered = smtp.messages
      .slice(beforeMessages)
      .find((message) => message.to.includes(email));
    assert.ok(delivered, 'expected a delivered message');
    assert.match(delivered.raw, /Content-Disposition: attachment/i);
    assert.match(delivered.raw, /filename="?Price-List\.txt"?/i);
    assert.ok(
      delivered.raw.includes(Buffer.from('attachment payload').toString('base64')),
      'expected the file content in the message'
    );
    assert.match(delivered.raw, /Our price list is attached: Price-List\.txt/);
    assert.ok(!delivered.raw.includes('/uploads/'), 'the body must not link to the file');

    await api('DELETE', `/api/upload/files/${encodeURIComponent(file.file_name)}`);
  });
});

describe('campaign delivery resilience', () => {
  test('retries a temporary SMTP failure without duplicating the delivery', async () => {
    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'Retry Once', email: TRANSIENT_EMAIL },
    });
    assert.equal(contact.status, 201, contact.text);

    const campaign = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Retry ${stamp}`,
        subject: 'Retry check',
        body: 'Hello {{name}}',
        sender_email: 'team@example.com',
        contact_ids: [contact.data.id],
      },
    });
    assert.equal(campaign.status, 201, campaign.text);

    const before = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${campaign.data.id}/send`);
    assert.equal(started.status, 202, started.text);

    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${campaign.data.id}`);
        return current.data.status !== 'sending';
      },
      { label: 'retry campaign to finish', timeout: 30000 }
    );

    const finalCampaign = (await api('GET', `/api/crm/campaigns/${campaign.data.id}`)).data;
    assert.equal(finalCampaign.status, 'sent', JSON.stringify(finalCampaign.delivery_summary));
    assert.equal(finalCampaign.delivery_summary.sent, 1);
    assert.equal(finalCampaign.delivery_summary.failed, 0);
    assert.equal(smtp.messages.length, before + 1, 'the retried recipient must be delivered exactly once');

    const report = await api('GET', `/api/crm/campaigns/${campaign.data.id}/deliveries`);
    assert.equal(report.data.deliveries.length, 1, 'one delivery document per recipient');
    assert.equal(report.data.deliveries[0].status, 'sent');
  });

  test('uses the authorized SMTP_FROM when a campaign sender is not allowed', async () => {
    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'Sender Policy', email: `sender-policy-${stamp}@example.com` },
    });
    assert.equal(contact.status, 201, contact.text);

    const campaign = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Sender policy ${stamp}`,
        subject: 'Sender policy',
        body: 'Hello {{name}}',
        sender_name: 'Wrong Domain',
        sender_email: 'noreply@unauthorized.test',
        contact_ids: [contact.data.id],
      },
    });
    assert.equal(campaign.status, 201, campaign.text);

    const before = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${campaign.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    assert.equal(started.data.from, 'PhilManPower <hello@example.com>');
    assert.match(started.data.sender_warning, /unauthorized\.test/);

    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${campaign.data.id}`);
        return current.data.status !== 'sending';
      },
      { label: 'sender-policy campaign to finish', timeout: 30000 }
    );

    const finalCampaign = (await api('GET', `/api/crm/campaigns/${campaign.data.id}`)).data;
    assert.equal(finalCampaign.status, 'sent', JSON.stringify(finalCampaign.delivery_summary));
    assert.equal(finalCampaign.send_from, 'PhilManPower <hello@example.com>');
    assert.equal(smtp.messages.length, before + 1);
    assert.match(smtp.messages[before].raw, /From: PhilManPower <hello@example\.com>/);
  });

  test('one failed recipient does not stop the remaining recipients', async () => {
    const okA = await api('POST', '/api/crm/contacts', {
      body: { name: 'Continue A', email: `continue-a-${stamp}@example.com` },
    });
    const okB = await api('POST', '/api/crm/contacts', {
      body: { name: 'Continue B', email: `continue-b-${stamp}@example.com` },
    });
    // bob@example.com is rejected by the fake server and already exists from the
    // CSV import tests, so reuse that contact.
    const bad = (await api('GET', '/api/crm/contacts?search=bob@example.com')).data[0];
    assert.equal(okA.status, 201, okA.text);
    assert.equal(okB.status, 201, okB.text);
    assert.ok(bad, 'expected the rejected contact to exist');

    const campaign = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Continue ${stamp}`,
        subject: 'Continue',
        body: 'Hello {{name}}',
        sender_email: 'team@example.com',
        contact_ids: [okA.data.id, bad.id, okB.data.id],
      },
    });
    const before = smtp.messages.length;
    const started = await api('POST', `/api/crm/campaigns/${campaign.data.id}/send`);
    assert.equal(started.status, 202, started.text);
    assert.equal(started.data.queued, 3);

    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${campaign.data.id}`);
        return current.data.status !== 'sending';
      },
      { label: 'mixed campaign to finish', timeout: 30000 }
    );

    const finalCampaign = (await api('GET', `/api/crm/campaigns/${campaign.data.id}`)).data;
    assert.equal(finalCampaign.status, 'partial');
    assert.equal(finalCampaign.delivery_summary.sent, 2);
    assert.equal(finalCampaign.delivery_summary.failed, 1);
    assert.equal(smtp.messages.length, before + 2, 'both valid recipients are delivered');
    assert.match(finalCampaign.delivery_summary.error, /550/);

    const report = await api('GET', `/api/crm/campaigns/${campaign.data.id}/deliveries`);
    const failed = report.data.deliveries.filter((item) => item.status === 'failed');
    assert.equal(failed.length, 1);
    assert.match(failed[0].error, /rejected a recipient|550/);
  });
});

describe('campaign delivery log', () => {
  test('is administrator-only and 404s for unknown campaigns', async () => {
    const campaigns = (await api('GET', '/api/crm/campaigns')).data;
    const id = campaigns[0]?.id;
    assert.ok(id, 'expected a campaign to exist');

    const anonymous = await requestJson(stack.apiUrl, 'GET', `/api/crm/campaigns/${id}/logs`);
    assert.equal(anonymous.status, 401);

    const editor = await requestJson(stack.apiUrl, 'GET', `/api/crm/campaigns/${id}/logs`, {
      token: editorToken,
    });
    assert.equal(editor.status, 403);

    const missing = await api('GET', '/api/crm/campaigns/does-not-exist/logs');
    assert.equal(missing.status, 404);
  });

  test('merges live send events with persisted recipient results', async () => {
    const contact = await api('POST', '/api/crm/contacts', {
      body: { name: 'Log Viewer', email: `log-viewer-${stamp}@example.com` },
    });
    assert.equal(contact.status, 201, contact.text);

    const campaign = await api('POST', '/api/crm/campaigns', {
      body: {
        name: `Log ${stamp}`,
        subject: 'Log check',
        body: 'Hello {{name}}',
        sender_email: 'team@example.com',
        contact_ids: [contact.data.id],
      },
    });
    assert.equal(campaign.status, 201, campaign.text);
    loggedCampaignId = campaign.data.id;

    const started = await api('POST', `/api/crm/campaigns/${campaign.data.id}/send`);
    assert.equal(started.status, 202, started.text);

    await waitFor(
      async () => (await api('GET', `/api/crm/campaigns/${campaign.data.id}`)).data.status === 'sent',
      { label: 'logged campaign to finish', timeout: 30000 }
    );

    // Events are stored asynchronously so a send never waits on logging.
    await waitFor(
      async () => {
        const current = await api('GET', `/api/crm/campaigns/${loggedCampaignId}/logs`);
        return (current.data?.persisted_events || 0) >= 3;
      },
      { label: 'campaign log events to be stored', timeout: 15000 }
    );

    const logs = await api('GET', `/api/crm/campaigns/${campaign.data.id}/logs`);
    assert.equal(logs.status, 200, logs.text);
    assert.equal(logs.data.status, 'sent');
    assert.equal(logs.data.sending, false);
    assert.equal(logs.data.persisted_deliveries, 1);
    assert.ok(logs.data.live_entries > 0, 'expected live events from this process');
    assert.ok(logs.data.persisted_events > 0, 'expected stored events');

    const events = logs.data.entries.map((entry) => entry.event);
    for (const event of ['send_queued', 'send_started', 'send_finished', 'delivery']) {
      assert.ok(events.includes(event), `missing ${event} in ${JSON.stringify(events)}`);
    }

    const delivery = logs.data.entries.find((entry) => entry.event === 'delivery');
    assert.equal(delivery.status, 'sent');
    assert.match(delivery.message, /log-viewer-.*@example\.com/);
    assert.ok(delivery.message_id);

    // Ascending timeline and no credentials in the payload.
    const times = logs.data.entries.map((entry) => entry.at);
    assert.deepEqual(times, [...times].sort());
    assert.ok(!JSON.stringify(logs.data).includes('SMTP_PASSWORD='));
    assert.ok(Number.isFinite(Date.parse(logs.data.server_started_at)));
  });

  test('reads stored events without the sending process memory', async () => {
    // A fresh module instance in this test process has an empty in-memory
    // buffer, so everything it returns comes from CouchDB — the state the API
    // is in after a restart.
    const campaignLog = require('../../server/lib/campaignLog');
    assert.equal(campaignLog.liveCount(loggedCampaignId), 0);

    const { entries, persisted } = await campaignLog.load(loggedCampaignId);
    assert.ok(persisted > 0, 'expected stored campaign log events');
    const events = entries.map((entry) => entry.event);
    for (const event of ['send_queued', 'send_started', 'send_finished']) {
      assert.ok(events.includes(event), `missing ${event} in ${JSON.stringify(events)}`);
    }
    assert.equal(new Set(entries.map((entry) => entry.id)).size, entries.length, 'no duplicates');
  });
});

describe('CSV parser', () => {
  test('handles BOM, semicolons, quoted delimiters and header aliases', async () => {
    const csv = await import('../../src/lib/csv.js');
    const parsed = csv.parseCsv(
      '\uFEFFName;E-Mail;Company;Notes\r\n"Doe, Jane";JANE@Example.com;"ACME; GmbH";"Met at fair"\r\n'
    );
    assert.equal(parsed.delimiter, ';');
    assert.deepEqual(parsed.headers, ['Name', 'E-Mail', 'Company', 'Notes']);
    assert.equal(parsed.rows[0][0], 'Doe, Jane');
    assert.equal(parsed.rows[0][2], 'ACME; GmbH');

    const mapping = csv.suggestMapping(parsed.headers);
    assert.equal(mapping.email, 1);
    assert.equal(mapping.company, 2);

    const contacts = csv.rowsToContacts(parsed.headers, parsed.rows, mapping);
    assert.equal(contacts[0].name, 'Doe, Jane');
    assert.equal(contacts[0].email, 'JANE@Example.com');
    assert.equal(contacts[0].company, 'ACME; GmbH');
    assert.deepEqual(contacts[0].custom_fields, { Notes: 'Met at fair' });
  });

  test('combines first and last name columns and parses quoted newlines', async () => {
    const csv = await import('../../src/lib/csv.js');
    const parsed = csv.parseCsv('First Name,Last Name,Email\r\n"Jane","Doe","jane@example.com"\r\n');
    const mapping = csv.suggestMapping(parsed.headers);
    assert.equal(mapping.name, 'combine');
    const contacts = csv.rowsToContacts(parsed.headers, parsed.rows, mapping);
    assert.equal(contacts[0].name, 'Jane Doe');
    assert.equal(contacts[0].email, 'jane@example.com');

    const multiline = csv.parseCsv('name,email,notes\nJane,jane@example.com,"line one\nline two"');
    assert.equal(multiline.rows[0][2], 'line one\nline two');
  });
});
