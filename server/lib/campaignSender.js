/**
 * Background campaign sender.
 *
 * The HTTP request starts the job and returns 202; this module delivers with
 * bounded concurrency and records one campaign_deliveries document per
 * recipient. Campaign summaries are updated periodically so the admin UI can
 * show progress, and failures never abort the remaining recipients.
 *
 * Every campaign-scoped event is written to the container log, buffered for the
 * running process and stored as a `campaign_events` document, so the admin UI
 * can follow a live send and still read it after a restart. The messages carry
 * the campaign id, recipient address and translated provider reason;
 * credentials are scrubbed by the mailer. Transient SMTP errors are
 * retried for the same recipient before it is recorded as failed; permanent
 * errors (authentication, rejected sender/recipient, TLS) are not retried.
 */
const crypto = require('crypto');
const db = require('../db');
const mailer = require('./mailer');
const campaignLog = require('./campaignLog');
const { ConflictError } = require('./errors');
const { intEnv } = require('./config');

const running = new Set();
const LOG_MESSAGE_LIMIT = 400;

function isRunning(campaignId) {
  return running.has(campaignId);
}

function deliveryId(campaignId, recipient) {
  const suffix =
    recipient.id ||
    crypto.createHash('sha256').update(recipient.email).digest('hex').slice(0, 24);
  return `delivery-${campaignId}-${suffix}`.slice(0, 500);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Write a campaign event to stdout (container logs) and to the campaign log the
 * admin UI reads (buffered and stored in CouchDB). Never pass credentials here.
 */
function logEvent(level, campaignId, event, message, extra = {}) {
  const text = String(message);
  const line = `[campaign ${campaignId}] ${text}`;
  if (level === 'error') console.error(line);
  else console.log(line);
  campaignLog.append({ campaign_id: campaignId, level, event, message: text, ...extra });
}

/** Retry budget: SMTP_SEND_RETRIES extra attempts (default 2, max 4 extra). */
function retryLimits() {
  const extra = intEnv('SMTP_SEND_RETRIES', 2);
  return {
    maxAttempts: Math.max(1, Math.min(extra, 4) + 1),
    baseDelayMs: Math.max(0, intEnv('SMTP_RETRY_DELAY_MS', 2000)),
  };
}

function pageSummary(total, sent, failed, startedAt, extra = {}) {
  return {
    total,
    sent,
    failed,
    pending: Math.max(0, total - sent - failed),
    started_at: startedAt,
    ...extra,
  };
}

/**
 * Attempt one recipient, retrying transient failures with exponential backoff.
 * The recipient is only recorded once, so retries cannot create duplicates.
 */
async function deliverTo(campaign, recipient, from, limits) {
  let last = null;

  for (let attempt = 1; attempt <= limits.maxAttempts; attempt += 1) {
    try {
      const info = await mailer.sendCampaignEmail({ campaign, recipient, from });
      if (attempt > 1) {
        logEvent(
          'info',
          campaign.id,
          'delivery_retried',
          `delivered to ${recipient.email} on attempt ${attempt}/${limits.maxAttempts}`,
          { email: recipient.email, attempt, status: 'sent' }
        );
      }
      return {
        status: 'sent',
        message_id: info.messageId || '',
        error: '',
        sent_at: new Date().toISOString(),
        attempts: attempt,
      };
    } catch (err) {
      const described = mailer.describeSmtpError(err);
      const retryable = mailer.isRetryableError(err) && attempt < limits.maxAttempts;
      last = described;
      const command = err?.command ? ` command=${err.command}` : '';
      const smtpCode = err?.code ? ` smtp_code=${err.code}` : '';
      logEvent(
        'error',
        campaign.id,
        'delivery_attempt_failed',
        `delivery attempt ${attempt}/${limits.maxAttempts} failed for ${recipient.email}: [${
          described.code
        }]${smtpCode}${command} ${String(described.message).slice(
          0,
          LOG_MESSAGE_LIMIT
        )}${retryable ? ' — retrying' : ''}`,
        {
          email: recipient.email,
          attempt,
          max_attempts: limits.maxAttempts,
          code: described.code,
          smtp_code: err?.code || null,
          retrying: retryable,
          status: 'failed',
        }
      );
      if (!retryable) break;
      await sleep(limits.baseDelayMs * 2 ** (attempt - 1));
    }
  }

  return {
    status: 'failed',
    message_id: '',
    error: String(last?.message || 'Unknown SMTP error').slice(0, 500),
    sent_at: new Date().toISOString(),
    attempts: limits.maxAttempts,
  };
}

async function recordDelivery(campaign, recipient, outcome) {
  const entity = db.getEntity('campaign_deliveries');
  const payload = {
    id: deliveryId(campaign.id, recipient),
    campaign_id: campaign.id,
    contact_id: recipient.id || '',
    name: recipient.name || '',
    email: recipient.email,
    status: outcome.status,
    message_id: outcome.message_id || '',
    error: outcome.error || '',
    sent_at: outcome.sent_at,
  };

  try {
    await entity.create({ ...payload });
  } catch (err) {
    if (err.statusCode === 409) {
      await entity.update(payload.id, {
        status: payload.status,
        message_id: payload.message_id,
        error: payload.error,
        sent_at: payload.sent_at,
      });
      return;
    }
    throw err;
  }
}

async function processCampaign(campaign, recipients, options = {}) {
  const campaigns = db.getEntity('campaigns');
  const total = recipients.length;
  const startedAt = campaign.send_started_at || new Date().toISOString();
  const limits = retryLimits();
  // The send route resolves and validates the sender before queueing; resolve
  // again here for callers that launch a job directly. A failure surfaces
  // through launch()'s handler together with the campaign id.
  const from = options.from || mailer.resolveFrom(campaign).from;

  logEvent(
    'info',
    campaign.id,
    'send_started',
    `send started: ${total} recipient(s), from ${mailer.formatFrom(from)}${
      campaign.sender_warning ? ` (${campaign.sender_warning})` : ''
    }`,
    { total, from: mailer.formatFrom(from) }
  );

  let sent = 0;
  let failed = 0;
  let unrecorded = 0;
  let processed = 0;

  const persistProgress = async () => {
    await campaigns.update(campaign.id, {
      delivery_summary: pageSummary(total, sent, failed, startedAt),
      recipient_count: total,
    });
  };

  const workers = Array.from(
    { length: Math.min(mailer.concurrency(), total) },
    async () => {
      for (;;) {
        const recipient = recipients.shift();
        if (!recipient) return;

        try {
          const outcome = await deliverTo(campaign, recipient, from, limits);

          if (outcome.status === 'sent') sent += 1;
          else failed += 1;

          try {
            await recordDelivery(campaign, recipient, outcome);
          } catch (err) {
            // A send that could not be recorded must not be counted as success.
            unrecorded += 1;
            logEvent(
              'error',
              campaign.id,
              'record_failed',
              `could not record delivery for ${recipient.email}: ${err.message}`,
              { email: recipient.email, code: 'record_failed' }
            );
          }
        } catch (err) {
          // Defensive: an unexpected error for one recipient must never abort
          // the rest of the campaign.
          failed += 1;
          logEvent(
            'error',
            campaign.id,
            'exception',
            `unexpected error while sending to ${recipient.email}: ${
              err?.message || err
            }`,
            { email: recipient.email, code: 'exception' }
          );
          console.error(err?.stack || err);
        }

        processed += 1;
        if (processed % 10 === 0) {
          await persistProgress().catch((err) =>
            logEvent(
              'error',
              campaign.id,
              'progress_failed',
              `could not update progress: ${err.message}`,
              { code: 'progress_failed' }
            )
          );
        }
      }
    }
  );

  await Promise.all(workers);

  // Aggregate the whole campaign so a retry reports every recipient, not just
  // the addresses attempted in this run.
  const all = await db.getEntity('campaign_deliveries').list();
  const mine = all.filter((item) => item.campaign_id === campaign.id);
  const totalSent = mine.filter((item) => item.status === 'sent').length;
  const totalFailed = mine.filter((item) => item.status === 'failed').length;
  const totalRecipients = Math.max(mine.length, totalSent + totalFailed, sent + failed);
  const firstFailure = mine.find((item) => item.status === 'failed' && item.error);
  const status =
    unrecorded > 0
      ? totalSent > 0
        ? 'partial'
        : 'failed'
      : totalFailed === 0
        ? 'sent'
        : totalSent === 0
          ? 'failed'
          : 'partial';
  const finishedAt = new Date().toISOString();
  const trackingError =
    unrecorded > 0
      ? `${unrecorded} delivery result(s) could not be stored; check the application logs.`
      : '';

  await campaigns.update(campaign.id, {
    status,
    sent_at: finishedAt,
    recipient_count: totalRecipients,
    delivery_summary: {
      total: totalRecipients,
      sent: totalSent,
      failed: totalFailed,
      pending: 0,
      started_at: startedAt,
      finished_at: finishedAt,
      ...(firstFailure ? { error: firstFailure.error } : {}),
      ...(trackingError ? { tracking_error: trackingError } : {}),
    },
  });

  await campaignLog.pruneCampaign(campaign.id).catch((err) =>
    logEvent(
      'warn',
      campaign.id,
      'log_prune_failed',
      `could not prune the stored delivery log: ${err.message}`,
      { code: 'log_prune_failed' }
    )
  );

  logEvent(
    'info',
    campaign.id,
    'send_finished',
    `send finished: ${totalSent} sent, ${totalFailed} failed` +
      `${unrecorded ? `, ${unrecorded} unrecorded` : ''} → status=${status}`,
    { status, sent: totalSent, failed: totalFailed, unrecorded }
  );
}

/**
 * Start a campaign send in the background.
 * Throws ConflictError when a send for this campaign is already running.
 * `options.from` optionally passes the already-resolved sender.
 */
function launch(campaign, recipients, options = {}) {
  if (running.has(campaign.id)) {
    throw new ConflictError('A send for this campaign is already in progress');
  }
  running.add(campaign.id);

  setImmediate(() => {
    processCampaign(campaign, recipients, options)
      .catch(async (err) => {
        const described =
          err?.code && err?.message
            ? { code: err.code, message: err.message }
            : mailer.describeSmtpError(err);
        logEvent(
          'error',
          campaign.id,
          'send_aborted',
          `send aborted after an application error: [${described.code}] ${described.message}`,
          { code: described.code }
        );
        console.error(err?.stack || '');
        try {
          const sentSoFar = Number(campaign.delivery_summary?.sent) || 0;
          await db.getEntity('campaigns').update(campaign.id, {
            status: sentSoFar > 0 ? 'partial' : 'failed',
            delivery_summary: {
              ...(campaign.delivery_summary || {}),
              error: String(described.message || err).slice(0, 500),
              finished_at: new Date().toISOString(),
            },
          });
        } catch (updateErr) {
          logEvent(
            'error',
            campaign.id,
            'abort_record_failed',
            `could not record the aborted send: ${updateErr.message}`,
            { code: 'abort_record_failed' }
          );
        }
      })
      .finally(() => running.delete(campaign.id));
  });
}

/**
 * Reconcile campaigns left in "sending" by a restart. Sent addresses are kept;
 * the campaign becomes retryable (partial/failed) instead of hanging forever.
 */
async function recoverInterruptedCampaigns() {
  const campaigns = db.getEntity('campaigns');
  const allCampaigns = await campaigns.list();
  const interrupted = allCampaigns.filter((campaign) => campaign.status === 'sending');
  if (interrupted.length === 0) return 0;

  const allDeliveries = await db.getEntity('campaign_deliveries').list();
  let recovered = 0;

  for (const campaign of interrupted) {
    const mine = allDeliveries.filter((item) => item.campaign_id === campaign.id);
    const sent = mine.filter((item) => item.status === 'sent').length;
    const failed = mine.filter((item) => item.status === 'failed').length;
    const total = Math.max(
      mine.length,
      Number(campaign.delivery_summary?.total) || 0,
      Number(campaign.recipient_count) || 0
    );
    const complete = total > 0 && mine.length >= total && failed === 0;
    const status = complete ? 'sent' : sent > 0 ? 'partial' : 'failed';
    const finishedAt = new Date().toISOString();

    await campaigns.update(campaign.id, {
      status,
      recipient_count: total,
      delivery_summary: {
        ...(campaign.delivery_summary || {}),
        total,
        sent,
        failed,
        pending: 0,
        finished_at: finishedAt,
        ...(complete
          ? {}
          : {
              error:
                'Send was interrupted by an application restart; retry to deliver the remaining recipients.',
            }),
      },
    });
    logEvent(
      'info',
      campaign.id,
      'send_reconciled',
      `reconciled interrupted send: ${sent} sent, ${failed} failed → status=${status}`,
      { status, sent, failed }
    );
    recovered += 1;
  }

  return recovered;
}

module.exports = { launch, isRunning, deliveryId, recoverInterruptedCampaigns };
