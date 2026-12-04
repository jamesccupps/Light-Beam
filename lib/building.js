'use strict';
// (1.51) The building's own status in Beam (the user's list for work PCs: "the hub's own status as a Building row"). A
// building's monitoring hub gives a read-only status feed: GET <its address> with `Authorization: Bearer <its key>`
// (made on the hub, shown once there). Beam keeps only what it knows: the front page's state, each tile and the alerts
// waiting, as text cut to size; a link only to the hub's own machine (http or https). Nothing else in the answer is kept.
const sites = require('./sites');

const LIMIT = 512 * 1024; // its answer was 1.7 KB on 2026-12-04
const KEY = /^[\x21-\x7e]{8,200}$/; // a key as the hub shows it: printable, no spaces

const one = (v, max) => sites.oneLine(v, max) || null;
const OK = /^(ok|green|good|up|clear|all[ _-]?clear|fine)$/i;
const WARN = /^(amber|yellow|orange|warn|warning|check|degraded|attention|stale)$/i;
const BAD = /^(red|bad|critical|error|alarm|down|fail|failed|failing|offline)$/i;
const state = v => {
  const s = typeof v === 'string' ? v.trim() : '';
  return OK.test(s) ? 'ok' : WARN.test(s) ? 'warn' : BAD.test(s) ? 'bad' : 'unknown';
};
const count = v => (Number.isSafeInteger(v) && v >= 0 ? v : null);
const when = v => {
  const t = typeof v === 'number' ? (v < 1e12 ? v * 1000 : v) : typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN;
  return Number.isFinite(t) && t > 0 ? Math.round(t) : null;
};

// A link on the hub's own machine, or null.
function linkOn(v, host) {
  if (typeof v !== 'string' || !v || v.length > 500) return null;
  try {
    const u = new URL(v);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname === host && !u.username && !u.password ? u.href : null;
  } catch { return null; }
}

// The hub's status → { hub, site, link, at, overall, tiles, attention, counts }, or null when it isn't one.
function summarize(d, feed) {
  if (!d || typeof d !== 'object' || Array.isArray(d) || (!Array.isArray(d.tiles) && !(d.overall && typeof d.overall === 'object'))) return null;
  const host = new URL(feed).hostname;
  const o = d.overall && typeof d.overall === 'object' ? d.overall : {};
  const c = d.counts && typeof d.counts === 'object' ? d.counts : {};
  const tiles = (Array.isArray(d.tiles) ? d.tiles : []).slice(0, 24).map(t => {
    const label = t && typeof t === 'object' ? one(t.label, 40) : null;
    return label && {
      key: typeof t.key === 'string' && /^[A-Za-z0-9][\w-]{0,31}$/.test(t.key) ? t.key : null,
      label, word: one(t.word, 20), detail: one(t.detail, 200), state: state(t.state), link: linkOn(t.link, host),
    };
  }).filter(Boolean);
  const attention = (Array.isArray(d.attention) ? d.attention : []).slice(0, 50).map(a => {
    if (typeof a === 'string') return one(a, 160) && { title: one(a, 160), detail: null, where: null, state: 'warn', link: null, at: null };
    if (!a || typeof a !== 'object') return null;
    const title = one(a.title ?? a.label ?? a.name ?? a.summary ?? a.text, 160);
    if (!title) return null;
    const detail = one(a.detail ?? a.message ?? a.body ?? (a.title ? a.summary : null), 300);
    const s = state(a.state ?? a.level ?? a.severity);
    return {
      title, detail: detail !== title ? detail : null, where: one(a.where ?? a.system ?? a.source ?? a.site, 60),
      state: s === 'unknown' || s === 'ok' ? 'warn' : s, link: linkOn(a.link ?? a.url, host), at: when(a.at ?? a.since ?? a.raised_at ?? a.created_at ?? a.time),
    };
  }).filter(Boolean);
  return {
    hub: one(d.hub, 60), site: one(d.site_label ?? d.site, 60), link: linkOn(d.link, host), at: when(d.generated_at ?? d.at),
    overall: { state: state(o.state), title: one(o.title, 80), summary: one(o.summary, 160) },
    tiles, attention,
    counts: { attention: count(c.attention), snoozed: count(c.acknowledged_or_snoozed ?? c.snoozed), digest: count(c.digest), notes: count(c.notes) },
  };
}

// Reads the feed through `request` (the server's outbound). Resolves the summary; rejects with a reason in words and
// `kind`: key (the hub refused it), down (no answer), answer (an answer that isn't a status).
async function read(request, feed, key, { timeout = 10_000 } = {}) {
  const fail = (text, kind) => Object.assign(new Error(text), { kind });
  let res;
  try {
    res = await sites.withDeadline(request(feed, { headers: { Accept: 'application/json', Authorization: `Bearer ${key}`, 'User-Agent': 'Beam (building)' }, timeout }), timeout);
  } catch (err) {
    throw fail(sites.problemOf(err), 'down');
  }
  if (res.status === 401 || res.status === 403) { res.stream.resume(); throw fail('the hub refused the key', 'key'); }
  if (res.status !== 200) { res.stream.resume(); throw fail(`it answered with ${res.status}`, 'answer'); }
  const { body, more } = await sites.withDeadline(sites.readSome(res.stream, LIMIT), timeout, () => res.stream.destroy());
  if (more) throw fail('its answer is too big', 'answer');
  let data;
  try { data = JSON.parse(body.toString('utf8')); } catch { throw fail('that isn’t a hub’s status', 'answer'); }
  const summary = summarize(data, feed);
  if (!summary) throw fail('that isn’t a hub’s status', 'answer');
  return summary;
}

module.exports = { summarize, read, KEY, LIMIT };
