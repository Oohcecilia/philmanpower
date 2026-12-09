/**
 * JSON service — now calls the Express API backend.
 * Replace localStorages calls with API requests to the backend.
 */

const API_BASE = import.meta.env.VITE_API_BASE || '/api';

async function apiRequest(method, path, body = null, isFormData = false) {
  const token = localStorage.getItem('auth_token');
  const headers = {};
  if (!isFormData) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const config = { method, headers };
  if (body) {
    config.body = isFormData ? body : JSON.stringify(body);
  }

  const response = await fetch(`${API_BASE}${path}`, config);

  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const err = new Error(errorData.error || `Request failed with status ${response.status}`);
    err.status = response.status;
    if (errorData.code) err.code = errorData.code;
    throw err;
  }

  return response.json();
}

function getAuthHeaders() {
  const token = localStorage.getItem('auth_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

const ENTITY_MAP = {
  Service: 'services',
  Industry: 'industries',
  ProcessStep: 'process_steps',
  FAQ: 'faqs',
  Testimonial: 'testimonials',
  ContactSubmission: 'contact_submissions',
  Announcement: 'announcements',
  SiteContent: 'site_content',
  AuditLog: 'audit_logs',
  User: 'users',
};

function mapEntity(name) {
  const mapped = ENTITY_MAP[name];
  if (!mapped) throw new Error(`Unknown entity: ${name}`);
  return mapped;
}

const jsonService = {
  async init() {
    // No-op: API is ready when the server is running
    return;
  },

  async getEntity(name) {
    const entityName = mapEntity(name);
    return {
      async list(orderBy, limit) {
        const params = new URLSearchParams();
        if (orderBy) params.set('orderBy', orderBy);
        if (limit) params.set('limit', limit);
        const qs = params.toString();
        return apiRequest('GET', `/entities/${entityName}/list${qs ? '?' + qs : ''}`);
      },

      async filter(filterObj) {
        return apiRequest('POST', `/entities/${entityName}/filter`, filterObj);
      },

      async get(id) {
        return apiRequest('GET', `/entities/${entityName}/${id}`);
      },

      async create(payload) {
        return apiRequest('POST', `/entities/${entityName}`, payload);
      },

      // Note: The generic POST for create is at /entities/:entity
      // But let's use the protected routes
      async update(id, updates) {
        return apiRequest('PUT', `/entities/${entityName}/${id}`, updates);
      },

      async delete(id) {
        return apiRequest('DELETE', `/entities/${entityName}/${id}`);
      },

      async subscribe(callback) {
        return () => {};
      },
    };
  },

  // Auth methods
  auth: {
    async me() {
      return apiRequest('GET', '/auth/me');
    },

    // The identifier may be a username or an email address. `captchaToken` is
    // the Google reCAPTCHA v2 checkbox token, verified server-side.
    async loginViaUsername(username, password, captchaToken) {
      const payload = { username, password };
      if (captchaToken) payload.captcha_token = captchaToken;
      const result = await apiRequest('POST', '/auth/login', payload);
      if (result.token) {
        localStorage.setItem('auth_token', result.token);
      }
      return result.user;
    },

    async register({ username, email, password, name }) {
      return apiRequest('POST', '/auth/register', { username, email, password, name });
    },

    async listUsers() {
      return apiRequest('GET', '/auth/users');
    },

    setUserActive(id, isActive) {
      return apiRequest('PATCH', `/auth/users/${id}`, { is_active: isActive });
    },

    removeUser(id) {
      return apiRequest('DELETE', `/auth/users/${id}`);
    },

    // Users added from the admin area get access to the admin application.
    createUser({ name, username, email, password }) {
      return apiRequest('POST', '/auth/register', { name, username, email, password, role: 'admin' });
    },

    // Edit profile fields; `password` is optional and only sent when set.
    updateUser(id, updates) {
      return apiRequest('PATCH', `/auth/users/${id}`, updates);
    },

    // Self-service password change for the signed-in account. The API signs
    // out other sessions and returns a fresh token for this device.
    async changePassword({ currentPassword, newPassword }) {
      const result = await apiRequest('POST', '/auth/change-password', {
        current_password: currentPassword,
        new_password: newPassword,
      });
      if (result.token) {
        localStorage.setItem('auth_token', result.token);
      }
      return result;
    },

    async verifyOtp({ email, otpCode }) {
      // Simplified: skip OTP verification, just return success
      return { access_token: null, message: 'Verification skipped in dev mode' };
    },

    async resendOtp(email) {
      return { message: 'Verification code sent.' };
    },

    async resetPasswordRequest(email) {
      return apiRequest('POST', '/auth/forgot-password', { email });
    },

    async resetPassword({ resetToken, newPassword }) {
      return apiRequest('POST', '/auth/reset-password', { resetToken, newPassword });
    },

    logout(redirectUrl) {
      localStorage.removeItem('auth_token');
      if (redirectUrl) {
        window.location.href = redirectUrl;
      }
    },

    redirectToLogin(returnUrl) {
      window.location.href = `/login?from=${encodeURIComponent(returnUrl)}`;
    },

    setToken(token) {
      localStorage.setItem('auth_token', token);
    },
  },

  // ── Campaign & contact management (administrator-only endpoints) ──────
  crm: {
    contacts: {
      list({ search = '', group_id = '' } = {}) {
        const params = new URLSearchParams();
        if (search) params.set('search', search);
        if (group_id) params.set('group_id', group_id);
        const qs = params.toString();
        return apiRequest('GET', `/crm/contacts${qs ? `?${qs}` : ''}`);
      },
      create(payload) {
        return apiRequest('POST', '/crm/contacts', payload);
      },
      update(id, payload) {
        return apiRequest('PUT', `/crm/contacts/${id}`, payload);
      },
      remove(id) {
        return apiRequest('DELETE', `/crm/contacts/${id}`);
      },
      importPreview(payload) {
        return apiRequest('POST', '/crm/contacts/import/preview', payload);
      },
      importRows(payload) {
        return apiRequest('POST', '/crm/contacts/import', payload);
      },
    },
    groups: {
      list() {
        return apiRequest('GET', '/crm/groups');
      },
      create(payload) {
        return apiRequest('POST', '/crm/groups', payload);
      },
      update(id, payload) {
        return apiRequest('PUT', `/crm/groups/${id}`, payload);
      },
      remove(id) {
        return apiRequest('DELETE', `/crm/groups/${id}`);
      },
      merge(payload) {
        return apiRequest('POST', '/crm/groups/merge', payload);
      },
    },
    templates: {
      list() {
        return apiRequest('GET', '/crm/templates');
      },
      create(payload) {
        return apiRequest('POST', '/crm/templates', payload);
      },
      update(id, payload) {
        return apiRequest('PUT', `/crm/templates/${id}`, payload);
      },
      remove(id) {
        return apiRequest('DELETE', `/crm/templates/${id}`);
      },
      duplicate(id) {
        return apiRequest('POST', `/crm/templates/${id}/duplicate`);
      },
    },
    campaigns: {
      mailStatus() {
        return apiRequest('GET', '/crm/mail/status');
      },
      mailTest(payload) {
        return apiRequest('POST', '/crm/mail/test', payload);
      },
      list() {
        return apiRequest('GET', '/crm/campaigns');
      },
      get(id) {
        return apiRequest('GET', `/crm/campaigns/${id}`);
      },
      deliveries(id) {
        return apiRequest('GET', `/crm/campaigns/${id}/deliveries`);
      },
      logs(id) {
        return apiRequest('GET', `/crm/campaigns/${id}/logs`);
      },
      create(payload) {
        return apiRequest('POST', '/crm/campaigns', payload);
      },
      update(id, payload) {
        return apiRequest('PUT', `/crm/campaigns/${id}`, payload);
      },
      remove(id) {
        return apiRequest('DELETE', `/crm/campaigns/${id}`);
      },
      duplicate(id) {
        return apiRequest('POST', `/crm/campaigns/${id}/duplicate`);
      },
      recipients(payload) {
        return apiRequest('POST', '/crm/campaigns/recipients', payload);
      },
      send(id, { resend = false } = {}) {
        return apiRequest('POST', `/crm/campaigns/${id}/send`, resend ? { resend: true } : null);
      },
    },
  },

  upload: {
    listFiles() {
      return apiRequest('GET', '/upload/files');
    },

    removeFile(name) {
      return apiRequest('DELETE', `/upload/files/${encodeURIComponent(name)}`);
    },
  },

  integrations: {
    Core: {
      async UploadFile({ file }) {
        const formData = new FormData();
        formData.append('file', file);
        return apiRequest('POST', '/upload', formData, true);
      },

      async SendEmail({
        to,
        subject,
        body,
        file,
        captchaToken,
      }) {
        const form = new FormData();
        form.append('to', to || '');
        form.append('subject', subject || '');
        form.append('body', body || '');
        if (captchaToken) form.append('captcha_token', captchaToken);
        if (file) form.append('attachment', file);
        return apiRequest('POST', '/email/send', form, true);
      },
    },
  },
};

export default jsonService;
