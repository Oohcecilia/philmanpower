import React, { useEffect, useState } from "react";
import jsonService from "@/lib/jsonService";
import AdminGuard from "@/components/admin/AdminGuard";
import PageHeader from "@/components/admin/PageHeader";
import AdminModal from "@/components/admin/AdminModal";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import { useToast } from "@/components/ui/use-toast";
import { Loader2, Pencil, Plus, Trash2, UserCog } from "lucide-react";

const EMPTY = { name: "", username: "", email: "", password: "" };
const MIN_PASSWORD_LENGTH = 12;
const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,50}$/;
const inputClass =
  "w-full px-3 py-2.5 rounded-lg border border-slate-200 text-sm focus:border-orange-400 focus:outline-none focus:ring-1 focus:ring-orange-100 bg-white";
const labelClass = "block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5";

function isActive(user) {
  return user.is_active !== false;
}

export default function AdminUsers() {
  const { toast } = useToast();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [formError, setFormError] = useState("");
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [deleteTarget, setDeleteTarget] = useState(null);

  const load = async () => {
    try {
      setUsers(await jsonService.auth.listUsers());
    } catch (err) {
      toast({ title: "Failed to load users", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const openNew = () => {
    setEditing(null);
    setForm(EMPTY);
    setFormError("");
    setFormOpen(true);
  };

  const openEdit = (user) => {
    setEditing(user);
    setForm({
      name: user.name || "",
      username: user.username || "",
      email: user.email || "",
      password: "",
    });
    setFormError("");
    setFormOpen(true);
  };

  const closeForm = () => {
    setFormOpen(false);
    setEditing(null);
    setForm(EMPTY);
    setFormError("");
  };

  const save = async () => {
    const name = form.name.trim();
    const username = form.username.trim();
    const email = form.email.trim();

    if (!name || !username || !email) {
      setFormError("Name, username and email are required.");
      return;
    }
    // Legacy accounts may still carry an email-shaped username; keep it valid
    // as long as the administrator does not rename the account.
    const usernameUnchanged = editing && username === (editing.username || "").trim();
    if (!usernameUnchanged && !USERNAME_PATTERN.test(username)) {
      setFormError(
        "Username must be 3-50 characters using only letters, numbers, dots, dashes or underscores."
      );
      return;
    }
    if (!editing && !form.password) {
      setFormError("A password is required for a new user.");
      return;
    }
    if (form.password && form.password.length < MIN_PASSWORD_LENGTH) {
      setFormError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
      return;
    }

    setSaving(true);
    setFormError("");
    try {
      if (editing) {
        const updates = { name, username, email };
        if (form.password) updates.password = form.password;
        await jsonService.auth.updateUser(editing.id, updates);
      } else {
        await jsonService.auth.createUser({ name, username, email, password: form.password });
      }
      closeForm();
      await load();
    } catch (err) {
      setFormError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (user) => {
    const nextActive = !isActive(user);
    setBusyId(user.id);
    try {
      await jsonService.auth.setUserActive(user.id, nextActive);
      await load();
    } catch (err) {
      toast({ title: "Could not update the user", description: err.message, variant: "destructive" });
    } finally {
      setBusyId("");
    }
  };

  const remove = async () => {
    if (!deleteTarget) return;
    setBusyId(deleteTarget.id);
    try {
      await jsonService.auth.removeUser(deleteTarget.id);
      setDeleteTarget(null);
      await load();
    } catch (err) {
      toast({ title: "Could not remove the user", description: err.message, variant: "destructive" });
    } finally {
      setBusyId("");
    }
  };

  return (
    <AdminGuard>
      <PageHeader
        title="Users"
        description="Add, edit, deactivate or remove people who can sign in to the admin area"
        action={
          <button
            onClick={openNew}
            className="flex items-center gap-2 px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700"
          >
            <Plus size={15} /> Add User
          </button>
        }
      />

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-400">
            <Loader2 size={16} className="animate-spin" /> Loading users…
          </div>
        ) : users.length === 0 ? (
          <div className="py-12 text-center">
            <UserCog size={32} className="text-slate-200 mx-auto mb-3" />
            <p className="text-sm text-slate-500">No users yet.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs font-semibold uppercase tracking-wide text-slate-500">
                <tr>
                  <th className="text-left px-4 py-3">Name</th>
                  <th className="text-left px-4 py-3">Username</th>
                  <th className="text-left px-4 py-3">Email</th>
                  <th className="text-left px-4 py-3 hidden sm:table-cell">Role</th>
                  <th className="text-left px-4 py-3">Status</th>
                  <th className="text-left px-4 py-3 hidden md:table-cell">Last login</th>
                  <th className="text-right px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-t border-slate-100">
                    <td className="px-4 py-3 font-medium text-slate-800">{user.name || "—"}</td>
                    <td className="px-4 py-3 font-mono text-xs text-slate-600">
                      {user.username || "—"}
                    </td>
                    <td className="px-4 py-3 text-slate-600">{user.email || "—"}</td>
                    <td className="px-4 py-3 capitalize text-slate-500 hidden sm:table-cell">
                      {user.role || "user"}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-semibold ${
                          isActive(user)
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {isActive(user) ? "Active" : "Deactivated"}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-400 hidden md:table-cell">
                      {user.last_login ? new Date(user.last_login).toLocaleString() : "Never"}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          onClick={() => openEdit(user)}
                          disabled={busyId === user.id}
                          className="p-1.5 rounded-lg text-slate-400 hover:bg-orange-50 hover:text-orange-600 disabled:opacity-40"
                          title="Edit user"
                          aria-label={`Edit ${user.username || user.email}`}
                        >
                          <Pencil size={15} />
                        </button>
                        <button
                          onClick={() => toggleActive(user)}
                          disabled={busyId === user.id}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
                        >
                          {isActive(user) ? "Deactivate" : "Activate"}
                        </button>
                        <button
                          onClick={() => setDeleteTarget(user)}
                          disabled={busyId === user.id}
                          className="p-1.5 rounded-lg text-slate-400 hover:bg-red-50 hover:text-red-600 disabled:opacity-40"
                          title="Remove user"
                          aria-label={`Remove ${user.username || user.email}`}
                        >
                          {busyId === user.id ? (
                            <Loader2 size={15} className="animate-spin" />
                          ) : (
                            <Trash2 size={15} />
                          )}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <AdminModal
        open={formOpen}
        title={editing ? "Edit User" : "Add User"}
        description={
          editing
            ? "Update this account. Leave the password blank to keep the current one."
            : "They sign in with their username or email and this password."
        }
        onClose={closeForm}
      >
        <div className="space-y-4">
          <div>
            <label className={labelClass} htmlFor="user-name">
              Name
            </label>
            <input
              id="user-name"
              className={inputClass}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              autoFocus
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="user-username">
              Username
            </label>
            <input
              id="user-username"
              type="text"
              autoComplete="off"
              className={inputClass}
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
            />
            <p className="mt-1 text-[11px] text-slate-400">
              3-50 characters: letters, numbers, dots, dashes or underscores. Must be unique.
            </p>
          </div>
          <div>
            <label className={labelClass} htmlFor="user-email">
              Email
            </label>
            <input
              id="user-email"
              type="email"
              autoComplete="off"
              className={inputClass}
              value={form.email}
              onChange={(e) => setForm({ ...form, email: e.target.value })}
            />
          </div>
          <div>
            <label className={labelClass} htmlFor="user-password">
              Password
            </label>
            <input
              id="user-password"
              type="password"
              autoComplete="new-password"
              className={inputClass}
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
            />
            <p className="mt-1 text-[11px] text-slate-400">
              {editing ? "Leave blank to keep the current password. " : ""}
              At least {MIN_PASSWORD_LENGTH} characters; any characters are allowed.
            </p>
          </div>

          {formError && (
            <div className="p-3 rounded-lg bg-destructive/10 text-destructive text-sm">
              {formError}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              onClick={closeForm}
              className="px-4 py-2 rounded-lg border border-slate-200 text-sm font-medium text-slate-600 hover:bg-slate-50"
            >
              Cancel
            </button>
            <button
              onClick={save}
              disabled={saving}
              className="flex items-center gap-2 px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50"
            >
              {saving ? (
                <Loader2 size={14} className="animate-spin" />
              ) : editing ? (
                <Pencil size={14} />
              ) : (
                <Plus size={14} />
              )}
              {editing ? "Save Changes" : "Add User"}
            </button>
          </div>
        </div>
      </AdminModal>

      <ConfirmDialog
        open={!!deleteTarget}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title="Remove user?"
        description={`${deleteTarget?.username || deleteTarget?.email || "This user"} will be deleted and can no longer log in. Deactivate instead if you may want to restore access later.`}
        onConfirm={remove}
      />
    </AdminGuard>
  );
}
