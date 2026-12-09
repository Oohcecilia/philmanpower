'use strict';
/**
 * SMTP provider configuration and error-message tests.
 *
 * These exercise `server/lib/mailer.js` directly against environment variables
 * only — no database and no network — so they cover the provider presets,
 * credential aliases, TLS modes and the actionable error mapping used by the
 * status endpoint, the test-email feature and campaign delivery.
 */
const { afterEach, beforeEach, describe, test } = require('node:test');
const assert = require('node:assert/strict');

const mailer = require('../../server/lib/mailer.js');
const providers = require('../../server/lib/smtpProviders.js');

const MANAGED = [
  'SMTP_PROVIDER',
  'SMTP_SERVICE',
  'SMTP_HOST',
  'SMTP_SERVER',
  'MAIL_HOST',
  'SMTP_PORT',
  'SMTP_TLS',
  'SMTP_ENCRYPTION',
  'SMTP_SECURITY',
  'SMTP_SECURE',
  'SMTP_USER',
  'SMTP_USERNAME',
  'SMTP_LOGIN',
  'SMTP_EMAIL',
  'SMTP_PASSWORD',
  'SMTP_PASS',
  'SMTP_PASSWORD_FILE',
  'SMTP_FROM',
  'SMTP_MAIL_FROM',
  'MAIL_FROM',
  'SMTP_REPLY_TO',
  'SMTP_ALLOW_INSECURE',
  'SMTP_ALLOW_CUSTOM_SENDER',
  'SMTP_REQUIRE_TLS',
  'SMTP_TLS_REJECT_UNAUTHORIZED',
];

const original = Object.fromEntries(MANAGED.map((name) => [name, process.env[name]]));

beforeEach(() => {
  for (const name of MANAGED) delete process.env[name];
});

afterEach(() => {
  for (const name of MANAGED) {
    if (original[name] === undefined) delete process.env[name];
    else process.env[name] = original[name];
  }
});

describe('SMTP provider presets', () => {
  test('resend supplies host, port, STARTTLS and the documented username', () => {
    Object.assign(process.env, { SMTP_PROVIDER: 'resend', SMTP_PASSWORD: 're_secret_value' });

    const status = mailer.status();
    assert.equal(status.configured, true, status.problem);
    assert.equal(status.provider, 'resend');
    assert.equal(status.provider_label, 'Resend');
    assert.equal(status.host, 'smtp.resend.com');
    assert.equal(status.port, 587);
    assert.equal(status.encryption, 'starttls');
    assert.equal(status.secure, false);
    assert.equal(status.auth_configured, true);
    assert.equal(status.username, 're****');
  });

  test('gmail defaults to implicit TLS on 465', () => {
    Object.assign(process.env, {
      SMTP_PROVIDER: 'gmail',
      SMTP_USER: 'sender@gmail.com',
      SMTP_PASSWORD: 'app-password',
      SMTP_FROM: 'Sender <sender@gmail.com>',
    });

    const status = mailer.status();
    assert.equal(status.configured, true, status.problem);
    assert.equal(status.host, 'smtp.gmail.com');
    assert.equal(status.port, 465);
    assert.equal(status.encryption, 'ssl');
    assert.equal(status.secure, true);
    assert.equal(status.username, 's***@gmail.com');
    assert.equal(status.from, 'Sender <sender@gmail.com>');
  });

  test('outlook defaults to STARTTLS on 587', () => {
    process.env.SMTP_PROVIDER = 'outlook';
    process.env.SMTP_USER = 'person@company.com';
    process.env.SMTP_PASSWORD = 'mailbox-password';

    const status = mailer.status();
    assert.equal(status.host, 'smtp.office365.com');
    assert.equal(status.port, 587);
    assert.equal(status.encryption, 'starttls');
    assert.equal(status.secure, false);
  });

  test('presets cover the documented providers', () => {
    const keys = providers.list().map((preset) => preset.key);
    for (const key of ['gmail', 'outlook', 'yahoo', 'resend', 'sendgrid', 'mailgun', 'postmark', 'ses', 'custom']) {
      assert.ok(keys.includes(key), `missing preset ${key}`);
    }
  });

  test('a custom host without SMTP_PROVIDER is detected as custom', () => {
    process.env.SMTP_HOST = 'mail.internal.example';
    process.env.SMTP_PORT = '2525';
    process.env.SMTP_TLS = 'none';

    const status = mailer.status();
    assert.equal(status.provider, 'custom');
    assert.equal(status.host, 'mail.internal.example');
    assert.equal(status.port, 2525);
    assert.equal(status.encryption, 'none');
    assert.equal(status.configured, true, status.problem);
  });

  test('SMTP_HOST, SMTP_PORT and SMTP_TLS override the preset', () => {
    Object.assign(process.env, {
      SMTP_PROVIDER: 'gmail',
      SMTP_HOST: 'smtp.relay.example',
      SMTP_PORT: '2525',
      SMTP_TLS: 'starttls',
    });

    const status = mailer.status();
    assert.equal(status.host, 'smtp.relay.example');
    assert.equal(status.port, 2525);
    assert.equal(status.encryption, 'starttls');
  });

  test('an unknown SMTP_PROVIDER names the supported values', () => {
    process.env.SMTP_PROVIDER = 'mailchimp';
    process.env.SMTP_HOST = 'smtp.example.com';

    const status = mailer.status();
    assert.equal(status.configured, false);
    assert.match(status.problem, /Unknown SMTP_PROVIDER "mailchimp"/);
    assert.match(status.problem, /resend/);
  });

  test('an unsupported SMTP_TLS value is reported instead of guessed', () => {
    process.env.SMTP_HOST = 'smtp.example.com';
    process.env.SMTP_TLS = 'smtps-ish';

    const status = mailer.status();
    assert.equal(status.configured, false);
    assert.match(status.problem, /SMTP_TLS/);
  });
});

describe('SMTP credentials', () => {
  test('SMTP_USERNAME is accepted as the username alias', () => {
    Object.assign(process.env, {
      SMTP_HOST: 'smtp.example.com',
      SMTP_USERNAME: 'mailer@example.com',
      SMTP_PASSWORD: 'secret-value',
    });

    const status = mailer.status();
    assert.equal(status.configured, true, status.problem);
    assert.equal(status.auth_configured, true);
  });

  test('SMTP_PASS is accepted as the password alias', () => {
    Object.assign(process.env, {
      SMTP_HOST: 'smtp.example.com',
      SMTP_USER: 'mailer@example.com',
      SMTP_PASS: 'secret-value',
    });
    assert.equal(mailer.status().auth_configured, true);
  });

  test('a password without a username fails loudly (the 530 regression)', () => {
    Object.assign(process.env, {
      SMTP_HOST: 'smtp.resend.com',
      SMTP_PROVIDER: 'resend',
      SMTP_PASSWORD: 're_secret_value',
      SMTP_USER: '',
      SMTP_USERNAME: '',
    });

    // The resend preset's default user applies, so this must be authenticated.
    assert.equal(mailer.status().configured, true);

    // A provider without a default username must not silently send unauthenticated.
    process.env.SMTP_PROVIDER = 'custom';
    const status = mailer.status();
    assert.equal(status.configured, false);
    assert.equal(status.auth_configured, false);
    assert.match(status.problem, /SMTP_USER/);
    assert.match(status.problem, /530/);
  });

  test('a username without a password is reported', () => {
    Object.assign(process.env, { SMTP_HOST: 'smtp.example.com', SMTP_USER: 'mailer@example.com' });
    const status = mailer.status();
    assert.equal(status.configured, false);
    assert.match(status.problem, /SMTP_PASSWORD/);
  });

  test('status never contains the password', () => {
    const secret = 'super-secret-password-value';
    Object.assign(process.env, {
      SMTP_PROVIDER: 'resend',
      SMTP_PASSWORD: secret,
      SMTP_FROM: 'Sender <sender@example.com>',
    });

    const serialized = JSON.stringify(mailer.status());
    assert.ok(!serialized.includes(secret), 'status leaked the SMTP password');
    assert.ok(!serialized.includes('password_value'));
  });

  test('SMTP_FROM is reported and warning is raised when it is missing', () => {
    process.env.SMTP_PROVIDER = 'resend';
    process.env.SMTP_PASSWORD = 're_secret_value';
    assert.ok(mailer.status().warnings.some((warning) => /SMTP_FROM/.test(warning)));

    process.env.SMTP_FROM = 'Reports <reports@example.com>';
    const configured = mailer.status();
    assert.equal(configured.from, 'Reports <reports@example.com>');
    assert.equal(configured.warnings.length, 0);
  });
});

describe('campaign sender policy', () => {
  const baseEnv = () => {
    Object.assign(process.env, {
      SMTP_PROVIDER: 'resend',
      SMTP_USER: 'resend',
      SMTP_PASSWORD: 're_secret_value',
      SMTP_FROM: 'PhilManPower <noreply@verified.example>',
    });
  };

  test('falls back to SMTP_FROM when the campaign sender domain is not authorized', () => {
    baseEnv();
    const resolved = mailer.resolveFrom({
      sender_name: 'Team',
      sender_email: 'test@example.com',
    });

    assert.equal(resolved.overridden, true);
    assert.equal(resolved.fromLabel, 'PhilManPower <noreply@verified.example>');
    assert.equal(resolved.requested, 'test@example.com');
    assert.match(resolved.warning, /test@example\.com/);
    assert.match(resolved.warning, /verified\.example/);
  });

  test('keeps a campaign sender on the authorized domain', () => {
    baseEnv();
    const resolved = mailer.resolveFrom({
      sender_name: 'Recruiting',
      sender_email: 'recruiting@verified.example',
    });

    assert.equal(resolved.overridden, false);
    assert.equal(resolved.fromLabel, 'Recruiting <recruiting@verified.example>');
  });

  test('uses SMTP_FROM when the campaign has no sender', () => {
    baseEnv();
    const resolved = mailer.resolveFrom({});
    assert.equal(resolved.fromLabel, 'PhilManPower <noreply@verified.example>');
    assert.equal(resolved.warning, null);
  });

  test('an unauthorized sender without SMTP_FROM is a clear configuration error', () => {
    baseEnv();
    delete process.env.SMTP_FROM;
    assert.throws(
      () => mailer.resolveFrom({ sender_email: 'test@example.com' }),
      (err) => err.code === 'smtp_sender_not_allowed' && /verified domain/.test(err.message)
    );
  });

  test('SMTP_ALLOW_CUSTOM_SENDER keeps the campaign sender', () => {
    baseEnv();
    process.env.SMTP_ALLOW_CUSTOM_SENDER = 'true';
    const resolved = mailer.resolveFrom({ sender_email: 'test@example.com' });
    assert.equal(resolved.overridden, false);
    assert.equal(resolved.fromLabel, 'test@example.com');
  });
});

describe('SMTP retry classification', () => {
  test('retries transport failures and 4xx deferrals only', () => {
    assert.equal(mailer.isRetryableError(Object.assign(new Error('connect'), { code: 'ECONNECTION' })), true);
    assert.equal(mailer.isRetryableError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), true);
    assert.equal(
      mailer.isRetryableError(Object.assign(new Error('deferred'), { code: 'EENVELOPE', response: '451 4.3.0 try again' })),
      true
    );
    assert.equal(
      mailer.isRetryableError(Object.assign(new Error('rate limited'), { response: '421 too many messages' })),
      true
    );
    assert.equal(
      mailer.isRetryableError(Object.assign(new Error('auth'), { code: 'EAUTH', response: '535 invalid credentials' })),
      false
    );
    assert.equal(
      mailer.isRetryableError(Object.assign(new Error('rejected'), { code: 'EENVELOPE', response: '550 5.1.1 mailbox unavailable' })),
      false
    );
    assert.equal(mailer.isRetryableError(new Error('unknown')), false);
  });
});

describe('SMTP error messages', () => {
  const settingsWithSecret = () => {
    Object.assign(process.env, {
      SMTP_PROVIDER: 'resend',
      SMTP_USER: 'resend',
      SMTP_PASSWORD: 'hunter2-secret',
    });
    return mailer.resolveSettings();
  };

  test('"530 authentication Required" is explained as an authentication failure', () => {
    const settings = settingsWithSecret();
    const described = mailer.describeSmtpError(
      Object.assign(new Error('Mail command failed: 530 Error: authentication Required'), {
        code: 'EENVELOPE',
        response: '530 Error: authentication Required',
      }),
      { settings }
    );

    assert.equal(described.code, 'smtp_auth_failed');
    assert.match(described.message, /SMTP_USER/);
    assert.match(described.message, /SMTP_PASSWORD/);
    assert.match(described.message, /530/);
    assert.match(described.message, /resend/i);
  });

  test('EAUTH failures never echo the password', () => {
    const settings = settingsWithSecret();
    const described = mailer.describeSmtpError(
      Object.assign(new Error('535 auth failed for hunter2-secret'), {
        code: 'EAUTH',
        response: '535 5.7.8 Username and Password not accepted',
      }),
      { settings }
    );

    assert.equal(described.code, 'smtp_auth_failed');
    assert.ok(!described.message.includes('hunter2-secret'));
    assert.match(described.message, /535/);

    // Even when the provider echoes the password in its message, it is scrubbed.
    const echoed = mailer.describeSmtpError(
      Object.assign(new Error('535 auth failed for hunter2-secret'), { code: 'EAUTH' }),
      { settings }
    );
    assert.ok(!echoed.message.includes('hunter2-secret'));
    assert.match(echoed.message, /\[redacted\]/);
  });

  test('connection, DNS, TLS and sender errors map to actionable codes', () => {
    const settings = settingsWithSecret();
    const map = (err) => mailer.describeSmtpError(err, { settings });

    assert.equal(map(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })).code, 'smtp_connection_failed');
    assert.equal(map(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' })).code, 'smtp_host_not_found');
    assert.equal(map(Object.assign(new Error('self signed certificate'), { code: 'ESOCKET' })).code, 'smtp_tls_failed');
    assert.equal(map(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })).code, 'smtp_timeout');

    const rejectedSender = map(
      Object.assign(new Error('Mail command failed: 550 sender not authorized'), {
        code: 'EENVELOPE',
        response: '550 5.7.1 sender not authorized for this domain',
      })
    );
    assert.equal(rejectedSender.code, 'smtp_sender_rejected');
    assert.match(rejectedSender.message, /SMTP_FROM/);

    const rejectedRecipient = map(
      Object.assign(new Error('Can’t send mail — all recipients were rejected'), {
        code: 'EENVELOPE',
        response: '550 5.1.1 mailbox unavailable',
      })
    );
    assert.equal(rejectedRecipient.code, 'smtp_recipient_rejected');
    assert.match(rejectedRecipient.message, /550/);
  });

  test('Resend DATA rejections distinguish recipient from sender problems', () => {
    const settings = settingsWithSecret();
    const resendError = (response) =>
      Object.assign(new Error(`Message failed: ${response}`), {
        code: 'EMESSAGE',
        command: 'DATA',
        response,
      });

    const recipient = mailer.describeSmtpError(
      resendError(
        '550 Invalid `to` field. Please use our testing email address instead of domains like `example.com`.'
      ),
      { settings }
    );
    assert.equal(recipient.code, 'smtp_recipient_rejected');
    assert.match(recipient.message, /Invalid `to` field/);

    const sender = mailer.describeSmtpError(
      resendError('550 The example.com domain is not verified. Please, add and verify your domain.'),
      { settings }
    );
    assert.equal(sender.code, 'smtp_sender_rejected');
    assert.match(sender.message, /not verified/);

    const content = mailer.describeSmtpError(
      resendError('552 5.3.4 message too large'),
      { settings }
    );
    assert.equal(content.code, 'smtp_message_rejected');
    assert.match(content.message, /message too large/);
  });
});
