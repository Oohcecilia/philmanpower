/**
 * SMTP provider presets.
 *
 * Adding support for another provider means adding one entry to PROVIDERS: the
 * transport, the status endpoint, the test-email feature and the admin UI all
 * read this list, so no email code has to change. A preset only supplies
 * defaults — SMTP_HOST, SMTP_PORT, SMTP_TLS, SMTP_USER and SMTP_FROM always
 * override it.
 */

const ENCRYPTIONS = ['ssl', 'starttls', 'none'];

const PROVIDERS = {
  gmail: {
    label: 'Gmail / Google Workspace',
    host: 'smtp.gmail.com',
    aliases: ['smtp.gmail.com'],
    port: 465,
    encryption: 'ssl',
    defaultUser: null,
    hint:
      'Google requires an App Password (Account → Security → 2-Step Verification) as SMTP_PASSWORD; the normal account password is rejected.',
  },
  outlook: {
    label: 'Outlook / Microsoft 365',
    host: 'smtp.office365.com',
    aliases: ['smtp.office365.com', 'smtp-mail.outlook.com', 'smtp.live.com'],
    port: 587,
    encryption: 'starttls',
    defaultUser: null,
    hint:
      'The mailbox must have SMTP AUTH enabled in Microsoft 365. Use the full email address as SMTP_USER.',
  },
  yahoo: {
    label: 'Yahoo Mail',
    host: 'smtp.mail.yahoo.com',
    aliases: ['smtp.mail.yahoo.com'],
    port: 465,
    encryption: 'ssl',
    defaultUser: null,
    hint: 'Yahoo requires an app password generated in the account security settings.',
  },
  resend: {
    label: 'Resend',
    host: 'smtp.resend.com',
    aliases: ['smtp.resend.com'],
    port: 587,
    encryption: 'starttls',
    defaultUser: 'resend',
    hint:
      'SMTP_USER is "resend" and SMTP_PASSWORD is the Resend API key. The From domain must be verified in Resend.',
  },
  sendgrid: {
    label: 'SendGrid',
    host: 'smtp.sendgrid.net',
    aliases: ['smtp.sendgrid.net'],
    port: 587,
    encryption: 'starttls',
    defaultUser: 'apikey',
    hint:
      'SMTP_USER is literally "apikey" and SMTP_PASSWORD is the API key. Authenticate the From domain with SendGrid.',
  },
  mailgun: {
    label: 'Mailgun',
    host: 'smtp.mailgun.org',
    aliases: ['smtp.mailgun.org', 'smtp.eu.mailgun.org'],
    port: 587,
    encryption: 'starttls',
    defaultUser: null,
    hint: 'Use the SMTP credentials listed on the Mailgun domain page, not the API key.',
  },
  postmark: {
    label: 'Postmark',
    host: 'smtp.postmarkapp.com',
    aliases: ['smtp.postmarkapp.com'],
    port: 587,
    encryption: 'starttls',
    defaultUser: null,
    hint: 'Both SMTP_USER and SMTP_PASSWORD are the Server API token. The sender signature must be confirmed.',
  },
  ses: {
    label: 'Amazon SES',
    host: 'email-smtp.us-east-1.amazonaws.com',
    aliases: ['email-smtp'],
    port: 587,
    encryption: 'starttls',
    defaultUser: null,
    hint:
      'Use SES SMTP credentials from the sending region and verify the From domain or address in SES.',
  },
  custom: {
    label: 'Custom SMTP server',
    host: null,
    aliases: [],
    port: 587,
    encryption: 'starttls',
    defaultUser: null,
    hint:
      'Set SMTP_HOST to your mail server. Port 465 is usually implicit TLS (SMTP_TLS=ssl), port 587 STARTTLS (SMTP_TLS=starttls).',
  },
};

/** Normalise SMTP_TLS values such as "ssl", "TLS", "starttls", "none", "off". */
function normalizeEncryption(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (!value) return null;
  if (['ssl', 'tls', 'smtps', 'secure', 'true', '1', 'yes', 'on', 'implicit'].includes(value)) {
    return 'ssl';
  }
  if (['starttls', 'start_tls', 'start-tls', 'opportunistic'].includes(value)) return 'starttls';
  if (['none', 'off', 'false', '0', 'no', 'plain', 'insecure'].includes(value)) return 'none';
  return null;
}

function list() {
  return Object.entries(PROVIDERS).map(([key, preset]) => ({
    key,
    label: preset.label,
    host: preset.host,
    port: preset.port,
    encryption: preset.encryption,
    hint: preset.hint,
  }));
}

function get(key) {
  const normalized = String(key || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(PROVIDERS, normalized)
    ? { key: normalized, ...PROVIDERS[normalized] }
    : null;
}

/** Identify a provider from a configured hostname (legacy configs without SMTP_PROVIDER). */
function detect(host) {
  const target = String(host || '').trim().toLowerCase();
  if (!target) return 'custom';
  for (const [key, preset] of Object.entries(PROVIDERS)) {
    if (preset.host && target === preset.host.toLowerCase()) return key;
    if (preset.aliases.some((alias) => target === alias || target.endsWith(`.${alias}`))) return key;
  }
  return 'custom';
}

/** Hide a username so credentials never appear in the API or the UI. */
function maskCredential(value) {
  const text = String(value || '');
  if (!text) return null;
  if (text.includes('@')) {
    const [local, domain] = text.split('@');
    const head = local.slice(0, 1);
    return `${head}${local.length > 1 ? '***' : ''}@${domain}`;
  }
  if (text.length <= 2) return '*'.repeat(text.length);
  return `${text.slice(0, 2)}${'*'.repeat(Math.min(4, Math.max(1, text.length - 2)))}`;
}

module.exports = { ENCRYPTIONS, PROVIDERS, list, get, detect, normalizeEncryption, maskCredential };
