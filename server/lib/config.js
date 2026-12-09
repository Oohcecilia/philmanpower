/**
 * Environment / secret configuration helpers.
 *
 * Every secret can be supplied either as an environment variable or as the
 * path to a file (Docker secret), via `<NAME>_FILE`. Secrets are never logged.
 */
const fs = require('fs');

function readSecretFile(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * Read a secret by name. Supports both:
 *   NAME=value
 *   NAME_FILE=/run/secrets/name
 */
function getSecret(name) {
  const fileVar = `${name}_FILE`;
  if (process.env[fileVar]) {
    const fromFile = readSecretFile(process.env[fileVar]);
    if (!fromFile) {
      throw new Error(
        `Secret file for ${name} could not be read (${fileVar}=${process.env[fileVar]})`
      );
    }
    return fromFile;
  }
  const value = process.env[name];
  return value && value.trim() ? value : null;
}

function requireSecret(name, hint) {
  const value = getSecret(name);
  if (!value) {
    throw new Error(
      `${name} is not set. ${hint || 'Provide it as an environment variable or via ' + name + '_FILE.'}`
    );
  }
  return value;
}

function intEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function listEnv(name, fallback = []) {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

module.exports = { getSecret, requireSecret, intEnv, listEnv, readSecretFile };
