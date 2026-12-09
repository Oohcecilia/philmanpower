const jwt = require('jsonwebtoken');
const db = require('../db');
const { requireSecret } = require('../lib/config');
const { UnauthorizedError, ForbiddenError } = require('../lib/errors');

const TOKEN_TTL = process.env.JWT_TTL || '7d';

let cachedSecret = null;

/** JWT_SECRET is mandatory – there is no hardcoded fallback. */
function jwtSecret() {
  if (!cachedSecret) {
    cachedSecret = requireSecret(
      'JWT_SECRET',
      'Generate one with: openssl rand -hex 32, then set JWT_SECRET (or JWT_SECRET_FILE).'
    );
  }
  return cachedSecret;
}

/**
 * Verify the bearer token and that its account still exists and is active, so
 * deactivating a user also ends sessions that are already signed in.
 */
async function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  const token = authHeader.slice('Bearer '.length).trim();
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret(), { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  let user;
  try {
    user = await db.getUserById(decoded.id || decoded._id);
  } catch (err) {
    console.error('Token account lookup failed:', err.message);
    return res.status(503).json({ error: 'Authentication temporarily unavailable' });
  }
  if (!user) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  if (user.is_active === false) {
    return res.status(403).json({
      error: 'This account has been deactivated. Ask an administrator to reactivate it.',
      code: 'account_deactivated',
    });
  }

  // Password changes bump the account's token version, which invalidates every
  // token issued before the change (other browsers and devices).
  if ((Number(decoded.tv) || 0) !== (Number(user.token_version) || 0)) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  req.user = decoded;
  return next();
}

function adminOnly(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  return next();
}

function generateToken(user) {
  return jwt.sign(
    {
      id: user._id || user.id,
      email: user.email,
      username: user.username,
      role: user.role,
      tv: Number(user.token_version) || 0,
    },
    jwtSecret(),
    { expiresIn: TOKEN_TTL, algorithm: 'HS256' }
  );
}

module.exports = { authMiddleware, adminOnly, generateToken, jwtSecret, UnauthorizedError, ForbiddenError };
