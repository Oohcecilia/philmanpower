/**
 * Campaign delivery log.
 *
 * Every campaign-scoped event (queued/started/finished, retries, per-attempt
 * failures, aborted jobs, reconciliation) is written to a bounded in-memory
 * buffer for the running process and stored as a `campaign_events` document, so
 * the admin Delivery log survives a restart. Buffer and storage are merged by
 * event id: an event appended moments ago is never shown twice, and the
 * persisted documents are the durable history.
 *
 * Storing is best effort: a failed write is logged and never interrupts a send.
 * The live send still reports accurate counts, because those come from
 * `campaign_deliveries`, not from this log.
 *
 * Retention is bounded per campaign (`MAX_PERSISTED_PER_CAMPAIGN`); the oldest
 * events are pruned after a send finishes and when the log is read.
 */
const db = require('../db');

const MAX_BUFFER = 1000;
const MAX_PERSISTED_PER_CAMPAIGN = 2000;

// Free-form counters that are safe (and useful) to persist alongside a message.
const NUMBER_FIELDS = ['attempt', 'max_attempts', 'retrying', 'total', 'sent', 'failed', 'unrecorded'];
const STRING_FIELDS = ['email', 'status', 'code', 'from', 'message_id'];

let nextSeq = 1;
let persistFailures = 0;
const buffer = [];

function randomSuffix() {
  return Math.random().toString(36).slice(2, 8);
}

/** Keep only primitive, bounded fields from an event so documents stay small. */
function storedFields(entry) {
  const out = {};
  for (const field of STRING_FIELDS) {
    if (typeof entry[field] === 'string' && entry[field]) {
      out[field] = entry[field].slice(0, 500);
    }
  }
  for (const field of NUMBER_FIELDS) {
    const value = entry[field];
    if (typeof value === 'number' || typeof value === 'boolean') out[field] = value;
  }
  return out;
}

function reportPersistFailure(campaignId, err) {
  persistFailures += 1;
  // CouchDB being down would otherwise log a line per event.
  if (persistFailures === 1 || persistFailures % 20 === 0) {
    console.error(
      `[campaign ${campaignId}] could not store campaign log event (${persistFailures} failure(s)): ${err.message}`
    );
  }
}

async function persist(item) {
  if (!item.campaign_id) return;
  try {
    await db.getEntity('campaign_events').create({ ...item });
  } catch (err) {
    if (err.statusCode === 409) return; // already stored
    reportPersistFailure(item.campaign_id, err);
  }
}

/**
 * Append one campaign event: buffer it for this process and store it.
 * Returns the entry exactly as the API serves it.
 */
function append(entry = {}) {
  const item = {
    id: `evt-${Date.now()}-${nextSeq}-${randomSuffix()}`,
    at: new Date().toISOString(),
    level: entry.level || 'info',
    event: entry.event || 'log',
    campaign_id: entry.campaign_id || '',
    message: String(entry.message || '').slice(0, 600),
    ...storedFields(entry),
  };
  nextSeq += 1;

  buffer.push(item);
  if (buffer.length > MAX_BUFFER) buffer.splice(0, buffer.length - MAX_BUFFER);

  // Fire and forget: a send must never wait on (or fail because of) logging.
  persist(item).catch(() => {});
  return item;
}

/** Entries appended by this process for one campaign. */
function list(campaignId) {
  if (!campaignId) return [];
  return buffer.filter((item) => item.campaign_id === campaignId);
}

function liveCount(campaignId) {
  return list(campaignId).length;
}

function compareEntries(a, b) {
  const byTime = String(a.at || '').localeCompare(String(b.at || ''));
  return byTime !== 0 ? byTime : String(a.id).localeCompare(String(b.id), undefined, { numeric: true });
}

/** Shape a stored document for the API (drop CouchDB metadata). */
function toEntry(doc) {
  const { _rev, entity, created_date, ...rest } = doc;
  return rest;
}

async function readStored(campaignId) {
  const docs = await db.getEntity('campaign_events').list();
  return docs
    .filter((doc) => doc.campaign_id === campaignId)
    .map(toEntry)
    .sort(compareEntries);
}

/** Delete the oldest events beyond the per-campaign retention limit. */
async function prune(campaignId, stored) {
  if (!Array.isArray(stored) || stored.length <= MAX_PERSISTED_PER_CAMPAIGN) return 0;
  const entity = db.getEntity('campaign_events');
  const excess = stored.slice(0, stored.length - MAX_PERSISTED_PER_CAMPAIGN);
  let removed = 0;
  for (const item of excess) {
    try {
      await entity.delete(item.id);
      removed += 1;
    } catch (err) {
      console.error(
        `[campaign ${campaignId}] could not prune old log event ${item.id}: ${err.message}`
      );
    }
  }
  return removed;
}

/**
 * The campaign's full log: stored events merged with events from this process.
 * Reading also enforces the retention limit.
 */
async function load(campaignId) {
  if (!campaignId) return { entries: [], persisted: 0 };
  const stored = await readStored(campaignId);
  const byId = new Map();
  for (const item of stored) byId.set(item.id, item);
  // Live entries win, so the newest version of an event is served.
  for (const item of list(campaignId)) byId.set(item.id, item);
  const entries = [...byId.values()].sort(compareEntries);

  prune(campaignId, stored).catch(() => {});
  return { entries, persisted: stored.length };
}

/** Enforce the retention limit for one campaign (used after a send finishes). */
async function pruneCampaign(campaignId) {
  if (!campaignId) return 0;
  return prune(campaignId, await readStored(campaignId));
}

/** Remove every stored event for a campaign (used when it is deleted). */
async function removeCampaign(campaignId) {
  if (!campaignId) return 0;
  const entity = db.getEntity('campaign_events');
  let removed = 0;
  for (const item of list(campaignId)) {
    const index = buffer.indexOf(item);
    if (index !== -1) buffer.splice(index, 1);
  }
  for (const doc of await readStored(campaignId)) {
    await entity.delete(doc.id);
    removed += 1;
  }
  return removed;
}

module.exports = {
  append,
  list,
  liveCount,
  load,
  pruneCampaign,
  removeCampaign,
  MAX_PERSISTED_PER_CAMPAIGN,
};
