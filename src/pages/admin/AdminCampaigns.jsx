import React, { useEffect, useMemo, useRef, useState } from "react";
import jsonService from "@/lib/jsonService";
import AdminGuard from "@/components/admin/AdminGuard";
import PageHeader from "@/components/admin/PageHeader";
import AdminModal from "@/components/admin/AdminModal";
import ConfirmDialog from "@/components/admin/ConfirmDialog";
import EmailPreview from "@/components/admin/EmailPreview";
import { useToast } from "@/components/ui/use-toast";
import { logAudit } from "@/lib/adminAudit";
import {
  AlertCircle, CheckCircle2, Copy, Eye, ListChecks, Loader2, Mail, MoreHorizontal, Paperclip, Pencil, Plus, ScrollText, Search, Send, Trash2, Users, X,
} from "lucide-react";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

const ENCRYPTION_LABEL = {
  ssl: "implicit TLS",
  starttls: "STARTTLS",
  none: "no encryption",
};

const EMPTY = {
  name: "",
  template_id: "",
  subject: "",
  body: "",
  sender_name: "",
  sender_email: "",
  attachment_name: "",
  attachment_original_name: "",
  group_ids: [],
  contact_ids: [],
};

const inputClass = "w-full px-3 py-2.5 rounded-lg border border-slate-200 text-sm focus:border-orange-400 focus:outline-none focus:ring-1 focus:ring-orange-100 bg-white";
const labelClass = "block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5";

const STATUS_BADGE = {
  draft: "bg-slate-100 text-slate-500",
  ready: "bg-blue-50 text-blue-600 border border-blue-100",
  sending: "bg-orange-50 text-orange-600 border border-orange-100",
  sent: "bg-green-50 text-green-600 border border-green-100",
  partial: "bg-amber-50 text-amber-700 border border-amber-100",
  failed: "bg-red-50 text-red-600 border border-red-100",
};

export default function AdminCampaigns() {
  const { toast } = useToast();
  const [campaigns, setCampaigns] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [groups, setGroups] = useState([]);
  const [allContacts, setAllContacts] = useState([]);
  const [loading, setLoading] = useState(true);

  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [contactSearch, setContactSearch] = useState("");
  const [recipients, setRecipients] = useState({ count: 0, recipients: [], duplicates: 0, truncated: false });

  const [previewEmailOpen, setPreviewEmailOpen] = useState(false);
  const [previewRecipientsOpen, setPreviewRecipientsOpen] = useState(false);
  const [deleteId, setDeleteId] = useState(null);
  const [sendTarget, setSendTarget] = useState(null);
  const [sending, setSending] = useState(false);
  const [mailStatus, setMailStatus] = useState({ configured: false, from: null });
  const [deliveryReport, setDeliveryReport] = useState(null);
  const [watchingId, setWatchingId] = useState(null);
  const [testOpen, setTestOpen] = useState(false);
  const [testTo, setTestTo] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [testError, setTestError] = useState("");
  const [logView, setLogView] = useState(null);
  const [logData, setLogData] = useState(null);
  const [logFollow, setLogFollow] = useState(true);
  const logBoxRef = useRef(null);

  const load = async () => {
    try {
      const [campaignList, templateList, groupList, mail] = await Promise.all([
        jsonService.crm.campaigns.list(),
        jsonService.crm.templates.list(),
        jsonService.crm.groups.list(),
        jsonService.crm.campaigns.mailStatus(),
      ]);
      setCampaigns(campaignList);
      setTemplates(templateList);
      setGroups(groupList);
      setMailStatus(mail || { configured: false, from: null });
    } catch (err) {
      toast({ title: "Failed to load campaigns", description: err.message, variant: "destructive" });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { load(); }, []);

  const anySending = campaigns.some((campaign) => campaign.status === "sending");

  // Refresh while a send is running and surface a failure toast for sends
  // started in this tab.
  useEffect(() => {
    if (!anySending && !watchingId) return undefined;
    let active = true;
    const tick = async () => {
      try {
        const list = await jsonService.crm.campaigns.list();
        if (!active) return;
        setCampaigns(list);
        if (!watchingId) return;
        const current = list.find((campaign) => campaign.id === watchingId);
        if (!current) {
          setWatchingId(null);
          return;
        }
        if (current.status !== "sending") {
          const summary = current.delivery_summary || {};
          if (current.status !== "sent") {
            toast({
              title:
                current.status === "partial"
                  ? "Campaign finished with failures"
                  : "Campaign failed",
              description: `${summary.sent || 0} sent · ${summary.failed || 0} failed`,
              variant: "destructive",
            });
          }
          setWatchingId(null);
        }
      } catch {
        // Transient polling failure; the next tick retries.
      }
    };
    const timer = setInterval(tick, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [anySending, watchingId, toast]);

  useEffect(() => {
    if (!deliveryReport || deliveryReport.campaign.status !== "sending") return undefined;
    let active = true;
    const campaignId = deliveryReport.campaign.id;
    const tick = async () => {
      try {
        const [campaign, report] = await Promise.all([
          jsonService.crm.campaigns.get(campaignId),
          jsonService.crm.campaigns.deliveries(campaignId),
        ]);
        if (active) {
          setDeliveryReport({ campaign, summary: report.summary, deliveries: report.deliveries });
        }
      } catch {
        // Keep the last report; polling continues.
      }
    };
    const timer = setInterval(tick, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [deliveryReport?.campaign.id, deliveryReport?.campaign.status]);

  const ensureContacts = async () => {
    if (allContacts.length > 0) return allContacts;
    const list = await jsonService.crm.contacts.list();
    setAllContacts(list);
    return list;
  };

  const openNew = async () => {
    setEditing(null);
    setForm(EMPTY);
    setContactSearch("");
    setRecipients({ count: 0, recipients: [], duplicates: 0, truncated: false });
    setFormOpen(true);
    try { await ensureContacts(); } catch (err) {
      toast({ title: "Failed to load contacts", description: err.message, variant: "destructive" });
    }
  };

  const openEdit = async (campaign) => {
    setEditing(campaign);
    setForm({
      name: campaign.name || "",
      template_id: campaign.template_id || "",
      subject: campaign.subject || "",
      body: campaign.body || "",
      sender_name: campaign.sender_name || "",
      sender_email: campaign.sender_email || "",
      attachment_name: campaign.attachment_name || "",
      attachment_original_name: campaign.attachment_original_name || "",
      group_ids: campaign.group_ids || [],
      contact_ids: campaign.contact_ids || [],
    });
    setContactSearch("");
    setFormOpen(true);
    try { await ensureContacts(); } catch (err) {
      toast({ title: "Failed to load contacts", description: err.message, variant: "destructive" });
    }
  };

  useEffect(() => {
    if (!formOpen) return undefined;
    if (form.group_ids.length === 0 && form.contact_ids.length === 0) {
      setRecipients({ count: 0, recipients: [], duplicates: 0, truncated: false });
      return undefined;
    }
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const result = await jsonService.crm.campaigns.recipients({
          group_ids: form.group_ids,
          contact_ids: form.contact_ids,
        });
        if (active) setRecipients(result);
      } catch (err) {
        if (active) toast({ title: "Could not resolve recipients", description: err.message, variant: "destructive" });
      }
    }, 250);
    return () => { active = false; clearTimeout(timer); };
  }, [formOpen, form.group_ids, form.contact_ids]);

  const failedCount = deliveryReport
    ? deliveryReport.summary?.failed ??
      deliveryReport.deliveries.filter((delivery) => delivery.status === "failed").length
    : 0;

  const failureGroups = useMemo(() => {
    const groups = new Map();
    for (const delivery of deliveryReport?.deliveries || []) {
      if (delivery.status !== "failed") continue;
      const reason = delivery.error || "Delivery failed";
      groups.set(reason, (groups.get(reason) || 0) + 1);
    }
    return [...groups.entries()].sort((a, b) => b[1] - a[1]);
  }, [deliveryReport]);

  const selectedContacts = useMemo(() => {
    const map = new Map(allContacts.map((c) => [c.id, c]));
    return form.contact_ids.map((id) => map.get(id)).filter(Boolean);
  }, [allContacts, form.contact_ids]);

  const filteredContacts = useMemo(() => {
    const q = contactSearch.toLowerCase();
    return allContacts
      .filter((c) => !q || [c.name, c.email, c.company].filter(Boolean).some((v) => String(v).toLowerCase().includes(q)))
      .slice(0, 100);
  }, [allContacts, contactSearch]);

  const chooseTemplate = (templateId) => {
    const template = templates.find((t) => t.id === templateId);
    setForm((prev) => ({
      ...prev,
      template_id: templateId,
      ...(template
        ? {
            subject: template.subject || prev.subject,
            body: template.body || prev.body,
            sender_name: template.sender_name || prev.sender_name,
            sender_email: template.sender_email || prev.sender_email,
            attachment_name: template.attachment_name || "",
            attachment_original_name: template.attachment_original_name || "",
          }
        : {}),
    }));
  };

  const toggleGroup = (id) => {
    setForm((prev) => ({
      ...prev,
      group_ids: prev.group_ids.includes(id) ? prev.group_ids.filter((g) => g !== id) : [...prev.group_ids, id],
    }));
  };

  const toggleContact = (id) => {
    setForm((prev) => ({
      ...prev,
      contact_ids: prev.contact_ids.includes(id) ? prev.contact_ids.filter((c) => c !== id) : [...prev.contact_ids, id],
    }));
  };

  const save = async () => {
    if (!form.name.trim()) {
      toast({ title: "Campaign name is required", variant: "destructive" });
      return;
    }
    setSaving(true);
    try {
      const payload = { ...form, recipient_count: recipients.count };
      if (editing) {
        await jsonService.crm.campaigns.update(editing.id, payload);
        await logAudit({ action: "Updated", section: "Campaigns", description: `Updated campaign: ${form.name}` });
      } else {
        await jsonService.crm.campaigns.create(payload);
        await logAudit({ action: "Created", section: "Campaigns", description: `Created campaign: ${form.name}` });
      }
      setFormOpen(false);
      setEditing(null);
      setForm(EMPTY);
      await load();
    } catch (err) {
      toast({ title: "Could not save campaign", description: err.message, variant: "destructive" });
    } finally {
      setSaving(false);
    }
  };

  const duplicate = async (campaign) => {
    try {
      await jsonService.crm.campaigns.duplicate(campaign.id);
      await load();
    } catch (err) {
      toast({ title: "Could not duplicate campaign", description: err.message, variant: "destructive" });
    }
  };

  const remove = async () => {
    try {
      await jsonService.crm.campaigns.remove(deleteId);
      setDeleteId(null);
      await load();
    } catch (err) {
      toast({ title: "Could not delete campaign", description: err.message, variant: "destructive" });
    }
  };

  const askSend = async (campaign, { failedOnly = false, failedCount: failedTotal = 0 } = {}) => {
    if (sending) return;
    if (!mailStatus.configured) {
      toast({
        title: "SMTP is not configured",
        description: "Set SMTP_HOST and a sender address before sending campaigns.",
        variant: "destructive",
      });
      return;
    }
    try {
      const result = await jsonService.crm.campaigns.recipients({
        group_ids: campaign.group_ids || [],
        contact_ids: campaign.contact_ids || [],
      });
      const senderDomain = String(campaign.sender_email || "").split("@").pop()?.toLowerCase();
      const senderNote =
        !campaign.sender_email ||
        !mailStatus.sender_domain ||
        mailStatus.allow_custom_sender ||
        senderDomain === mailStatus.sender_domain
          ? null
          : `The campaign sender ${campaign.sender_email} is not on the provider's authorized domain (${mailStatus.sender_domain}); this send will use ${mailStatus.from} instead.`;
      setSendTarget({
        campaign,
        count: failedOnly ? failedTotal : result.count,
        duplicates: failedOnly ? 0 : result.duplicates,
        senderNote,
        resend: !failedOnly && campaign.status === "sent",
        failedOnly,
      });
    } catch (err) {
      toast({ title: "Could not resolve recipients", description: err.message, variant: "destructive" });
    }
  };

  const confirmSend = async () => {
    if (!sendTarget || sending) return;
    setSending(true);
    try {
      const result = await jsonService.crm.campaigns.send(sendTarget.campaign.id, {
        resend: Boolean(sendTarget.resend),
      });
      await logAudit({ action: "Sent", section: "Campaigns", description: `Started send: ${sendTarget.campaign.name} (${result.queued} recipients)` });
      setWatchingId(sendTarget.campaign.id);
      setSendTarget(null);
      await load();
    } catch (err) {
      toast({ title: "Could not send campaign", description: err.message, variant: "destructive" });
    } finally {
      setSending(false);
    }
  };

  const openTestEmail = () => {
    const fromEmail = String(mailStatus.from || "").match(/<([^>]+)>/)?.[1] || mailStatus.from || "";
    setTestTo(fromEmail.trim());
    setTestResult(null);
    setTestError("");
    setTestOpen(true);
  };

  const submitTestEmail = async () => {
    const to = testTo.trim();
    if (!to) {
      setTestError("Enter the address that should receive the test message.");
      return;
    }
    setTesting(true);
    setTestError("");
    setTestResult(null);
    try {
      const result = await jsonService.crm.campaigns.mailTest({ to });
      setTestResult(result);
    } catch (err) {
      setTestError(err.message);
      toast({ title: "Test email failed", description: err.message, variant: "destructive" });
    } finally {
      setTesting(false);
    }
  };

  const openLog = (campaign) => {
    setLogView({ id: campaign.id, name: campaign.name });
    setLogData(null);
    setLogFollow(true);
  };

  const copyLog = async () => {
    const text = (logData?.entries || [])
      .map((entry) => `${entry.at || ""} [${entry.level}] ${entry.message}`)
      .join("\n");
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast({ title: "Could not copy the log", variant: "destructive" });
    }
  };

  // Poll the delivery log while the viewer is open so a running send streams in.
  useEffect(() => {
    if (!logView) return undefined;
    let active = true;
    const tick = async () => {
      try {
        const data = await jsonService.crm.campaigns.logs(logView.id);
        if (active) setLogData(data);
      } catch (err) {
        if (active) {
          toast({ title: "Could not load the delivery log", description: err.message, variant: "destructive" });
        }
      }
    };
    tick();
    const timer = setInterval(tick, 1500);
    return () => { active = false; clearInterval(timer); };
  }, [logView, toast]);

  useEffect(() => {
    if (!logFollow || !logBoxRef.current) return;
    logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [logData?.entries?.length, logFollow]);

  const openDeliveryReport = async (campaign) => {
    try {
      const [fresh, report] = await Promise.all([
        jsonService.crm.campaigns.get(campaign.id),
        jsonService.crm.campaigns.deliveries(campaign.id),
      ]);
      setDeliveryReport({ campaign: fresh, summary: report.summary, deliveries: report.deliveries });
    } catch (err) {
      toast({ title: "Could not load delivery report", description: err.message, variant: "destructive" });
    }
  };

  const previewRecipient = (formOpen ? recipients.recipients[0] : editing?.recipients?.[0]) || {
    name: "Jane Doe",
    email: "jane@example.com",
    company: "Example GmbH",
  };

  return (
    <AdminGuard>
      <PageHeader
        title="Campaigns"
        description="Pick a template, target contact groups and preview before sending"
        action={
          <button onClick={openNew} className="flex items-center gap-2 px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700">
            <Plus size={15} /> New Campaign
          </button>
        }
      />

      <div className={`mb-5 rounded-lg border px-4 py-3 text-xs ${mailStatus.configured ? "border-green-200 bg-green-50 text-green-800" : "border-amber-200 bg-amber-50 text-amber-800"}`}>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <div className="flex-1 min-w-[260px] space-y-1">
            {mailStatus.configured ? (
              <>
                <p className="flex items-center gap-1.5 font-semibold">
                  <CheckCircle2 size={14} /> SMTP ready — {mailStatus.provider_label || mailStatus.provider}
                </p>
                <p className="text-green-700">
                  {mailStatus.host}:{mailStatus.port} · {ENCRYPTION_LABEL[mailStatus.encryption] || mailStatus.encryption} ·{" "}
                  {mailStatus.auth_configured ? `authenticated as ${mailStatus.username}` : "no authentication"}
                  {mailStatus.from ? ` · sender ${mailStatus.from}` : " · no default sender (each campaign needs one)"}
                </p>
                {mailStatus.warnings?.length > 0 && (
                  <ul className="list-disc space-y-0.5 pl-4 text-amber-700">
                    {mailStatus.warnings.map((warning) => <li key={warning}>{warning}</li>)}
                  </ul>
                )}
              </>
            ) : (
              <>
                <p className="flex items-center gap-1.5 font-semibold">
                  <AlertCircle size={14} /> SMTP is not configured
                </p>
                <p>{mailStatus.problem || "Set SMTP_PROVIDER and credentials to enable sending."}</p>
              </>
            )}
          </div>
          <button
            onClick={openTestEmail}
            disabled={!mailStatus.configured}
            title={!mailStatus.configured ? "Fix the SMTP configuration first" : "Send a test message"}
            className="flex items-center gap-1.5 rounded-lg border border-green-300 bg-white px-3 py-1.5 font-semibold text-green-700 hover:bg-green-100 disabled:opacity-40"
          >
            <Send size={13} /> Send test email
          </button>
        </div>
      </div>

      {loading ? (
        <div className="space-y-3">{[1, 2, 3].map((i) => <div key={i} className="h-20 bg-white border border-slate-200 rounded-xl animate-pulse" />)}</div>
      ) : campaigns.length === 0 ? (
        <div className="bg-white rounded-xl border border-slate-200 p-12 text-center">
          <Mail size={32} className="text-slate-200 mx-auto mb-3" />
          <p className="text-sm text-slate-400">No campaigns yet. Create one, choose a template and select recipients.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {campaigns.map((campaign) => (
            <div key={campaign.id} className="bg-white rounded-xl border border-slate-200 px-5 py-4">
              <div className="flex flex-wrap items-start gap-3">
                <div className="flex-1 min-w-[220px]">
                  <div className="flex items-center gap-2">
                    <h3 className="font-semibold text-slate-800">{campaign.name}</h3>
                    <span className={`text-[11px] px-2 py-0.5 rounded-full ${STATUS_BADGE[campaign.status] || STATUS_BADGE.draft}`}>
                      {campaign.status || "draft"}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 mt-0.5 truncate">{campaign.subject || "No subject yet"}</p>
                  <p className="text-[11px] text-slate-400 mt-1">
                    {campaign.status === "sending"
                      ? "Sending…"
                      : campaign.sent_at
                        ? `Last send ${new Date(campaign.sent_at).toLocaleString()}`
                        : "Not sent"}
                    {campaign.delivery_summary?.total
                      ? ` · ${campaign.delivery_summary.sent || 0} sent · ${campaign.delivery_summary.failed || 0} failed`
                      : campaign.recipient_count
                        ? ` · ${campaign.recipient_count} recipients`
                        : ""}
                    {campaign.send_count > 1
                      ? ` · ${campaign.send_count - 1} resend${campaign.send_count - 1 === 1 ? "" : "s"}`
                      : ""}
                    {campaign.template_id ? " · from template" : ""}
                    {campaign.send_from ? ` · from ${campaign.send_from}` : ""}
                  </p>
                  {campaign.sender_warning && (
                    <p className="mt-1 text-[11px] text-amber-600">{campaign.sender_warning}</p>
                  )}
                  {campaign.delivery_summary?.error && (
                    <p className="mt-1 line-clamp-2 text-[11px] text-red-500" title={campaign.delivery_summary.error}>
                      {campaign.delivery_summary.error}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center justify-end gap-1 sm:gap-1.5">
                  <button onClick={() => { openEdit(campaign); }} disabled={campaign.status === "sending"} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500 disabled:opacity-30" title={campaign.status === "sending" ? "Wait for the send to finish" : "Edit"}>
                    <Pencil size={15} />
                  </button>
                  {/* Secondary actions stay visible on larger screens. */}
                  <div className="hidden items-center gap-1.5 sm:flex">
                    <button onClick={() => { setForm({ ...campaign, group_ids: campaign.group_ids || [], contact_ids: campaign.contact_ids || [] }); setEditing(campaign); setPreviewEmailOpen(true); }} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500" title="Preview email">
                      <Eye size={16} />
                    </button>
                    {(campaign.delivery_summary?.total > 0 || ["sent", "partial", "failed"].includes(campaign.status)) && (
                      <button onClick={() => openDeliveryReport(campaign)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500" title="Delivery report">
                        <ListChecks size={15} />
                      </button>
                    )}
                    <button onClick={() => openLog(campaign)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500" title="Delivery log">
                      <ScrollText size={15} />
                    </button>
                    <button onClick={() => duplicate(campaign)} className="p-1.5 rounded-lg hover:bg-slate-100 text-slate-500" title="Duplicate">
                      <Copy size={14} />
                    </button>
                  </div>
                  <button
                    onClick={() => askSend(campaign)}
                    disabled={!mailStatus.configured || campaign.status === "sending"}
                    title={
                      !mailStatus.configured
                        ? "SMTP is not configured"
                        : campaign.status === "sent"
                          ? "Send this campaign to its recipients again"
                          : undefined
                    }
                    className="flex items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-xs font-semibold border border-slate-200 rounded-lg hover:border-orange-300 hover:bg-orange-50 text-slate-700 disabled:opacity-40"
                  >
                    {campaign.status === "sending" ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
                    {campaign.status === "sent"
                      ? "Resend Email"
                      : campaign.status === "sending"
                        ? "Sending…"
                        : ["partial", "failed"].includes(campaign.status)
                          ? "Retry"
                          : "Send"}
                  </button>
                  <button onClick={() => setDeleteId(campaign.id)} disabled={campaign.status === "sending"} className="hidden p-1.5 rounded-lg hover:bg-red-50 text-red-400 disabled:opacity-30 sm:block" title="Delete">
                    <Trash2 size={15} />
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 sm:hidden"
                        title="More actions"
                        aria-label="More campaign actions"
                      >
                        <MoreHorizontal size={16} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-48">
                      <DropdownMenuItem
                        onSelect={() => {
                          setForm({ ...campaign, group_ids: campaign.group_ids || [], contact_ids: campaign.contact_ids || [] });
                          setEditing(campaign);
                          setPreviewEmailOpen(true);
                        }}
                      >
                        <Eye size={14} /> Preview email
                      </DropdownMenuItem>
                      {(campaign.delivery_summary?.total > 0 || ["sent", "partial", "failed"].includes(campaign.status)) && (
                        <DropdownMenuItem onSelect={() => openDeliveryReport(campaign)}>
                          <ListChecks size={14} /> Delivery report
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuItem onSelect={() => openLog(campaign)}>
                        <ScrollText size={14} /> Delivery log
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => duplicate(campaign)}>
                        <Copy size={14} /> Duplicate
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem
                        disabled={campaign.status === "sending"}
                        onSelect={() => setDeleteId(campaign.id)}
                        className="text-red-600 focus:bg-red-50 focus:text-red-700"
                      >
                        <Trash2 size={14} /> Delete
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Editor */}
      <AdminModal
        open={formOpen}
        title={editing ? "Edit campaign" : "New campaign"}
        description="Select a template, then choose groups and/or individual contacts."
        onClose={() => setFormOpen(false)}
        wide
      >
        <div className="grid min-w-0 lg:grid-cols-2 gap-6">
          <div className="min-w-0 space-y-3">
            <div>
              <label className={labelClass}>Campaign name <span className="text-red-400">*</span></label>
              <input className={inputClass} value={form.name} onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))} placeholder="e.g. Spring candidate outreach" />
            </div>
            <div>
              <label className={labelClass}>Start from a template</label>
              <select className={inputClass} value={form.template_id} onChange={(e) => chooseTemplate(e.target.value)}>
                <option value="">— No template —</option>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              {form.template_id && <p className="text-[11px] text-slate-400 mt-1">Template content was copied into this campaign and can be edited freely.</p>}
            </div>
            <div>
              <label className={labelClass}>Subject</label>
              <input className={inputClass} value={form.subject} onChange={(e) => setForm((p) => ({ ...p, subject: e.target.value }))} placeholder="e.g. Opportunities for {{company}}" />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className={labelClass}>Sender name</label>
                <input className={inputClass} value={form.sender_name} onChange={(e) => setForm((p) => ({ ...p, sender_name: e.target.value }))} />
              </div>
              <div>
                <label className={labelClass}>Sender email</label>
                <input className={inputClass} type="email" value={form.sender_email} onChange={(e) => setForm((p) => ({ ...p, sender_email: e.target.value }))} />
              </div>
            </div>
            <div>
              <label className={labelClass}>Content</label>
              <textarea
                rows={10}
                className={inputClass + " font-mono text-xs"}
                value={form.body}
                onChange={(e) => setForm((p) => ({ ...p, body: e.target.value }))}
                placeholder={"Hello {{name}},\n\n…"}
              />
              <p className="text-[11px] text-slate-400 mt-1">Placeholders: {"{{name}}"}, {"{{first_name}}"}, {"{{company}}"}{form.attachment_name ? ", {{attachment}}" : ""}.</p>
              {form.attachment_name && (
                <p className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-500">
                  <Paperclip size={12} className="text-orange-500" />
                  Attached from template: {"{{attachment}}"} → {form.attachment_original_name || form.attachment_name}
                </p>
              )}
            </div>
          </div>

          <div className="min-w-0 space-y-4">
            <div className="rounded-xl border border-slate-200 p-4">
              <div className="flex items-center justify-between mb-2">
                <h3 className="text-sm font-semibold text-slate-800 flex items-center gap-2"><Users size={15} className="text-orange-500" /> Recipients</h3>
                <span className="text-xs text-slate-500">{recipients.count} unique</span>
              </div>

              <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mb-1.5">Groups</p>
              {groups.length === 0 ? (
                <p className="text-xs text-slate-400">No contact groups yet.</p>
              ) : (
                <div className="space-y-1.5 max-h-32 overflow-y-auto pr-1">
                  {groups.map((group) => (
                    <label key={group.id} className="flex items-center gap-2 text-sm text-slate-600">
                      <input
                        type="checkbox"
                        className="accent-orange-600"
                        checked={form.group_ids.includes(group.id)}
                        onChange={() => toggleGroup(group.id)}
                      />
                      <span className="flex-1">{group.name}</span>
                      <span className="text-xs text-slate-400">{group.contact_count}</span>
                    </label>
                  ))}
                </div>
              )}

              <p className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mt-3 mb-1.5">Individual contacts</p>
              <div className="relative mb-2">
                <Search size={13} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  value={contactSearch}
                  onChange={(e) => setContactSearch(e.target.value)}
                  placeholder="Search contacts…"
                  className="w-full pl-8 pr-3 py-1.5 border border-slate-200 rounded-lg text-xs focus:outline-none focus:border-orange-400"
                />
              </div>

              {selectedContacts.length > 0 && (
                <div className="flex flex-wrap gap-1 mb-2">
                  {selectedContacts.map((contact) => (
                    <span key={contact.id} className="inline-flex items-center gap-1 text-[11px] bg-orange-50 text-orange-700 border border-orange-100 px-2 py-0.5 rounded-full">
                      {contact.name}
                      <button onClick={() => toggleContact(contact.id)} aria-label={`Remove ${contact.name}`}><X size={11} /></button>
                    </span>
                  ))}
                </div>
              )}

              <div className="max-h-32 overflow-y-auto border border-slate-100 rounded-lg divide-y divide-slate-100">
                {filteredContacts.length === 0 ? (
                  <p className="p-2 text-xs text-slate-400">No matching contacts.</p>
                ) : filteredContacts.map((contact) => (
                  <label key={contact.id} className="flex items-center gap-2 px-2 py-1.5 text-xs text-slate-600 cursor-pointer hover:bg-slate-50">
                    <input
                      type="checkbox"
                      className="accent-orange-600"
                      checked={form.contact_ids.includes(contact.id)}
                      onChange={() => toggleContact(contact.id)}
                    />
                    <span className="truncate flex-1">{contact.name} <span className="text-slate-400">· {contact.email}</span></span>
                  </label>
                ))}
              </div>

              <div className="mt-3 flex items-center justify-between text-xs">
                <span className="text-slate-500">
                  {recipients.count} recipient{recipients.count === 1 ? "" : "s"}
                  {recipients.duplicates > 0 && <span className="text-amber-600"> · {recipients.duplicates} duplicate email{recipients.duplicates === 1 ? "" : "s"} avoided</span>}
                </span>
                <button onClick={() => setPreviewRecipientsOpen(true)} disabled={recipients.count === 0} className="text-orange-600 hover:underline disabled:text-slate-300">
                  Preview list
                </button>
              </div>
            </div>

            <button
              onClick={() => setPreviewEmailOpen(true)}
              className="w-full flex items-center justify-center gap-2 px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50"
            >
              <Eye size={15} /> Preview email
            </button>
          </div>
        </div>

        <div className="mt-5 flex justify-end gap-2 border-t border-slate-100 pt-4">
          <button onClick={() => setFormOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Cancel</button>
          <button onClick={save} disabled={saving} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2">
            {saving && <Loader2 size={14} className="animate-spin" />} {editing ? "Save changes" : "Create campaign"}
          </button>
        </div>
      </AdminModal>

      {/* Email preview */}
      <AdminModal
        open={previewEmailOpen}
        title="Email preview"
        description={editing ? editing.name : form.name || "Campaign preview"}
        onClose={() => setPreviewEmailOpen(false)}
        wide
      >
        <EmailPreview
          subject={formOpen ? form.subject : editing?.subject}
          senderName={formOpen ? form.sender_name : editing?.sender_name}
          senderEmail={formOpen ? form.sender_email : editing?.sender_email}
          body={formOpen ? form.body : editing?.body}
          recipient={previewRecipient}
        />
        <p className="mt-3 text-xs text-slate-400">Placeholders are shown with the first selected recipient.</p>
      </AdminModal>

      {/* Recipient list preview */}
      <AdminModal
        open={previewRecipientsOpen}
        title="Recipient preview"
        description={`${recipients.count} unique email${recipients.count === 1 ? "" : "s"}${recipients.duplicates ? `, ${recipients.duplicates} duplicate${recipients.duplicates === 1 ? "" : "s"} removed` : ""}`}
        onClose={() => setPreviewRecipientsOpen(false)}
        wide
      >
        <div className="border border-slate-200 rounded-lg overflow-hidden max-h-80 overflow-y-auto">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 sticky top-0">
              <tr>
                <th className="text-left px-3 py-2 font-semibold text-slate-500">Name</th>
                <th className="text-left px-3 py-2 font-semibold text-slate-500">Email</th>
                <th className="text-left px-3 py-2 font-semibold text-slate-500 hidden sm:table-cell">Company</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {recipients.recipients.map((recipient) => (
                <tr key={recipient.email}>
                  <td className="px-3 py-2 text-slate-700">{recipient.name}</td>
                  <td className="px-3 py-2 text-slate-500">{recipient.email}</td>
                  <td className="px-3 py-2 text-slate-500 hidden sm:table-cell">{recipient.company || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {recipients.truncated && <p className="mt-2 text-xs text-slate-400">Showing the first 1,000 recipients; the count above is complete.</p>}
      </AdminModal>

      {/* Send confirmation */}
      <AdminModal
        open={!!sendTarget}
        title={
          sendTarget?.resend
            ? "Resend this campaign?"
            : sendTarget?.failedOnly
              ? "Resend to failed recipients?"
              : "Send this campaign?"
        }
        onClose={() => { if (!sending) setSendTarget(null); }}
      >
        <div className="space-y-3 text-sm text-slate-600">
          {sendTarget?.resend ? (
            <p>
              <span className="font-semibold text-slate-800">{sendTarget?.campaign.name}</span> will be emailed again over SMTP to its intended recipients — up to {sendTarget?.count} unique recipient{sendTarget?.count === 1 ? "" : "s"}. Recipients who already received it will get it a second time.
            </p>
          ) : sendTarget?.failedOnly ? (
            <p>
              <span className="font-semibold text-slate-800">{sendTarget?.campaign.name}</span> will be emailed again only to the {sendTarget?.count} recipient{sendTarget?.count === 1 ? "" : "s"} whose previous delivery failed. Recipients who already received it are skipped.
            </p>
          ) : (
            <p><span className="font-semibold text-slate-800">{sendTarget?.campaign.name}</span> will be emailed over SMTP to up to {sendTarget?.count} unique recipient{sendTarget?.count === 1 ? "" : "s"}.</p>
          )}
          {sendTarget?.duplicates > 0 && <p className="text-amber-600 text-xs">{sendTarget.duplicates} duplicate email address{sendTarget.duplicates === 1 ? " was" : "es were"} removed.</p>}
          {sendTarget?.senderNote && (
            <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
              {sendTarget.senderNote}
            </p>
          )}
          <p className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-500">
            {sendTarget?.resend
              ? "This sends the campaign again to every recipient. Each recipient's result is recorded separately."
              : sendTarget?.failedOnly
                ? "Only addresses without a successful delivery are attempted; each recipient's result is updated."
                : "Each recipient's result is recorded separately. If some deliveries fail, retrying skips addresses that already received this campaign."}
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <button onClick={() => setSendTarget(null)} disabled={sending} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50 disabled:opacity-50">Cancel</button>
            <button onClick={confirmSend} disabled={sending || !sendTarget?.count} className="px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50 flex items-center gap-2">
              {sending ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
              {sendTarget?.resend || sendTarget?.failedOnly ? "Confirm Resend" : "Send emails"}
            </button>
          </div>
        </div>
      </AdminModal>

      {/* Delivery report */}
      <AdminModal
        open={!!deliveryReport}
        title="Delivery report"
        description={deliveryReport?.campaign?.name}
        onClose={() => setDeliveryReport(null)}
        wide
      >
        {deliveryReport && (
          <div>
            {failureGroups.length > 0 && (
              <div className="mb-4 space-y-1 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                <p className="font-semibold">Why delivery failed</p>
                {failureGroups.map(([reason, count]) => (
                  <p key={reason} className="break-words">
                    <span className="font-semibold">{count}×</span> {reason}
                  </p>
                ))}
              </div>
            )}
            {deliveryReport.summary?.tracking_error && (
              <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-700">
                {deliveryReport.summary.tracking_error}
              </p>
            )}
            <div className="mb-4 grid grid-cols-3 gap-3">
              {[
                ["Total", deliveryReport.summary?.total ?? deliveryReport.deliveries.length, "text-slate-700"],
                ["Sent", deliveryReport.summary?.sent ?? 0, "text-green-600"],
                ["Failed", deliveryReport.summary?.failed ?? 0, "text-red-600"],
              ].map(([label, value, color]) => (
                <div key={label} className="rounded-lg border border-slate-200 px-3 py-2">
                  <p className="text-[11px] uppercase tracking-wide text-slate-400">{label}</p>
                  <p className={`text-lg font-semibold ${color}`}>{value}</p>
                </div>
              ))}
            </div>

            <div className="max-h-80 overflow-y-auto rounded-lg border border-slate-200">
              {/* Phones get a stacked list so long message ids never force sideways scrolling. */}
              <div className="divide-y divide-slate-100 sm:hidden">
                {deliveryReport.deliveries.length === 0 ? (
                  <p className="px-3 py-6 text-center text-slate-400">No delivery attempts recorded yet.</p>
                ) : deliveryReport.deliveries.map((delivery) => (
                  <div key={delivery.id} className="px-3 py-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-slate-700">{delivery.name || "—"}</p>
                        <p className="truncate text-slate-400">{delivery.email}</p>
                      </div>
                      <span className={`flex-shrink-0 font-semibold ${delivery.status === "sent" ? "text-green-600" : "text-red-600"}`}>
                        {delivery.status}
                      </span>
                    </div>
                    <p className="mt-1 break-all text-slate-500">
                      {delivery.status === "failed" ? delivery.error || "Delivery failed" : delivery.message_id || "Accepted by SMTP"}
                    </p>
                  </div>
                ))}
              </div>
              <table className="hidden w-full text-xs sm:table">
                <thead className="sticky top-0 bg-slate-50">
                  <tr>
                    <th className="px-3 py-2 text-left font-semibold text-slate-500">Recipient</th>
                    <th className="px-3 py-2 text-left font-semibold text-slate-500">Status</th>
                    <th className="px-3 py-2 text-left font-semibold text-slate-500">Detail</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {deliveryReport.deliveries.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="px-3 py-6 text-center text-slate-400">No delivery attempts recorded yet.</td>
                    </tr>
                  ) : deliveryReport.deliveries.map((delivery) => (
                    <tr key={delivery.id}>
                      <td className="px-3 py-2">
                        <p className="text-slate-700">{delivery.name || "—"}</p>
                        <p className="text-slate-400">{delivery.email}</p>
                      </td>
                      <td className="px-3 py-2 align-top">
                        <span className={delivery.status === "sent" ? "font-semibold text-green-600" : "font-semibold text-red-600"}>
                          {delivery.status}
                        </span>
                      </td>
                      <td className="max-w-[280px] break-words px-3 py-2 align-top text-slate-500" title={delivery.error || delivery.message_id || ""}>
                        {delivery.status === "failed" ? delivery.error || "Delivery failed" : delivery.message_id || "Accepted by SMTP"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {deliveryReport.campaign.status === "sending" && (
              <p className="mt-2 flex items-center gap-1.5 text-xs text-slate-400">
                <Loader2 size={12} className="animate-spin" /> Delivery in progress; this report refreshes automatically.
              </p>
            )}
            {deliveryReport.campaign.status !== "sending" && failedCount > 0 && (
              <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-slate-100 pt-3">
                <p className="text-xs text-slate-400">
                  Resend only to the {failedCount} recipient{failedCount === 1 ? "" : "s"} whose delivery failed; addresses that already succeeded are skipped.
                </p>
                <button
                  onClick={() => {
                    const campaign = deliveryReport.campaign;
                    setDeliveryReport(null);
                    askSend(campaign, { failedOnly: true, failedCount });
                  }}
                  disabled={!mailStatus.configured || sending}
                  title={!mailStatus.configured ? "SMTP is not configured" : undefined}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold border border-orange-300 rounded-lg text-orange-700 hover:bg-orange-50 disabled:opacity-40"
                >
                  <Send size={13} /> Resend to failed ({failedCount})
                </button>
              </div>
            )}
          </div>
        )}
      </AdminModal>

      {/* SMTP test email */}
      <AdminModal
        open={testOpen}
        title="Send a test email"
        description="Checks the connection and authentication, then sends one real message through the configured provider."
        onClose={() => setTestOpen(false)}
      >
        <div className="space-y-4 text-sm">
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2.5 text-xs text-slate-600">
            <dt className="text-slate-400">Provider</dt>
            <dd>{mailStatus.provider_label || mailStatus.provider}</dd>
            <dt className="text-slate-400">Server</dt>
            <dd className="font-mono">{mailStatus.host}:{mailStatus.port} · {ENCRYPTION_LABEL[mailStatus.encryption] || mailStatus.encryption}</dd>
            <dt className="text-slate-400">Credentials</dt>
            <dd>{mailStatus.auth_configured ? `configured (${mailStatus.username})` : "none"}</dd>
            <dt className="text-slate-400">Sender</dt>
            <dd>{mailStatus.from || "not set — the From domain must be authorized by the provider"}</dd>
          </dl>

          <div>
            <label className={labelClass}>Send to</label>
            <input
              type="email"
              className={inputClass}
              value={testTo}
              onChange={(event) => setTestTo(event.target.value)}
              placeholder="you@example.com"
            />
          </div>

          {testError && (
            <div className="whitespace-pre-wrap rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {testError}
            </div>
          )}

          {testResult && (
            <div className="space-y-1 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-xs text-green-800">
              <p className="font-semibold">Accepted by {testResult.provider_label} for {testResult.to}</p>
              <p className="break-all font-mono text-green-700">{testResult.message_id || "no message id returned"}</p>
              <p className="text-green-700">The server accepted the message. Check that inbox (and spam folder) to confirm it arrived.</p>
            </div>
          )}

          <details className="text-xs text-slate-500">
            <summary className="cursor-pointer font-semibold text-slate-600">
              Provider presets — switch with SMTP_PROVIDER
            </summary>
            <ul className="mt-2 space-y-1">
              {(mailStatus.providers || []).filter((provider) => provider.host).map((provider) => (
                <li key={provider.key}>
                  <span className="font-mono text-slate-700">{provider.key}</span> — {provider.host}:{provider.port} · {ENCRYPTION_LABEL[provider.encryption] || provider.encryption}
                </li>
              ))}
            </ul>
          </details>

          <div className="flex justify-end gap-2 border-t border-slate-100 pt-3">
            <button onClick={() => setTestOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg text-sm text-slate-600 hover:bg-slate-50">Close</button>
            <button
              onClick={submitTestEmail}
              disabled={testing || !mailStatus.configured}
              className="flex items-center gap-2 px-4 py-2 bg-orange-600 text-white rounded-lg text-sm font-semibold hover:bg-orange-700 disabled:opacity-50"
            >
              {testing ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />} Send test email
            </button>
          </div>
        </div>
      </AdminModal>

      {/* Live delivery log */}
      <AdminModal
        open={!!logView}
        title="Delivery log"
        description={logView?.name}
        onClose={() => setLogView(null)}
        wide
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
            <span className={`px-2 py-0.5 rounded-full ${STATUS_BADGE[logData?.status] || STATUS_BADGE.draft}`}>
              {logData?.status || "…"}
            </span>
            {logData?.sending && (
              <span className="flex items-center gap-1 rounded-full bg-orange-50 px-2 py-0.5 font-semibold text-orange-600">
                <Loader2 size={11} className="animate-spin" /> Live
              </span>
            )}
            <span className="text-slate-400">Refreshes every 1.5 s · {logData?.entries?.length ?? 0} entries</span>
            <div className="ml-auto flex items-center gap-2">
              <button
                onClick={() => setLogFollow((value) => !value)}
                className="rounded-lg border border-slate-200 px-2.5 py-1 font-semibold text-slate-600 hover:bg-slate-50"
              >
                {logFollow ? "Pause scroll" : "Follow"}
              </button>
              <button
                onClick={copyLog}
                disabled={!logData?.entries?.length}
                className="rounded-lg border border-slate-200 px-2.5 py-1 font-semibold text-slate-600 hover:bg-slate-50 disabled:opacity-40"
              >
                Copy
              </button>
            </div>
          </div>

          <div
            ref={logBoxRef}
            className="h-80 overflow-y-auto rounded-lg bg-slate-950 p-3 font-mono text-[11px] leading-relaxed text-slate-200"
          >
            {!logData ? (
              <p className="text-slate-500">Loading…</p>
            ) : logData.entries.length === 0 ? (
              <p className="text-slate-500">No log entries for this campaign yet.</p>
            ) : (
              logData.entries.map((entry) => (
                <div key={entry.id} className="flex gap-2 whitespace-pre-wrap break-words">
                  <span
                    className="shrink-0 text-slate-500"
                    title={entry.at ? new Date(entry.at).toLocaleString() : undefined}
                  >
                    {entry.at ? new Date(entry.at).toLocaleTimeString() : "--:--:--"}
                  </span>
                  <span
                    className={
                      entry.level === "error"
                        ? "text-red-400"
                        : entry.level === "warn"
                          ? "text-amber-300"
                          : "text-slate-200"
                    }
                  >
                    {entry.level === "error" ? "✖" : entry.level === "warn" ? "▲" : "•"} {entry.message}
                  </span>
                </div>
              ))
            )}
          </div>

          <p className="text-[11px] text-slate-400">
            Events are stored with the campaign{logData?.persisted_events ? ` (${logData.persisted_events} stored)` : ""} and
            stay available after a restart. The {logData?.persisted_deliveries ?? 0} recipient result(s) come from the stored
            delivery records.
          </p>
        </div>
      </AdminModal>

      <ConfirmDialog
        open={!!deleteId}
        onOpenChange={(open) => !open && setDeleteId(null)}
        title="Delete campaign?"
        description="Contacts, groups and templates are not affected."
        onConfirm={remove}
      />
    </AdminGuard>
  );
}
