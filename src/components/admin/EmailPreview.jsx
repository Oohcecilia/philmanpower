import React from 'react';

/**
 * Plain-text campaign email preview.
 *
 * Campaigns store text (not HTML), so there is no dangerouslySetInnerHTML and
 * no risk of rendering active content in the admin UI.
 */
export function personalize(text, recipient) {
  const values = {
    name: recipient?.name || '',
    first_name: (recipient?.name || '').split(/\s+/)[0] || '',
    company: recipient?.company || '',
    email: recipient?.email || '',
  };
  return String(text || '')
    .replace(/\{\{\s*(name|first_name|company|email)\s*\}\}/gi, (_, key) => {
      return values[key.toLowerCase()] || '';
    })
    .replace(/\{\{\s*file\s*:\s*([^}]+?)\s*\}\}/gi, (_, raw) => {
      // Mirrors the server: the placeholder becomes the attached file's name.
      return uploadedFileName(raw);
    });
}

/** "<uuid>--Q3-Brief.pdf" → "Q3-Brief.pdf" */
function uploadedFileName(raw) {
  const name = String(raw || '').trim().split(/[\\/]/).pop();
  return name.replace(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}--/i, '');
}

/** Uploaded file names referenced in an email body. */
export function attachmentsOf(text) {
  const names = [];
  for (const match of String(text || '').matchAll(/\{\{\s*file\s*:\s*([^}]+?)\s*\}\}/gi)) {
    const name = uploadedFileName(match[1]);
    if (name && !names.includes(name)) names.push(name);
  }
  return names;
}

export default function EmailPreview({ subject, senderName, senderEmail, body, recipient, className = '' }) {
  const to = recipient ? `${recipient.name} <${recipient.email}>` : 'Recipient preview';

  return (
    <div className={`overflow-hidden rounded-xl border border-slate-200 bg-white ${className}`}>
      <div className="space-y-1 break-words border-b border-slate-100 bg-slate-50 px-5 py-4 text-xs text-slate-600">
        <div>
          <span className="font-semibold text-slate-400 uppercase tracking-wide mr-2">From</span>
          {senderName || 'Your company'}
          {senderEmail ? ` <${senderEmail}>` : ''}
        </div>
        <div>
          <span className="font-semibold text-slate-400 uppercase tracking-wide mr-2">To</span>
          {to}
        </div>
        <div>
          <span className="font-semibold text-slate-400 uppercase tracking-wide mr-2">Subject</span>
          <span className="font-medium text-slate-800">{subject ? personalize(subject, recipient) : '(no subject)'}</span>
        </div>
      </div>
      <div className="whitespace-pre-wrap break-words px-5 py-5 text-sm leading-relaxed text-slate-700">
        {body ? personalize(body, recipient) : 'Your email content will appear here.'}
      </div>
      {attachmentsOf(body).length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 bg-slate-50 px-5 py-3 text-xs text-slate-500">
          <span className="font-semibold uppercase tracking-wide text-slate-400">Attached</span>
          {attachmentsOf(body).map((name) => (
            <span key={name} className="rounded-full border border-slate-200 bg-white px-2 py-0.5 text-slate-600">
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
