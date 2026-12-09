import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import jsonService from "@/lib/jsonService";
import AdminGuard from "@/components/admin/AdminGuard";
import PageHeader from "@/components/admin/PageHeader";
import AdminModal from "@/components/admin/AdminModal";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import { useToast } from "@/components/ui/use-toast";
import { logAudit } from "@/lib/adminAudit";
import { parseCsv, suggestMapping, rowsToContacts, defaultGroupName } from "@/lib/csv";
import {
  AlertTriangle, Check, ChevronLeft, FileUp, FolderPlus, Loader2, Pencil, Plus,
  RefreshCw, Search, Trash2, Upload, Users, X,
} from "lucide-react";

const EMPTY_CONTACT = {
  name: "", email: "", company: "", position: "", phone: "",
  department: "", notes: "", group_ids: [],
};

const STATUS_STYLE = {
  new: "bg-green-50 text-green-600 border-green-100",
  existing: "bg-amber-50 text-amber-600 border-amber-100",
  duplicate: "bg-amber-50 text-amber-600 border-amber-100",
  invalid: "bg-red-50 text-red-500 border-red-100",
  skipped: "bg-slate-100 text-slate-500",
};

const inputClass = "w-full px-3 py-2 rounded-lg border border-slate-200 text-sm focus:border-orange-400 focus:outline-none focus:ring-1 focus:ring-orange-100 bg-white";
const labelClass = "block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5";

function Stat({ label, value, tone = "text-slate-900" }) {
  return (
    <div className="rounded-lg border border-slate-200 bg-white px-3 py-2">
      <div className={`text-xl font-bold ${tone}`}>{value}</div>
      <div className="text-[11px] text-slate-500 uppercase tracking-wide">{label}</div>
    </div>
  );
}

export default function AdminContacts() {
  const { toast } = useToast();
  const [contacts, setContacts] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [groupFilter, setGroupFilter] = useState("");

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_CONTACT);
  const [saving, setSaving] = useState(false);
  const [deleteContactId, setDeleteContactId] = useState(null);

  const [groupsOpen, setGroupsOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState("");
  const [groupEdits, setGroupEdits] = useState({});
  const [mergeTarget, setMergeTarget] = useState("");
  const [mergeSources, setMergeSources] = useState([]);
  const [deleteGroupId, setDeleteGroupId] = useState(null);
  const [groupBusy, setGroupBusy] = useState(false);

  const [importOpen, setImportOpen] = useState(false);
  const [importStep, setImportStep] = useState(1);
  const [fileName, setFileName] = useState("");
  const [parsed, setParsed] = useState(null);
  const [mapping, setMapping] = useState(null);
  const [importGroupName, setImportGroupName] = useState("");
  const [importGroupId, setImportGroupId] = useState("");
  const [importRows, setImportRows] = useState([]);
  const [preview, setPreview] = useState(null);
  const [importResult, setImportResult] = useState(null);
  const [importBusy, setImportBusy] = useState(false);
  const fileRef = useRef(null);

  const load = useCallback(async () => {
    try {
      const [contactList, groupList] = await Promise.all([
        jsonService.crm.contacts.list({ search, group_id: groupFilter }),
        jsonService.crm.groups.list(),
      ]);
      setContacts(contactList);
      setGroups(groupList);
    } catch (err) {
      toast({ title: "Failed to load contacts", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  }, [search, groupFilter, toast]);

  useEffect(() => {
    const timer = setTimeout(load, 200);
    return () => clearTimeout(timer);
  }, [load]);

  const groupName = useMemo(() => {
    const map = new Map(groups.map((g) => [g.id, g.name]));
    return (id) => map.get(id) || "Unknown group";
  }, [groups]);

  const openNew = () => {
    setEditing(null);
    setForm(EMPTY_CONTACT);
    setFormOpen(true);
  };

  const openEdit = (contact) => {
    setEditing(contact);
    setForm({
      name: contact.name || "",
      email: contact.email || "",
      company: contact.company || "",
      position: contact.position || "",
      phone: contact.phone || "",
      department: contact.department || "",
      notes: contact.notes || "",
      group_ids: contact.group_ids || [],
    });
    setFormOpen(true);
  };

  const saveContact = async () => {
    if (!form.name.trim() || !form.email.trim()) {
      toast({ title: "Name and email are required", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await jsonService.crm.contacts.update(editing.id, form);
        await logAudit({ action: "Updated", section: "Contacts", description: `Updated contact: ${form.email}` });
      } else {
        await jsonService.crm.contacts.create(form);
        await logAudit({ action: "Created", section: "Contacts", description: `Created contact: ${form.email}` });
      }
      setFormOpen(false);
      setEditing(null);
      setForm(EMPTY_CONTACT);
      await load();
    } catch (err) {
      toast({ title: "Could not save contact", description: err.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const deleteContact = async () => {
    try {
      const target = contacts.find((c) => c.id === deleteContactId);
      await jsonService.crm.contacts.remove(deleteContactId);
      await logAudit({ action: "Deleted", section: "Contacts", description: `Deleted contact: ${target?.email || deleteContactId}` });
      setContacts((prev) => prev.filter((c) => c.id !== deleteContactId));
      setDeleteContactId(null);
      await load();
    } catch (err) {
      toast({ title: "Could not delete contact", description: err.message, variant: "destructive" });
    }
  };

  // ── Groups ────────────────────────────────────────────────────────────────

  const openGroups = () => {
    setGroupEdits(Object.fromEntries(groups.map((g) => [g.id, g.name])));
    setMergeTarget("");
    setMergeSources([]);
    setGroupsOpen(true);
  };

  const createGroup = async () => {
    if (!newGroupName.trim()) return;
    setGroupBusy(true);
    try {
      await jsonService.crm.groups.create({ name: newGroupName });
      setNewGroupName("");
      await load();
      setGroupsOpen(true);
    } catch (err) {
      toast({ title: "Could not create group", description: err.message, variant: "destructive" });
    } finally {
      setGroupBusy(false);
    }
  };

  const renameGroup = async (group) => {
    const name = (groupEdits[group.id] || "").trim();
    if (!name || name === group.name) return;
    setGroupBusy(true);
    try {
      await jsonService.crm.groups.update(group.id, { name });
      await logAudit({ action: "Renamed", section: "Contact groups", description: `${group.name} → ${name}` });
      await load();
    } catch (err) {
      toast({ title: "Could not rename group", description: err.message, variant: "destructive" });
    } finally {
      setGroupBusy(false);
    }
  };

  const mergeGroups = async () => {
    if (!mergeTarget || mergeSources.length === 0) {
      toast({ title: "Pick a target and at least one source group", variant: "destructive" });
      return;
    }
    setGroupBusy(true);
    try {
      const result = await jsonService.crm.groups.merge({ target_id: mergeTarget, source_ids: mergeSources });
      await logAudit({ action: "Merged", section: "Contact groups", description: `Merged ${result.deleted} groups into ${result.target?.name}` });
      setMergeSources([]);
      setMergeTarget("");
      await load();
    } catch (err) {
      toast({ title: "Could not merge groups", description: err.message, variant: "destructive" });
    } finally {
      setGroupBusy(false);
    }
  };

  const deleteGroup = async () => {
    try {
      await jsonService.crm.groups.remove(deleteGroupId);
      setDeleteGroupId(null);
      await load();
    } catch (err) {
      toast({ title: "Could not delete group", description: err.message, variant: "destructive" });
    }
  };

  // ── CSV import ────────────────────────────────────────────────────────────

  const resetImport = () => {
    setImportStep(1);
    setFileName("");
    setParsed(null);
    setMapping(null);
    setImportGroupName("");
    setImportGroupId("");
    setImportRows([]);
    setPreview(null);
    setImportResult(null);
    if (fileRef.current) fileRef.current.value = "";
  };

  const openImport = () => {
    resetImport();
    setImportOpen(true);
  };

  const handleFile = async (file) => {
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) {
      toast({ title: "File too large", description: "CSV files must be 5 MB or smaller.", variant: "destructive" });
      return;
    }
    try {
      const text = await file.text();
      const data = parseCsv(text);
      if (!data.headers.length) {
        toast({ title: "Empty CSV", description: "No header row was found in the file.", variant: "destructive" });
        return;
      }
      if (!data.rows.length) {
        toast({ title: "No data rows", description: "The file only contains a header row.", variant: "destructive" });
        return;
      }
      setFileName(file.name);
      setParsed(data);
      setMapping(suggestMapping(data.headers));
      setImportGroupName(defaultGroupName(file.name));
      setImportGroupId("");
      setImportRows([]);
      setPreview(null);
      setImportStep(1);
    } catch (err) {
      toast({ title: "Could not read file", description: err.message, variant: "destructive" });
    }
  };

  const runPreview = async (rowsToSend = importRows) => {
    if (!mapping || mapping.email === "" || mapping.name === "") {
      toast({ title: "Name and Email columns are required", variant: "destructive" });
      return false;
    }
    if (!importGroupId && !importGroupName.trim()) {
      toast({ title: "Choose a group name", variant: "destructive" });
      return false;
    }
    setImportBusy(true);
    try {
      const payload = {
        rows: rowsToSend,
        group_name: importGroupName.trim(),
        source: `CSV: ${fileName}`,
        group_id: importGroupId || undefined,
      };
      const result = await jsonService.crm.contacts.importPreview(payload);
      setPreview(result);
      setImportRows(rowsToSend);
      setImportStep(2);
      return true;
    } catch (err) {
      toast({ title: "Could not preview import", description: err.message, variant: "destructive" });
      return false;
    } finally {
      setImportBusy(false);
    }
  };

  const reviewFile = async () => {
    if (!parsed || !mapping) return;
    const rows = rowsToContacts(parsed.headers, parsed.rows, mapping);
    await runPreview(rows);
  };

  const editImportRow = (index, field, value) => {
    setImportRows((prev) => prev.map((row, i) => (i === index ? { ...row, [field]: value } : row)));
    setPreview((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map((row, i) => (i === index ? { ...row, [field]: value } : row)),
      };
    });
  };

  const refreshPreview = async () => {
    await runPreview(importRows);
  };

  const applyImport = async () => {
    setImportBusy(true);
    try {
      const result = await jsonService.crm.contacts.importRows({
        rows: importRows,
        group_name: importGroupName.trim(),
        source: `CSV: ${fileName}`,
        group_id: importGroupId || undefined,
        assign_existing: true,
      });
      setImportResult(result);
      setImportStep(3);
      await logAudit({
        action: "Imported",
        section: "Contacts",
        description: `Imported ${result.stats.successful} contacts from ${fileName} into ${result.group.name}`,
      });
      await load();
    } catch (err) {
      toast({ title: "Import failed", description: err.message, variant: "destructive" });
    } finally {
      setImportBusy(false);
    }
  };

  const mappingSelect = (key, label, required = false) => (
    <div>
      <label className={labelClass}>
        {label} {required && <span className="text-red-400">*</span>}
      </label>
      <select
        className={inputClass}
        value={mapping?.[key] ?? ""}
        onChange={(e) => setMapping((prev) => ({ ...prev, [key]: e.target.value === "" ? "" : e.target.value === "combine" ? "combine" : Number(e.target.value) }))}
      >
        <option value="">— Not mapped —</option>
        {key === "name" && <option value="combine">First name + Last name</option>}
        {parsed?.headers.map((header, index) => (
          <option key={index} value={index}>{header || `Column ${index + 1}`}</option>
        ))}
      </select>
    </div>
  );

  const visible = contacts.slice(0, 300);

  return (
    <AdminGuard>
      <PageHeader
        title="Contacts"
        description="Import CSV contacts, organise groups and keep email addresses unique"
        action={
          <div className="flex flex-wrap gap-2">
            <button onClick={openGroups} className="flex items-center gap-2 whitespace-nowrap px-4 py-2 border border-slate-200 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50">
              <FolderPlus size={15} /> Groups
            </button>
            <button onClick={openImport} className="flex items-center gap-2 whitespace-nowrap px-4 py-2 border border-slate-200 text-slate-600 rounded-lg text-sm font-medium hover:bg-slate-50">
              <Upload size={15} /> Import CSV
            </button>
            <button onClick={openNew} className="flex items-center gap-2 whitespace-nowrap px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700">
              <Plus size={15} /> Add Contact
            </button>
          </div>
        }
      />

      <div className="flex flex-wrap items-center gap-2 mb-4">
        <button
          onClick={() => setGroupFilter("")}
          className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${!groupFilter ? "bg-orange-600 text-white" : "bg-white border border-slate-200 text-slate-600 hover:border-orange-300"}`}
        >
          All contacts
        </button>
        {groups.map((group) => (
          <button
            key={group.id}
            onClick={() => setGroupFilter(group.id)}
            className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${groupFilter === group.id ? "bg-orange-600 text-white" : "bg-white border border-slate-200 text-slate-600 hover:border-orange-300"}`}
          >
            {group.name} ({group.contact_count})
          </button>
        ))}
        <div className="relative w-full sm:ml-auto sm:w-64">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, email, company…"
            className="w-full pl-9 pr-4 py-2 text-sm border border-slate-200 rounded-lg focus:outline-none focus:border-orange-400"
          />
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
        {loading ? (
          <div className="p-6 space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-14 bg-slate-100 rounded animate-pulse" />)}</div>
        ) : contacts.length === 0 ? (
          <div className="p-12 text-center">
            <Users size={32} className="text-slate-200 mx-auto mb-3" />
            <p className="text-sm text-slate-400">
              {search || groupFilter ? "No contacts match this filter." : "No contacts yet. Import a CSV or add one manually."}
            </p>
          </div>
        ) : (
          <>
            <table className="w-full text-sm">
              <thead className="bg-slate-50 border-b border-slate-200">
                <tr>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide">Contact</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden md:table-cell">Company</th>
                  <th className="text-left px-4 py-3 text-xs font-semibold text-slate-500 uppercase tracking-wide hidden lg:table-cell">Groups</th>
                  <th className="px-4 py-3"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {visible.map((contact) => (
                  <tr key={contact.id} className="hover:bg-slate-50">
                    <td className="px-4 py-3">
                      <div className="font-medium text-slate-800">{contact.name}</div>
                      <div className="break-words text-xs text-slate-400">{contact.email}</div>
                      {contact.phone && <div className="text-xs text-slate-400">{contact.phone}</div>}
                    </td>
                    <td className="px-4 py-3 hidden md:table-cell">
                      <div className="text-slate-600">{contact.company || "—"}</div>
                      <div className="text-xs text-slate-400">{[contact.position, contact.department].filter(Boolean).join(" · ")}</div>
                    </td>
                    <td className="px-4 py-3 hidden lg:table-cell">
                      <div className="flex flex-wrap gap-1">
                        {(contact.group_ids || []).length === 0 ? (
                          <span className="text-xs text-slate-300">No group</span>
                        ) : (
                          contact.group_ids.map((id) => (
                            <span key={id} className="text-[11px] bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full">
                              {groupName(id)}
                            </span>
                          ))
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap">
                      <button onClick={() => openEdit(contact)} className="p-1.5 rounded-lg hover:bg-orange-50 text-orange-500" title="Edit">
                        <Pencil size={15} />
                      </button>
                      <button onClick={() => setDeleteContactId(contact.id)} className="p-1.5 rounded-lg hover:bg-red-50 text-red-400" title="Delete">
                        <Trash2 size={15} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {contacts.length > visible.length && (
              <div className="border-t border-slate-100 px-4 py-2 text-xs text-slate-400">
                Showing {visible.length} of {contacts.length}. Use search or a group filter to narrow the list.
              </div>
            )}
          </>
        )}
      </div>

      {/* Contact form */}
      <AdminModal
        open={formOpen}
        title={editing ? "Edit contact" : "Add contact"}
        description="Email addresses are stored trimmed and lower-cased; duplicates are rejected."
        onClose={() => setFormOpen(false)}
      >
        <div className="grid sm:grid-cols-2 gap-4">
          <div>
            <label className={labelClass}>Name <span className="text-red-400">*</span></label>
            <input className={inputClass} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} />
          </div>
          <div>
            <label className={labelClass}>Email <span className="text-red-400">*</span></label>
            <input className={inputClass} type="email" value={form.email} onChange={(e) => setForm((p) => ({ ...p, email: e.target.value }))} />
          </div>
          <div>
            <label className={labelClass}>Company</label>
            <input className={inputClass} value={form.company} onChange={(e) => setForm((p) => ({ ...p, company: e.target.value }))} />
          </div>
          <div>
            <label className={labelClass}>Position</label>
            <input className={inputClass} value={form.position} onChange={(e) => setForm((p) => ({ ...p, position: e.target.value }))} />
          </div>
          <div>
            <label className={labelClass}>Phone</label>
            <input className={inputClass} value={form.phone} onChange={(e) => setForm((p) => ({ ...p, phone: e.target.value }))} />
          </div>
          <div>
            <label className={labelClass}>Department</label>
            <input className={inputClass} value={form.department} onChange={(e) => setForm((p) => ({ ...p, department: e.target.value }))} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelClass}>Notes</label>
            <textarea rows={2} className={inputClass} value={form.notes} onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))} />
          </div>
          <div className="sm:col-span-2">
            <label className={labelClass}>Groups</label>
            {groups.length === 0 ? (
              <p className="text-xs text-slate-400">No groups yet — create one under “Groups”.</p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {groups.map((group) => {
                  const checked = form.group_ids.includes(group.id);
                  return (
                    <label key={group.id} className={`flex items-center gap-2 px-3 py-1.5 rounded-lg border text-sm cursor-pointer ${checked ? "border-orange-400 bg-orange-50 text-orange-700" : "border-slate-200 text-slate-600"}`}>
                      <input
                        type="checkbox"
                        className="accent-orange-600"
                        checked={checked}
                        onChange={() => setForm((p) => ({
                          ...p,
                          group_ids: checked
                            ? p.group_ids.filter((id) => id !== group.id)
                            : [...p.group_ids, group.id],
                        }))}
                      />
                      {group.name}
                    </label>
                  );
                })}
              </div>
            )}
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={() => setFormOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Cancel</button>
          <button onClick={saveContact} disabled={saving} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50">
            {saving ? "Saving…" : editing ? "Update contact" : "Create contact"}
          </button>
        </div>
      </AdminModal>

      {/* Group management */}
      <AdminModal open={groupsOpen} title="Contact groups" description="Rename, merge or delete groups. Contacts are preserved." onClose={() => setGroupsOpen(false)} wide>
        <div className="flex gap-2 mb-5">
          <input
            className={inputClass}
            placeholder="New group name"
            value={newGroupName}
            onChange={(e) => setNewGroupName(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && createGroup()}
          />
          <button onClick={createGroup} disabled={groupBusy || !newGroupName.trim()} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 whitespace-nowrap">
            Add group
          </button>
        </div>

        {groups.length === 0 ? (
          <p className="text-sm text-slate-400">No groups yet.</p>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg overflow-hidden">
            {groups.map((group) => (
              <div key={group.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5">
                <input
                  className="w-full min-w-0 rounded-lg border border-slate-200 px-3 py-1.5 text-sm sm:w-auto sm:flex-1 sm:min-w-[160px]"
                  value={groupEdits[group.id] ?? group.name}
                  onChange={(e) => setGroupEdits((prev) => ({ ...prev, [group.id]: e.target.value }))}
                />
                <span className="text-xs text-slate-400 whitespace-nowrap">{group.contact_count} contacts</span>
                <button
                  onClick={() => renameGroup(group)}
                  disabled={groupBusy || !(groupEdits[group.id] || "").trim() || groupEdits[group.id] === group.name}
                  className="px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg hover:bg-slate-50 disabled:opacity-40"
                >
                  Save
                </button>
                <button onClick={() => setDeleteGroupId(group.id)} className="p-1.5 rounded-lg hover:bg-red-50 text-red-400" title="Delete group">
                  <Trash2 size={15} />
                </button>
              </div>
            ))}
          </div>
        )}

        {groups.length > 1 && (
          <div className="mt-6 rounded-lg border border-slate-200 p-4">
            <h3 className="text-sm font-semibold text-slate-800 mb-3">Merge groups</h3>
            <p className="text-xs text-slate-500 mb-3">Contacts keep their records and are moved into the target group; source groups are deleted.</p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-[180px]">
                <label className={labelClass}>Target group</label>
                <select className={inputClass} value={mergeTarget} onChange={(e) => setMergeTarget(e.target.value)}>
                  <option value="">Select target…</option>
                  {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                </select>
              </div>
              <button
                onClick={mergeGroups}
                disabled={groupBusy || !mergeTarget || mergeSources.length === 0}
                className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50"
              >
                Merge selected
              </button>
            </div>
            <div className="mt-3 grid sm:grid-cols-2 gap-2">
              {groups.filter((g) => g.id !== mergeTarget).map((group) => {
                const checked = mergeSources.includes(group.id);
                return (
                  <label key={group.id} className="flex items-center gap-2 text-sm text-slate-600">
                    <input
                      type="checkbox"
                      className="accent-orange-600"
                      checked={checked}
                      onChange={() => setMergeSources((prev) => checked ? prev.filter((id) => id !== group.id) : [...prev, group.id])}
                    />
                    {group.name}
                  </label>
                );
              })}
            </div>
          </div>
        )}
      </AdminModal>

      {/* CSV import */}
      <AdminModal
        open={importOpen}
        title="Import contacts from CSV"
        description="Only Name and Email are required. Other columns are optional and become custom fields."
        onClose={() => setImportOpen(false)}
        wide
      >
        {importStep === 1 && (
          <div className="space-y-5">
            {!parsed ? (
              <button
                onClick={() => fileRef.current?.click()}
                className="w-full flex flex-col items-center gap-2 rounded-xl border-2 border-dashed border-slate-300 px-6 py-10 text-slate-500 hover:border-orange-400 hover:bg-orange-50/40"
              >
                <FileUp size={24} className="text-orange-500" />
                <span className="text-sm font-medium">Choose a CSV file</span>
                <span className="text-xs text-slate-400">Comma, semicolon or tab separated · up to 5 MB</span>
              </button>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 border border-slate-200 px-4 py-3">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-slate-800">{fileName}</div>
                    <div className="text-xs text-slate-400">{parsed.rows.length} data rows · {parsed.headers.length} columns detected</div>
                  </div>
                  <button onClick={() => { setParsed(null); setMapping(null); if (fileRef.current) fileRef.current.value = ""; }} className="flex flex-shrink-0 items-center gap-1 text-xs text-slate-500 hover:text-orange-600">
                    <X size={13} /> Change file
                  </button>
                </div>

                <div>
                  <h3 className="text-sm font-semibold text-slate-800 mb-2">Column mapping</h3>
                  <div className="grid sm:grid-cols-2 gap-3">
                    {mappingSelect("name", "Name", true)}
                    {mappingSelect("email", "Email", true)}
                    {mappingSelect("company", "Company")}
                    {mappingSelect("position", "Position")}
                    {mappingSelect("phone", "Phone")}
                    {mappingSelect("department", "Department")}
                  </div>
                  {mapping?.name === "combine" && (
                    <div className="grid sm:grid-cols-2 gap-3 mt-3">
                      {mappingSelect("first_name", "First name")}
                      {mappingSelect("last_name", "Last name")}
                    </div>
                  )}
                  <p className="text-xs text-slate-400 mt-2">
                    Unmapped columns are kept as custom fields. Duplicate and invalid rows are reported before anything is saved.
                  </p>
                </div>

                <div className="grid sm:grid-cols-2 gap-3">
                  <div>
                    <label className={labelClass}>Add to existing group</label>
                    <select className={inputClass} value={importGroupId} onChange={(e) => setImportGroupId(e.target.value)}>
                      <option value="">— Create a new group —</option>
                      {groups.map((g) => <option key={g.id} value={g.id}>{g.name} ({g.contact_count})</option>)}
                    </select>
                  </div>
                  <div>
                    <label className={labelClass}>New group name</label>
                    <input
                      className={inputClass}
                      value={importGroupName}
                      disabled={Boolean(importGroupId)}
                      onChange={(e) => setImportGroupName(e.target.value)}
                      placeholder="e.g. Trade fair 2026"
                    />
                  </div>
                </div>
              </>
            )}

            <input
              ref={fileRef}
              type="file"
              accept=".csv,text/csv,text/plain"
              className="hidden"
              onChange={(e) => handleFile(e.target.files?.[0])}
            />

            <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
              <button onClick={() => setImportOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Cancel</button>
              <button
                onClick={reviewFile}
                disabled={!parsed || importBusy}
                className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2"
              >
                {importBusy && <Loader2 size={14} className="animate-spin" />} Review import
              </button>
            </div>
          </div>
        )}

        {importStep === 2 && preview && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
              <span className="font-medium text-slate-700">Group:</span> {preview.group.name}
              <span>·</span>
              <span>{fileName}</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Stat label="Will import" value={preview.stats.successful} tone="text-green-600" />
              <Stat label="Duplicate" value={preview.stats.duplicate} tone="text-amber-600" />
              <Stat label="Invalid" value={preview.stats.invalid} tone="text-red-500" />
              <Stat label="Skipped" value={preview.stats.skipped} />
            </div>
            {preview.stats.existing > 0 && (
              <p className="text-xs text-amber-600">
                {preview.stats.existing} existing contact{preview.stats.existing === 1 ? "" : "s"} will be added to this group without creating duplicates.
              </p>
            )}

            <div className="rounded-lg border border-slate-200 overflow-hidden">
              {/* Phones get editable stacked rows; the table stays for wider screens. */}
              <div className="max-h-72 divide-y divide-slate-100 overflow-y-auto sm:hidden">
                {preview.rows.slice(0, 300).map((row, index) => (
                  <div key={index} className={`px-3 py-2.5 ${row.status === "invalid" ? "bg-red-50/40" : ""}`}>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-slate-400">Row {row.row_number}</span>
                      <span className={`inline-block rounded-full border px-2 py-0.5 text-[11px] ${STATUS_STYLE[row.status] || STATUS_STYLE.skipped}`}>
                        {row.status === "new" ? "New" : row.status}
                      </span>
                    </div>
                    <input
                      className="mt-1.5 w-full rounded border border-slate-200 px-2 py-1 text-xs"
                      value={importRows[index]?.name ?? row.name}
                      onChange={(e) => editImportRow(index, "name", e.target.value)}
                      placeholder="Name"
                    />
                    <input
                      className="mt-1 w-full rounded border border-slate-200 px-2 py-1 text-xs"
                      value={importRows[index]?.email ?? row.email}
                      onChange={(e) => editImportRow(index, "email", e.target.value)}
                      placeholder="Email"
                    />
                    {row.company && <p className="mt-1 text-[10px] text-slate-400">{row.company}</p>}
                    {row.reason && row.status !== "new" && (
                      <p className="mt-1 text-[10px] text-slate-400">{row.reason}</p>
                    )}
                  </div>
                ))}
              </div>
              <div className="hidden max-h-72 overflow-y-auto sm:block">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 sticky top-0">
                    <tr>
                      <th className="text-left px-3 py-2 font-semibold text-slate-500">#</th>
                      <th className="text-left px-3 py-2 font-semibold text-slate-500">Name</th>
                      <th className="text-left px-3 py-2 font-semibold text-slate-500">Email</th>
                      <th className="text-left px-3 py-2 font-semibold text-slate-500 hidden sm:table-cell">Company</th>
                      <th className="text-left px-3 py-2 font-semibold text-slate-500">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {preview.rows.slice(0, 300).map((row, index) => (
                      <tr key={index} className={row.status === "invalid" ? "bg-red-50/40" : ""}>
                        <td className="px-3 py-2 text-slate-400">{row.row_number}</td>
                        <td className="px-3 py-2">
                          <input
                            className="w-full min-w-[110px] px-2 py-1 border border-slate-200 rounded text-xs"
                            value={importRows[index]?.name ?? row.name}
                            onChange={(e) => editImportRow(index, "name", e.target.value)}
                          />
                        </td>
                        <td className="px-3 py-2">
                          <input
                            className="w-full min-w-[170px] px-2 py-1 border border-slate-200 rounded text-xs"
                            value={importRows[index]?.email ?? row.email}
                            onChange={(e) => editImportRow(index, "email", e.target.value)}
                          />
                        </td>
                        <td className="px-3 py-2 text-slate-500 hidden sm:table-cell">{row.company || "—"}</td>
                        <td className="px-3 py-2">
                          <span className={`inline-block rounded-full border px-2 py-0.5 ${STATUS_STYLE[row.status] || STATUS_STYLE.skipped}`}>
                            {row.status === "new" ? "New" : row.status}
                          </span>
                          {row.reason && row.status !== "new" && (
                            <div className="text-[10px] text-slate-400 mt-0.5">{row.reason}</div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {preview.rows.length > 300 && (
                <div className="border-t border-slate-100 px-3 py-2 text-[11px] text-slate-400">
                  Showing the first 300 rows; all {preview.rows.length} rows are validated and imported.
                </div>
              )}
            </div>

            <p className="text-xs text-slate-400 flex items-center gap-1.5">
              <AlertTriangle size={13} /> Editing a row does not re-check it until you refresh the preview or import.
            </p>

            <div className="flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-4">
              <button onClick={() => setImportStep(1)} className="px-3 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50 flex items-center gap-1">
                <ChevronLeft size={14} /> Back
              </button>
              <button onClick={refreshPreview} disabled={importBusy} className="px-3 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50 flex items-center gap-1">
                <RefreshCw size={14} className={importBusy ? "animate-spin" : ""} /> Refresh preview
              </button>
              <button
                onClick={applyImport}
                disabled={importBusy || preview.stats.total === preview.stats.invalid + preview.stats.skipped}
                className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2"
              >
                {importBusy && <Loader2 size={14} className="animate-spin" />} Import {preview.stats.successful + preview.stats.existing} contact{preview.stats.successful + preview.stats.existing === 1 ? "" : "s"}
              </button>
            </div>
          </div>
        )}

        {importStep === 3 && importResult && (
          <div className="space-y-4">
            <div className="flex items-center gap-2 rounded-lg bg-green-50 border border-green-100 px-4 py-3 text-sm text-green-700">
              <Check size={16} /> Import finished for group “{importResult.group.name}”.
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <Stat label="Successful" value={importResult.stats.successful} tone="text-green-600" />
              <Stat label="Duplicates" value={importResult.stats.duplicate} tone="text-amber-600" />
              <Stat label="Invalid" value={importResult.stats.invalid} tone="text-red-500" />
              <Stat label="Skipped" value={importResult.stats.skipped} />
            </div>
            <p className="text-sm text-slate-600">
              {importResult.stats.existing} existing contact{importResult.stats.existing === 1 ? "" : "s"} matched by email
              {importResult.stats.assigned ? `, ${importResult.stats.assigned} added to the group` : ""}. No duplicate contact records were created.
            </p>
            <div className="flex justify-end gap-2 border-t border-slate-100 pt-4">
              <button onClick={openImport} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Import another file</button>
              <button onClick={() => setImportOpen(false)} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700">Done</button>
            </div>
          </div>
        )}
      </AdminModal>

      <ConfirmDialog
        open={!!deleteContactId}
        onOpenChange={(open) => !open && setDeleteContactId(null)}
        title="Delete contact?"
        description="The contact record is removed from every group and from future recipient selections."
        onConfirm={deleteContact}
      />
      <ConfirmDialog
        open={!!deleteGroupId}
        onOpenChange={(open) => !open && setDeleteGroupId(null)}
        title="Delete group?"
        description="Contacts are preserved; only the group membership is removed."
        onConfirm={deleteGroup}
      />
    </AdminGuard>
  );
}
