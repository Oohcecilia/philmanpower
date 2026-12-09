const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { authMiddleware, adminOnly } = require('../middleware/auth');
const {
  UPLOADS_DIR,
  ensureUploadsDir,
  isAllowedFile,
  storedName,
  originalNameOf,
  describeFile,
} = require('../lib/uploads');

const router = express.Router();

ensureUploadsDir();
const uploadsDir = UPLOADS_DIR;

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadsDir),
  filename: (req, file, cb) => cb(null, storedName(file.originalname)),
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (req, file, cb) => {
    if (!isAllowedFile(file.originalname)) {
      return cb(
        new Error(
          `Unsupported file type "${path.extname(file.originalname || '').toLowerCase() || 'unknown'}". Upload a PDF, Word, Excel, PowerPoint, CSV, text, image or ZIP file.`
        )
      );
    }
    return cb(null, true);
  },
});

// POST /api/upload — store a file and return its URL
router.post('/', authMiddleware, (req, res) => {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'File is too large. The limit is 10 MB.'
          : err.message;
      return res.status(400).json({ error: message });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }
    return res.json({
      file_url: `/uploads/${encodeURIComponent(req.file.filename)}`,
      file_name: req.file.filename,
      original_name: originalNameOf(req.file.filename),
      size: req.file.size,
    });
  });
});

// GET /api/upload/files — uploaded files, newest first
router.get('/files', authMiddleware, adminOnly, async (req, res) => {
  try {
    const entries = await fs.promises.readdir(uploadsDir);
    const files = [];
    for (const name of entries) {
      if (name.startsWith('.')) continue;
      try {
        const stats = await fs.promises.stat(path.join(uploadsDir, name));
        if (stats.isFile()) files.push(describeFile(name, stats));
      } catch {
        // A file removed mid-listing is simply not reported.
      }
    }
    files.sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at));
    return res.json(files);
  } catch (err) {
    console.error('Failed to list uploads:', err.message);
    return res.status(503).json({ error: 'Could not load uploaded files' });
  }
});

// DELETE /api/upload/files/:name
router.delete('/files/:name', authMiddleware, adminOnly, async (req, res) => {
  const name = path.basename(String(req.params.name || ''));
  if (!name || name.startsWith('.')) {
    return res.status(400).json({ error: 'Invalid file name' });
  }
  try {
    await fs.promises.unlink(path.join(uploadsDir, name));
    return res.json({ message: 'File removed' });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'File not found' });
    }
    console.error('Failed to remove upload:', err.message);
    return res.status(500).json({ error: 'Could not remove the file' });
  }
});

module.exports = router;
