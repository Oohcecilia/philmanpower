const express = require('express');
const multer = require('multer');
const db = require('../db');
const recaptcha = require('../lib/recaptcha');
const rateLimit = require('../lib/consultationRateLimit');
const { isAllowedFile, saveBuffer } = require('../lib/uploads');
const { intEnv } = require('../lib/config');

const router = express.Router();

const MAX_ATTACHMENT_BYTES = intEnv('CONSULTATION_MAX_ATTACHMENT_MB', 5) * 1024 * 1024;

// Attachments are held in memory until the CAPTCHA and fields are accepted, so
// a rejected bot request never writes to the uploads directory.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1 },
  fileFilter: (req, file, cb) => {
    if (!isAllowedFile(file.originalname)) {
      return cb(
        new Error(
          'Unsupported file type. Attach a PDF, Word, Excel, PowerPoint, CSV, text, image or ZIP file.'
        )
      );
    }
    return cb(null, true);
  },
});

function attachmentMiddleware(req, res, next) {
  upload.single('attachment')(req, res, (err) => {
    if (!err) return next();
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      error: tooLarge
        ? `Attachment is too large. The limit is ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`
        : err.message,
      code: tooLarge ? 'attachment_too_large' : 'attachment_invalid',
    });
  });
}

function field(req, key, label) {
  const direct = typeof req.body?.[key] === 'string' ? req.body[key].trim() : '';
  if (direct) return direct;
  const match = String(req.body?.body || '').match(new RegExp(`${label}: (.+)`));
  return (match?.[1] || '').trim();
}

// POST /api/email/send - sends the consultation enquiry and stores it.
// Accepts JSON (legacy) or multipart/form-data with an optional attachment.
router.post('/send', (req, res, next) => {
  const limit = rateLimit.consume(req);
  if (!limit.allowed) {
    res.set('Retry-After', String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
    return res.status(429).json({
      error: 'Too many requests from this address. Please try again later.',
      code: 'rate_limited',
    });
  }
  return next();
}, attachmentMiddleware, async (req, res) => {
  try {
    const { to, subject, body } = req.body || {};

    const captcha = await recaptcha.verify(req.body?.captcha_token, req.ip);
    if (!captcha.ok) {
      return res.status(captcha.status || 400).json({
        error: captcha.error,
        code: captcha.code || 'captcha_failed',
      });
    }

    const submission = {
      name: field(req, 'name', 'Name') || 'Unknown',
      company: field(req, 'company', 'Company'),
      email: field(req, 'email', 'Email'),
      phone: field(req, 'phone', 'Phone'),
      country: field(req, 'country', 'Country'),
      industry: field(req, 'industry', 'Industry'),
      employees_needed: field(req, 'employees_needed', 'Employees Needed'),
      start_date: field(req, 'start_date', 'Preferred Start Date'),
      message: field(req, 'message', 'Message'),
    };

    if (!submission.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(submission.email)) {
      return res.status(400).json({ error: 'A valid email address is required.', code: 'invalid_email' });
    }
    if (!submission.message) {
      return res.status(400).json({ error: 'A message is required.', code: 'invalid_message' });
    }

    console.log('--- Email Request ---');
    console.log(`To: ${to}`);
    console.log(`Subject: ${subject}`);
    console.log(`Body:\n${body}`);
    console.log('---------------------');

    const attachment = req.file
      ? saveBuffer(req.file.buffer, req.file.originalname)
      : null;

    const doc = await db.getEntity('contact_submissions').create({
      name: submission.name,
      company: submission.company,
      email: submission.email,
      phone: submission.phone,
      country: submission.country,
      industry: submission.industry,
      employees_needed: submission.employees_needed,
      start_date: submission.start_date,
      message: submission.message,
      status: 'new',
      ...(attachment ? { file_url: attachment.url } : {}),
    });

    return res.json({
      success: true,
      id: doc.id,
      ...(attachment ? { file_url: attachment.url } : {}),
    });
  } catch (err) {
    console.error('Email error:', err);
    return res.status(500).json({ error: err.message });
  }
});

module.exports = router;
