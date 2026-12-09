import React, { useEffect, useRef, useState } from "react";
import jsonService from "@/lib/jsonService";
import AdminGuard from "@/components/admin/AdminGuard";
import PageHeader from "@/components/admin/PageHeader";
import AdminModal from "@/components/admin/AdminModal";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import EmailPreview from "@/components/admin/EmailPreview";
import { useToast } from "@/components/ui/use-toast";
import { logAudit } from "@/lib/adminAudit";
import {
  Copy,
  Eye,
  LayoutTemplate,
  Loader2,
  Paperclip,
  Pencil,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";

const EMPTY = {
  name: "",
  subject: "",
  body: "",
  sender_name: "",
  sender_email: "",
  attachment_name: "",
  attachment_original_name: "",
  attachment_size: 0,
};

const ACCEPT =
  ".pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.csv,.txt,.rtf,.png,.jpg,.jpeg,.webp,.gif,.zip";

const PLACEHOLDER = "{{attachment}}";
const PLACEHOLDER_PATTERN = /\{\{\s*attachment\s*\}\}/i;

const inputClass = "w-full px-3 py-2.5 rounded-lg border border-slate-200 text-sm focus:border-orange-400 focus:outline-none focus:ring-1 focus:ring-orange-100 bg-white";
const labelClass = "block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5";

function formatSize(bytes) {
  if (!bytes) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Ensure the body references the template attachment exactly once. */
function withPlaceholder(body) {
  if (PLACEHOLDER_PATTERN.test(body)) return body;
  const trimmed = body.replace(/\s+$/, "");
  return `${trimmed}${trimmed ? "\n\n" : ""}${PLACEHOLDER}`;
}

export default function AdminTemplates() {
  const { toast } = useToast();
  const [templates, setTemplates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [previewTemplate, setPreviewTemplate] = useState(null);
  const [deleteId, setDeleteId] = useState(null);
  const bodyRef = useRef(null);
  const fileInputRef = useRef(null);

  const load = async () => {
    try {
      setTemplates(await jsonService.crm.templates.list());
    } catch (err) {
      toast({ title: "Failed to load templates", description: err.message, variant: "destructive" });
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
    setFormOpen(true);
  };

  const openEdit = (template) => {
    setEditing(template);
    setForm({
      name: template.name || "",
      subject: template.subject || "",
      body: template.body || "",
      sender_name: template.sender_name || "",
      sender_email: template.sender_email || "",
      attachment_name: template.attachment_name || "",
      attachment_original_name: template.attachment_original_name || "",
      attachment_size: 0,
    });
    setFormOpen(true);
  };

  /**
   * Upload the file that belongs to this template. The stored upload is linked
   * to the template and its placeholder is added to the content, so the file is
   * sent with every email the template produces.
   */
  const uploadAttachment = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setUploading(true);
    try {
      const uploaded = await jsonService.integrations.Core.UploadFile({ file });
      setForm((previous) => ({
        ...previous,
        attachment_name: uploaded.file_name,
        attachment_original_name: uploaded.original_name,
        attachment_size: uploaded.size,
        body: withPlaceholder(previous.body),
      }));
    } catch (err) {
      toast({ title: "Upload failed", description: err.message, variant: "destructive" });
    } finally {
      setUploading(false);
    }
  };

  const removeAttachment = () => {
    setForm((previous) => ({
      ...previous,
      attachment_name: "",
      attachment_original_name: "",
      attachment_size: 0,
      body: previous.body
        .replace(/\{\{\s*attachment\s*\}\}\s*/gi, "")
        .replace(/\s+$/, ""),
    }));
  };

  const insertPlaceholder = () => {
    const element = bodyRef.current;
    const start = element?.selectionStart ?? form.body.length;
    const end = element?.selectionEnd ?? start;
    setForm((previous) => ({
      ...previous,
      body: `${previous.body.slice(0, start)}${PLACEHOLDER}${previous.body.slice(end)}`,
    }));
    requestAnimationFrame(() => {
      if (!element) return;
      element.focus();
      const caret = start + PLACEHOLDER.length;
      element.setSelectionRange(caret, caret);
    });
  };

  const save = async () => {
    if (!form.name.trim() || !form.subject.trim() || !form.body.trim()) {
      toast({ title: "Name, subject and content are required", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        subject: form.subject,
        body: form.body,
        sender_name: form.sender_name,
        sender_email: form.sender_email,
        attachment_name: form.attachment_name,
        attachment_original_name: form.attachment_original_name,
      };
      if (editing) {
        await jsonService.crm.templates.update(editing.id, payload);
        await logAudit({ action: "Updated", section: "Email templates", description: `Updated template: ${form.name}` });
      } else {
        await jsonService.crm.templates.create(payload);
        await logAudit({ action: "Created", section: "Email templates", description: `Created template: ${form.name}` });
      }
      setFormOpen(false);
      setEditing(null);
      setForm(EMPTY);
      await load();
    } catch (err) {
      toast({ title: "Could not save template", description: err.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const duplicate = async (template) => {
    try {
      await jsonService.crm.templates.duplicate(template.id);
      await load();
    } catch (err) {
      toast({ title: "Could not duplicate template", description: err.message, variant: "destructive" });
    }
  };

  const remove = async () => {
    try {
      await jsonService.crm.templates.remove(deleteId);
      setDeleteId(null);
      await load();
    } catch (err) {
      toast({ title: "Could not delete template", description: err.message, variant: "destructive" });
    }
  };

  const hasAttachment = Boolean(form.attachment_name);
  const placeholderInBody = PLACEHOLDER_PATTERN.test(form.body);

  return (
    <AdminGuard>
      <PageHeader
        title="Email Templates"
        description="Reusable subject, content, sender details and an optional attachment"
        action={
          <button onClick={openNew} className="flex items-center gap-2 px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700">
            <Plus size={15} /> New Template
          </button>
        }
      />

      {loading ? (
        <div className="grid md:grid-cols-2 gap-4">
          {[1, 2, 3, 4].map((i) => <div key={i} className="h-36 bg-white border border-slate-200 rounded-xl animate-pulse" />)}
        </div>
      ) : templates.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <LayoutTemplate size={32} className="text-slate-200 mx-auto mb-3" />
          <p className="text-sm text-slate-400">No templates yet. Create one to reuse it across campaigns.</p>
        </div>
      ) : (
        <div className="grid md:grid-cols-2 gap-4">
          {templates.map((template) => (
            <div key={template.id} className="bg-white rounded-xl border border-slate-200 p-5 flex flex-col">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h3 className="font-semibold text-slate-800 truncate">{template.name}</h3>
                  <p className="text-xs text-slate-400 truncate mt-0.5">{template.subject}</p>
                </div>
                <button onClick={() => setPreviewTemplate(template)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-400" title="Preview">
                  <Eye size={16} />
                </button>
              </div>
              <p className="mt-3 text-xs text-slate-500 line-clamp-3 whitespace-pre-wrap flex-1">
                {template.body}
              </p>
              <div className="mt-3 text-[11px] text-slate-400">
                From: {template.sender_name || "—"}{template.sender_email ? ` <${template.sender_email}>` : ""}
              </div>
              {template.attachment_name && (
                <div className="mt-2 inline-flex max-w-full items-center gap-1.5 rounded-full bg-slate-50 px-2.5 py-1 text-[11px] text-slate-500">
                  <Paperclip size={11} className="flex-shrink-0 text-orange-500" />
                  <span className="truncate">{template.attachment_original_name || "Attachment"}</span>
                </div>
              )}
              <div className="mt-4 flex items-center gap-2 border-t border-slate-100 pt-3">
                <button onClick={() => openEdit(template)} className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg hover:border-orange-300 hover:bg-orange-50 text-slate-600">
                  <Pencil size={13} /> Edit
                </button>
                <button onClick={() => duplicate(template)} className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-slate-200 rounded-lg hover:bg-slate-50 text-slate-600">
                  <Copy size={13} /> Duplicate
                </button>
                <button onClick={() => setDeleteId(template.id)} className="ml-auto p-1.5 rounded-lg hover:bg-red-50 text-red-400" title="Delete">
                  <Trash2 size={15} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <AdminModal
        open={formOpen}
        title={editing ? "Edit template" : "New template"}
        description={`Upload the file for this template and reference it as ${PLACEHOLDER}. Placeholders {{name}}, {{first_name}} and {{company}} are filled per recipient.`}
        onClose={() => setFormOpen(false)}
        wide
      >
        <div className="grid lg:grid-cols-2 gap-5">
          <div className="space-y-3">
            <div>
              <label className={labelClass}>Template name <span className="text-red-400">*</span></label>
              <input className={inputClass} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="e.g. Candidate outreach" />
            </div>
            <div>
              <label className={labelClass}>Subject <span className="text-red-400">*</span></label>
              <input className={inputClass} value={form.subject} onChange={(e) => setForm((p) => ({ ...p, subject: e.target.value }))} placeholder="e.g. Opportunities for {{company}}" />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelClass}>Sender name</label>
                <input className={inputClass} value={form.sender_name} onChange={(e) => setForm((p) => ({ ...p, sender_name: e.target.value }))} placeholder="PhilManPower Team" />
              </div>
              <div>
                <label className={labelClass}>Sender email</label>
                <input className={inputClass} type="email" value={form.sender_email} onChange={(e) => setForm((p) => ({ ...p, sender_email: e.target.value }))} placeholder="hello@example.com" />
              </div>
            </div>

            <div>
              <label className={labelClass}>Attachment</label>
              <input ref={fileInputRef} type="file" accept={ACCEPT} className="hidden" onChange={uploadAttachment} />
              {hasAttachment ? (
                <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                  <Paperclip size={15} className="flex-shrink-0 text-orange-500" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm text-slate-700">{form.attachment_original_name || form.attachment_name}</p>
                    <p className="text-[11px] text-slate-400">
                      {form.attachment_size ? formatSize(form.attachment_size) : "Included with every email"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                    className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:border-orange-300 hover:text-orange-600 disabled:opacity-50"
                  >
                    {uploading ? "Uploading…" : "Replace"}
                  </button>
                  <button
                    type="button"
                    onClick={removeAttachment}
                    className="rounded-lg p-1 text-slate-400 hover:bg-red-50 hover:text-red-600"
                    title="Remove attachment"
                    aria-label="Remove attachment"
                  >
                    <X size={15} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={uploading}
                  className="flex w-full items-center justify-center gap-2 rounded-lg border border-dashed border-slate-300 px-3 py-3 text-xs text-slate-500 transition-colors hover:border-orange-300 hover:text-orange-600 disabled:opacity-50"
                >
                  {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                  {uploading ? "Uploading…" : "Upload a file (PDF, Word, Excel, image or ZIP — up to 10 MB)"}
                </button>
              )}
              <div className="mt-1.5 flex items-start justify-between gap-2">
                <p className="text-[11px] leading-relaxed text-slate-400">
                  {hasAttachment && !placeholderInBody
                    ? `${PLACEHOLDER} is missing from the content, so the file name will not appear.`
                    : `Use ${PLACEHOLDER} in the content to show the file name; the file itself is attached.`}
                </p>
                {hasAttachment && !placeholderInBody && (
                  <button
                    type="button"
                    onClick={insertPlaceholder}
                    className="flex-shrink-0 text-[11px] font-medium text-orange-600 hover:underline"
                  >
                    Insert it
                  </button>
                )}
              </div>
            </div>

            <div>
              <div className="flex items-center justify-between gap-3 mb-1.5">
                <label className={`${labelClass} mb-0`}>Content <span className="text-red-400">*</span></label>
                {hasAttachment && placeholderInBody && (
                  <button
                    type="button"
                    onClick={insertPlaceholder}
                    className="flex items-center gap-1 text-[11px] text-slate-500 hover:text-orange-600"
                    title={`Insert ${PLACEHOLDER} at the cursor`}
                  >
                    <Paperclip size={12} /> Insert {PLACEHOLDER}
                  </button>
                )}
              </div>
              <textarea
                ref={bodyRef}
                rows={11}
                className={inputClass + " font-mono text-xs"}
                value={form.body}
                onChange={(e) => setForm((p) => ({ ...p, body: e.target.value }))}
                placeholder={"Hello {{name}},\n\n…\n\n{{attachment}}\n\nBest regards"}
              />
            </div>
          </div>
          <div>
            <p className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">Live preview</p>
            <EmailPreview
              subject={form.subject}
              senderName={form.sender_name}
              senderEmail={form.sender_email}
              body={form.body.replace(
                /\{\{\s*attachment\s*\}\}/gi,
                form.attachment_original_name || ""
              )}
              recipient={{ name: "Jane Doe", email: "jane@example.com", company: "Example GmbH" }}
            />
            {hasAttachment && (
              <p className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
                <Paperclip size={12} className="flex-shrink-0 text-orange-500" />
                <span className="truncate">
                  Attachment: {form.attachment_original_name || form.attachment_name}
                </span>
              </p>
            )}
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2 border-t border-slate-100 pt-4">
          <button onClick={() => setFormOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Cancel</button>
          <button onClick={save} disabled={saving || uploading} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2">
            {saving && <Loader2 size={14} className="animate-spin" />} {editing ? "Update template" : "Create template"}
          </button>
        </div>
      </AdminModal>

      <AdminModal open={!!previewTemplate} title={previewTemplate?.name || "Template preview"} description="Preview with a sample recipient" onClose={() => setPreviewTemplate(null)} wide>
        {previewTemplate && (
          <>
            <EmailPreview
              subject={previewTemplate.subject}
              senderName={previewTemplate.sender_name}
              senderEmail={previewTemplate.sender_email}
              body={String(previewTemplate.body || "").replace(
                /\{\{\s*attachment\s*\}\}/gi,
                previewTemplate.attachment_original_name || ""
              )}
              recipient={{ name: "Jane Doe", email: "jane@example.com", company: "Example GmbH" }}
            />
            {previewTemplate.attachment_name && (
              <p className="mt-3 flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-[11px] text-slate-500">
                <Paperclip size={12} className="flex-shrink-0 text-orange-500" />
                <span className="truncate">
                  Attachment: {previewTemplate.attachment_original_name || previewTemplate.attachment_name}
                </span>
              </p>
            )}
          </>
        )}
      </AdminModal>

      <ConfirmDialog
        open={!!deleteId}
        onOpenChange={(open) => !open && setDeleteId(null)}
        title="Delete template?"
        description="Campaigns that already used this template keep their own copy of the content. An attached file is removed when no other item uses it."
        onConfirm={remove}
      />
    </AdminGuard>
  );
}
