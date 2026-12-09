/**
 * SMTP transport for campaign delivery and test emails.
 *
 * Configuration is environment-driven and provider-independent: SMTP_PROVIDER
 * selects a preset from ./smtpProviders (or is inferred from SMTP_HOST) and
 * every individual value can be overridden. Credentials support the usual
 * <NAME>_FILE Docker-secret convention through getSecret(), and are never
 * returned by the API or written to logs.
 *
 * Sending is disabled unless a host is configured; an unusable configuration
 * (for example a password without a username) is reported as a `problem` with
 * an actionable message instead of being silently attempted.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { getSecret, intEnv } = require('./config');
const providers = require('./smtpProviders');

const ENCRYPTION_LABEL = {
  ssl: 'implicit TLS (SSL)',
  starttls: 'STARTTLS',
  none: 'no encryption',
};

let cached = null;

function boolEnv(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function firstEnv(...names) {
  for (const name of names) {
    const value = process.env[name];
    if (value !== undefined && String(value).trim() !== '') return String(value).trim();
  }
  return '';
}

function readPassword() {
  // getSecret() throws when <NAME>_FILE points at an unreadable file.
  return getSecret('SMTP_PASSWORD') || getSecret('SMTP_PASS') || null;
}

/**
 * Resolve the complete transport configuration.
 * Never throws: unusable input is returned as `problem` so status/test email
 * can explain it instead of failing with a stack trace.
 */
function resolveSettings() {
  const problems = [];
  const warnings = [];

  const requestedProvider = firstEnv('SMTP_PROVIDER', 'SMTP_SERVICE').toLowerCase();
  const hostOverride = firstEnv('SMTP_HOST', 'SMTP_SERVER', 'MAIL_HOST');

  let providerKey = 'custom';
  if (requestedProvider && providers.get(requestedProvider)) {
    providerKey = requestedProvider;
  } else if (requestedProvider) {
    problems.push(
      `Unknown SMTP_PROVIDER "${requestedProvider}". Use one of: ${providers
        .list()
        .map((item) => item.key)
        .join(', ')}.`
    );
    providerKey = providers.detect(hostOverride);
  } else if (hostOverride) {
    providerKey = providers.detect(hostOverride);
  }

  const preset = providers.get(providerKey) || providers.get('custom');
  const host = hostOverride || preset.host || '';

  const portValue = Number.parseInt(firstEnv('SMTP_PORT'), 10);
  const explicitPort = Number.isFinite(portValue) ? portValue : null;

  const tlsRaw = firstEnv('SMTP_TLS', 'SMTP_ENCRYPTION', 'SMTP_SECURITY');
  let encryption = null;
  if (tlsRaw) {
    encryption = providers.normalizeEncryption(tlsRaw);
    if (!encryption) {
      problems.push(
        `Unsupported SMTP_TLS value "${tlsRaw}". Use "ssl" (implicit TLS, usually port 465), "starttls" (usually port 587) or "none".`
      );
    }
  }
  if (!encryption) {
    if (process.env.SMTP_SECURE !== undefined && process.env.SMTP_SECURE !== '') {
      // Legacy setting: SMTP_SECURE=true means implicit TLS.
      encryption = boolEnv('SMTP_SECURE') ? 'ssl' : 'starttls';
    } else if (explicitPort) {
      encryption = explicitPort === 465 ? 'ssl' : 'starttls';
    } else {
      encryption = preset.encryption;
    }
  }
  if (boolEnv('SMTP_ALLOW_INSECURE')) encryption = 'none';

  const port = explicitPort || (encryption === 'ssl' ? 465 : 587);

  const user =
    firstEnv('SMTP_USER', 'SMTP_USERNAME', 'SMTP_LOGIN', 'SMTP_EMAIL') ||
    preset.defaultUser ||
    '';
  let password = null;
  let secretProblem = null;
  try {
    password = readPassword();
  } catch (err) {
    // An unreadable <NAME>_FILE must not crash status; report it instead.
    secretProblem = err.message;
  }

  const from = firstEnv('SMTP_FROM', 'SMTP_MAIL_FROM', 'MAIL_FROM');
  const replyTo = firstEnv('SMTP_REPLY_TO', 'SMTP_REPLYTO');

  if (secretProblem) {
    problems.push(`The SMTP password secret file could not be read: ${secretProblem}`);
  }
  if (!host) {
    problems.push(
      'No SMTP host configured. Set SMTP_PROVIDER (for example "resend", "gmail", "outlook") or SMTP_HOST for a custom server.'
    );
  }
  if (password && !user) {
    problems.push(
      `A password is configured but no username is. Set SMTP_USER (or SMTP_USERNAME) for ${host || 'your provider'} — most providers reject unauthenticated mail with "530 authentication required".`
    );
  }
  if (user && !password) {
    problems.push('SMTP_USER is set but SMTP_PASSWORD (or SMTP_PASSWORD_FILE) is missing.');
  }
  if (host && !from) {
    warnings.push('SMTP_FROM is not set; each campaign must then provide its own sender email.');
  }
  if (encryption === 'none' && !boolEnv('SMTP_ALLOW_INSECURE')) {
    warnings.push('TLS is disabled for this SMTP connection; enable SMTP_TLS=ssl or starttls in production.');
  }

  const settings = {
    provider: preset.key,
    providerLabel: preset.label,
    providerHint: preset.hint,
    host,
    port,
    encryption,
    user,
    password,
    from,
    replyTo,
    requireTLS: encryption === 'starttls',
    ignoreTLS: encryption === 'none',
    tlsRejectUnauthorized: boolEnv('SMTP_TLS_REJECT_UNAUTHORIZED', true),
    connectionTimeout: intEnv('SMTP_CONNECTION_TIMEOUT_MS', 15000),
    greetingTimeout: intEnv('SMTP_GREETING_TIMEOUT_MS', 15000),
    socketTimeout: intEnv('SMTP_SOCKET_TIMEOUT_MS', 45000),
  };

  return {
    ...settings,
    configured: problems.length === 0 && Boolean(host),
    problem: problems[0] || null,
    problems,
    warnings,
    secretProblem,
  };
}

function status() {
  const settings = resolveSettings();
  return {
    configured: settings.configured,
    provider: settings.provider,
    provider_label: settings.providerLabel,
    provider_hint: settings.providerHint,
    host: settings.host || null,
    port: settings.host ? settings.port : null,
    encryption: settings.encryption,
    encryption_label: ENCRYPTION_LABEL[settings.encryption],
    secure: settings.encryption === 'ssl',
    auth_configured: Boolean(settings.user && settings.password),
    username: providers.maskCredential(settings.user),
    from: settings.from || null,
    reply_to: settings.replyTo || null,
    concurrency: concurrency(),
    problem: settings.problem || settings.secretProblem || null,
    warnings: settings.warnings,
    providers: providers.list(),
    sender_domain: domainOf(settings.from) || domainOf(settings.user) || null,
    allow_custom_sender: boolEnv('SMTP_ALLOW_CUSTOM_SENDER', false),
  };
}

function isConfigured() {
  return resolveSettings().configured;
}

function concurrency() {
  const value = intEnv('SMTP_SEND_CONCURRENCY', 3);
  return Math.max(1, Math.min(value, 10));
}

function createTransport(settings) {
  return nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.encryption === 'ssl',
    ...(settings.user ? { auth: { user: settings.user, pass: settings.password } } : {}),
    requireTLS: settings.requireTLS,
    ignoreTLS: settings.ignoreTLS,
    connectionTimeout: settings.connectionTimeout,
    greetingTimeout: settings.greetingTimeout,
    socketTimeout: settings.socketTimeout,
    tls: { rejectUnauthorized: settings.tlsRejectUnauthorized },
    logger: false,
    debug: false,
  });
}

function transport() {
  const settings = resolveSettings();
  if (!settings.configured) {
    const error = new Error(settings.problem || settings.secretProblem || 'SMTP is not configured');
    error.code = 'smtp_not_configured';
    throw error;
  }

  const cacheKey = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        host: settings.host,
        port: settings.port,
        encryption: settings.encryption,
        user: settings.user,
        from: settings.from,
        replyTo: settings.replyTo,
        pass: settings.password ? crypto.createHash('sha256').update(settings.password).digest('hex') : '',
        tls: settings.tlsRejectUnauthorized,
      })
    )
    .digest('hex');

  if (!cached || cached.key !== cacheKey) {
    cached = { key: cacheKey, transport: createTransport(settings) };
  }
  return cached.transport;
}

/** Remove the password from any text that may end up in an API response or log. */
function scrub(text, settings) {
  let out = String(text === undefined || text === null ? '' : text);
  const password = settings && settings.password;
  if (password) out = out.split(password).join('[redacted]');
  return out.trim().slice(0, 600);
}

/**
 * Turn a Nodemailer / provider error into an actionable message.
 * Never includes credentials; always includes the server's own response when
 * there is one, so the admin can see why the provider refused.
 */
function describeSmtpError(err, options = {}) {
  const settings = options.settings || resolveSettings();
  const code = String(err?.code || '');
  const response = scrub(err?.response || err?.responseCode || '', settings);
  const raw = scrub(err?.message || err || 'Unknown SMTP error', settings);
  const target = settings.host ? `${settings.host}:${settings.port}` : 'the SMTP server';
  const mode = ENCRYPTION_LABEL[settings.encryption] || settings.encryption;
  const userLabel = settings.user ? providers.maskCredential(settings.user) : 'no user';
  const responseSuffix = response && !raw.includes(response) ? ` Server response: ${response}` : '';
  const hint = settings.providerHint ? ` ${settings.providerHint}` : '';

  if (code === 'smtp_not_configured') {
    return { code: 'smtp_not_configured', message: raw };
  }

  const authFailure =
    code === 'EAUTH' ||
    /\b(535|534|530|531)\b/.test(response) ||
    /authenticat|invalid login|invalid credentials|username and password/i.test(`${raw} ${response}`);
  if (authFailure) {
    // Always keep the provider's own reason (e.g. "530 authentication required")
    // visible: it is what distinguishes a wrong password from a missing username.
    const detail = response || raw;
    return {
      code: 'smtp_auth_failed',
      message: `SMTP authentication failed (${target}, ${userLabel}). Check SMTP_USER and SMTP_PASSWORD.${hint}${detail ? ` Server response: ${detail}` : ''}`,
    };
  }

  if (/certificate|self.signed|ETLS|ERR_TLS|wrong version number|SSL routines/i.test(`${code} ${raw} ${response}`)) {
    return {
      code: 'smtp_tls_failed',
      message: `TLS negotiation with ${target} failed while using ${mode}. Match SMTP_TLS to the port (ssl for 465, starttls for 587). Only use SMTP_TLS_REJECT_UNAUTHORIZED=false for a self-signed test server.${responseSuffix}`,
    };
  }

  if (/ENOTFOUND|EAI_AGAIN|EDNS/i.test(code)) {
    return {
      code: 'smtp_host_not_found',
      message: `The SMTP host "${settings.host}" could not be resolved. Check SMTP_HOST for typos and the container's DNS.`,
    };
  }

  if (/ECONNREFUSED|ECONNECTION|ESOCKET|EHOSTUNREACH|ENETUNREACH/i.test(code)) {
    return {
      code: 'smtp_connection_failed',
      message: `Could not connect to ${target} (${mode}). Check SMTP_HOST/SMTP_PORT, whether the provider requires TLS on that port, and that outbound SMTP is not blocked by the host or firewall.${responseSuffix || ` ${raw}`}`,
    };
  }

  if (/ETIMEDOUT|ETIMEOUT|ECONNRESET|socket close/i.test(`${code} ${raw}`)) {
    return {
      code: 'smtp_timeout',
      message: `${target} did not answer in time (${mode}). Check connectivity and the SMTP timeout settings.${responseSuffix}`,
    };
  }

  // The message was rejected after the envelope was accepted. Providers differ
  // in how they phrase this: Resend reports both a bad From and a bad To as
  // "EMESSAGE / 550" at DATA, so classify on the response text (recipient
  // first — "Invalid `to` field" must not be mistaken for a sender problem).
  const command = String(err?.command || '');
  const rejected =
    code === 'EMESSAGE' ||
    code === 'EENVELOPE' ||
    /\b(55[0-4])\b/.test(response);
  if (rejected) {
    const detail = response || raw;
    const detailSuffix = detail ? ` Server response: ${detail}` : '';
    const aboutRecipient =
      command === 'RCPT TO' ||
      /invalid\s+`?to`?|recipient|mailbox|no such user|does not exist|unknown user/i.test(
        `${response} ${raw}`
      );
    const aboutSender =
      !aboutRecipient &&
      (command === 'MAIL FROM' ||
        /from address|sender|domain is not verified|not verified|not authorized|mail from/i.test(
          `${response} ${raw}`
        ));

    if (aboutRecipient) {
      return {
        code: 'smtp_recipient_rejected',
        message: `The provider rejected the recipient address.${detailSuffix}`,
      };
    }
    if (aboutSender) {
      return {
        code: 'smtp_sender_rejected',
        message: `The provider rejected the sender address while sending via ${target}. Verify SMTP_FROM (or the campaign sender) belongs to a domain authorized by the provider.${hint}${detailSuffix}`,
      };
    }
    return {
      code: 'smtp_message_rejected',
      message: `The provider rejected the message.${detailSuffix || ` ${raw}`}`,
    };
  }

  if (/^4\d\d\b/.test(response) || /try again|rate limit|throttl/i.test(`${raw} ${response}`)) {
    return {
      code: 'smtp_temporary_failure',
      message: `The SMTP server temporarily rejected the message; retry later.${responseSuffix || ` ${raw}`}`,
    };
  }

  return {
    code: 'smtp_error',
    message: `SMTP delivery via ${target} failed.${responseSuffix || ` ${raw}`}`,
  };
}

function sanitizeHeader(value) {
  return String(value || '').replace(/[\r\n]+/g, ' ').trim();
}

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
const FILE_PLACEHOLDER = /\{\{\s*file\s*:\s*([^}]+?)\s*\}\}/gi;
// The file uploaded as part of the template/campaign (no file name needed).
const ATTACHMENT_PLACEHOLDER = /\{\{\s*attachment\s*\}\}/gi;

/** "<uuid>--Q3-Brochure.pdf" → "Q3-Brochure.pdf" */
function uploadDisplayName(name) {
  const decoded = String(name || '').trim();
  return decoded.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}--/i, '');
}

/** Stored name from a placeholder value, reduced to a single path segment. */
function uploadNameOf(value) {
  return decodeURIComponent(String(value || '').trim()).split(/[\\/]/).pop();
}

/** Uploaded files referenced by {{file:<stored name>}} in the given texts. */
function referencedFiles(...texts) {
  const names = new Set();
  for (const text of texts) {
    for (const match of String(text || '').matchAll(FILE_PLACEHOLDER)) {
      const name = uploadNameOf(match[1]);
      if (name && name !== '.' && name !== '..') names.add(name);
    }
  }
  return [...names];
}

/** nodemailer attachments for the referenced uploads that still exist. */
function attachmentsFor(names) {
  const attachments = [];
  for (const name of names) {
    const fullPath = path.join(UPLOADS_DIR, name);
    if (path.dirname(fullPath) !== UPLOADS_DIR || !fs.existsSync(fullPath)) continue;
    attachments.push({ filename: uploadDisplayName(name), path: fullPath });
  }
  return attachments;
}

/**
 * Replace {{name}}, {{first_name}}, {{company}} and {{email}} per recipient.
 * A {{file:<stored name>}} or {{attachment}} placeholder becomes the file's
 * readable name — the file itself is attached to the message by
 * sendCampaignEmail.
 */
function personalize(text, recipient, attachmentName) {
  const values = {
    name: recipient?.name || '',
    first_name: (recipient?.name || '').split(/\s+/)[0] || '',
    company: recipient?.company || '',
    email: recipient?.email || '',
  };
  const attachmentLabel = attachmentName ? uploadDisplayName(uploadNameOf(attachmentName)) : '';
  return String(text || '')
    .replace(/\{\{\s*(name|first_name|company|email)\s*\}\}/gi, (_, key) => {
      return values[key.toLowerCase()] || '';
    })
    .replace(FILE_PLACEHOLDER, (_, name) => uploadDisplayName(uploadNameOf(name)))
    .replace(ATTACHMENT_PLACEHOLDER, attachmentLabel);
}

/** Extract the bare address from "Name <address>" or a plain address. */
function addressOf(value) {
  const text = String(value || '').trim();
  const angled = text.match(/<([^>]+)>/);
  return (angled ? angled[1] : text).trim();
}

function domainOf(value) {
  const address = addressOf(value).toLowerCase();
  const at = address.lastIndexOf('@');
  return at === -1 ? '' : address.slice(at + 1).replace(/[^a-z0-9.-]/g, '');
}

function formatFrom(from) {
  if (!from) return '';
  if (typeof from === 'string') return from;
  return from.name ? `${from.name} <${from.address}>` : String(from.address || '');
}

/**
 * Decide which From address may be used for a campaign.
 *
 * Hosted providers only accept a sender on a domain they have authorized: the
 * configured SMTP_FROM domain, or the authenticated mailbox for Gmail/Outlook.
 * A campaign sender on any other domain is replaced by SMTP_FROM and reported
 * (never sent, never silently accepted), unless SMTP_ALLOW_CUSTOM_SENDER=true
 * explicitly opts into provider-side rewriting.
 */
function resolveFrom(campaign) {
  const settings = resolveSettings();
  const requestedAddress = addressOf(campaign?.sender_email);
  const requested = requestedAddress
    ? { name: campaign.sender_name || undefined, address: requestedAddress }
    : null;
  const fallback = settings.from;
  const allowCustom = boolEnv('SMTP_ALLOW_CUSTOM_SENDER', false);
  const allowedDomain = domainOf(fallback) || domainOf(settings.user);

  if (!requested) {
    if (!fallback) {
      throw new Error(
        'This campaign has no sender email and SMTP_FROM is not set. Add a sender email to the campaign or configure SMTP_FROM.'
      );
    }
    return {
      from: fallback,
      fromLabel: formatFrom(fallback),
      requested: null,
      overridden: false,
      warning: null,
      allowedDomain,
      allowCustom,
    };
  }

  const sameDomain = Boolean(allowedDomain) && domainOf(requested.address) === allowedDomain;
  if (sameDomain || allowCustom) {
    return {
      from: requested,
      fromLabel: formatFrom(requested),
      requested: requested.address,
      overridden: false,
      warning: null,
      allowedDomain,
      allowCustom,
    };
  }

  if (!fallback) {
    const error = new Error(
      `The campaign sender ${requested.address} is not authorized by the SMTP provider and no SMTP_FROM is configured. Use an address on ${allowedDomain || 'a verified domain'}, or set SMTP_ALLOW_CUSTOM_SENDER=true if the provider rewrites unknown senders.`
    );
    error.code = 'smtp_sender_not_allowed';
    throw error;
  }

  return {
    from: fallback,
    fromLabel: formatFrom(fallback),
    requested: requested.address,
    overridden: true,
    warning: `The campaign sender ${requested.address} is not on the provider's authorized domain (${allowedDomain || 'unknown'}), so this send used ${formatFrom(fallback)}.`,
    allowedDomain,
    allowCustom,
  };
}

function fromFor(campaign) {
  return resolveFrom(campaign).from;
}

/** True only for failures where the message was not accepted and a retry is safe. */
function isRetryableError(err) {
  const code = String(err?.code || '');
  const response = String(err?.response || '');
  const message = String(err?.message || '');

  // Transport-level failures happen before the server accepted anything.
  if (['ECONNECTION', 'ETIMEDOUT', 'EDNS', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(code)) {
    return true;
  }
  // Explicit 4xx deferrals (greylisting, throttling) mean "retry later".
  if (/^4\d\d\b/.test(response) || /try again|temporar|rate limit|too many|throttl/i.test(`${response} ${message}`)) {
    return true;
  }
  return false;
}

async function sendCampaignEmail({ campaign, recipient, from }) {
  const settings = resolveSettings();
  // The file uploaded with the template/campaign is always part of the message,
  // whether it is referenced by {{attachment}} or inserted by file name.
  const attachmentName = campaign.attachment_name
    ? uploadNameOf(campaign.attachment_name)
    : '';
  const fileNames = referencedFiles(campaign.subject, campaign.body);
  if (attachmentName && !fileNames.includes(attachmentName)) fileNames.push(attachmentName);

  const subject = sanitizeHeader(personalize(campaign.subject, recipient, attachmentName));
  const text = personalize(campaign.body, recipient, attachmentName);
  const attachments = attachmentsFor(fileNames);

  const info = await transport().sendMail({
    from: from || fromFor(campaign),
    to: { name: recipient.name || undefined, address: recipient.email },
    subject,
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(settings.replyTo ? { replyTo: settings.replyTo } : {}),
    headers: { 'X-Campaign-Id': campaign.id },
  });

  return {
    messageId: info.messageId || '',
    response: info.response || '',
  };
}

/**
 * Verify the connection/credentials and send one real message.
 * The caller only reports success when the server actually accepted the mail.
 */
async function sendTestEmail({ to }) {
  const settings = resolveSettings();
  if (!settings.configured) {
    const error = new Error(settings.problem || settings.secretProblem || 'SMTP is not configured');
    error.code = 'smtp_not_configured';
    throw error;
  }

  const from = settings.from;
  if (!from) {
    const error = new Error('SMTP_FROM is not set, so a test email cannot be sent.');
    error.code = 'smtp_from_missing';
    throw error;
  }

  const mailer = transport();

  try {
    await mailer.verify();
  } catch (err) {
    throw describeSmtpError(err, { settings });
  }

  const sentAt = new Date().toISOString();
  const mode = ENCRYPTION_LABEL[settings.encryption] || settings.encryption;

  try {
    const info = await mailer.sendMail({
      from,
      to,
      subject: `PhilManPower SMTP test (${settings.providerLabel})`,
      text: [
        'This is a test email from PhilManPower.',
        '',
        `Provider:  ${settings.providerLabel} (${settings.provider})`,
        `Server:    ${settings.host}:${settings.port} (${mode})`,
        `Auth user: ${settings.user ? providers.maskCredential(settings.user) : 'none'}`,
        `Sent at:   ${sentAt}`,
        '',
        'If you can read this message, campaign delivery is working.',
      ].join('\n'),
      ...(settings.replyTo ? { replyTo: settings.replyTo } : {}),
      headers: { 'X-PhilManPower-Test': settings.provider },
    });

    return {
      accepted: (info.accepted || []).map((address) => String(address)),
      rejected: (info.rejected || []).map((address) => String(address)),
      message_id: info.messageId || '',
      response: scrub(info.response || '', settings),
      provider: settings.provider,
      provider_label: settings.providerLabel,
      host: settings.host,
      port: settings.port,
      encryption: settings.encryption,
      from,
      to,
      sent_at: sentAt,
    };
  } catch (err) {
    throw describeSmtpError(err, { settings });
  }
}

module.exports = {
  isConfigured,
  status,
  concurrency,
  fromFor,
  resolveFrom,
  formatFrom,
  domainOf,
  isRetryableError,
  personalize,
  referencedFiles,
  attachmentsFor,
  sendCampaignEmail,
  sendTestEmail,
  describeSmtpError,
  resolveSettings,
  ENCRYPTION_LABEL,
};
