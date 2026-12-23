'use strict';
// (1.59) The audit record: what was done through Beam, by whom, from where, and to which device. The user, 2026-12-17,
// after asking whether Beam keeps the commands it runs and what they print: "there should be some sort of log or way to
// audit what is being done". Their picks: a command's text and its output are kept; everything done from afar is
// recorded; the building hub's feed gets who/what/when only (never a command's text, its output, a path or a file).
//
// On disk (data/audit; in backups and exports): one line of JSON per entry in <YYYY-MM>.jsonl (the month in UTC), in
// order, never changed once written:
//   { seq, at (ms), kind, act, by?: { id?, name, platform? }, from?: { ip?, node?, user? }, pc?: { id, name, platform? },
//     what (words: never a command's text or a path), d?: { the details }, ref? (the entry this one follows up), p, h }
// p is the previous entry's h ('' for the first one ever), h the SHA-256 of the line before its h. A line changed, taken
// out or put in later breaks the chain, and verify() says where. (Lines cut off the end leave a chain that checks: the
// hub's own copy of what it saw and the backups show that.)
// A command's output: output/<seq>.txt (the command's own entry), written as it comes, at most OUTPUT_MAX bytes; its
// size and SHA-256 go into the command's `ended` entry, so the chain covers the output too.
// Kept KEEP_MONTHS whole months; outputs while they add up to at most OUTPUTS_MAX (the oldest go first: their entries
// stay, with the size and SHA-256 the output had).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const KEEP_MONTHS = 12;
const OUTPUT_MAX = 1024 * 1024;
const OUTPUTS_MAX = 500 * 1024 * 1024;
const LIST_MAX = 500;
const WHAT_MAX = 300;
const STRING_MAX = 8100; // a command's text (8000) and a little
const ARRAY_MAX = 300;
const MONTH_FILE = /^(\d{4}-\d{2})\.jsonl$/;
const OUTPUT_FILE = /^(\d{1,15})\.txt$/;
const H_TAIL = /,"h":"([0-9a-f]{64})"\}$/;

const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const monthOf = ms => new Date(ms).toISOString().slice(0, 7);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The month `n` months before `ms`'s (UTC).
function monthsBefore(ms, n) {
  const d = new Date(ms);
  return monthOf(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1));
}

// Text without control characters but line breaks and tabs, at most `max` characters.
function text(v, max) {
  return String(v ?? '').toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
}

// Details as they are kept: plain values, strings and lists cut, four levels at most.
function clean(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return text(v, STRING_MAX);
  if (depth >= 4 || typeof v !== 'object') return undefined;
  if (Array.isArray(v)) return v.slice(0, ARRAY_MAX).map(x => clean(x, depth + 1)).filter(x => x !== undefined);
  const out = {};
  for (const [k, x] of Object.entries(v)) {
    const c = clean(x, depth + 1);
    if (c !== undefined) out[k.slice(0, 40)] = c;
  }
  return out;
}

// The first n bytes of a UTF-8 buffer, never half a character.
function cutUtf8(buf, n) {
  if (n <= 0) return Buffer.alloc(0);
  if (buf.length <= n) return buf;
  let end = n;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

// One line of a month's file: { body, h } (body: the line without its h), or null for a line that isn't an entry.
function splitLine(line) {
  const m = H_TAIL.exec(line);
  return m ? { body: `${line.slice(0, m.index)}}`, h: m[1] } : null;
}

function createAudit({ dir, log, now = Date.now, keepMonths = KEEP_MONTHS, outputMax = OUTPUT_MAX, outputsMax = OUTPUTS_MAX }) {
  const outDir = path.join(dir, 'output');
  let seq = 0;
  let last = '';
  let current = { month: null, entries: [] }; // the newest month's entries, in memory
  const cache = new Map(); // an older month -> { stamp, entries } (two at most)
  let pending = []; // lines not written yet: { month, line }
  let writer = null; // the write loop while it runs
  let failures = 0;

  const fileOf = month => path.join(dir, `${month}.jsonl`);
  const monthFiles = () => {
    let names = [];
    try { names = fs.readdirSync(dir); } catch {}
    return names.map(n => MONTH_FILE.exec(n)?.[1]).filter(Boolean).sort();
  };

  // A month's entries from its file (the lines that are entries).
  function parseMonth(content) {
    const entries = [];
    for (const line of content.split('\n')) {
      const s = line && splitLine(line);
      if (!s) continue;
      try { entries.push({ ...JSON.parse(s.body), h: s.h }); } catch {}
    }
    return entries;
  }

  // At start: the newest entry on disk gives the next seq and the chain's end. A last line a crash cut short (no line
  // break, not an entry) is taken off, so the next entry starts on a line of its own.
  function init() {
    fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const months = monthFiles();
    for (let i = months.length - 1; i >= 0; i--) {
      const file = fileOf(months[i]);
      let content = fs.readFileSync(file, 'utf8');
      if (content && !content.endsWith('\n')) {
        const keep = content.lastIndexOf('\n') + 1;
        const tail = content.slice(keep);
        if (splitLine(tail)) { fs.appendFileSync(file, '\n'); content += '\n'; }
        else {
          fs.truncateSync(file, Buffer.byteLength(content.slice(0, keep)));
          content = content.slice(0, keep);
          log.warn(`Audit: ${months[i]}.jsonl ended in an unfinished entry (Beam stopped while writing it): taken off`);
        }
      }
      const entries = parseMonth(content);
      if (!entries.length) continue;
      const newest = entries[entries.length - 1];
      seq = newest.seq;
      last = newest.h;
      if (months[i] === monthOf(now())) current = { month: months[i], entries };
      break;
    }
    return { seq, months: months.length };
  }

  // Adds an entry: { kind, act, by?, from?, pc?, what, d?, ref? }. Written in order, soon after (flush() waits).
  function add(e) {
    const at = now();
    const rec = { seq: seq + 1, at, kind: text(e.kind, 20), act: text(e.act, 20) };
    if (e.by) rec.by = clean(e.by);
    if (e.from && Object.keys(e.from).length) rec.from = clean(e.from);
    if (e.pc) rec.pc = clean(e.pc);
    rec.what = text(e.what, WHAT_MAX);
    const d = e.d ? clean(e.d) : null;
    if (d && Object.keys(d).length) rec.d = d;
    if (Number.isSafeInteger(e.ref)) rec.ref = e.ref;
    rec.p = last;
    const body = JSON.stringify(rec);
    const h = sha256(body);
    seq = rec.seq;
    last = h;
    rec.h = h;
    const month = monthOf(at);
    if (current.month !== month) current = { month, entries: [] };
    current.entries.push(rec);
    pending.push({ month, line: `${body.slice(0, -1)},"h":"${h}"}\n` });
    if (!writer) writer = drain();
    return rec;
  }

  async function drain() {
    while (pending.length) {
      const batch = pending;
      pending = [];
      const byMonth = new Map();
      for (const { month, line } of batch) byMonth.set(month, (byMonth.get(month) || '') + line);
      const done = [];
      try {
        for (const [month, lines] of byMonth) {
          const fh = await fsp.open(fileOf(month), 'a', 0o600);
          try {
            const { size } = await fh.stat();
            try {
              await fh.write(lines);
              await fh.datasync();
            } catch (err) {
              await fh.truncate(size).catch(() => {}); // (never half a batch: it's written again whole)
              throw err;
            }
          } finally {
            await fh.close();
          }
          done.push(month);
        }
        if (failures) log.info(`Audit: the record is written again after ${failures} failed attempt${failures === 1 ? '' : 's'}`);
        failures = 0;
      } catch (err) {
        pending = batch.filter(x => !done.includes(x.month)).concat(pending);
        failures++;
        if (failures === 1 || failures % 20 === 0) log.error(`Audit: couldn't write the record (attempt ${failures}, will retry): ${err.message}`);
        await sleep(Math.min(30_000, 250 * 2 ** Math.min(failures, 7)));
      }
    }
    writer = null;
  }

  async function flush() {
    while (writer) await writer;
  }

  // A command's output, written as it comes: write(text) and end() → { bytes, sha256, cut?, failed? }.
  function output(of) {
    const file = path.join(outDir, `${of}.txt`);
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let cut = false;
    let failed = null;
    let chain = Promise.resolve();
    return {
      write(t) {
        if (cut || !t) return;
        let buf = Buffer.from(String(t).toWellFormed(), 'utf8');
        if (bytes + buf.length > outputMax) {
          buf = cutUtf8(buf, outputMax - bytes);
          cut = true;
        }
        if (!buf.length) return;
        bytes += buf.length;
        hash.update(buf);
        chain = chain.then(() => fsp.appendFile(file, buf, { mode: 0o600 })).catch(err => { failed ||= err.message; });
      },
      async end() {
        await chain;
        if (failed) log.error(`Audit: a command's output couldn't be kept whole (${failed})`);
        return { bytes, ...(bytes && { sha256: hash.digest('hex') }), ...(cut && { cut: true }), ...(failed && { failed: true }) };
      },
    };
  }

  async function readMonth(month) {
    if (month === current.month) return current.entries;
    const file = fileOf(month);
    let st;
    try { st = await fsp.stat(file); } catch { return []; }
    const stamp = `${st.size}/${st.mtimeMs}`;
    const hit = cache.get(month);
    if (hit?.stamp === stamp) return hit.entries;
    const entries = parseMonth(await fsp.readFile(file, 'utf8'));
    cache.set(month, { stamp, entries });
    while (cache.size > 2) cache.delete(cache.keys().next().value);
    return entries;
  }

  // Newest first: { entries, more }. Filters: pc / by (a device id), kind, q (words in the entry, its details too),
  // before (a seq), since (ms). A command's or a session's `ended` entry goes into its start's `end` when both are
  // listed (alone otherwise).
  async function list({ pc = null, by = null, kind = null, q = null, before = null, since = null, limit = 100, where = null } = {}) {
    await flush();
    const n = Math.min(LIST_MAX, Math.max(1, Math.floor(Number(limit)) || 100));
    const words = q ? String(q).toLowerCase().slice(0, 200) : null;
    const match = e => (!where || where(e)) && (!pc || e.pc?.id === pc) && (!by || e.by?.id === by) && (!kind || e.kind === kind)
      && (!before || e.seq < before) && (!since || e.at >= since)
      && (!words || `${e.what} ${e.by?.name || ''} ${e.pc?.name || ''} ${e.from?.node || ''} ${e.from?.user || ''} ${e.from?.ip || ''} ${e.d ? JSON.stringify(e.d) : ''}`.toLowerCase().includes(words));
    const ends = new Map(); // start seq -> its ended entry (seen first, newest first)
    const out = [];
    const months = [...new Set([...monthFiles(), ...(current.month ? [current.month] : [])])].sort().reverse();
    const oldest = since ? monthOf(since) : null;
    scan: for (const month of months) {
      if (oldest && month < oldest) break;
      const entries = await readMonth(month);
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (since && e.at < since) break scan;
        if (e.act === 'ended' && e.ref) ends.set(e.ref, e);
        if (!match(e)) continue;
        out.push(e);
        if (out.length > n * 2 + 50) break scan; // (enough to fill the page once the ended ones are joined)
      }
    }
    const joined = [];
    const shown = new Set(out.map(e => e.seq));
    for (const e of out) {
      if (e.act === 'ended' && e.ref && shown.has(e.ref)) continue;
      const end = ends.get(e.seq);
      joined.push(end ? { ...e, end } : e);
    }
    return { entries: joined.slice(0, n), more: joined.length > n };
  }

  // (1.59.2) How many entries since `since` (ms) match `where`, each counted alone (an `ended` one too): the hub's feed
  // says how many it left out on purpose.
  async function count({ since, where = null }) {
    await flush();
    let n = 0;
    const months = [...new Set([...monthFiles(), ...(current.month ? [current.month] : [])])].sort().reverse();
    const oldest = monthOf(since);
    scan: for (const month of months) {
      if (month < oldest) break;
      const entries = await readMonth(month);
      for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i].at < since) break scan;
        if (!where || where(entries[i])) n++;
      }
    }
    return n;
  }

  // One entry by its seq, or null.
  async function get(want) {
    if (!Number.isSafeInteger(want) || want < 1 || want > seq) return null;
    await flush();
    for (const month of [...new Set([...monthFiles(), ...(current.month ? [current.month] : [])])].sort().reverse()) {
      const entries = await readMonth(month);
      if (!entries.length || entries[0].seq > want) continue;
      return entries.find(e => e.seq === want) || null;
    }
    return null;
  }

  // A command's kept output: { text, bytes } or null (none, or no longer kept).
  async function readOutput(of) {
    if (!Number.isSafeInteger(of)) return null;
    try {
      const buf = await fsp.readFile(path.join(outDir, `${of}.txt`));
      return { text: buf.toString('utf8'), bytes: buf.length };
    } catch { return null; }
  }

  // Checks the whole chain, and each kept output against its entry. → { ok, checked, first?, last?, outputs, broken? }
  async function verify() {
    await flush();
    let prev = null;
    let prevSeq = null;
    let first = null;
    let checked = 0;
    let outputs = 0;
    const broken = (month, line, why, at = null) => ({ ok: false, checked, ...(first && { first }), outputs, broken: { month, line, ...(at && { seq: at }), why } });
    for (const month of monthFiles()) {
      const content = await fsp.readFile(fileOf(month), 'utf8');
      const lines = content.split('\n');
      if (lines[lines.length - 1] === '') lines.pop();
      for (let i = 0; i < lines.length; i++) {
        const s = splitLine(lines[i]);
        if (!s) return broken(month, i + 1, 'a line that isn’t an entry was put in');
        if (sha256(s.body) !== s.h) return broken(month, i + 1, 'this entry was changed after it was written');
        let e;
        try { e = JSON.parse(s.body); } catch { return broken(month, i + 1, 'this entry isn’t readable'); }
        if (prevSeq !== null && e.seq !== prevSeq + 1) {
          return broken(month, i + 1, e.seq > prevSeq + 1 ? (e.seq - 1 > prevSeq + 1 ? `entries ${prevSeq + 1} to ${e.seq - 1} were taken out` : `entry ${prevSeq + 1} was taken out`) : 'an entry was put in out of order', e.seq);
        }
        if (prev !== null && e.p !== prev) return broken(month, i + 1, 'the entry before this one was changed or replaced', e.seq);
        if (e.act === 'ended' && e.ref && e.d?.out?.sha256) {
          let raw = null;
          try { raw = await fsp.readFile(path.join(outDir, `${e.ref}.txt`)); } catch {}
          if (raw) {
            if (sha256(raw) !== e.d.out.sha256 || raw.length !== e.d.out.bytes) return broken(month, i + 1, `the output of entry ${e.ref} was changed`, e.ref);
            outputs++;
          }
        }
        first ??= e.seq;
        prev = s.h;
        prevSeq = e.seq;
        checked++;
      }
    }
    if (prevSeq !== null && prevSeq !== seq) return { ok: false, checked, first, outputs, broken: { why: `the newest entries (${prevSeq + 1} to ${seq}) aren’t in the files` } };
    return { ok: true, checked, ...(first && { first, last: prevSeq }), outputs };
  }

  // Months older than the kept ones go, then outputs of entries that went, then the oldest outputs while all of them
  // are over OUTPUTS_MAX. → { months, outputs } taken away.
  async function prune() {
    await flush();
    const keepFrom = monthsBefore(now(), keepMonths - 1);
    let months = 0;
    let outputs = 0;
    for (const month of monthFiles()) {
      if (month >= keepFrom) continue;
      await fsp.rm(fileOf(month), { force: true });
      cache.delete(month);
      months++;
    }
    const kept = monthFiles();
    const firstSeq = kept.length ? (await readMonth(kept[0]))[0]?.seq ?? seq + 1 : seq + 1;
    let names = [];
    try { names = await fsp.readdir(outDir); } catch {}
    const files = [];
    for (const n of names) {
      const m = OUTPUT_FILE.exec(n);
      if (!m) continue;
      const of = Number(m[1]);
      const file = path.join(outDir, n);
      if (of < firstSeq) { await fsp.rm(file, { force: true }); outputs++; continue; }
      try { files.push({ of, file, size: (await fsp.stat(file)).size }); } catch {}
    }
    files.sort((a, b) => a.of - b.of);
    let total = files.reduce((s, f) => s + f.size, 0);
    for (const f of files) {
      if (total <= outputsMax) break;
      await fsp.rm(f.file, { force: true });
      total -= f.size;
      outputs++;
    }
    if (months || outputs) log.info(`Audit: took away ${months} month${months === 1 ? '' : 's'} older than ${keepMonths} and ${outputs} command output${outputs === 1 ? '' : 's'}`);
    return { months, outputs };
  }

  const stats = () => ({ seq, pending: pending.length, failing: failures > 0 });

  return { init, add, flush, output, list, count, get, readOutput, verify, prune, stats, dir, outDir };
}

module.exports = { createAudit, monthOf, splitLine, sha256, KEEP_MONTHS, OUTPUT_MAX, OUTPUTS_MAX, LIST_MAX };
