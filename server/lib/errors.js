/**
 * Typed application errors and CouchDB error normalisation.
 *
 * Route handlers map these to HTTP responses so the public API keeps the
 * existing `{ error: string }` response shape.
 */
class AppError extends Error {
  constructor(message, statusCode = 500, code = 'internal_error') {
    super(message);
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = code;
  }

  toJSON() {
    return { error: this.message, code: this.code };
  }
}

class NotFoundError extends AppError {
  constructor(message = 'Not found') {
    super(message, 404, 'not_found');
  }
}

class ConflictError extends AppError {
  constructor(message = 'Document was modified by another process', currentRev = null) {
    super(message, 409, 'conflict');
    this.currentRev = currentRev;
  }
}

class ValidationError extends AppError {
  constructor(message = 'Invalid document', details = []) {
    super(message, 422, 'validation_failed');
    this.details = details;
  }
}

class UnauthorizedError extends AppError {
  constructor(message = 'Not authenticated') {
    super(message, 401, 'unauthorized');
  }
}

class ForbiddenError extends AppError {
  constructor(message = 'Forbidden') {
    super(message, 403, 'forbidden');
  }
}

class ServiceUnavailableError extends AppError {
  constructor(message = 'Database service temporarily unavailable') {
    super(message, 503, 'service_unavailable');
  }
}

/**
 * Convert a nano/axios/CouchDB error into an AppError.
 * CouchDB responses carry `statusCode`; network failures carry no status.
 */
function normalizeCouchError(err, context = 'database request') {
  if (err instanceof AppError) return err;

  const status = err && (err.statusCode || err.status || err.response?.status);
  const reason =
    (err && (err.reason || err.description || err.message)) || 'CouchDB request failed';

  if (status === 404) return new NotFoundError(reason);
  if (status === 409) return new ConflictError(reason);
  if (status === 401 || status === 403) {
    return new ServiceUnavailableError(
      'Database authentication failed. The backend CouchDB credentials are missing, wrong, or lack access.'
    );
  }
  if (status === 412) return new ValidationError(reason);
  if (status >= 400 && status < 500) return new ValidationError(reason);
  if (status >= 500) {
    return new ServiceUnavailableError(`Database error while handling ${context}`);
  }
  if (['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'ECONNRESET'].includes(err?.code)) {
    return new ServiceUnavailableError(`Database unavailable while handling ${context}`);
  }
  return new ServiceUnavailableError(`Database unavailable while handling ${context}`);
}

function statusFor(err) {
  return err instanceof AppError ? err.statusCode : 500;
}

module.exports = {
  AppError,
  NotFoundError,
  ConflictError,
  ValidationError,
  UnauthorizedError,
  ForbiddenError,
  ServiceUnavailableError,
  normalizeCouchError,
  statusFor,
};
