'use strict';
// (1.53) Beam's own problems: what each device's Beam app, and this server, ran into, counted by kind for 14 days.
// The user, 2026-12-08: "Why do I have to always be the one to tell you about bugs or what we should implement into
// this?" (a 10-minute look through every PC's log had found an "update failed" pop-up for a one-off and deploys ending
// remote control sessions, weeks after they started). Each app counts its own errors by kind (where it was, and the
// exception's type; the server restarting and other network trouble left out, as they come with every deploy) and
// sends what it counted here once a minute when there is something new; the server keeps them per device and kind,
// a day at a time. One alert for a kind that device hasn't had in 14 days, one when a known kind suddenly happens far
// more often than it used to; Device info and Settings → Alerts list them, `beam problems` prints them all.
// Pure functions: test/server.test.js checks them. data/problems.json:
//   { devices: { <id>: Entry }, server: Entry }
//   Entry: { kinds: { <kind>: { first, last, days: { 'YYYY-MM-DD': count }, sample?, burst? } }, alerts?: { day, n } }

const KEEP_DAYS = 14;
const MAX_KINDS = 60; // per device: the ones seen last stay
const MAX_REPORT = 50; // kinds in one report
const KIND_MAX = 120;
const SAMPLE_MAX = 300;
const COUNT_MAX = 1_000_000;
const BURST_MIN = 30; // a day's count that can be a burst…
const BURST_TIMES = 5; // …at this many times its usual day
const ALERTS_A_DAY = 3; // per device: then one "and more", then quiet until tomorrow

const pad = n => String(n).padStart(2, '0');
// The server's own calendar day (what the user's clock says where the server runs).
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// The oldest day kept on `ms`'s day.
function firstKeptDay(ms) {
  const d = new Date(ms);
  d.setDate(d.getDate() - (KEEP_DAYS - 1));
  return dayOf(d.getTime());
}

// One line, no control characters, numbers and long hex ids as N and H (a kind is the same kind whatever id or count
// it carried), at most KIND_MAX characters.
function normalizeKind(s) {
  return oneLine(s, KIND_MAX * 2).replace(/\b[0-9a-f]{8,}\b/gi, 'H').replace(/\d+/g, 'N').slice(0, KIND_MAX).trim();
}

function oneLine(s, max) {
  return String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// A device's report: { problems: [{ kind, count, sample?, at? }] }. Returns the list, or throws Error(message).
function parseReport(body, nowMs) {
  const shape = `Expected {"problems": [up to ${MAX_REPORT} {"kind": "1 to ${KIND_MAX} characters", "count": 1-${COUNT_MAX}, "sample"?: "up to ${SAMPLE_MAX} characters", "at"?: <ms>}]}`;
  const list = body && Array.isArray(body.problems) ? body.problems : null;
  if (!list || list.length > MAX_REPORT) throw new Error(shape);
  const out = [];
  for (const p of list) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || typeof p.kind !== 'string' || !Number.isInteger(p.count) || p.count < 1 || p.count > COUNT_MAX
      || (p.sample !== undefined && p.sample !== null && typeof p.sample !== 'string') || (p.at !== undefined && !Number.isFinite(p.at))) throw new Error(shape);
    const kind = normalizeKind(p.kind);
    if (!kind) throw new Error(shape);
    // a time from the future (a PC's clock ahead) or from before the days kept counts as now
    const at = Number.isFinite(p.at) && p.at <= nowMs && p.at > nowMs - KEEP_DAYS * 86400e3 ? p.at : nowMs;
    out.push({ kind, count: p.count, sample: oneLine(p.sample, SAMPLE_MAX), at });
  }
  return out;
}

// Days before the oldest kept go; kinds left with no days go; then the MAX_KINDS seen last stay.
function prune(entry, nowMs) {
  const first = firstKeptDay(nowMs);
  for (const [kind, k] of Object.entries(entry.kinds)) {
    for (const day of Object.keys(k.days)) if (day < first) delete k.days[day];
    if (!Object.keys(k.days).length) delete entry.kinds[kind];
  }
  const kinds = Object.entries(entry.kinds);
  if (kinds.length > MAX_KINDS) {
    kinds.sort((a, b) => b[1].last - a[1].last);
    for (const [kind] of kinds.slice(MAX_KINDS)) delete entry.kinds[kind];
  }
  return entry;
}

const emptyEntry = () => ({ kinds: {} });

// Adds a report to an entry (made when null). Returns { entry, added: [kinds new to it], bursts: [kinds] }: a kind is
// new when the entry has had none of it in the days kept; a burst is a day reaching BURST_MIN and BURST_TIMES times
// that kind's usual day (its other days kept), said once a day.
function addReport(entry, list, nowMs) {
  entry = prune(entry || emptyEntry(), nowMs);
  const added = [];
  const bursts = [];
  for (const p of list) {
    const day = dayOf(p.at);
    let k = entry.kinds[p.kind];
    if (!k) {
      k = entry.kinds[p.kind] = { first: p.at, last: p.at, days: {} };
      if (!added.includes(p.kind)) added.push(p.kind);
    }
    k.days[day] = Math.min(COUNT_MAX, (k.days[day] || 0) + p.count);
    if (p.at >= k.last) {
      k.last = p.at;
      if (p.sample) k.sample = p.sample;
    } else if (!k.sample && p.sample) k.sample = p.sample;
    if (p.at < k.first) k.first = p.at;
    const today = dayOf(nowMs);
    if (day === today && !added.includes(p.kind) && k.burst !== today) {
      const others = Object.entries(k.days).filter(([d]) => d !== today).map(([, n]) => n);
      const usual = others.length ? others.reduce((a, b) => a + b, 0) / others.length : 0;
      if (others.length && k.days[today] >= BURST_MIN && k.days[today] >= BURST_TIMES * usual) {
        k.burst = today;
        bursts.push(p.kind);
      }
    }
  }
  prune(entry, nowMs);
  return { entry, added, bursts };
}

// How many of today's alerts a device may still raise (ALERTS_A_DAY, then one "and more"): 'yes', 'last' or 'no';
// counts the one asked for.
function takeAlert(entry, nowMs) {
  const today = dayOf(nowMs);
  if (!entry.alerts || entry.alerts.day !== today) entry.alerts = { day: today, n: 0 };
  entry.alerts.n++;
  return entry.alerts.n <= ALERTS_A_DAY ? 'yes' : entry.alerts.n === ALERTS_A_DAY + 1 ? 'last' : 'no';
}

// What an entry says, most recent first: [{ kind, total, today, days: [[day, n]] (oldest first), first, last, sample }].
function summarize(entry, nowMs) {
  if (!entry) return [];
  const today = dayOf(nowMs);
  const first = firstKeptDay(nowMs);
  return Object.entries(entry.kinds)
    .map(([kind, k]) => {
      const days = Object.entries(k.days).filter(([d]) => d >= first).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      return { kind, total: days.reduce((a, [, n]) => a + n, 0), today: k.days[today] || 0, days, first: k.first, last: k.last, ...(k.sample && { sample: k.sample }) };
    })
    .filter(x => x.total > 0)
    .sort((a, b) => b.last - a.last);
}

// data/problems.json as read: anything malformed left out.
function validate(obj, isDeviceId) {
  const entryOf = e => {
    if (!e || typeof e !== 'object' || Array.isArray(e) || !e.kinds || typeof e.kinds !== 'object') return null;
    const out = emptyEntry();
    for (const [kind, k] of Object.entries(e.kinds)) {
      if (!kind || kind.length > KIND_MAX || !k || typeof k !== 'object' || !Number.isFinite(k.first) || !Number.isFinite(k.last) || !k.days || typeof k.days !== 'object') continue;
      const days = Object.fromEntries(Object.entries(k.days).filter(([d, n]) => /^\d{4}-\d{2}-\d{2}$/.test(d) && Number.isInteger(n) && n > 0));
      if (!Object.keys(days).length) continue;
      out.kinds[kind] = { first: k.first, last: k.last, days, ...(typeof k.sample === 'string' && { sample: k.sample.slice(0, SAMPLE_MAX) }), ...(typeof k.burst === 'string' && { burst: k.burst }) };
    }
    if (e.alerts && typeof e.alerts.day === 'string' && Number.isInteger(e.alerts.n)) out.alerts = { day: e.alerts.day, n: e.alerts.n };
    return out;
  };
  const devices = {};
  if (obj && obj.devices && typeof obj.devices === 'object') {
    for (const [id, e] of Object.entries(obj.devices)) {
      if (!isDeviceId(id)) continue;
      const entry = entryOf(e);
      if (entry) devices[id] = entry;
    }
  }
  return { devices, server: entryOf(obj && obj.server) || emptyEntry() };
}

// A kind and its sample in an alert's words: `Remote view: COMException ("Class not registered")`.
function describe(kind, sample) {
  return sample && !kind.includes(sample) ? `${kind} (“${sample.slice(0, 160)}”)` : kind;
}

module.exports = { KEEP_DAYS, MAX_KINDS, MAX_REPORT, BURST_MIN, BURST_TIMES, ALERTS_A_DAY, dayOf, normalizeKind, parseReport, addReport, prune, takeAlert, summarize, validate, describe, emptyEntry };
