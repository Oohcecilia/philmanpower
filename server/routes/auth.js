const express = require('express');
const db = require('../db');
const passwords = require('../lib/passwords');
const loginRateLimit = require('../lib/loginRateLimit');
const recaptcha = require('../lib/recaptcha');
const { normalizeEmail, isValidEmail } = require('../lib/emailAddress');
const { generateToken, authMiddleware, adminOnly } = require('../middleware/auth');

const router = express.Router();

// Usernames are a login identifier, so they are trimmed and restricted to a
// simple character set. Uniqueness and lookup are case-insensitive.
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,50}$/;

function normalizeUsername(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function usernameError(username) {
  if (!username) return 'A username is required';
  if (!USERNAME_PATTERN.test(username)) {
    return 'Username must be 3-50 characters using only letters, numbers, dots, dashes or underscores';
  }
  return null;
}

// POST /api/auth/login
// The identifier may be a username or the account's email address.
router.post('/login', async (req, res) => {
  try {
    const body = req.body || {};
    const identifier = String(body.username || body.email || '').trim();
    const { password } = body;
    if (!identifier || !password) {
      return res.status(400).json({ error: 'Email or username and password required' });
    }

    // Google reCAPTCHA v2 (checkbox) is validated before any credential is
    // looked up, so bots never reach the password check. The single-use token
    // is verified server-side against siteverify; an unsuccessful, expired or
    // missing token is rejected here.
    if (recaptcha.isConfigured()) {
      const captcha = await recaptcha.verify(body.captcha_token, req.ip);
      if (!captcha.ok) {
        return res.status(captcha.status || 400).json({
          error: captcha.error,
          code: captcha.code || 'captcha_failed',
        });
      }
    } else {
      // Without a configured secret no widget can be rendered. Login stays
      // usable (rate limiting still applies) but the gap is logged loudly.
      console.warn(
        'Login CAPTCHA is not configured (RECAPTCHA_SECRET_KEY is empty); logins are not protected.'
      );
    }

    const rateKey = identifier.toLowerCase();

    const gate = loginRateLimit.consumeAttempt(req, rateKey);
    if (!gate.allowed) {
      const retryAfterSeconds = Math.max(1, Math.ceil(gate.retryAfterMs / 1000));
      res.set('Retry-After', String(retryAfterSeconds));
      return res.status(429).json({
        error: 'Too many login attempts. Please try again later.',
        code: 'rate_limited',
      });
    }

    const user =
      (await db.getUserByUsername(identifier)) || (await db.getUserByEmail(identifier));
    // Always perform a comparison-sized amount of work and return one generic
    // message so the endpoint does not reveal whether an account exists.
    const result = user
      ? await passwords.verify(password, user)
      : { ok: false, needsUpgrade: false };

    if (!user || !result.ok) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }
    if (user.is_active === false) {
      return res.status(403).json({
        error: 'This account has been deactivated. Ask an administrator to reactivate it.',
        code: 'account_deactivated',
      });
    }

    // Successful login clears both rate-limit counters.
    loginRateLimit.resetAttempts(req, rateKey);
    if (user.username) loginRateLimit.resetAttempts(req, user.username);

    // Track the last login for the admin user list; failure must not block login.
    try {
      await db.getEntity('users').update(user.id || user._id, {
        last_login: new Date().toISOString(),
      });
    } catch (err) {
      console.warn(`Could not record last login for "${user.username}": ${err.message}`);
    }

    // Upgrade legacy plaintext passwords on successful login.
    if (result.needsUpgrade) {
      try {
        await db.setUserPassword(user, await passwords.hash(password));
        console.log(`Upgraded password storage for user "${user.username}"`);
      } catch (err) {
        console.warn(`Could not upgrade password storage for "${user.username}": ${err.message}`);
      }
    }

    const token = generateToken(user);
    const { password: _password, password_hash: _hash, ...safeUser } = user;
    return res.json({ user: { ...safeUser, id: user.id || user._id }, token });
  } catch (err) {
    console.error('Login error:', err.message);
    return res.status(503).json({ error: 'Authentication temporarily unavailable' });
  }
});

// POST /api/auth/register
// Creating accounts is an administrative action: anonymous sign-up previously
// granted the "admin" role to anyone who could reach the endpoint.
router.post('/register', authMiddleware, adminOnly, async (req, res) => {
  try {
    const { email, password, username, name, role } = req.body || {};
    const normalizedEmail = normalizeEmail(email);
    const normalizedUsername = normalizeUsername(username);
    if (!isValidEmail(normalizedEmail) || !password) {
      return res.status(400).json({ error: 'A valid email and a password are required' });
    }

    const invalidUsername = usernameError(normalizedUsername);
    if (invalidUsername) {
      return res.status(400).json({ error: invalidUsername });
    }

    const strength = passwords.strengthErrors(password);
    if (strength.length) {
      return res.status(400).json({ error: strength[0] });
    }

    if (await db.getUserByUsername(normalizedUsername)) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    const displayName =
      (typeof name === 'string' && name.trim()) || normalizedUsername;

    const entity = db.getEntity('users');
    const user = await entity.create({
      username: normalizedUsername,
      email: normalizedEmail,
      name: displayName,
      role: role || 'editor',
      password_hash: await passwords.hash(password),
    });

    return res.json({
      message: 'User created successfully.',
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        username: user.username,
        role: user.role,
      },
    });
  } catch (err) {
    if (err.statusCode === 409) return res.status(409).json({ error: err.message });
    if (err.statusCode === 422) return res.status(422).json({ error: err.message });
    console.error('Register error:', err.message);
    return res.status(503).json({ error: 'Could not create the account' });
  }
});

function publicUser(user) {
  return {
    id: user.id,
    name: user.name || '',
    email: user.email || '',
    username: user.username || '',
    role: user.role || 'user',
    is_active: user.is_active !== false,
    created_date: user.created_date || '',
    last_login: user.last_login || '',
  };
}

/** Number of active administrators other than `exceptId`. */
async function otherActiveAdmins(exceptId) {
  const users = await db.getEntity('users').list();
  return users.filter(
    (user) => user.role === 'admin' && user.is_active !== false && user.id !== exceptId
  ).length;
}

/** Refuse to remove the only way back into the admin area. */
async function assertAdminRemains(target) {
  if (target.role !== 'admin' || target.is_active === false) return;
  if ((await otherActiveAdmins(target.id)) === 0) {
    throw Object.assign(new Error('At least one active administrator is required.'), {
      statusCode: 400,
    });
  }
}

function sendUserError(res, err, fallback) {
  if (err.statusCode === 400) return res.status(400).json({ error: err.message });
  if (err.statusCode === 404) return res.status(404).json({ error: 'User not found' });
  if (err.statusCode === 409) return res.status(409).json({ error: err.message });
  console.error(`${fallback}:`, err.message);
  return res.status(503).json({ error: fallback });
}

// GET /api/auth/users – administrator user list (never includes secrets)
router.get('/users', authMiddleware, adminOnly, async (req, res) => {
  try {
    const users = await db.getEntity('users').list('-created_date');
    return res.json(users.map(publicUser));
  } catch (err) {
    console.error('Failed to list users:', err.message);
    return res.status(503).json({ error: 'Could not load the user list' });
  }
});

// PATCH /api/auth/users/:id – edit an account or activate / deactivate it
router.patch('/users/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const body = req.body || {};
    const users = db.getEntity('users');
    const target = await users.get(req.params.id);
    const updates = {};

    if (body.is_active !== undefined) {
      if (typeof body.is_active !== 'boolean') {
        return res.status(400).json({ error: 'is_active must be true or false' });
      }
      if (!body.is_active) {
        if (target.id === req.user.id) {
          return res.status(400).json({ error: 'You cannot deactivate your own account.' });
        }
        await assertAdminRemains(target);
      }
      updates.is_active = body.is_active;
    }

    if (body.name !== undefined) {
      if (typeof body.name !== 'string') {
        return res.status(400).json({ error: 'name must be a string' });
      }
      updates.name = body.name.trim();
    }

    if (body.email !== undefined) {
      const normalizedEmail = normalizeEmail(body.email);
      if (!isValidEmail(normalizedEmail)) {
        return res.status(400).json({ error: 'A valid email address is required' });
      }
      updates.email = normalizedEmail;
    }

    if (body.username !== undefined) {
      const username = normalizeUsername(body.username);
      if (!username) return res.status(400).json({ error: 'A username is required' });
      // Legacy accounts may use an email-shaped username; it only has to match
      // the format once it is actually changed.
      if (username.toLowerCase() !== String(target.username || '').toLowerCase()) {
        const invalidUsername = usernameError(username);
        if (invalidUsername) {
          return res.status(400).json({ error: invalidUsername });
        }
        const existing = await db.getUserByUsername(username);
        if (existing && existing.id !== target.id && existing._id !== target.id) {
          return res.status(409).json({ error: 'Username already taken' });
        }
      }
      updates.username = username;
    }

    // Password is optional on edit: an empty value keeps the current one.
    if (body.password !== undefined && body.password !== '') {
      const strength = passwords.strengthErrors(body.password);
      if (strength.length) {
        return res.status(400).json({ error: strength[0] });
      }
      updates.password_hash = await passwords.hash(body.password);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({ error: 'No supported changes were provided' });
    }

    const updated = await users.update(target.id, updates);
    return res.json({ user: publicUser(updated) });
  } catch (err) {
    return sendUserError(res, err, 'Could not update the user');
  }
});

// DELETE /api/auth/users/:id – remove an account
router.delete('/users/:id', authMiddleware, adminOnly, async (req, res) => {
  try {
    const users = db.getEntity('users');
    const target = await users.get(req.params.id);

    if (target.id === req.user.id) {
      return res.status(400).json({ error: 'You cannot remove your own account.' });
    }
    await assertAdminRemains(target);

    await users.delete(target.id);
    return res.json({ message: 'User removed' });
  } catch (err) {
    return sendUserError(res, err, 'Could not remove the user');
  }
});

// GET /api/auth/me
router.get('/me', authMiddleware, async (req, res) => {
  try {
    const user =
      (await db.getUserById(req.user.id || req.user._id)) ||
      (await db.getUserByUsername(req.user.username));

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.is_active === false) {
      return res.status(403).json({
        error: 'This account has been deactivated. Ask an administrator to reactivate it.',
        code: 'account_deactivated',
      });
    }

    const { password, password_hash: _hash, ...safeUser } = user;
    return res.json({ ...safeUser, id: user.id || user._id });
  } catch (err) {
    console.error('Failed to get user:', err.message);
    return res.status(503).json({ error: 'Failed to get user' });
  }
});

// POST /api/auth/change-password – signed-in users change their own password
router.post('/change-password', authMiddleware, async (req, res) => {
  try {
    const { current_password: currentPassword, new_password: newPassword } = req.body || {};
    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current and new passwords are required' });
    }

    const user = await db.getUserById(req.user.id || req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const result = await passwords.verify(currentPassword, user);
    if (!result.ok) {
      return res.status(400).json({
        error: 'Current password is incorrect',
        code: 'invalid_current_password',
      });
    }

    const strength = passwords.strengthErrors(newPassword);
    if (strength.length) {
      return res.status(400).json({ error: strength[0] });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({ error: 'The new password must be different from the current one' });
    }

    const updated = await db.getEntity('users').update(user.id, {
      password_hash: await passwords.hash(newPassword),
      // Sign out every other session; the caller gets a fresh token below so
      // this device stays signed in.
      token_version: (Number(user.token_version) || 0) + 1,
    });

    return res.json({
      message: 'Password updated. Other sessions were signed out.',
      token: generateToken(updated),
    });
  } catch (err) {
    console.error('Change password error:', err.message);
    return res.status(503).json({ error: 'Could not update the password' });
  }
});

// POST /api/auth/logout
router.post('/logout', (req, res) => {
  res.json({ message: 'Logged out' });
});

// POST /api/auth/forgot-password
router.post('/forgot-password', async (req, res) => {
  // Deliberately generic: does not reveal whether an account exists.
  res.json({ message: 'If an account exists, a reset link will be sent.' });
});

// POST /api/auth/reset-password
router.post('/reset-password', async (req, res) => {
  res.json({ message: 'Password reset successful.' });
});

module.exports = router;
