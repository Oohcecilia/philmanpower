/**
 * Shared rules for uploaded files.
 *
 * Uploads are served back from /uploads, so only document/image types are
 * accepted — never HTML, SVG or scripts that would run on this origin. Stored
 * names are `<uuid>--<readable-name>`, which keeps them unique while retaining
 * a name an administrator (or the recipient) can recognise.
 */
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');

const ALLOWED_EXTENSIONS = new Set([
  '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.csv', '.txt', '.rtf',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.zip',
]);

const UUID_PREFIX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}--/i;

function ensureUploadsDir() {
  if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

function extensionOf(name) {
  return path.extname(name || '').toLowerCase();
}

function isAllowedFile(name) {
  return ALLOWED_EXTENSIONS.has(extensionOf(name));
}

/** "Q3 Brochure.pdf" → "Q3-Brochure.pdf" (readable, URL- and shell-safe). */
function safeName(original) {
  const ext = extensionOf(original);
  const base = path
    .basename(original || '', path.extname(original || ''))
    .normalize('NFKD')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80) || 'file';
  return `${base}${ext}`;
}

function storedName(original) {
  return `${uuidv4()}--${safeName(original)}`;
}

function originalNameOf(filename) {
  const separator = filename.indexOf('--');
  return separator === -1 ? filename : filename.slice(separator + 2);
}

function displayNameOf(filename) {
  return String(filename || '').replace(UUID_PREFIX, '');
}

function describeFile(filename, stats) {
  return {
    name: filename,
    original_name: originalNameOf(filename),
    url: `/uploads/${encodeURIComponent(filename)}`,
    size: stats.size,
    uploaded_at: stats.mtime.toISOString(),
  };
}

/** Write a buffer into the uploads directory under a safe, unique name. */
function saveBuffer(buffer, originalName) {
  ensureUploadsDir();
  const filename = storedName(originalName);
  fs.writeFileSync(path.join(UPLOADS_DIR, filename), buffer, { mode: 0o644 });
  return {
    name: filename,
    original_name: originalNameOf(filename),
    url: `/uploads/${encodeURIComponent(filename)}`,
    size: buffer.length,
  };
}

/** Absolute path for a bare upload name, or null if it escapes the directory. */
function resolveUpload(name) {
  const basename = path.basename(String(name || ''));
  if (!basename || basename !== name || basename.startsWith('.')) return null;
  const full = path.join(UPLOADS_DIR, basename);
  return path.dirname(full) === UPLOADS_DIR ? full : null;
}

module.exports = {
  UPLOADS_DIR,
  ALLOWED_EXTENSIONS,
  ensureUploadsDir,
  isAllowedFile,
  safeName,
  storedName,
  originalNameOf,
  displayNameOf,
  describeFile,
  saveBuffer,
  resolveUpload,
};
