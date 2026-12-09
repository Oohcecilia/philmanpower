/**
 * Google reCAPTCHA v2 verification, server-side only.
 *
 * The browser never decides whether a challenge passed: the widget token is
 * validated here against Google's siteverify endpoint using
 * `RECAPTCHA_SECRET_KEY` (or `RECAPTCHA_SECRET_KEY_FILE`).
 *
 * The app runs without keys; submissions are then rejected with a clear
 * "not configured" response instead of being silently accepted.
 */
const { getSecret, intEnv } = require('./config');

const DEFAULT_VERIFY_URL = 'https://www.google.com/recaptcha/api/siteverify';

function secret() {
  return getSecret('RECAPTCHA_SECRET_KEY');
}

function isConfigured() {
  return Boolean(secret());
}

function verifyUrl() {
  return process.env.RECAPTCHA_VERIFY_URL || DEFAULT_VERIFY_URL;
}

async function verify(token, remoteIp) {
  if (!isConfigured()) {
    return {
      ok: false,
      status: 503,
      code: 'captcha_not_configured',
      error: 'CAPTCHA verification is not configured on the server.',
    };
  }

  if (!token) {
    return {
      ok: false,
      status: 400,
      code: 'captcha_failed',
      error: 'Please complete the CAPTCHA verification before sending.',
    };
  }

  const body = new URLSearchParams({ secret: secret(), response: String(token) });
  if (remoteIp) body.set('remoteip', remoteIp);

  let response;
  try {
    response = await fetch(verifyUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(intEnv('RECAPTCHA_TIMEOUT_MS', 10000)),
    });
  } catch (err) {
    console.error('reCAPTCHA verification request failed:', err.message);
    return {
      ok: false,
      status: 503,
      code: 'captcha_unavailable',
      error: 'CAPTCHA verification is temporarily unavailable. Please try again.',
    };
  }

  if (!response.ok) {
    console.error(`reCAPTCHA verification returned HTTP ${response.status}`);
    return {
      ok: false,
      status: 503,
      code: 'captcha_unavailable',
      error: 'CAPTCHA verification is temporarily unavailable. Please try again.',
    };
  }

  const result = await response.json().catch(() => ({}));
  if (result.success !== true) {
    const codes = Array.isArray(result['error-codes']) ? result['error-codes'].join(', ') : 'none';
    console.warn(`reCAPTCHA rejected a token (${codes})`);
    return {
      ok: false,
      status: 400,
      code: 'captcha_failed',
      error: 'CAPTCHA verification failed. Please try again.',
    };
  }

  return { ok: true };
}

module.exports = { isConfigured, verify };
