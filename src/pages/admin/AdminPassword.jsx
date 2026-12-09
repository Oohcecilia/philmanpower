import React, { useState } from "react";
import jsonService from "@/lib/jsonService";
import AdminGuard from "@/components/admin/AdminGuard";
import PageHeader from "@/components/admin/PageHeader";
import { CheckCircle, Eye, EyeOff, KeyRound, Loader2, Save } from "lucide-react";

const MIN_PASSWORD_LENGTH = 12;
const EMPTY = { current: "", next: "", confirm: "" };
const inputClass =
  "w-full px-3 py-2.5 rounded-lg border border-slate-200 text-sm focus:border-orange-400 focus:outline-none focus:ring-1 focus:ring-orange-100 bg-white";
const labelClass = "block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5";

export default function AdminPassword() {
  const [form, setForm] = useState(EMPTY);
  const [showPasswords, setShowPasswords] = useState(false);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [saving, setSaving] = useState(false);

  const update = (key) => (event) => {
    setForm({ ...form, [key]: event.target.value });
    setError("");
    setSuccess("");
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    setError("");
    setSuccess("");

    if (!form.current || !form.next || !form.confirm) {
      setError("Fill in your current password and the new password twice.");
      return;
    }
    if (form.next.length < MIN_PASSWORD_LENGTH) {
      setError(`The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }
    if (form.next !== form.confirm) {
      setError("The new passwords do not match.");
      return;
    }
    if (form.next === form.current) {
      setError("The new password must be different from the current one.");
      return;
    }

    setSaving(true);
    try {
      await jsonService.auth.changePassword({
        currentPassword: form.current,
        newPassword: form.next,
      });
      setForm(EMPTY);
      setSuccess(
        "Your password was updated. Other sessions were signed out; this device stays signed in."
      );
    } catch (err) {
      setError(err.message || "Could not update the password.");
    } finally {
      setSaving(false);
    }
  };

  const inputType = showPasswords ? "text" : "password";

  return (
    <AdminGuard>
      <PageHeader
        title="Change Password"
        description="Update the password for your own account"
      />

      <div className="max-w-md bg-white rounded-xl border border-slate-200 p-6">
        <div className="flex items-center gap-3 mb-5">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-orange-50 text-orange-600">
            <KeyRound size={18} />
          </span>
          <p className="text-sm text-slate-500">
            This device stays signed in. Any other active sessions are signed out.
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-5">
          <div>
            <label className={labelClass} htmlFor="current-password">
              Current Password
            </label>
            <input
              id="current-password"
              type={inputType}
              autoComplete="current-password"
              className={inputClass}
              value={form.current}
              onChange={update("current")}
              autoFocus
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="new-password">
              New Password
            </label>
            <input
              id="new-password"
              type={inputType}
              autoComplete="new-password"
              className={inputClass}
              value={form.next}
              onChange={update("next")}
            />
            <p className="mt-1 text-[11px] text-slate-400">
              At least {MIN_PASSWORD_LENGTH} characters; any characters are allowed.
            </p>
          </div>
          <div>
            <label className={labelClass} htmlFor="confirm-password">
              Confirm New Password
            </label>
            <input
              id="confirm-password"
              type={inputType}
              autoComplete="new-password"
              className={inputClass}
              value={form.confirm}
              onChange={update("confirm")}
            />
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-500 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={showPasswords}
              onChange={(event) => setShowPasswords(event.target.checked)}
              className="w-4 h-4 accent-orange-600"
            />
            {showPasswords ? <EyeOff size={14} /> : <Eye size={14} />}
            Show passwords
          </label>

          {error && (
            <div role="alert" className="p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
              {error}
            </div>
          )}
          {success && (
            <div
              role="status"
              className="flex items-start gap-2 p-3 rounded-lg bg-emerald-50 text-emerald-700 text-sm"
            >
              <CheckCircle size={16} className="mt-0.5 flex-shrink-0" aria-hidden="true" />
              <span>{success}</span>
            </div>
          )}

          <button
            type="submit"
            disabled={saving}
            className="flex items-center gap-2 px-5 py-2.5 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50"
          >
            {saving ? <Loader2 size={15} className="animate-spin" /> : <Save size={15} />}
            {saving ? "Saving…" : "Change Password"}
          </button>
        </form>
      </div>
    </AdminGuard>
  );
}
