#!/usr/bin/env node
// Beam: a private hub for sending text and files between your own devices.
// Items are sent to one device, several, or all of them; the server holds them until each target picks them
// up. docs/API.md describes the protocol (API v3). `node server.js help` lists the maintenance commands.
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const zlib = require('node:zlib');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const { monitorEventLoopDelay, performance } = require('node:perf_hooks');
const QRCode = require('qrcode');
const tar = require('./lib/tar');
const tailscale = require('./lib/tailscale');
const { createLogger } = require('./lib/log');
const { writeFileDurable, writeFileDurableSync, loadState, jsonWriter, storeStats, syncDir } = require('./lib/store');
const { createOutbound } = require('./lib/outbound');
const { trimEnds, isSpaceOrDot } = require('./lib/trim'); // (2026-11-05, M1)
const { makePrivate } = require('./lib/private-dir');
const pcHistory = require('./lib/history');
const winevents = require('./lib/winevents');
const winsetup = require('./lib/winsetup');
const appsLib = require('./lib/apps');
const sharesLib = require('./lib/shares');
const sitesLib = require('./lib/sites'); // (1.31)
const weatherLib = require('./lib/weather'); // (1.36)
const buildingLib = require('./lib/building'); // (1.51)
const problemsLib = require('./lib/problems'); // (1.53) Beam's own problems
const auditLib = require('./lib/audit'); // (1.59) the audit record
const { thumbDims } = require('./lib/imagesize'); // (1.34.1: shared with Beam Family)
const inboxLib = require('./lib/inbox'); // (1.33) what apps post to the alerts inbox
const ws = require('./lib/websocket');
const { version: VERSION } = require('./package.json');

try { process.loadEnvFile(path.join(__dirname, '.env')); } catch {}

const API_VERSION = 3;
const scrypt = promisify(crypto.scrypt);
const INSTANCE_ID = crypto.randomBytes(8).toString('hex'); // tells a move target apart from this very process

// ---------------------------------------------------------------- config

const env = process.env;
const num = (v, fallback) => (v === undefined || v === '' || isNaN(Number(v)) ? fallback : Number(v));
const isSet = v => v !== undefined && v !== '';
const trimUrl = s => String(s || '').trim().replace(/\/+$/, '');
const MB = 1024 * 1024;

// (1.7) Beam Family's address (a separate server; see family/): an http(s) address, else nothing.
const FAMILY_URL = /^https?:\/\/[^\s/]+(\/\S*)?$/i.test(trimUrl(env.BEAM_FAMILY_URL)) ? trimUrl(env.BEAM_FAMILY_URL) : null;
// (1.13.0) Beam Family on this machine, for fast links of Beam's files: its data folder (its control.key) and its local
// address, as Beam Family reads them from the same .env.
const FAMILY_DATA = path.resolve(env.BEAM_FAMILY_DATA || path.join(__dirname, 'family-data'));
const FAMILY_LOCAL = (() => {
  const host = env.BEAM_FAMILY_HOST || '127.0.0.1';
  const h = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
  return `http://${h.includes(':') ? `[${h}]` : h}:${num(env.BEAM_FAMILY_PORT, 8766)}`;
})();
const PORT = num(env.BEAM_PORT, 8765);
const HOST = env.BEAM_HOST || '0.0.0.0';
const DATA_DIR = path.resolve(env.BEAM_DATA || path.join(__dirname, 'data'));
const DIR = {
  files: path.join(DATA_DIR, 'files'),
  texts: path.join(DATA_DIR, 'texts'),
  thumbs: path.join(DATA_DIR, 'thumbs'),
  uploads: path.join(DATA_DIR, 'uploads'),
  logs: path.join(DATA_DIR, 'logs'),
  orphaned: path.join(DATA_DIR, 'orphaned'),
  appFiles: path.join(DATA_DIR, 'app-files'), // (1.21) the apps' files, one folder per app
};
const FILE = {
  items: path.join(DATA_DIR, 'items.json'),
  devices: path.join(DATA_DIR, 'devices.json'),
  aliases: path.join(DATA_DIR, 'aliases.json'),
  password: path.join(DATA_DIR, 'password.json'),
  tokens: path.join(DATA_DIR, 'tokens.json'),
  read: path.join(DATA_DIR, 'read.json'),
  settings: path.join(DATA_DIR, 'settings.json'),
  key: path.join(DATA_DIR, 'key'),
  serverId: path.join(DATA_DIR, 'server-id'),
  pid: path.join(DATA_DIR, 'server.pid'),
  stop: path.join(DATA_DIR, 'stop-requested'),
  alerts: path.join(DATA_DIR, 'alerts.json'),
  history: path.join(DATA_DIR, 'history.json'), // (1.18) each device's history
  apps: path.join(DATA_DIR, 'apps.json'), // (1.21) the user's apps, and where each is installed
  sites: path.join(DATA_DIR, 'sites.json'), // (1.31) the sites the user added, and found ones' names and hiding
  inbox: path.join(DATA_DIR, 'inbox.json'), // (1.33) the alerts inbox: the apps that send alerts, their alerts, what each device read
  alive: path.join(DATA_DIR, 'alive.json'), // (1.27.2) when Beam last ran, and whether it stopped on purpose
  problems: path.join(DATA_DIR, 'problems.json'), // (1.53) Beam's own problems: each device's and the server's, 14 days
  importing: path.join(DATA_DIR, 'importing'), // (1.27.2) an import writing the data folder: Beam doesn't start meanwhile
};
const PUBLIC_DIR = path.join(__dirname, 'public');
const DIST_DIR = path.resolve(env.BEAM_DIST || path.join(__dirname, 'dist'));
const MAX_UPLOAD = num(env.BEAM_MAX_UPLOAD_MB, 4096) * MB;
const MAX_STORAGE = num(env.BEAM_MAX_STORAGE_GB, 0) * 1024 * MB; // 0 = no limit besides the disk
// (1.8.1) Backups of this server: an export every BEAM_BACKUP_HOURS (0: none) into BEAM_BACKUP_DIR (default: a
// "backups" folder next to the data folder, or in it when the data folder is at a drive's root), the newest
// BEAM_BACKUP_KEEP kept; item files go in while they add up to at most BEAM_BACKUP_FILES_MB.
// (audit 2026-10-11 S-11) Next to the data folder it's "beam-backups": a plain "backups" there (C:\ProgramData\backups
// with BEAM_DATA=C:\ProgramData\Beam) is a name any account may have made first. One that already holds Beam's backups
// stays in use.
const BACKUP_DIR = path.resolve(env.BEAM_BACKUP_DIR || (() => {
  const parent = path.dirname(DATA_DIR);
  if (parent === path.parse(parent).root) return path.join(DATA_DIR, 'backups');
  const old = path.join(parent, 'backups');
  try { if (fs.readdirSync(old).some(f => /^beam-backup-\d{8}-\d{6}\.tar\.gz$/.test(f))) return old; } catch {}
  return path.join(parent, 'beam-backups');
})());
const BACKUP_HOURS = Math.max(0, num(env.BEAM_BACKUP_HOURS, 24));
const BACKUP_KEEP = Math.max(1, Math.floor(num(env.BEAM_BACKUP_KEEP, 14)));
const BACKUP_FILES = Math.max(0, num(env.BEAM_BACKUP_FILES_MB, 1024)) * MB;
const MAX_TEXT = 5 * MB;
const INLINE_TEXT_LIMIT = 64 * 1024; // longer texts live in data/texts, not in items.json
const LIST_TEXT_LIMIT = 16 * 1024; // texts are cut to this in lists and live events
const CHUNK_SIZE = Math.max(1, num(env.BEAM_CHUNK_MB, 8)) * MB;
// A PUT may carry the whole rest of a file: an interrupted one keeps every byte that arrived (the client asks for
// the offset and goes on), so big chunks cost nothing in safety and save a round trip per chunk.
const MAX_CHUNK = MAX_UPLOAD;
const MAX_THUMB = 256 * 1024;
const DISK_MARGIN = 100 * MB;
const FAST_TIMEOUTS = env.BEAM_TEST_TIMEOUTS === '1'; // test/server.test.js shrinks the timeouts below
const UPLOAD_IDLE_MS = 24 * 3600e3;
const BODY_IDLE_MS = FAST_TIMEOUTS ? 2000 : 60_000;
const REQUEST_TIMEOUT_MS = FAST_TIMEOUTS ? 2000 : 30_000;
const TAKEOVER_IDLE_MS = FAST_TIMEOUTS ? 1500 : 30_000;
const SSE_MAX_QUEUED = MB;
const SESSION_IDLE_MS = 12 * 3600e3;
const PAIRING_TTL = 15 * 60e3;
const HANDOFF_TTL = 10 * 60e3;
const LOGIN_TTL = 5 * 60e3;
const MOVE_FREEZE_MS = 30 * 60e3;
const UNAUTH_PER_IP = 20;
const MAX_CONNECTIONS = num(env.BEAM_MAX_CONNECTIONS, 1000);
const REQUIRE_DATA = env.BEAM_REQUIRE_DATA === '1';
const LAN_REACHABLE = !/^(127\.|localhost$|::1$)/i.test(HOST);
const EXIT_FATAL = 78; // a setup problem: the supervisor doesn't restart the server
const OFFLINE_ALERT_MS = FAST_TIMEOUTS ? 1500 : 10 * 60e3; // how long a watched device may be offline before an alert
const SERVER_DISK_REPEAT_MS = 12 * 3600e3;
const MAX_ALERTS = 100;
const NTFY_URL = env.BEAM_NTFY || '';
const NTFY_TOKEN = env.BEAM_NTFY_TOKEN || '';
const NTFY_PREVIEW = env.BEAM_NTFY_PREVIEW === '1';
const NTFY_SKIP = new Set((env.BEAM_NTFY_SKIP || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));

// Settings live in data/settings.json and can be changed from any signed-in device; environment variables win.
const ENV_SETTINGS = {
  movedTo: isSet(env.BEAM_MOVED_TO) ? trimUrl(env.BEAM_MOVED_TO) : undefined,
  publicUrl: isSet(env.BEAM_PUBLIC_URL) ? trimUrl(env.BEAM_PUBLIC_URL) : undefined,
  tailscaleSignIn: isSet(env.BEAM_TAILSCALE_SIGNIN) ? env.BEAM_TAILSCALE_SIGNIN !== '0' : undefined,
  retentionDays: isSet(env.BEAM_RETENTION_DAYS) ? num(env.BEAM_RETENTION_DAYS, 14) : undefined,
  maxItems: isSet(env.BEAM_MAX_ITEMS) ? num(env.BEAM_MAX_ITEMS, 500) : undefined,
};
const ENV_NAMES = { movedTo: 'BEAM_MOVED_TO', publicUrl: 'BEAM_PUBLIC_URL', tailscaleSignIn: 'BEAM_TAILSCALE_SIGNIN', retentionDays: 'BEAM_RETENTION_DAYS', maxItems: 'BEAM_MAX_ITEMS' };
const SETTING_DEFAULTS = { movedTo: '', publicUrl: '', tailscaleSignIn: true, retentionDays: 14, maxItems: 500 };
const ENV_OWNERS = (env.BEAM_TAILSCALE_OWNERS || '').split(',').map(normalizeLogin).filter(Boolean);

// (1.22) beam-linux.js: Beam for Linux (the command-line client made by linux/build.mjs, signed like Beam.exe)
const APPS = { windows: 'Beam.exe', android: 'beam.apk', linux: 'beam-linux.js', work: 'BeamWork.exe' }; // (1.46: the work agent)

const MIME = {
  html: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  webmanifest: 'application/manifest+json', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', log: 'text/plain',
  xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', '7z': 'application/x-7z-compressed',
  rar: 'application/vnd.rar', gz: 'application/gzip', tar: 'application/x-tar', apk: 'application/vnd.android.package-archive',
  exe: 'application/vnd.microsoft.portable-executable', msi: 'application/x-msi', dmg: 'application/x-apple-diskimage',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', ico: 'image/x-icon', bmp: 'image/bmp', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff',
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac',
};

const log = createLogger({ maxBytes: 5 * 1024 * 1024, keep: 5 });
// (1.53) The server's own errors count among Beam's own problems (noteServerError); never one inside another.
{
  const logError = log.error;
  let noting = false;
  log.error = (...parts) => {
    logError(...parts);
    if (noting) return;
    noting = true;
    try { noteServerError(parts); } catch {} finally { noting = false; }
  };
}

// ---------------------------------------------------------------- small helpers

const now = () => Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256hex = s => crypto.createHash('sha256').update(s).digest('hex');
const sha256raw = s => crypto.createHash('sha256').update(s).digest();
const randomSecret = (prefix, bytes = 32) => prefix + crypto.randomBytes(bytes).toString('base64url');

function normalizeLogin(login) {
  return String(login || '').trim().toLowerCase();
}

function formatSize(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < units.length - 1);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

// Whether the request accepts a content coding (Accept-Encoding, honouring q=0).
function accepts(req, coding) {
  const header = String(req?.headers['accept-encoding'] || '');
  for (const part of header.split(',')) {
    const [name, ...params] = part.split(';');
    if (name.trim().toLowerCase() !== coding) continue;
    const q = params.map(x => /^\s*q\s*=\s*([\d.]+)\s*$/i.exec(x)?.[1]).find(v => v !== undefined);
    return q === undefined || Number(q) > 0;
  }
  return false;
}

const GZIP_MIN = 1024; // smaller JSON isn't worth compressing
const GZIP_SYNC_MAX = 64 * 1024; // bigger bodies are compressed on the thread pool, not the event loop

// An answer to a request whose body hasn't all arrived (a refused upload chunk, a 401 before reading…) closes the
// connection once it is sent, so the client stops sending: Node would otherwise read and discard the whole body,
// which for a refused 64 MB chunk is 64 MB of wasted upload.
const bodyUnread = req => Boolean(req) && !req.complete && (Number(req.headers['content-length']) > 0 || 'transfer-encoding' in req.headers);
const closeIfUnread = (res, headers) => (bodyUnread(res.req) ? { ...headers, Connection: 'close' } : headers);

// Sends a response; objects go as JSON (see sendJson). Only the first call for a response counts.
// On every API answer too (1.7.2), as files and the app's pages already had them: never sniffed as something else,
// never readable by another site's page.
const ANSWER_HEADERS = { 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };

function send(res, status, body = '', headers = {}) {
  if (body !== null && typeof body === 'object' && !Buffer.isBuffer(body)) return sendJson(res, status, JSON.stringify(body), headers);
  if (res.beamSent || res.writableEnded) return;
  res.beamSent = true;
  headers = closeIfUnread(res, { 'Cache-Control': 'no-store', ...ANSWER_HEADERS, ...headers });
  if (status !== 204 && status !== 304 && body !== '' && headers['Content-Length'] === undefined) headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body);
}

// Sends JSON text, gzipped over 1 KB when the client takes gzip. `memo` (an object kept by the caller for the
// same text) remembers the gzipped copy, so an unchanged big answer is compressed only once.
function sendJson(res, status, text, headers = {}, memo = null) {
  if (res.beamSent || res.writableEnded) return;
  res.beamSent = true;
  headers = closeIfUnread(res, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', ...ANSWER_HEADERS, ...headers });
  if (text.length > GZIP_MIN && status !== 204 && status !== 304 && res.req?.method !== 'HEAD' && accepts(res.req, 'gzip')) {
    return sendGzipped(res, status, text, headers, memo);
  }
  // A remembered answer is kept as bytes too: a 12 MB list isn't encoded again for every client.
  const body = memo ? (memo.buf ??= Buffer.from(text)) : text;
  headers['Content-Length'] = Buffer.byteLength(body);
  res.writeHead(status, headers);
  res.end(body);
}

function sendGzipped(res, status, text, headers, memo) {
  const finish = (err, gz) => {
    if (res.destroyed || res.headersSent) return; // the client went away meanwhile
    if (err) {
      res.writeHead(status, { ...headers, 'Content-Length': Buffer.byteLength(text) });
      return res.end(text);
    }
    if (memo) memo.gz = gz;
    res.writeHead(status, { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding', 'Content-Length': gz.length });
    res.end(gz);
  };
  if (memo?.gz) return finish(null, memo.gz);
  if (text.length > GZIP_SYNC_MAX) {
    // Requests that arrive while the same answer is being compressed wait for that one (a refresh makes every
    // client ask for the new list at once).
    if (memo) {
      memo.gzipping ||= new Promise((resolve, reject) => zlib.gzip(text, (err, gz) => (err ? reject(err) : resolve(gz))));
      return memo.gzipping.then(gz => finish(null, gz), err => { memo.gzipping = null; finish(err); });
    }
    return zlib.gzip(text, finish);
  }
  let gz;
  try { gz = zlib.gzipSync(text); } catch (err) { return finish(err); }
  finish(null, gz);
}

function httpError(status, message, extra) {
  return Object.assign(new Error(message), { status, extra });
}

function parseCookies(req) {
  if (req.beamCookies) return req.beamCookies; // (audit P-3) once per request
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const value = part.slice(i + 1).trim();
    try { out[part.slice(0, i).trim()] = decodeURIComponent(value); } catch { out[part.slice(0, i).trim()] = value; }
  }
  return (req.beamCookies = out);
}

async function rmQuiet(file) {
  await fsp.rm(file, { force: true }).catch(() => {});
}

// Cuts a string to at most n UTF-16 units without splitting a surrogate pair.
function cutText(s, n) {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

// Direction overrides can make "invoice<RLO>gpj.exe" display as "invoiceexe.jpg"; control characters don't belong.
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g;

function cleanName(name) {
  const cleaned = String(name || '').toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '').replace(BIDI, '').trim();
  return [...cleaned].slice(0, 40).join('').trim();
}

// Keeps names short enough for every file system (by code point and UTF-8 bytes), keeping the extension.
function limitName(name, maxChars = 200, maxBytes = 240) {
  const fits = s => Buffer.byteLength(s) <= maxBytes;
  let chars = [...name];
  if (chars.length <= maxChars && fits(name)) return name;
  const ext = path.extname(name);
  const keep = ext.length > 1 && ext.length <= 16 ? [...ext] : [];
  chars = chars.slice(0, chars.length - keep.length).slice(0, maxChars - keep.length);
  while (chars.length && !fits(chars.join('') + keep.join(''))) chars.pop();
  return chars.join('').replace(/[\s.]+$/, '') + keep.join('');
}

function sanitizeName(name) {
  name = String(name || '').toWellFormed()
    .split(/[\\/]/).pop()
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(BIDI, '');
  name = limitName(trimEnds(name, isSpaceOrDot)); // (2026-11-05, M1: a regex here took seconds on a long run)
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = '_' + name;
  return name || 'file';
}

function mimeFor(name, declared) {
  const ext = path.extname(name).slice(1).toLowerCase();
  if (MIME[ext]) return MIME[ext];
  const type = String(declared || '').split(';')[0].trim().toLowerCase();
  if (/^[a-z]+\/[\w.+-]+$/.test(type) && !type.startsWith('multipart/') && type !== 'application/x-www-form-urlencoded' && type !== 'application/octet-stream') return type;
  return 'application/octet-stream';
}

function contentDisposition(type, name) {
  const fallback = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(name.toWellFormed()).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw httpError(413, 'Too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// (1.7.3, audit S-20) A text arrives whole in memory (up to MAX_TEXT): all texts on their way in together hold at
// most TEXT_BUFFER_BUDGET, so many slow or stuck senders (a client in a retry loop, say) can't fill a small server's
// memory. Beyond it a sender hears 503 and tries again.
const TEXT_BUFFER_BUDGET = 64 * MB;
let textBuffered = 0;
async function readTextBody(req) {
  const chunks = [];
  let held = 0;
  try {
    for await (const chunk of req) {
      held += chunk.length;
      textBuffered += chunk.length;
      if (held > MAX_TEXT) throw httpError(413, 'Too large');
      if (textBuffered > TEXT_BUFFER_BUDGET) throw Object.assign(httpError(503, 'Beam is busy taking in other texts. Try again in a moment.'), { headers: { 'Retry-After': '10', Connection: 'close' } });
      chunks.push(chunk);
    }
  } finally { textBuffered -= held; }
  return Buffer.concat(chunks);
}

const isJsonType = req => /^application\/json\b/i.test(String(req.headers['content-type'] || '').trim());

// JSON bodies must be objects. Cookie-authenticated requests must also say they are JSON: a cross-site page
// can't send that content type without the browser asking the server first.
async function readJson(req, { limit = 64 * 1024, optional = false } = {}) {
  const text = (await readBody(req, limit)).toString('utf8');
  if (!text.trim()) {
    if (optional) return {};
    throw httpError(400, 'Expected a JSON object');
  }
  if (authOf(req)?.source === 'cookie' && !isJsonType(req)) throw httpError(415, 'Send JSON (Content-Type: application/json)');
  let value;
  try { value = JSON.parse(text); } catch { throw httpError(400, 'Invalid JSON'); }
  if (!isPlainObject(value)) throw httpError(400, 'Expected a JSON object');
  return value;
}

// ---------------------------------------------------------------- state

const ITEM_ID = /^[a-f0-9]{16}$/;
// (never an Object.prototype name: devices, aliases and read marks are plain objects keyed by device id; 1.7.2)
const DEVICE_ID = /^(?!(?:__proto__|constructor|prototype)$)[A-Za-z0-9_-]{8,64}$/;

let KEY = null; // the master key: the legacy credential old clients hold, and the admin credential
let SERVER_ID = null;
let items = []; // newest first
let devices = {}; // id -> { id, name, platform, firstSeen, lastSeen, machine, user, temporary? }
let aliases = {}; // merged-away device id -> the device id it became
let password = {}; // { salt, hash } once a sign-in password is set
let settings = {}; // see SETTING_DEFAULTS, plus learned values (owners, public address)
let readMarks = {}; // device id -> { conversation id or "all" -> time last read }
let tokenStore = { tokens: {}, pairing: {} }; // sha256(secret) -> record
let alerts = []; // newest first, at most MAX_ALERTS (data/alerts.json)
// (1.18) device id -> { events: [Windows' records, lib/history.js], spells: [{ from, until }], alerted: [keys],
// offlineFrom? } (data/history.json)
let history = {};
let apps = []; // (1.21) the user's apps (data/apps.json; see "apps on every PC")
let sites = { added: [], found: {} }; // (1.31) data/sites.json (see "sites")
let inbox = { senders: [], alerts: [], read: {} }; // (1.33) data/inbox.json (see "the alerts inbox")
let problems = { devices: {}, server: problemsLib.emptyEntry() }; // (1.53) data/problems.json (see "Beam's own problems")
let problemsLoaded = false; // (an error logged before the data is read isn't kept: it would write over the file)
const uploads = new Map(); // id -> upload session (see createUpload)
let dataHealth = { itemsSource: 'new' };

// Item changes are saved within a second (together); creates and deletions wait for their save (see saved()).
const ITEMS_SAVE_DELAY = FAST_TIMEOUTS ? 100 : 1000;
const persist = jsonWriter(FILE.items, () => items, { log, delay: ITEMS_SAVE_DELAY, serialize: () => itemsFileParts() });
const persistDevices = jsonWriter(FILE.devices, () => devices, { log });
const persistAliases = jsonWriter(FILE.aliases, () => aliases, { log });
const persistTokens = jsonWriter(FILE.tokens, () => tokenStore, { log });
const persistRead = jsonWriter(FILE.read, () => readMarks, { log });
const persistSettings = jsonWriter(FILE.settings, () => settings, { log });
const persistPassword = jsonWriter(FILE.password, () => password, { log });
const persistAlerts = jsonWriter(FILE.alerts, () => alerts, { log });
const persistHistory = jsonWriter(FILE.history, () => history, { log, delay: FAST_TIMEOUTS ? 100 : 2000 });
const persistApps = jsonWriter(FILE.apps, () => apps, { log });
const persistSites = jsonWriter(FILE.sites, () => sites, { log });
const persistInbox = jsonWriter(FILE.inbox, () => inbox, { log, delay: FAST_TIMEOUTS ? 100 : 1000 }); // (1.33)
const persistProblems = jsonWriter(FILE.problems, () => problems, { log, delay: FAST_TIMEOUTS ? 100 : 5000 }); // (1.53)
const audit = auditLib.createAudit({ dir: path.join(DATA_DIR, 'audit'), log, now }); // (1.59) data/audit (see "the audit record")
const WRITERS = [persist, persistDevices, persistAliases, persistTokens, persistRead, persistSettings, persistPassword, persistAlerts, persistHistory, persistApps, persistSites, persistInbox, persistProblems];

function flushAll(timeoutMs = 5000) {
  return Promise.race([Promise.all([...WRITERS.map(w => w.flush()), audit.flush()]), sleep(timeoutMs)]);
}

// Waits until the items are on disk: a create or deletion is answered only then. At most 5 s: a disk that keeps
// failing is retried in the background, as before.
const saved = () => Promise.race([persist.flush(), sleep(5000)]);

let itemsNeedSave = false;

function cleanItem(raw) {
  if (!isPlainObject(raw) || !ITEM_ID.test(raw.id) || !Number.isFinite(raw.ts)) return null;
  const { ip, ...item } = raw; // client addresses are no longer kept with items
  if (ip !== undefined) itemsNeedSave = true;
  if (item.kind === 'text') {
    if (typeof item.text !== 'string') return null;
    if (item.textFile && !Number.isSafeInteger(item.textLength)) return null;
  } else if (item.kind === 'file') {
    if (typeof item.name !== 'string' || !Number.isSafeInteger(item.size) || item.size < 0) return null;
    if (typeof item.mime !== 'string') item.mime = 'application/octet-stream';
  } else {
    return null;
  }
  item.to = Array.isArray(item.to) ? item.to.filter(t => typeof t === 'string') : [];
  item.delivered = isPlainObject(item.delivered) ? Object.fromEntries(Object.entries(item.delivered).filter(([, v]) => Number.isFinite(v))) : {};
  item.from = typeof item.from === 'string' ? item.from : null;
  item.device = typeof item.device === 'string' ? item.device : 'Unknown device';
  if (item.pinned !== true) delete item.pinned;
  if (item.thumb !== 'jpeg' && item.thumb !== 'webp') delete item.thumb;
  return item;
}

function validateItems(list) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const item = cleanItem(raw);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  if (out.length < list.length) log.warn(`Dropped ${list.length - out.length} invalid entr${list.length - out.length > 1 ? 'ies' : 'y'} from items.json`);
  return out;
}

function validateDevices(obj) {
  const out = {};
  for (const [id, d] of Object.entries(obj)) {
    if (!DEVICE_ID.test(id) || !isPlainObject(d)) continue;
    out[id] = {
      ...d,
      id,
      name: typeof d.name === 'string' ? d.name : 'Unknown device',
      platform: typeof d.platform === 'string' ? d.platform : 'other',
      firstSeen: Number.isFinite(d.firstSeen) ? d.firstSeen : 0,
      lastSeen: Number.isFinite(d.lastSeen) ? d.lastSeen : 0,
      user: typeof d.user === 'string' ? d.user : 'owner',
    };
    delete out[id].ip;
    if (d.settings !== undefined) out[id].settings = { phoneNotifications: d.settings?.phoneNotifications === true, ...(appearanceOf(d.settings?.appearance) && { appearance: appearanceOf(d.settings.appearance) }) };
    delete out[id].rcDisable;
    if (isPlainObject(d.rcDisable)) out[id].rcDisable = { at: Number(d.rcDisable.at) || 0, from: typeof d.rcDisable.from === 'string' ? d.rcDisable.from : null };
    delete out[id].keyHash;
    if (typeof d.keyHash === 'string' && /^[a-f0-9]{64}$/.test(d.keyHash)) out[id].keyHash = d.keyHash;
    delete out[id].speed; // (1.18) its latest speed test
    if (isPlainObject(d.speed) && [d.speed.down, d.speed.up, d.speed.at].every(Number.isFinite)) {
      out[id].speed = { down: d.speed.down, up: d.speed.up, at: d.speed.at, ...(/^[a-f0-9]{16}$/.test(d.speed.where) && { where: d.speed.where }) };
    }
    delete out[id].rcMachine;
    if (isPlainObject(d.rcMachine) && typeof d.rcMachine.machine === 'string' && typeof d.rcMachine.profile === 'string' && d.rcMachine.profile) {
      out[id].rcMachine = { machine: d.rcMachine.machine, profile: d.rcMachine.profile, node: typeof d.rcMachine.node === 'string' ? d.rcMachine.node : null, at: Number(d.rcMachine.at) || 0 };
    }
    if (d.status !== undefined) {
      try {
        out[id].status = isPlainObject(d.status) ? { ...parseStatus(Object.fromEntries(Object.entries(d.status).filter(([k]) => k !== 'at'))), at: Number(d.status.at) || 0 } : undefined;
      } catch {
        delete out[id].status;
      }
      if (!out[id].status) delete out[id].status;
    }
  }
  return out;
}

function validateAlerts(list) {
  return list.filter(a => isPlainObject(a) && typeof a.id === 'string' && typeof a.kind === 'string' && typeof a.text === 'string' && Number.isFinite(a.at)).slice(0, MAX_ALERTS);
}

// (1.18) Only well-formed records and spells; anything else in a device's history is dropped.
function validateHistory(obj) {
  const out = {};
  for (const [id, h] of Object.entries(obj)) {
    if (!DEVICE_ID.test(id) || !isPlainObject(h)) continue;
    const events = (Array.isArray(h.events) ? h.events : []).filter(e => isPlainObject(e) && typeof e.log === 'string' && typeof e.provider === 'string'
      && Number.isInteger(e.id) && Number.isFinite(e.time) && Array.isArray(e.data) && e.data.every(d => typeof d === 'string'));
    const spells = (Array.isArray(h.spells) ? h.spells : []).filter(s => isPlainObject(s) && Number.isFinite(s.from) && Number.isFinite(s.until));
    const alerted = (Array.isArray(h.alerted) ? h.alerted : []).filter(k => typeof k === 'string').slice(-30);
    out[id] = { events, spells, alerted, ...(Number.isFinite(h.offlineFrom) && { offlineFrom: h.offlineFrom }) };
  }
  return out;
}

function validateAliases(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([a, b]) => DEVICE_ID.test(a) && typeof b === 'string' && DEVICE_ID.test(b) && a !== b));
}

function validateRead(obj) {
  const out = {};
  for (const [id, marks] of Object.entries(obj)) {
    if (!DEVICE_ID.test(id) || !isPlainObject(marks)) continue;
    out[id] = Object.fromEntries(Object.entries(marks).filter(([c, ts]) => (c === 'all' || DEVICE_ID.test(c)) && Number.isFinite(ts)));
  }
  return out;
}

function validateTokens(obj) {
  const out = { tokens: {}, pairing: {} };
  for (const [hash, t] of Object.entries(isPlainObject(obj.tokens) ? obj.tokens : {})) {
    if (!/^[a-f0-9]{64}$/.test(hash) || !isPlainObject(t)) continue;
    out.tokens[hash] = { ...t, device: typeof t.device === 'string' && DEVICE_ID.test(t.device) ? t.device : null, user: t.user || 'owner', role: t.role || 'owner' };
  }
  for (const [hash, p] of Object.entries(isPlainObject(obj.pairing) ? obj.pairing : {})) {
    if (/^[a-f0-9]{64}$/.test(hash) && isPlainObject(p) && Number.isFinite(p.expires)) out.pairing[hash] = p;
  }
  const gens = Object.entries(isPlainObject(obj.migrationGen) ? obj.migrationGen : {}).filter(([id, n]) => DEVICE_ID.test(id) && Number.isSafeInteger(n) && n > 0);
  if (gens.length) out.migrationGen = Object.fromEntries(gens);
  return out;
}

function validateSettings(obj) {
  const out = { ...obj };
  if (!Array.isArray(out.tailscaleOwners)) out.tailscaleOwners = [];
  out.tailscaleOwners = [...new Set(out.tailscaleOwners.map(normalizeLogin).filter(Boolean))];
  if (!isPlainObject(out.ownerSources)) out.ownerSources = {};
  const seen = isPlainObject(out.tailscaleSeen) ? out.tailscaleSeen : {};
  out.tailscaleSeen = Object.fromEntries(Object.entries(seen).filter(([login, e]) => normalizeLogin(login) === login && login && isPlainObject(e))
    .map(([login, e]) => [login, { since: Number(e.since) || 0, last: Number(e.last) || 0, devices: Array.isArray(e.devices) ? e.devices.filter(id => typeof id === 'string' && DEVICE_ID.test(id)) : [] }]));
  if (!Array.isArray(out.knownHosts)) out.knownHosts = [];
  // (1.19) a Windows build going out one PC first
  if (out.rollout !== undefined && !(isPlainObject(out.rollout) && typeof out.rollout.version === 'string' && typeof out.rollout.sha256 === 'string' && Number.isFinite(out.rollout.since))) delete out.rollout;
  if (out.building !== undefined && !(isPlainObject(out.building) && typeof out.building.url === 'string' && typeof out.building.key === 'string')) delete out.building; // (1.51)
  return out;
}

function validatePassword(obj) {
  return typeof obj.salt === 'string' && typeof obj.hash === 'string' ? { salt: obj.salt, hash: obj.hash } : {};
}

// State files or stored files mean an existing Beam (used to warn loudly when its key has gone missing).
function dataLooksExisting() {
  const has = file => fs.existsSync(file);
  if ([FILE.items, FILE.devices, FILE.serverId, FILE.tokens, FILE.settings, FILE.password].some(has)) return true;
  try { return fs.readdirSync(DIR.files).length > 0; } catch { return false; }
}

function loadKey() {
  if (env.BEAM_KEY) return env.BEAM_KEY;
  try {
    const key = fs.readFileSync(FILE.key, 'utf8').trim();
    if (key) return key;
  } catch {}
  if (REQUIRE_DATA) fatal(`There is no Beam key in ${DATA_DIR} and BEAM_REQUIRE_DATA=1, so Beam won't create a new one. Is the data folder mounted?`);
  const existing = dataLooksExisting();
  const key = crypto.randomBytes(24).toString('base64url');
  writeFileDurableSync(FILE.key, key + '\n');
  if (existing) log.warn(`Created a NEW Beam key in ${DATA_DIR}, which already holds Beam data. Every device has to sign in again. If this is unexpected, stop Beam and restore data/key from a backup.`);
  else log.warn(`Created a NEW Beam in ${DATA_DIR} (the data folder was empty).`);
  return key;
}

// A permanent id for this Beam, kept in the data folder so it moves with it: apps use it to recognise their
// server at a new address.
function loadServerId() {
  try {
    const id = fs.readFileSync(FILE.serverId, 'utf8').trim();
    if (id) return id;
  } catch {}
  const id = crypto.randomBytes(12).toString('hex');
  writeFileDurableSync(FILE.serverId, id + '\n');
  return id;
}

function fatal(message) {
  log.error(message);
  process.exit(EXIT_FATAL);
}

function ensureDataDirs() {
  try {
    // (0700: if the data folder's own permissions are ever loosened, what's inside still isn't open to others; 1.7.3)
    for (const dir of [DATA_DIR, ...Object.values(DIR)]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.accessSync(DATA_DIR, fs.constants.W_OK);
  } catch (err) {
    fatal(`Beam can't write to its data folder ${DATA_DIR} (${err.code || err.message}). In Docker, check that the volume belongs to the user Beam runs as (PUID/PGID).`);
  }
  makeDataPrivate();
}

// The data folder holds the master key, every sign-in and everything sent, so only the account Beam runs as may
// open it (on Windows also SYSTEM and Administrators). A folder on a second drive inherits that drive's default
// permissions, which let every local account read and change it (Authenticated Users: Modify); a new Linux or macOS
// folder is world-readable (0755). Checked at every start; BEAM_DATA_ACL=keep leaves the folder as it is.
// Groups beyond this account, by their SDDL abbreviation: Everyone, Authenticated Users, Users, Interactive,
// Anonymous, Guests.
// The data folder only this account can open (lib/private-dir.js).
const makeDataPrivate = () => makePrivate(DATA_DIR, { log, env, child: DIR.files }); // (audit S-5: a subfolder checked too)

function openData() {
  ensureDataDirs();
  KEY = loadKey();
  SERVER_ID = loadServerId();
  const loaded = loadState(FILE.items, { fallback: [], validate: validateItems, log });
  items = loaded.value.sort((a, b) => b.ts - a.ts);
  dataHealth.itemsSource = loaded.source;
  const loadedDevices = loadState(FILE.devices, { fallback: {}, validate: validateDevices, log });
  devices = loadedDevices.value;
  aliases = loadState(FILE.aliases, { fallback: {}, validate: validateAliases, log }).value;
  password = loadState(FILE.password, { fallback: {}, validate: validatePassword, log }).value;
  settings = loadState(FILE.settings, { fallback: {}, validate: validateSettings, log }).value;
  readMarks = loadState(FILE.read, { fallback: {}, validate: validateRead, log }).value;
  const loadedTokens = loadState(FILE.tokens, { fallback: { tokens: {}, pairing: {} }, validate: validateTokens, log });
  tokenStore = loadedTokens.value;
  // (1.7.3, audit B-09) Every device and sign-in lost to an unreadable file (with no good .tmp or .bak) is the kind of
  // trouble BEAM_REQUIRE_DATA is for: refuse to start, as for a missing key, rather than come up looking fine.
  // (Also on the next start, when the broken one set aside then still has nothing in its place.)
  const setAside = name => { try { return fs.readdirSync(DATA_DIR).some(f => f.startsWith(`${name}.broken-`)); } catch { return false; } };
  const lost = [[loadedDevices, 'devices.json'], [loadedTokens, 'tokens.json']]
    .filter(([l, name]) => l.source === 'lost' || (REQUIRE_DATA && l.source === 'new' && setAside(name))).map(([, name]) => name);
  if (lost.length && REQUIRE_DATA) {
    const them = lost.length > 1 ? 'them' : 'it';
    fatal(`${lost.join(' and ')} in ${DATA_DIR} couldn't be read (kept as .broken-<time>) and BEAM_REQUIRE_DATA=1, so Beam won't start without ${them}. Restore ${them} from a backup (or, to start without ${them}, delete the .broken file).`);
  }
  alerts = loadState(FILE.alerts, { fallback: [], validate: validateAlerts, log }).value;
  history = loadState(FILE.history, { fallback: {}, validate: validateHistory, log }).value;
  apps = loadState(FILE.apps, { fallback: [], validate: validateApps, log }).value; // (1.21)
  sites = loadState(FILE.sites, { fallback: { added: [], found: {} }, validate: validateSites, log }).value; // (1.31)
  inbox = loadState(FILE.inbox, { fallback: { senders: [], alerts: [], read: {} }, validate: validateInbox, log }).value; // (1.33)
  problems = loadState(FILE.problems, { fallback: { devices: {}, server: problemsLib.emptyEntry() }, validate: v => problemsLib.validate(v, id => DEVICE_ID.test(id)), log }).value; // (1.53)
  problemsLoaded = true;
  try { audit.init(); } catch (err) { log.error(`Audit: couldn't read the audit record in ${audit.dir}: ${err.message}`); } // (1.59)
  indexInbox();
  grandfatherTrust(); // (1.25)
  indexTokens();
  if (itemsNeedSave || loaded.source === 'tmp' || loaded.source === 'bak') persist();
}

// ---------------------------------------------------------------- settings

function setting(name) {
  if (ENV_SETTINGS[name] !== undefined) return ENV_SETTINGS[name];
  return settings[name] ?? SETTING_DEFAULTS[name];
}

function owners() {
  return new Set([...ENV_OWNERS, ...(settings.tailscaleOwners || [])]);
}

function markInitialized() {
  if (settings.initialized) return;
  settings.initialized = now();
  persistSettings();
}

// (1.27, the user's themes: "customizable theme and colors, maybe per device or for all devices"; their pick: all
// devices, and a device's own choice wins) A look: light, dark or like the device ("auto"), and an accent colour
// (null: Beam's own). null clears it. The page works out the rest of the colours from the accent. (1.29) And a text size
// for the web app (`text`: small, normal, large or larger; kept only when it isn't normal).
const THEMES = ['auto', 'light', 'dark'];
const TEXT_SIZES = ['small', 'normal', 'large', 'larger'];
function cleanAppearance(v, name = 'appearance') {
  if (v === null) return null;
  if (!isPlainObject(v)) throw httpError(400, `${name} must be {"theme": "auto"|"light"|"dark", "accent": "#rrggbb"|null, "text"?: "small"|"normal"|"large"|"larger"} or null`);
  const unknown = Object.keys(v).filter(k => k !== 'theme' && k !== 'accent' && k !== 'text');
  if (unknown.length) throw httpError(400, `Unknown ${name} field: ${unknown.join(', ')}`);
  const theme = v.theme ?? 'auto';
  if (!THEMES.includes(theme)) throw httpError(400, `${name}.theme must be auto, light or dark`);
  const accent = v.accent ?? null;
  if (accent !== null && !(typeof accent === 'string' && /^#[0-9a-f]{6}$/i.test(accent))) throw httpError(400, `${name}.accent must be a colour like #2563eb, or null`);
  const text = v.text ?? 'normal';
  if (!TEXT_SIZES.includes(text)) throw httpError(400, `${name}.text must be small, normal, large or larger`);
  return { theme, accent: accent && accent.toLowerCase(), ...(text !== 'normal' && { text }) };
}
// What's kept, read back safely (a hand-edited file can't break a page).
const appearanceOf = v => { try { return v == null ? null : cleanAppearance(v); } catch { return null; } };

function publicSettings() {
  return {
    movedTo: setting('movedTo') || null,
    publicUrl: setting('publicUrl') || null,
    publicUrlLearned: ENV_SETTINGS.publicUrl === undefined && Boolean(settings.publicUrl && settings.publicUrlLearned),
    tailscaleSignIn: setting('tailscaleSignIn'),
    tailscaleOwners: [...owners()],
    tailscaleOwnersFixed: ENV_OWNERS, // (1.7.3) from BEAM_TAILSCALE_OWNERS: Settings can't remove these
    // (1.7.3) Accounts that signed in on purpose but aren't owners: Settings offers to allow them.
    tailscaleSeen: Object.entries(settings.tailscaleSeen || {}).filter(([login]) => !owners().has(login))
      .map(([login, e]) => ({ login, since: e.since, last: e.last, devices: e.devices.map(id => devices[id]?.name).filter(Boolean) })),
    retentionDays: setting('retentionDays'),
    maxItems: setting('maxItems'),
    blockedNodes: (settings.blockedNodes || []).map(({ node, name, since, device }) => ({ node, name, since, device })),
    alerts: alertSettings(),
    stagedUpdates: stagedOn(), // (1.19) a Windows build goes to one PC first
    rollout: rolloutInfo(),
    appearance: appearanceOf(settings.appearance), // (1.27) the look for every device without its own
    weather: weatherInfo(), // (1.36) where the Weather row's page is
    locked: Object.keys(ENV_SETTINGS).filter(k => ENV_SETTINGS[k] !== undefined),
  };
}

// ---------------------------------------------------------------- network identity

// Addresses whose X-Forwarded-* headers are believed: loopback (tailscale serve, a proxy on this machine) plus
// BEAM_TRUSTED_PROXIES (Docker bridge gateways, a NAS reverse proxy…), as IPs or CIDRs.
const trustedProxies = new net.BlockList();
trustedProxies.addSubnet('127.0.0.0', 8, 'ipv4');
trustedProxies.addAddress('::1', 'ipv6');

function normalizeIp(value) {
  let s = String(value || '').trim();
  if (s.startsWith('[')) s = s.slice(1, s.includes(']') ? s.indexOf(']') : undefined);
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(s)) s = s.split(':')[0];
  // An IPv6 zone ("%eth0") cut with indexOf, never /%.*$/ (code scanning #1: it backtracks on many '%' before a line
  // break). A line break was never part of an address, as before.
  if (/[\n\r\u2028\u2029]/.test(s)) return '';
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(s)) s = s.slice(7);
  return net.isIP(s) ? s.toLowerCase() : '';
}

function addTrustedProxies(list) {
  for (const entry of String(list || '').split(',').map(s => s.trim()).filter(Boolean)) {
    if (entry === 'loopback') continue;
    const [addr, bits] = entry.split('/');
    const ip = normalizeIp(addr);
    const family = net.isIP(ip);
    const prefix = Number(bits);
    if (!family || (bits !== undefined && !(Number.isInteger(prefix) && prefix >= 0 && prefix <= (family === 6 ? 128 : 32)))) {
      log.warn(`Ignoring BEAM_TRUSTED_PROXIES entry "${entry}" (expected an IP address or CIDR)`);
      continue;
    }
    const type = family === 6 ? 'ipv6' : 'ipv4';
    if (bits === undefined) trustedProxies.addAddress(ip, type);
    else trustedProxies.addSubnet(ip, prefix, type);
  }
}
addTrustedProxies(env.BEAM_TRUSTED_PROXIES);

function isTrustedProxy(ip) {
  const family = net.isIP(ip);
  return family ? trustedProxies.check(ip, family === 6 ? 'ipv6' : 'ipv4') : false;
}

const isLoopback = ip => /^127\./.test(ip) || ip === '::1';
const peerIp = req => normalizeIp(req.socket.remoteAddress) || String(req.socket.remoteAddress || '');
const viaTrustedProxy = req => isTrustedProxy(peerIp(req)) && Boolean(req.headers['x-forwarded-for']);

// The caller's address: the socket peer, or, when that is a trusted proxy, the right-most X-Forwarded-For hop
// that isn't one (hops further left were written by the client and can't be believed).
function clientIp(req) {
  if (req._clientIp !== undefined) return req._clientIp;
  let ip = peerIp(req);
  if (isTrustedProxy(ip)) {
    const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(s => s.trim()).filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = normalizeIp(hops[i]);
      if (!hop) { ip = 'invalid'; break; }
      ip = hop;
      if (!isTrustedProxy(hop)) break;
    }
  }
  return (req._clientIp = ip);
}

function isHttps(req) {
  if (isTrustedProxy(peerIp(req))) {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (proto) return proto === 'https';
    return /\.ts\.net(:\d+)?$/i.test(req.headers.host || '');
  }
  return Boolean(req.socket.encrypted);
}

function requestHost(req) {
  const forwarded = isTrustedProxy(peerIp(req)) ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim() : '';
  return forwarded || String(req.headers.host || '');
}

const originOf = req => `${isHttps(req) ? 'https' : 'http'}://${requestHost(req)}`;

// Tailscale: machine names, whois and the address `tailscale serve` publishes. See lib/tailscale.js.
const ts = env.BEAM_TAILSCALE === 'off'
  ? { status: async () => null, serveConfig: async () => null, prefs: async () => null, whois: async () => null, ping: async () => null, source: 'off' }
  : tailscale.createClient({ socket: env.BEAM_TAILSCALE_SOCKET || '', statusTtl: FAST_TIMEOUTS ? 300 : 30_000 });
// Requests to other Beams (moves, import-from); through tailscaled's HTTP proxy when BEAM_TAILNET_PROXY is set.
const outbound = createOutbound({ proxy: env.BEAM_TAILNET_PROXY || '', isTailnetHost: host => /\.ts\.net$/i.test(host) || tailscale.isTailscaleIp(host) });
const postJson = (url, body, headers = {}, timeout = 30_000) => outbound.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), timeout });

let tsIndex = new Map(); // tailnet address -> { key, name, user, self }
let tsIndexAt = 0;
let tsRefreshing = null;
let tsSelfName = '';
let tsSelfDns = ''; // this machine's MagicDNS name (e.g. pc.tailnet.ts.net), for ownHost()
let tsFacts = new Map(); // (1.17) tailnet address -> { online, lastSeen, keyExpiry, expired, path, self } (lib/tailscale.js machineFacts)
const tsPaths = new Map(); // (1.17) machine key -> the path tailscaled last took to it: { via, lan?, relay?, at, ms?, tested? }

function refreshTailnet(force = false, fresh = false) {
  if (tsRefreshing || (!force && now() - tsIndexAt < 15_000)) return tsRefreshing || Promise.resolve();
  tsRefreshing = (fresh && ts.status.renew ? ts.status.renew() : ts.status()).then(status => { // (1.49) fresh: past the client's cache
    if (status) {
      tsIndex = tailscale.machineIndex(status);
      tsSelfName = statusText(status.Self?.HostName || '');
      tsSelfDns = String(status.Self?.DNSName || '').replace(/\.$/, '').toLowerCase();
      tsFacts = tailscale.machineFacts(status, now());
    }
    tsIndexAt = now();
    if (status) afterTailnet();
  }).catch(() => {}).finally(() => { tsRefreshing = null; });
  return tsRefreshing;
}

// (1.17) After each look at tailscaled: the paths it's using now, the devices' Tailscale state on their pages (sent
// when it changed) and the keys that are about to run out.
let tsDeviceState = '';
function afterTailnet() {
  for (const [ip, f] of tsFacts) {
    const key = tsIndex.get(ip)?.key;
    if (!f.path || !key || key !== ip) continue; // one entry per machine (its key is one of its addresses)
    const had = tsPaths.get(key);
    const same = had && had.via === f.path.via && had.lan === f.path.lan && had.relay === f.path.relay;
    tsPaths.set(key, same ? { ...had, at: now() } : { ...f.path, at: now() });
  }
  const state = JSON.stringify(Object.values(devices).map(d => [d.id, tsStateOf(tailscaleOf(d)?.ip)]));
  if (state !== tsDeviceState) {
    if (tsDeviceState) broadcastDevices();
    tsDeviceState = state;
  }
  checkTailscaleKeys();
}

// What a device's page shows about its machine: Tailscale's own online state, when it last saw it and when its key
// runs out. Nothing when tailscaled hasn't said (no Tailscale, or a machine it doesn't list).
function tsStateOf(ip) {
  const f = ip && tsFacts.get(ip);
  if (!f) return null;
  return { online: f.online, ...(f.lastSeen && { lastSeen: f.lastSeen }), keyExpiry: f.keyExpiry, ...(f.expired && { expired: true }) };
}

// ---- Tailscale keys (1.17): a machine whose key runs out drops off Tailscale until someone signs in there again; for
// this server's own machine that's every device losing Beam. Alerts two weeks and three days before, and when it has.
const TS_KEY_STAGES = { near: 1, soon: 2, expired: 3 };

function keyStageOf(expiry) {
  if (!expiry) return null;
  const left = expiry - now();
  return left <= 0 ? 'expired' : left <= 3 * 86400e3 ? 'soon' : left <= 14 * 86400e3 ? 'near' : null;
}

function keyAlertText(name, expiry, stage, isServer) {
  const days = Math.max(1, Math.ceil((expiry - now()) / 86400e3));
  const when = `${days === 1 ? 'within a day' : `in ${days} days`} (${new Date(expiry).toLocaleDateString('en-US', { month: 'long', day: 'numeric' })})`;
  if (isServer) {
    return stage === 'expired'
      ? `The Beam server's Tailscale sign-in has run out: devices can't reach Beam until you sign in to Tailscale on ${name} again`
      : `The Beam server's Tailscale sign-in runs out ${when}. Then no device can reach Beam until it's renewed: turn off key expiry for ${name} in Tailscale's admin console`;
  }
  return stage === 'expired'
    ? `${name}'s Tailscale sign-in has run out, so it can't reach Beam: sign in to Tailscale on it again`
    : `${name}'s Tailscale sign-in runs out ${when}: turn off key expiry for it in Tailscale's admin console, or sign in to Tailscale on it again`;
}

// holder[field] remembers { expiry, stage } so each stage alerts once per key; a new or endless key starts over.
function keyAlert(holder, field, expiry, name, deviceId, isServer) {
  const stage = keyStageOf(expiry);
  const had = holder[field];
  if (!stage) {
    if (!had) return false;
    delete holder[field];
    return true;
  }
  if (had && had.expiry === expiry && TS_KEY_STAGES[had.stage] >= TS_KEY_STAGES[stage]) return false;
  holder[field] = { expiry, stage };
  const text = keyAlertText(name, expiry, stage, isServer);
  if (alertSettings().tailscaleKey) raiseAlert('tailscaleKey', deviceId, 'warn', text);
  else log.warn(text);
  return true;
}

function checkTailscaleKeys() {
  const self = [...tsFacts.values()].find(f => f.self);
  if (self && keyAlert(settings, 'tailscaleKeyAlert', self.keyExpiry, tsSelfName || os.hostname(), null, true)) persistSettings();
  // One alert per machine, named after its Beam app (a browser on the same machine shares its key).
  const byMachine = new Map();
  for (const d of Object.values(devices)) {
    const ip = tailscaleOf(d)?.ip;
    const f = ip && tsFacts.get(ip);
    if (!f || f.self) continue;
    const key = tsIndex.get(ip)?.key || ip;
    const had = byMachine.get(key);
    if (!had || (!APP_PLATFORMS.has(had.platform) && APP_PLATFORMS.has(d.platform))) byMachine.set(key, d);
  }
  let changed = false;
  for (const d of byMachine.values()) {
    if (keyAlert((d.alerted ||= {}), 'tailscaleKey', tsFacts.get(tailscaleOf(d).ip).keyExpiry, d.name, d.id, false)) changed = true;
  }
  if (changed) persistDevices();
}

let ownIps = { at: 0, set: new Set() };
function isOwnAddress(ip) {
  if (now() - ownIps.at > 60_000) {
    ownIps = { at: now(), set: new Set(Object.values(os.networkInterfaces()).flat().map(a => normalizeIp(a.address)).filter(Boolean)) };
  }
  return ownIps.set.has(ip) || tsIndex.get(ip)?.self === true;
}

// Which physical machine a request came from, for linking a browser to the app on the same machine. Only
// addresses that pin down one machine count: Tailscale addresses (one machine each; its IPv4 and IPv6 share a
// key) and the server itself. LAN, Docker and proxy addresses are shared or reused, so they give null.
function machineOf(req) {
  const peer = peerIp(req);
  if (isLoopback(peer) && !viaTrustedProxy(req)) {
    return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host || '') ? 'host' : null;
  }
  const ip = clientIp(req);
  if (isOwnAddress(ip)) return 'host';
  if (!tailscale.isTailscaleIp(ip)) return null;
  const known = tsIndex.get(ip);
  if (!known && now() - tsIndexAt > 15_000) refreshTailnet();
  return known ? known.key : ip;
}

function machineName(req) {
  const machine = machineOf(req);
  if (machine === 'host') return tsSelfName || os.hostname();
  return tsIndex.get(clientIp(req))?.name || null;
}

// Tailscale serve vouches for the caller (Tailscale-User-Login), but only on requests it forwarded itself:
// they come from this machine's loopback, from a Tailscale address, and not through Funnel.
function identityFromHeaders(req) {
  const raw = req.headers['tailscale-user-login'];
  if (!raw || Array.isArray(raw)) return null;
  if (!isLoopback(peerIp(req)) || req.headers['tailscale-funnel-request']) return null;
  const ip = clientIp(req);
  if (!tailscale.isTailscaleIp(ip)) return null;
  const login = normalizeLogin(tailscale.decodeHeaderWords(raw));
  if (!login || /[\s\u0000-\u001f]/.test(login)) return null;
  return { login, name: cleanName(tailscale.decodeHeaderWords(req.headers['tailscale-user-name'] || '')), ip };
}

// The header identity, believed only when `tailscale whois` confirms that address belongs to that login (1.7.2: no
// answer used to count as yes, so a request that only looked like tailscale serve's was believed while tailscaled
// was unreachable). Unconfirmed or contradicted: rejected (automatic sign-in waits; passwords and approvals work).
async function verifiedIdentity(req) {
  const header = identityFromHeaders(req);
  if (!header) return null;
  const who = await ts.whois(header.ip);
  if (!who?.login) {
    log.warn(`Ignored a Tailscale identity: tailscale whois couldn't confirm who ${header.ip} is`);
    return { ...header, mismatch: true, unconfirmed: true };
  }
  if (who.login !== header.login) {
    log.warn(`Ignored a Tailscale identity: the headers say ${header.login} but tailscale whois says ${header.ip} belongs to ${who.login}`);
    return { ...header, mismatch: true };
  }
  return { ...header, node: who.node || tsIndex.get(header.ip)?.name || null, tsNode: nodeOf(who, header.ip) };
}

// Automatic sign-in (Tailscale identity, or a Beam app on the same machine) only at this Beam's own addresses (1.7.2):
// a page on another name pointed at this server (DNS rebinding) must not get a sign-in just because its browser runs
// on the right machine. IP addresses can't be rebound; names must be this machine's, its tailnet name, or an address
// Beam knows (its public address, ones seen through tailscale serve).
// (2026-11-05, the user's review M19) Both the address the proxy says (X-Forwarded-Host) and the request's own Host
// header: a page in a browser on this PC whose name was rebound to 127.0.0.1 can set the first, never the second.
async function ownHost(req) {
  return (await ownHostName(requestHost(req))) && (await ownHostName(String(req.headers.host || '')));
}

async function ownHostName(name) {
  const raw = String(name).trim().toLowerCase();
  const host = raw.startsWith('[') ? raw.slice(1, raw.indexOf(']')) : raw.replace(/:\d+$/, '');
  if (!host) return false;
  if (net.isIP(host) || host === 'localhost') return true;
  if (!tsSelfDns && ts.source !== 'off') await refreshTailnet(true);
  const own = new Set([os.hostname().toLowerCase(), `${os.hostname().toLowerCase()}.local`, tsSelfName.toLowerCase(), tsSelfDns]);
  for (const u of [setting('publicUrl'), serveUrlCache]) { try { if (u) own.add(new URL(u).hostname.toLowerCase()); } catch {} }
  for (const h of settings.knownHosts || []) own.add(String(h).toLowerCase().replace(/:\d+$/, ''));
  own.delete('');
  return own.has(host);
}

// The Tailscale machine behind an address: its StableID when whois knows it, else its name and addresses.
function nodeOf(who, ip) {
  const known = tsIndex.get(ip);
  const ips = new Set([ip, ...(who?.ips || [])]);
  if (known) for (const [addr, entry] of tsIndex) if (entry.key === known.key) ips.add(addr);
  const name = who?.node || known?.name || ip;
  return { node: who?.stableId || known?.id || `name:${name}`, name, ips: [...ips] };
}

// Devices remember the Tailscale machine they signed in from, so removing a device also stops that machine from
// signing straight back in with Tailscale (settings.blockedNodes). The password and approvals still work.
function rememberNode(deviceId, node) {
  const device = devices[deviceId];
  if (!device || !node || (device.tsNode?.node === node.node && device.tsNode.ips?.length === node.ips.length)) return;
  device.tsNode = node;
  persistDevices();
}

function nodeBlocked(node, ip) {
  return (settings.blockedNodes || []).some(b => (node && b.node === node.node) || b.ips?.includes(ip));
}

function blockNodesOf(deviceIds, { except = null, reason }) {
  const blocked = (settings.blockedNodes ||= []);
  let added = 0;
  for (const id of deviceIds) {
    const node = devices[id]?.tsNode;
    if (!node || (except && (node.node === except.node || node.ips?.some(ip => except.ips?.includes(ip))))) continue;
    if (blocked.some(b => b.node === node.node)) continue;
    blocked.push({ node: node.node, name: node.name, ips: node.ips, since: now(), device: devices[id]?.name || id });
    log.info(`Tailscale machine ${node.name} may no longer sign in automatically (${reason}); unblock it in Settings`);
    added++;
  }
  if (added) {
    persistSettings();
    broadcast('settings', publicSettings());
  }
}

// The caller's own Tailscale machine, so blocking never locks out the device doing the blocking. On the server
// itself that is the server's own machine, with all of its addresses.
function callerNode(req) {
  const ip = clientIp(req);
  isOwnAddress(ip); // refreshes the list of this machine's addresses
  if (machineOf(req) === 'host') {
    const selfIp = [...tsIndex].find(([, entry]) => entry.self)?.[0];
    const node = selfIp ? nodeOf(null, selfIp) : { node: 'host', name: 'this computer', ips: [] };
    return { ...node, ips: [...new Set([...node.ips, ...ownIps.set])] };
  }
  return tailscale.isTailscaleIp(ip) ? nodeOf(null, ip) : null;
}

function describeWhereSync(req) {
  const ip = clientIp(req);
  if (machineOf(req) === 'host') return 'this computer (the Beam server)';
  const known = tsIndex.get(ip);
  return known?.name ? `${known.name} (${ip})` : ip;
}

// A friendly "where is this coming from" for sign-in prompts: machine name, address and Tailscale account.
async function describeRequester(req) {
  const ip = clientIp(req);
  if (machineOf(req) === 'host') return { where: 'this computer (the Beam server)', tailscale: null };
  if (!tsIndex.has(ip)) await Promise.race([refreshTailnet(), sleep(3000)]);
  const header = identityFromHeaders(req);
  const who = tailscale.isTailscaleIp(ip) ? await Promise.race([ts.whois(ip), sleep(3000).then(() => null)]) : null;
  const node = who?.node || tsIndex.get(ip)?.name || null;
  const user = who?.login || header?.login || tsIndex.get(ip)?.user || null;
  const place = node ? `${node} (${ip})` : ip;
  return { where: user ? `${place} · ${user}` : place, tailscale: node || user ? { node, user } : null };
}

// ---------------------------------------------------------------- tokens & auth

let masterTid = '';
let tidIndex = new Map(); // first 16 hex of sha256(sha256(secret)) -> sha256(secret), for /api/hello proofs

function tidOf(h1) {
  return sha256hex(h1).slice(0, 16);
}

// (1.30.2, the review's speed item 8) Each token's id is worked out once: every sign-in made or removed hashed them all.
const tidOfHash = new Map(); // token hash (hex) -> its tid
function indexTokens() {
  masterTid = KEY ? tidOf(sha256raw(KEY)) : '';
  const hashes = Object.keys(tokenStore.tokens);
  const keep = new Set(hashes);
  for (const h of tidOfHash.keys()) if (!keep.has(h)) tidOfHash.delete(h);
  tidIndex = new Map(hashes.map(hash => {
    let tid = tidOfHash.get(hash);
    if (!tid) tidOfHash.set(hash, (tid = tidOf(Buffer.from(hash, 'hex'))));
    return [tid, Buffer.from(hash, 'hex')];
  }));
}

function keyMatches(candidate) {
  if (typeof candidate !== 'string' || !candidate || !KEY) return false;
  return crypto.timingSafeEqual(sha256raw(candidate), sha256raw(KEY));
}

function newTokenRecord({ device = null, via, session = false, scope = null, origin = null, platform = null, keyHash = null, claimed = false, trusted = false, work = false }) {
  // (1.25) trusted: made on purpose (see isTrusted); every sign-in made from 1.25 on says so either way
  // (1.46) work: a work PC's sign-in, never trusted (see workOf)
  const record = { device, created: now(), lastUsed: now(), via, user: 'owner', role: 'owner', trusted: Boolean(trusted) && !work };
  if (work) record.work = true;
  if (session) record.session = true;
  if (scope) record.scope = scope;
  if (origin && origin !== via) record.origin = origin;
  if (platform) record.platform = platform;
  if (keyHash) record.keyHash = keyHash; // key-bound: made or used with the device's key
  if (claimed) record.claimed = true; // made by Tailscale identity for a device that already existed
  return record;
}

// How a sign-in was first made: its own `via`, or for a token made from another sign-in (a link that uses a
// device's token, a sign-out of the others) that one's origin. Remote control refuses 'autopair' (see rcIneligible).
const tokenOrigin = t => t?.origin || t?.via || null;
// The platform a sign-in was made for: a Beam app's ('windows', 'android', 'cli'…) or a browser's ('web'). A link
// or sign-out made from a sign-in keeps its platform. Tokens from before 1.6 count as a browser's until a Beam app
// uses one for its own requests (see handle).
const tokenPlatform = t => t?.platform || 'web';
const validPlatform = v => (typeof v === 'string' && /^[a-z]{2,12}$/.test(v) ? v : '');

// Device keys (1.6): the Beam app for Windows keeps a secret per installation and Windows account (32 random bytes,
// DPAPI-protected) and sends it as X-Beam-Device-Key on its own requests. The server keeps its SHA-256 with the
// device (keyHash), trusted on first use. From then on the device's bearer requests must carry it, a sign-in that
// names the device without it gets a device of its own, and remote control takes only sign-ins used with it. So
// another Windows account (or program) on the same machine can't pass for that app.
const DEVICE_KEY = /^[A-Za-z0-9_-]{43}$/;
function deviceKeyOf(req) {
  const v = req.headers['x-beam-device-key'];
  return typeof v === 'string' && DEVICE_KEY.test(v) && Buffer.from(v, 'base64url').length === 32 ? sha256hex(v) : null;
}

// A sign-in token made or used with its device's current key.
const keyBound = t => Boolean(t?.keyHash) && devices[resolveAlias(t.device || '')]?.keyHash === t.keyHash;

// (1.25, security review 2026-10-13 R-1) A sign-in made on purpose: with the password, the master key, a pairing link
// or an approval from a trusted sign-in, or approved on a trusted device later (PUT /api/devices/{id}/trust). Tailscale's
// automatic sign-in never is, whatever app it says it is: any program on any of the owner's machines (another Windows
// account, a process on a Pi, any app on the phone, whose traffic Tailscale carries) gets one. Remote control, apps,
// the phone's notifications, the password, moves and signing the others out need it. Sign-ins from before 1.25 kept
// what they could do (grandfatherTrust).
const isTrusted = auth => auth?.via === 'master' || (auth?.via === 'token' && auth.token?.trusted === true);
const hasLiveSignIn = id => Object.values(tokenStore.tokens).some(t => t.device && resolveAlias(t.device) === id && !tokenExpired(t));
// "<device id>|<platform>" of every device with a trusted sign-in of its own kind (an app's own, a browser's own; a
// browser merged into an app is another kind): what the devices list says, and what approving a device approves.
const trustedDevices = () => new Set(Object.values(tokenStore.tokens).filter(t => t.trusted === true && t.device && !t.scope).map(t => `${resolveAlias(t.device)}|${tokenPlatform(t)}`));
const notTrusted = what => httpError(403, `This device can’t ${what} until it’s approved: in Beam on your phone or one of your PCs, open Settings → Devices and let it (“Can control PCs and install apps”), or sign in here with the password, a pairing link or an approval`, { reason: 'trusted' });

// Sign-ins from before 1.25 (no `trusted` yet) keep what they could do then, as remote control counted them
// (rcSignInOk): the Windows app's key-bound one, the Android app's however it was made, anything made with the
// password, a link, an approval or the key (the CLI's too); not a Linux computer's (the user, 2026-10-13: the Pi is only
// ever controlled, never controls), nor a browser's made by Tailscale or by a Beam app on its machine. Once, at load.
function grandfatherTrust() {
  const before = t => {
    const platform = tokenPlatform(t);
    if (platform === 'windows') return keyBound(t);
    if (platform === 'android') return tokenOrigin(t) !== 'autopair';
    if (platform === 'linux') return false;
    return RC_EXPLICIT.has(tokenOrigin(t));
  };
  let kept = 0, not = 0;
  for (const t of Object.values(tokenStore.tokens)) {
    if (typeof t.trusted === 'boolean') continue;
    t.trusted = before(t) && devices[resolveAlias(t.device || '')]?.platform !== 'linux';
    t.trusted ? kept++ : not++;
  }
  if (!kept && !not) return;
  persistTokens();
  log.info(`Sign-ins from before 1.25: ${kept} trusted (they could control PCs), ${not} not (automatic ones, a Linux computer's): approve one in Settings → Devices`);
}

// A Windows app's sign-in shows its device's key on this request (remote control asks for it even from the app's own
// pages, cookie requests included: a copied sign-in alone can't control anything). True for every other sign-in.
function windowsKeyShown(auth, req) {
  if (auth?.via !== 'token' || tokenPlatform(auth.token) !== 'windows') return true;
  const keyHash = devices[resolveAlias(auth.token.device || '')]?.keyHash;
  return Boolean(keyHash) && deviceKeyOf(req) === keyHash;
}

// A sign-in that names an existing device with a device key gets that id only with the key (keyHash, from the
// request); any other gets an id of its own. How the sign-in was made is for the log. (1.25, security review R-1) A
// sign-in that isn't trusted doesn't take over a device without a key that has a trusted sign-in (the phone, a Linux
// computer, a browser): naming its id, which every signed-in device can see, it gets an id of its own. (2026-11-05, the
// user's review H1) Nor one that has any sign-in at all: a device not approved yet (a new tablet, a browser) was taken
// that way, and approving the device then approved the sign-in that had taken it. `own`: a link the device made for
// itself (the Android app's page sign-in).
function claimableId(id, keyHash, how, trusted = true, own = false) {
  if (!id) return id;
  const d = devices[resolveAlias(id)];
  if (d && !d.keyHash && !trusted && !own && hasLiveSignIn(d.id)) {
    logOnce(`claim-trust ${d.id}`, `A sign-in (${how}) that isn't trusted named the device id of ${d.name}, which has a sign-in already: it gets a device of its own`,
      n => `${n} more sign-in${n === 1 ? '' : 's'} that aren't trusted named the device id of ${d.name}`);
    return crypto.randomBytes(12).toString('hex');
  }
  if (!d?.keyHash || keyHash === d.keyHash) return id;
  logOnce(`claim ${d.id}`, `A sign-in (${how}) named the device id of ${d.name} without its device key: it gets a device of its own`,
    n => `${n} more sign-in${n === 1 ? '' : 's'} named the device id of ${d.name} without its device key`);
  return crypto.randomBytes(12).toString('hex');
}

// A request (bearer) with a device key: the first key that the device's own Windows app shows is trusted (not one from
// a Tailscale sign-in that took over an existing device); a token used with the key becomes key-bound.
function deviceKeySeen(auth, device, keyHash, req, url) {
  if (!device.keyHash) {
    const keyed = ['windows', 'work'].includes(device.platform) ? device.platform : null; // (1.46: the work agent too)
    const own = auth.via === 'master' || (auth.via === 'token' && tokenPlatform(auth.token) === keyed && !auth.token.claimed);
    if (!keyed || !own || explicitPlatform(req, url) !== keyed) return;
    device.keyHash = keyHash;
    persistDevices();
    log.info(`${device.name}'s Beam app proves itself with its device key from now on`);
  }
  if (auth.via === 'token' && device.keyHash === keyHash && auth.token.keyHash !== keyHash && resolveAlias(auth.token.device || '') === device.id) {
    auth.token.keyHash = keyHash;
    persistTokens();
  }
}

// The platform a sign-in request says it comes from: an app's (client: 'app') or a browser's.
function signInPlatform(req, url, body) {
  if (body.client !== 'app') return 'web';
  const p = validPlatform(body.platform) || explicitPlatform(req, url);
  return p && p !== 'web' ? p : 'other';
}

// Issues a device token (the opaque secret clients store as their `key`).
function issueToken(options) {
  const token = randomSecret('bt_');
  tokenStore.tokens[sha256hex(token)] = newTokenRecord(options);
  indexTokens();
  persistTokens();
  return token;
}

// Clients that still use the master key are offered their own token: the same one every time for a device (so
// parallel requests agree), derived from the master key so nothing secret needs storing.
// (1.7.3, audit B-15) Once one is revoked, the device's next one is a different value (migrationGen): a copy of the
// revoked one mustn't come back to life when the master key is next used for that device.
function migrationToken(deviceId) {
  const gen = tokenStore.migrationGen?.[deviceId] || 0;
  return 'bt_' + crypto.createHmac('sha256', KEY).update(gen ? `device-token:${deviceId}:${gen}` : `device-token:${deviceId}`).digest('base64url');
}

// Session sign-ins end after 12 h without use; one approved for a move (1.7.3) two days after it was made at most
// (it's revoked sooner, when the move is done or called off); a browser's (not a Beam app's) after half a year
// without use (1.7.3, audit S-34: like Family's sessions; on the tailnet a browser signs itself back in).
const MOVE_TOKEN_MS = 48 * 3600e3;
const WEB_IDLE_MS = 180 * 24 * 3600e3;
const expiryOf = t => {
  const idle = now() - (t.lastUsed || t.created || 0);
  if (t.session && idle > SESSION_IDLE_MS) return 'session expired';
  if (t.scope === 'move' && now() - (t.created || 0) > MOVE_TOKEN_MS) return 'a move sign-in expired';
  if (tokenPlatform(t) === 'web' && idle > WEB_IDLE_MS) return 'a browser unused for half a year';
  return null;
};
const tokenExpired = t => expiryOf(t) !== null;
const revokeMoveTokens = reason => revokeTokens((h, t) => t.scope === 'move', reason);

function revokeTokens(predicate, reason) {
  const gone = Object.keys(tokenStore.tokens).filter(hash => predicate(hash, tokenStore.tokens[hash]));
  if (!gone.length) return 0;
  const records = gone.map(h => tokenStore.tokens[h]);
  const devicesAffected = new Set(records.map(t => t.device).filter(Boolean));
  for (const hash of gone) delete tokenStore.tokens[hash];
  for (const t of records) {
    const id = t.via === 'migration' ? t.mid || t.device : null; // (mid: the id its value came from, merges aside)
    if (id && DEVICE_ID.test(id)) (tokenStore.migrationGen ||= {})[id] = (tokenStore.migrationGen[id] || 0) + 1;
  }
  indexTokens();
  persistTokens();
  endRcSessionsOfTokens(gone, records); // while their streams can still hear it
  const set = new Set(gone);
  for (const c of clients) if (c.tokenHash && set.has(c.tokenHash)) c.res.end();
  for (const [id, s] of signinStreams) if (set.has(s.hash)) signinDrop(id, 'its sign-in was revoked'); // (1.57)
  log.info(`Revoked ${gone.length} sign-in${gone.length > 1 ? 's' : ''} (${reason})${devicesAffected.size ? ': ' + [...devicesAffected].map(nameOf).join(', ') : ''}`);
  return gone.length;
}

// A pairing token (from /api/pair) that an app uses directly becomes that app's device token.
function redeemPairing(hash, req) {
  const pairing = tokenStore.pairing[hash];
  if (!pairing || pairing.expires < now()) return null;
  delete tokenStore.pairing[hash];
  const key = deviceKeyOf(req);
  const trusted = pairing.trusted === true; // (1.25: as trusted as the sign-in that made the link)
  const raw = claimableId(rawDeviceIdOf(req, new URL(req.url, 'http://beam')), key, 'pairing link', trusted);
  tokenStore.tokens[hash] = newTokenRecord({
    device: raw ? resolveAlias(raw) : null, via: 'pairing', platform: explicitPlatform(req, new URL(req.url, 'http://beam')) || 'other',
    keyHash: raw && key && devices[resolveAlias(raw)]?.keyHash === key ? key : null, trusted, work: pairing.work === true,
  });
  indexTokens();
  persistTokens();
  log.info(`Signed in ${raw ? nameOf(resolveAlias(raw)) : 'a new device'} with a pairing link from ${describeWhereSync(req)}`);
  return tokenStore.tokens[hash];
}

// Who is calling: the master key (legacy, admin) or a device token. Every auth decision goes through here, so
// roles and scopes can be added later without touching the routes. user/role are reserved: always "owner".
function authOf(req) {
  if (req._auth !== undefined) return req._auth;
  const header = String(req.headers.authorization || '');
  // Cookies (audit S-10): `__Host-beam_key` (host-only, so another machine of the tailnet can't plant it); the legacy
  // `beam_key` only over plain http (this PC's own app on localhost: `__Host-` cookies need https). (1.11.1, step 3:
  // over https the old name isn't read any more; 1.7.7 had moved every page over, and none had used it since.)
  const candidates = [];
  if (/^bearer\s/i.test(header)) candidates.push([header.slice(7).trim(), 'bearer']);
  else {
    const cookies = parseCookies(req);
    if (cookies[HOST_COOKIE]) candidates.push([cookies[HOST_COOKIE], 'cookie', HOST_COOKIE]);
    if (cookies.beam_key && !isHttps(req)) candidates.push([cookies.beam_key, 'cookie', 'beam_key']);
  }
  req._authPresented = candidates.length > 0;
  let auth = null;
  for (const [secret, source, name] of candidates) {
    if (secret && (auth = authBySecret(secret, source, req))) {
      auth.cookie = name;
      break;
    }
  }
  return (req._auth = auth);
}

const HOST_COOKIE = '__Host-beam_key';

function authBySecret(secret, source, req) {
  if (keyMatches(secret)) return { via: 'master', tokenId: null, hash: null, token: null, deviceId: null, user: 'owner', role: 'owner', scope: null, source };
  const hash = sha256hex(secret);
  let record = tokenStore.tokens[hash] || (secret.startsWith('bp_') ? redeemPairing(hash, req) : null);
  if (record && tokenExpired(record)) {
    revokeTokens(h => h === hash, expiryOf(record));
    record = null;
  }
  if (!record) return null;
  return {
    via: 'token', tokenId: hash.slice(0, 12), hash, token: record,
    deviceId: record.device ? resolveAlias(record.device) : null,
    user: record.user || 'owner', role: record.role || 'owner', scope: record.scope || null, session: Boolean(record.session), source,
  };
}

const tokenSavedAt = new Map();
function touchToken(auth) {
  if (auth?.via !== 'token') return;
  auth.token.lastUsed = now();
  // lastUsed only needs to be roughly right on disk (it drives session expiry after 12 h idle).
  if (now() - (tokenSavedAt.get(auth.hash) || 0) > 10 * 60e3) {
    tokenSavedAt.set(auth.hash, now());
    persistTokens();
  }
}

// Over https the sign-in is HOST_COOKIE (1.7.7) and the old `beam_key` is cleared; plain http (this PC itself) keeps
// `beam_key`, as `__Host-` cookies need https.
function authCookie(req, value, { session = false, clear = false } = {}) {
  const age = clear ? '; Max-Age=0' : session ? '' : `; Max-Age=${10 * 365 * 86400}`;
  if (!isHttps(req)) return `beam_key=${encodeURIComponent(value)}; Path=/${age}; HttpOnly; SameSite=Lax`;
  return [`${HOST_COOKIE}=${encodeURIComponent(value)}; Path=/${age}; HttpOnly; SameSite=Lax; Secure`, 'beam_key=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure'];
}

// Browsers attach cookies to requests from any page of the same *site*, and every *.ts.net machine of a tailnet
// is the same site (ts.net is on the Public Suffix List). So cookie-authenticated changes must come from Beam's
// own pages: the browser says so (Sec-Fetch-Site), or the Origin matches, or the request carries a header only
// Beam's own scripts set.
function csrfOk(req) {
  const site = req.headers['sec-fetch-site'];
  if (site === 'same-origin' || site === 'none') return true;
  if (req.headers.origin) return originMatches(req);
  return Boolean(req.headers['x-beam-device-id']);
}

// For the sign-in endpoints that set a cookie but need no credentials (login, autopair, logout, the sign-in
// poll): refuse what a browser marks as cross-site. Native apps send neither header and are fine.
function crossSiteBrowser(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site !== 'same-origin' && site !== 'none';
  return Boolean(req.headers.origin) && !originMatches(req);
}

// (audit 2026-10-11 S-1) The whole origin: scheme, host and port, a port the Host leaves out (behind tailscale serve)
// being the request's own scheme's, never the Origin's (another port of the same name, Beam Family's :8443 say, is
// another site's page).
function originMatches(req) {
  try {
    const o = new URL(req.headers.origin);
    const want = `${o.protocol}//${o.hostname}:${o.port || (o.protocol === 'https:' ? '443' : '80')}`.toLowerCase();
    const scheme = isHttps(req) ? 'https:' : 'http:';
    const port = scheme === 'https:' ? '443' : '80';
    return [requestHost(req), String(req.headers.host || '')].some(h => {
      const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(h.trim());
      return m && `${scheme}//${m[1]}:${m[2] || port}`.toLowerCase() === want;
    });
  } catch {
    return false;
  }
}

// Sliding-window counters for sign-in attempts and bad credentials.
class Limiter {
  constructor(limit, windowMs, lockMs = 0) {
    Object.assign(this, { limit, windowMs, lockMs, map: new Map() });
  }

  entry(key) {
    let e = this.map.get(key);
    if (!e) this.map.set(key, (e = { times: [], until: 0 }));
    e.times = e.times.filter(t => now() - t < this.windowMs);
    return e;
  }

  blocked(key) {
    const e = this.entry(key);
    return e.until > now() || (!this.lockMs && e.times.length >= this.limit);
  }

  hit(key) {
    const e = this.entry(key);
    e.times.push(now());
    if (this.lockMs && e.times.length >= this.limit) e.until = now() + this.lockMs;
  }

  reset(key) {
    this.map.delete(key);
  }

  retryAfter(key) {
    const e = this.entry(key);
    return Math.max(1, Math.ceil(((e.until > now() ? e.until : (e.times[0] || now()) + this.windowMs) - now()) / 1000));
  }

  prune() {
    for (const [k, e] of this.map) if (e.until < now() && e.times.every(t => now() - t >= this.windowMs)) this.map.delete(k);
  }
}

const passwordIp = new Limiter(5, 5 * 60e3, 5 * 60e3);
const passwordGlobal = new Limiter(30, 10 * 60e3);
const badSecrets = new Limiter(30, 5 * 60e3, 5 * 60e3);
const loginRequestRate = new Limiter(10, 60e3);
const autopairRate = new Limiter(10, 10 * 60e3); // (2026-11-05, M20) automatic sign-ins per Tailscale machine
const wakeRate = new Limiter(6, 60e3); // (2026-11-05, M22) wakes per asking device

// ---------------------------------------------------------------- devices

const presence = new Map(); // device id -> { web, app }: open event streams by kind

const presenceOf = id => presence.get(id) || { web: 0, app: 0 };
const isOnline = id => { const p = presence.get(id); return Boolean(p && p.web + p.app > 0); };
const appOnline = id => (presence.get(id)?.app || 0) > 0;
const resolveAlias = id => aliases[id] || id;
const nameOf = id => devices[id]?.name || id;

function rawDeviceIdOf(req, url) {
  const id = req.headers['x-beam-device-id'] || url.searchParams.get('device') || parseCookies(req).beam_device_id || '';
  return DEVICE_ID.test(id) ? id : null;
}

// The calling device's id: the one its token is bound to, else the id it sends; merges are followed. (1.23.1) Including
// one this very request made: a browser joining the Linux or Windows app on its machine got its old id back in that
// answer's body (/api/me `you`) while X-Beam-You said the app's, and the page took the old one again ("This device:
// Chrome on raspberrypi" in the Pi's menu window).
function deviceIdOf(req, url) {
  const auth = authOf(req);
  if (auth?.deviceId) return resolveAlias(auth.deviceId);
  const raw = rawDeviceIdOf(req, url);
  return raw && resolveAlias(raw);
}

// The name the client sent ('' if none).
function deviceNameOf(req, url) {
  let name = req.headers['x-beam-device'];
  if (name) { try { name = decodeURIComponent(name); } catch {} }
  else name = url.searchParams.get('name') || parseCookies(req).beam_device || '';
  return cleanName(name);
}

// Beam apps; a browser on the same machine as one of these is linked to it.
const APP_PLATFORMS = new Set(['windows', 'android', 'ios', 'mac', 'linux', 'cli', 'work']); // (1.46: work, Beam's work agent)
// Apps a person installs; only these count for "the app was reinstalled" (never the CLI, which can run anywhere).
const GUI_PLATFORMS = new Set(['windows', 'android', 'ios', 'mac', 'linux']);

// The platform the client says it is ('' when it doesn't). Clients that don't say count as browsers only when
// they use the browser cookie; scripts, curl and Shortcuts (bearer key) are 'other' and never linked.
function explicitPlatform(req, url) {
  const p = String(req.headers['x-beam-platform'] || url.searchParams.get('platform') || '').toLowerCase();
  return /^[a-z]{2,12}$/.test(p) ? p : '';
}

function platformOf(req, url) {
  return explicitPlatform(req, url) || (authOf(req)?.source === 'bearer' || /^bearer\s/i.test(req.headers.authorization || '') ? 'other' : 'web');
}

// Which user account on its machine an app runs under (X-Beam-Profile, a hash the app derives; optional). Two
// Windows accounts on one shared PC are two devices, so a new one must never be taken for a reinstall of the other.
function profileOf(req, url) {
  const p = String(req.headers['x-beam-profile'] || url.searchParams.get('profile') || '');
  return /^[A-Fa-f0-9]{8,64}$/.test(p) ? p.toLowerCase() : '';
}

// Registers the calling device (or refreshes its name, platform and last-seen time).
// (1.23.4, audit) lastSeen alone is saved at most every 10 minutes, as tokens' lastUsed (it was every minute while
// any device was active); a stop saves it (shutdown).
const DEVICE_SEEN_SAVE_MS = 10 * 60e3;
let lastDeviceSave = 0;
function touchDevice(req, url) {
  const id = deviceIdOf(req, url);
  if (!id) return null;
  const sentName = deviceNameOf(req, url);
  const platform = platformOf(req, url);
  let device = devices[id];
  const isNew = !device;
  if (isNew) {
    device = devices[id] = { id, name: sentName || 'Unknown device', platform, firstSeen: now(), lastSeen: 0, user: 'owner' };
    markInitialized();
  }
  device.lastSeen = now();
  // A browser signed in "for this session only" is forgotten when that session ends (apps never are).
  const becameTemporary = Boolean(authOf(req)?.session && !APP_PLATFORMS.has(device.platform) && !device.temporary);
  if (becameTemporary) device.temporary = true;
  // A browser linked to the app on its machine shares the app's identity but must never rename or re-platform it.
  if (platform === 'web' && APP_PLATFORMS.has(device.platform)) return device;
  let name = sentName || device.name;
  // (1.23.2) Renamed in Beam for Linux's window (putDeviceName): that name, until the app says it too.
  const named = Boolean(device.renaming) && name === device.renaming;
  if (named) delete device.renaming;
  else if (device.renaming) name = device.renaming;
  const nextPlatform = explicitPlatform(req, url) || (isNew ? platform : device.platform);
  const changed = isNew || named || device.name !== name || device.platform !== nextPlatform;
  const profile = APP_PLATFORMS.has(nextPlatform) ? profileOf(req, url) : '';
  const newProfile = Boolean(profile) && device.profile !== profile;
  if (profile) device.profile = profile;
  const appVersion = APP_PLATFORMS.has(nextPlatform) ? appVersionOf(req, url) : '';
  const newVersion = Boolean(appVersion) && device.appVersion !== appVersion;
  if (newVersion) {
    log.info(`${name} ${device.appVersion ? `now runs Beam ${appVersion} (was ${device.appVersion})` : `runs Beam ${appVersion}`}`);
    device.appVersion = appVersion;
    // An update that didn't install there is over once it runs that version or a later one.
    if (device.status?.update && versionAtLeast(appVersion, device.status.update.version)) delete device.status.update;
    pilotRuns(device); // (1.19) the PC trying a new build first now runs it
  }
  device.name = name;
  device.platform = nextPlatform;
  device.machine = machineOf(req);
  delete device.ip;
  if (changed || newProfile || newVersion || becameTemporary || now() - lastDeviceSave > DEVICE_SEEN_SAVE_MS) {
    lastDeviceSave = now();
    persistDevices();
  }
  if (changed) broadcastDevices();
  noteSharedAddress(req, device);
  return linkSameMachine(device, isTrusted(authOf(req)));
}

// A browser and a Beam app on the same machine are one device: the browser is merged into the app.
const unmergedNoted = new Set(); // (audit S-2) "old>new" device pairs already logged as not a reinstall
function linkSameMachine(device, trustedCaller = false) {
  if (!device.machine || device.temporary) return device; // a borrowed browser stays separate and temporary
  const recent = d => now() - d.lastSeen < 14 * 86400e3;
  const sameMachine = d => d.id !== device.id && d.machine === device.machine && recent(d);
  if (device.platform === 'web') {
    const app = Object.values(devices)
      .filter(d => sameMachine(d) && APP_PLATFORMS.has(d.platform))
      .sort((a, b) => (GUI_PLATFORMS.has(b.platform) - GUI_PLATFORMS.has(a.platform)) || (b.lastSeen - a.lastSeen))[0];
    if (app) {
      mergeDevice(device.id, app.id, 'same machine');
      return app;
    }
  } else if (APP_PLATFORMS.has(device.platform)) {
    for (const web of Object.values(devices).filter(d => sameMachine(d) && d.platform === 'web' && !d.temporary)) mergeDevice(web.id, device.id, 'same machine');
    // A reinstalled (or re-paired) app comes back with a new id: an older app of the same kind on this machine
    // whose app isn't connected any more is that same device, so its history moves to the new id. A browser tab
    // still open as the old app doesn't count, and neither does an app of another user account on this machine.
    // (audit S-2) Only when both apps say which account they're for (X-Beam-Profile) and it's the same one: an app that
    // never said could be another Windows account's. Such a near miss is logged rather than merged.
    if (GUI_PLATFORMS.has(device.platform)) {
      const looksReplaced = d => sameMachine(d) && d.platform === device.platform && !appOnline(d.id) && d.firstSeen < device.firstSeen;
      for (const old of Object.values(devices).filter(looksReplaced)) {
        // (2026-11-05, the user's review M3) and only for a trusted sign-in: X-Beam-Profile is computable by another account
        // on that machine, so an untrusted one could take a PC's device (its tokens, history, sessions) by naming it
        if (old.profile && device.profile && old.profile === device.profile && trustedCaller) mergeDevice(old.id, device.id, 'reinstalled app');
        else if (old.profile && device.profile && old.profile === device.profile && !unmergedNoted.has(`${old.id}>${device.id}`)) {
          unmergedNoted.add(`${old.id}>${device.id}`);
          log.info(`Didn't take "${old.name}" over as a reinstall of "${device.name}": the new app's sign-in isn't approved yet (approve it, or remove the old device by hand)`);
        }
        else if ((!old.profile || !device.profile) && !unmergedNoted.has(`${old.id}>${device.id}`)) {
          unmergedNoted.add(`${old.id}>${device.id}`); // (once per run: this runs on every request)
          log.info(`Didn't take "${old.name}" over as a reinstall of "${device.name}": ${device.profile ? 'the older app' : 'the new app'} didn't say which Windows account it's for (remove the old device by hand if it's this one)`);
        }
      }
    }
  }
  return device;
}

function mergeDevice(fromId, toId, reason) {
  log.info(`Linked "${nameOf(fromId)}" to "${nameOf(toId)}" (${reason})`);
  endRcSessionsOf([fromId], 'revoked'); // before its streams become the other device's

  aliases[fromId] = toId;
  for (const [a, b] of Object.entries(aliases)) if (b === fromId) aliases[a] = toId;
  const swap = list => [...new Set(list.map(t => (t === fromId ? toId : t)))];
  for (const item of items) {
    if (item.from === fromId) item.from = toId;
    if (item.to?.includes(fromId)) item.to = swap(item.to);
    if (item.delivered?.[fromId]) {
      item.delivered[toId] ??= item.delivered[fromId];
      delete item.delivered[fromId];
    }
  }
  for (const upload of uploads.values()) {
    if (upload.from !== fromId && !upload.to.includes(fromId)) continue;
    if (upload.from === fromId) upload.from = toId;
    upload.to = swap(upload.to);
    saveUploadMeta(upload).catch(() => {});
  }
  let tokensChanged = false;
  for (const t of Object.values(tokenStore.tokens)) {
    if (t.device === fromId) {
      t.device = toId;
      tokensChanged = true;
    }
  }
  if (tokensChanged) persistTokens();
  mergeReadMarks(fromId, toId);
  if (history[fromId]) { // (1.18) a reinstall keeps the PC's history
    const from = history[fromId];
    const to = historyOf(toId);
    to.events = pcHistory.mergeEvents(to.events, from.events, now()).events;
    to.spells = [...to.spells, ...(from.spells || [])].sort((a, b) => a.from - b.from).slice(-300);
    to.alerted = [...new Set([...to.alerted, ...(from.alerted || [])])].slice(-30);
    if (Array.isArray(from.phone)) to.phone = [...(to.phone || []), ...from.phone].sort((a, b) => a.at - b.at).slice(-PHONE_SAMPLES_MAX); // (1.45)
    delete history[fromId];
    persistHistory();
  }
  if (problems.devices[fromId]) { // (1.53) its Beam problems go with it (the newer record's own win)
    problems.devices[toId] ??= problems.devices[fromId];
    delete problems.devices[fromId];
    persistProblems();
  }
  let appsMoved = false; // (1.21) what a reinstalled PC had installed
  for (const app of apps) {
    if (!app.on[fromId]) continue;
    if (!app.on[toId]) app.on[toId] = app.on[fromId];
    delete app.on[fromId];
    appsMoved = true;
  }
  if (appsMoved) persistApps();
  for (const r of loginRequests.values()) if (r.deviceId === fromId) r.deviceId = toId;
  const open = presence.get(fromId);
  if (open) {
    const into = presenceOf(toId);
    presence.set(toId, { web: into.web + open.web, app: into.app + open.app });
    presence.delete(fromId);
  }
  for (const c of clients) if (c.deviceId === fromId) c.deviceId = toId;
  for (const sources of Object.values(settings.ownerSources || {})) {
    if (sources.devices?.includes(fromId)) sources.devices = [...new Set(sources.devices.map(d => (d === fromId ? toId : d)))];
  }
  if (devices[toId] && !devices[toId].tsNode && devices[fromId]?.tsNode) devices[toId].tsNode = devices[fromId].tsNode;
  if (devices[toId] && !devices[toId].status && devices[fromId]?.status) {
    const { remoteControl, locked, ...status } = devices[fromId].status; // the new app reports those itself
    devices[toId].status = status;
  }
  if (devices[toId] && devices[fromId]?.rcDisable && !devices[toId].rcDisable) {
    devices[toId].rcDisable = devices[fromId].rcDisable;
    sendTo(new Set([toId]), 'rc-disable', { from: devices[toId].rcDisable.from, by: whoName(devices[toId].rcDisable.from) });
  }
  if (devices[toId] && devices[fromId]?.settings?.phoneNotifications && !devices[toId].settings?.phoneNotifications) {
    devices[toId].settings = { ...devices[toId].settings, phoneNotifications: true };
  }
  if (devices[toId] && devices[fromId]?.settings?.appearance && !devices[toId].settings?.appearance) { // (1.27)
    devices[toId].settings = { ...devices[toId].settings, appearance: devices[fromId].settings.appearance };
  }
  if (devices[toId] && devices[fromId]?.auditFeed) devices[toId].auditFeed ??= devices[fromId].auditFeed; // (1.60)
  // (1.8.1) The old install's settings backups go along: a reinstalled app offers to restore them.
  if (devices[toId] && devices[fromId]?.backups?.length) devices[toId].backups = mergedBackups(devices[toId].backups, devices[fromId].backups);
  dropPhoneNotes(fromId);
  if (settings.alerts?.offline?.includes(fromId)) {
    settings.alerts.offline = [...new Set(settings.alerts.offline.map(id => (id === fromId ? toId : id)))];
    persistSettings();
  }
  stopOfflineWatch(fromId);
  delete devices[fromId];
  itemsRewritten();
  persistDevices();
  persistAliases();
  broadcastDevices();
  broadcast('refresh', { reason: 'devices-linked', from: fromId, to: toId });
}

function mergeReadMarks(fromId, toId) {
  let changed = false;
  const mine = readMarks[fromId];
  if (mine) {
    const into = (readMarks[toId] ||= {});
    for (const [conv, ts] of Object.entries(mine)) into[conv] = Math.max(into[conv] || 0, ts);
    delete readMarks[fromId];
    changed = true;
  }
  for (const marks of Object.values(readMarks)) {
    if (marks[fromId] !== undefined) {
      marks[toId] = Math.max(marks[toId] || 0, marks[fromId]);
      delete marks[fromId];
      changed = true;
    }
  }
  if (changed) persistRead();
}

// Several Beam apps from one address that isn't a Tailscale address usually means a proxy or Docker port
// mapping hides the real addresses. Say how to fix it (at most hourly).
const sharedAddresses = new Map(); // address -> Map(device id -> last seen)
let sharedWarnedAt = 0;
function noteSharedAddress(req, device) {
  if (!APP_PLATFORMS.has(device.platform) || device.machine) return;
  const ip = clientIp(req);
  if (!ip || isLoopback(ip)) return;
  let seen = sharedAddresses.get(ip);
  if (!seen) sharedAddresses.set(ip, (seen = new Map()));
  seen.set(device.id, now());
  for (const [id, t] of seen) if (now() - t > 3600e3) seen.delete(id);
  if (seen.size >= 3 && now() - sharedWarnedAt > 3600e3) {
    sharedWarnedAt = now();
    log.warn(`${seen.size} Beam apps connect from the same address ${ip}. If Beam is behind a reverse proxy or Docker port mapping, add the proxy's address to BEAM_TRUSTED_PROXIES so Beam sees each device's real address.`);
  }
}

function deviceList() {
  const signedIn = new Set(Object.values(tokenStore.tokens).map(t => t.device).filter(Boolean));
  const signIns = new Map(); // (2026-11-05, H1) device id -> its live sign-ins of its own kind: what approving it approves
  for (const t of Object.values(tokenStore.tokens)) {
    if (!t.device || t.scope || tokenExpired(t)) continue;
    const id = resolveAlias(t.device);
    if (tokenPlatform(t) === devices[id]?.platform) signIns.set(id, (signIns.get(id) || 0) + 1);
  }
  const trusted = trustedDevices(); // (1.25)
  const host = ownPc()?.id; // (1.42.1)
  return Object.values(devices)
    .map(d => {
      const ts = tailscaleOf(d);
      return {
        id: d.id, name: d.name, platform: d.platform, online: isOnline(d.id), lastSeen: d.lastSeen, user: d.user || 'owner',
        ...(d.id === host && { host: true, ...(!isOnline(d.id) && { pcOn: ownPcOn(d) }) }), // (1.42.1) Beam's server runs on it
        ...(d.appVersion && { appVersion: d.appVersion }),
        ...(d.work && { work: true }), // (1.46)
        ...(d.auditFeed && !d.work && { auditFeed: true }), // (1.60) the monitor feeds get its audit entries too
        ...(d.platform === 'windows' && signinOn(d) && { signIn: signinView(d) }), // (1.57) its sign-in helper
        signedIn: signedIn.has(d.id), ...(d.temporary && { temporary: true }), trusted: trusted.has(`${d.id}|${d.platform}`),
        ...(signIns.get(d.id) > 1 && { signIns: signIns.get(d.id) }),
        ...(d.status && { status: publicStatus(d.status) }),
        ...(ts && { tailscale: { ...ts, ...tsStateOf(ts.ip) } }), // (1.17: + online, lastSeen, keyExpiry, expired)
        can: capabilitiesOf(d, ts),
        settings: { phoneNotifications: d.settings?.phoneNotifications === true, ...(appearanceOf(d.settings?.appearance) && { appearance: appearanceOf(d.settings.appearance) }),
          ...(NOTIFY_LEVELS.includes(d.settings?.notifications) && d.settings.notifications !== 'all' && { notifications: d.settings.notifications }) }, // (1.48; absent: all)
        // (1.8.1) when its app last backed up its settings (only that: the settings are at /backups)
        ...(d.backups?.length && { backup: { at: d.backups[0].at, app: d.backups[0].app } }),
      };
    })
    .sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen));
}

let devicesTimer;
function broadcastDevices() {
  clearTimeout(devicesTimer);
  devicesTimer = setTimeout(() => broadcast('devices', { devices: deviceList() }), 300);
}

// Forgets a device: its tokens stop working, its streams close, owners learned only through it are dropped.
function forgetDeviceNow(id, reason) {
  endRcSessionsOf([id], 'revoked');
  dropPairingsBy(id);
  revokeTokens((h, t) => t.device && resolveAlias(t.device) === id, reason);
  for (const c of clients) if (c.deviceId === id && c.tokenHash) c.res.end();
  forgetDeviceRecords(id);
}

// What the server keeps about a device, gone (1.35.2: also for a browser forgotten after a month unused, whose read
// marks, inbox read state and offline-alert entry stayed behind for good: the audit's finding 7). Its sign-ins stay.
function forgetDeviceRecords(id) {
  delete devices[id];
  for (const [a, b] of Object.entries(aliases)) if (b === id) delete aliases[a];
  if (readMarks[id]) { delete readMarks[id]; persistRead(); }
  if (history[id]) { delete history[id]; persistHistory(); } // (1.18)
  if (problems.devices[id]) { delete problems.devices[id]; persistProblems(); } // (1.53)
  if (apps.some(a => a.on[id])) { for (const a of apps) delete a.on[id]; persistApps(); } // (1.21)
  forgetSitesOf(id); // (1.31)
  if (inbox.read[id]) { delete inbox.read[id]; persistInbox(); } // (1.33)
  if (settings.alerts?.offline?.includes(id)) {
    settings.alerts.offline = settings.alerts.offline.filter(d => d !== id);
    persistSettings();
  }
  stopOfflineWatch(id);
  dropOwnerSource(id);
  dropPhoneNotes(id);
  persistAliases();
  persistDevices();
  broadcastDevices();
}

// Targets may be device ids (merged ids are followed) or names; returns ids. Empty = everyone.
// (1.34.0) `self`: the caller's device, for the target name "notes" (a note: a message to the device you're on).
function resolveTargets(raw, self = null) {
  if (raw === undefined || raw === null) return [];
  let list = raw;
  if (typeof list === 'string') list = list.split(',');
  if (!Array.isArray(list) || !list.every(t => typeof t === 'string')) throw httpError(400, '"to" must be a list of device ids or names, or a comma-separated string');
  const ids = new Set();
  for (let token of list) {
    token = token.trim();
    const id = resolveAlias(token);
    if (devices[id]) { ids.add(id); continue; }
    token = cleanName(token);
    if (!token || /^(all|everyone|\*)$/i.test(token)) continue;
    const byName = Object.values(devices).filter(d => d.name.toLowerCase() === token.toLowerCase());
    if (!byName.length && /^notes$/i.test(token)) { // (1.34.0) unless a device is named so
      if (!self || !devices[self]) throw httpError(400, 'Notes belong to a device: send as one of your devices');
      ids.add(self);
      continue;
    }
    if (!byName.length) throw httpError(400, `Unknown device: ${token}`);
    byName.forEach(d => ids.add(d.id));
  }
  return [...ids];
}

const targetsFromRequest = (req, url, bodyTo) => checkWorkTargets(req, url, rawTargetsFromRequest(req, url, bodyTo)); // (1.46)

function rawTargetsFromRequest(req, url, bodyTo) {
  if (bodyTo !== undefined && bodyTo !== null) return resolveTargets(bodyTo, deviceIdOf(req, url));
  const header = req.headers['x-beam-to'];
  if (header) {
    let value = String(header);
    try { value = decodeURIComponent(value); } catch {}
    return resolveTargets(value, deviceIdOf(req, url));
  }
  return resolveTargets(url.searchParams.get('to') || '', deviceIdOf(req, url));
}

// ---------------------------------------------------------------- work PCs (1.46)

// (Beam 1.46, the user: "a beam for work part of this app, for computers like the security desktop and things like that,
// where I don't want them to be able to message or see my computers and everything but I still want to be able to
// monitor the computers and remote in from any of them if needed and all those other good remote features"; his picks:
// they control nothing; then: a separate work-only app (the work agent, a system service) controlled from his current
// Beam; plan Beam-dev\plan\work-pcs-1203.md.)
// A work PC is controlled, watched and helped like any PC, but its own sign-ins see nothing of Beam: no device but itself,
// no messages, no alerts, no settings; they control nothing; they are never trusted. What makes one: the device's `work`; a sign-in marked `work`
// (a work pairing link, an approval as a work PC, the enrollment key, a link from a work sign-in); or its Tailscale
// machine: one tagged settings.workTag (tag:work) or a work device's. Every request from such a machine is a work one,
// whatever it signs in with (a browser there too), so the people at the PC can't get round it with another sign-in.
const WORK_TAG_DEFAULT = 'tag:work';
const workTag = () => (typeof settings.workTag === 'string' && /^tag:[a-z0-9-]{1,50}$/i.test(settings.workTag) ? settings.workTag.toLowerCase() : WORK_TAG_DEFAULT);
const WORK_REFUSED = 'This is a work PC: Beam here only keeps it reachable for remote help';
const WORK_SIGN_IN = 'This is a work PC: it signs in to Beam with the work enrollment key, a work pairing link or an approval';
const WORK_GRANT_MS = 10 * 60e3; // how long a work PC may send files to a device that asked it for some

function isWorkDevice(id) {
  return Boolean(id && devices[resolveAlias(id)]?.work);
}

// The Tailscale machines of work PCs (tsIndex keys and addresses), worked out again only when the tailnet list or a
// device's `work` changed.
let workRev = 0;
let workKeys = { at: -1, rev: -1, keys: new Set() };
function workMachineKeys() {
  if (workKeys.at === tsIndexAt && workKeys.rev === workRev) return workKeys.keys;
  const keys = new Set();
  const tag = workTag();
  for (const [, e] of tsIndex) if (!e.self && e.tags?.includes(tag)) keys.add(e.key);
  for (const d of Object.values(devices)) {
    if (!d.work) continue;
    if (d.machine && d.machine !== 'host') keys.add(d.machine); // where it last asked from (touchDevice)
    for (const ip of d.tsNode?.ips || []) {
      const e = tsIndex.get(ip);
      if (e?.self) continue;
      keys.add(ip);
      if (e) keys.add(e.key);
    }
  }
  workKeys = { at: tsIndexAt, rev: workRev, keys };
  return keys;
}

// Is the request from a work PC's machine? Never the server's own.
function workMachine(req) {
  const m = machineOf(req);
  return Boolean(m && m !== 'host' && workMachineKeys().has(m));
}

const machineTagged = d => [d?.machine, ...(d?.tsNode?.ips || [])].some(ip => ip && ip !== 'host' && tsIndex.get(ip)?.tags?.includes(workTag()));

// Is this request a work PC's (handle decides once, before the routes)?
const workOf = (req, auth, id) => Boolean(auth.token?.work || isWorkDevice(id) || isWorkDevice(auth.deviceId) || workMachine(req));

// A work request's sign-in becomes a work one for good (never trusted again).
function holdWorkSignIn(auth) {
  if (auth.via !== 'token' || (auth.token.work && !auth.token.trusted)) return;
  auth.token.work = true;
  auth.token.trusted = false;
  persistTokens();
}

// Its device becomes a work PC, unless the device also has sign-ins that aren't work ones (then only this one is held).
function flagWorkDevice(auth, id) {
  const d = id && devices[id];
  if (!d || d.work) return;
  const others = Object.values(tokenStore.tokens).some(t => t !== auth.token && !t.work && !t.scope && t.device && resolveAlias(t.device) === id && !tokenExpired(t));
  if (!others) setWork(d, true, 'its sign-in is a work PC’s');
}

function setWork(d, on, by) {
  if (on) d.work = { since: now(), by };
  else delete d.work;
  workRev++;
  persistDevices();
  log.info(`${d.name} is ${on ? 'a work PC now' : 'one of your devices again'} (${by})`);
  broadcastDevices();
}

// What a work PC's sign-in may use: its own reports and answers, being controlled, its updates, the files it's sent
// (remote control's Files → Send) and sends back (to a device that asked).
const WORK_ROUTES = new Set([
  'getMe', 'info', 'getDevices', 'putStatus', 'putDeviceSettings', 'putDeviceBackup', 'getDeviceBackups',
  'getHistorySince', 'postHistory', 'postDeviceLog', 'postCollect', 'postCommandOutput', 'postDeviceFiles', 'reportApps',
  'listApps', 'getAppFile', 'listRemoteControl', 'signalRemoteControl', 'leaseRemoteControl', 'endRemoteControl',
  'speedDown', 'speedUp', 'speedResult', 'listItems', 'ackSome', 'getItem', 'getItemText', 'ackItem', 'getThumb', 'putThumb',
  'postText', 'postFile', 'getFile', 'createUpload', 'getUpload', 'putChunk', 'cancelUpload', 'events', 'pokeStream',
  'getUpdates', 'downloadApp',
  'postDeviceFileRange', // (1.52) a work PC's pieces of a file
]);
// Of those, the ones about one item (its id first in the path) or one upload: only its own.
const WORK_ITEM_ROUTES = new Set(['getItem', 'getItemText', 'ackItem', 'getThumb', 'putThumb', 'getFile']);
const WORK_UPLOAD_ROUTES = new Set(['getUpload', 'putChunk', 'cancelUpload']);
const workConcerns = (x, id) => Boolean(x && (x.from === id || (Array.isArray(x.to) && x.to.includes(id))));

// Files from a work PC go only to a device that asked it for them: the viewer of a session with it (Files → Get), a
// shared folders copy, a collect. Files to a work PC go to it alone (it has no chat).
const workGrants = new Map(); // "<work PC>><device>" -> until
function grantWork(workId, toId) {
  if (!isWorkDevice(workId) || !toId || isWorkDevice(toId)) return;
  workGrants.set(`${workId}>${toId}`, now() + WORK_GRANT_MS);
  if (workGrants.size > 500) for (const [k, until] of workGrants) if (until < now()) workGrants.delete(k);
}
function workMaySendTo(workId, toId) {
  if ((workGrants.get(`${workId}>${toId}`) || 0) > now()) return true;
  for (const x of rcSessions.values()) if (x.host === workId && x.viewer === toId) return true;
  return false;
}
function checkWorkTargets(req, url, to) {
  const auth = authOf(req);
  if (auth?.work) {
    const me = deviceIdOf(req, url);
    if (to.length !== 1 || !workMaySendTo(me, to[0])) throw httpError(403, 'A work PC sends files only to a device that asked it for them', { reason: 'work' });
    return to;
  }
  if (to.length > 1 && to.some(isWorkDevice)) throw httpError(400, 'Send to a work PC on its own (it has no chat: files reach it through remote control)', { reason: 'work' });
  return to;
}

// What a work PC's stream hears of an event (null: nothing). `targeted`: sent to its device on purpose (sendTo).
const WORK_HEARS = new Set(['app-update', 'refresh', 'moved']);
function workView(c, event, data, targeted) {
  if (event === 'devices') return { ...data, devices: (data.devices || []).filter(d => d.id === c.deviceId) };
  if (event === 'rc-sessions') return { ...data, sessions: (data.sessions || []).filter(s => s.host === c.deviceId) };
  if (event === 'item' || event === 'upload') return workConcerns(data, c.deviceId) ? data : null;
  if (event === 'update' || event === 'upload-done' || event === 'upload-cancelled') return workConcerns(findItem(data.id) || uploads.get(data.id), c.deviceId) ? data : null;
  if (event === 'ring') return data.device === c.deviceId ? data : null;
  if (/^(notification|inbox|login-request|alert)/.test(event)) return null;
  return targeted || WORK_HEARS.has(event) ? data : null;
}

// /api/info for a work PC: what its app needs, nothing about the owner or the server's other business.
async function workInfo(res) {
  const apps = Object.fromEntries(Object.entries(APPS).map(([k, f]) => [k, fs.existsSync(path.join(DIST_DIR, f))]));
  send(res, 200, {
    version: VERSION, api: API_VERSION, serverId: SERVER_ID, features: FEATURES, maxUpload: MAX_UPLOAD, chunkSize: CHUNK_SIZE,
    maxChunkSize: MAX_CHUNK, publicUrl: (await publicBase()) || null, urls: knownUrls(), moving: isFrozen(), apps,
    settings: { appearance: appearanceOf(settings.appearance) }, work: true,
  });
}

// ---- making and unmaking work PCs, the enrollment key

// PUT /api/devices/{id}/work { work: true|false } (a trusted sign-in): a PC becomes a work PC, or one of yours again.
async function putDeviceWork(req, res, [id], url) {
  const auth = authOf(req);
  if (!isTrusted(auth)) throw notTrusted('make a PC a work PC');
  const body = await readJson(req);
  if (typeof body.work !== 'boolean') throw httpError(400, 'Expected {"work": true|false}');
  const d = targetDevice(id);
  const me = resolveAlias(deviceIdOf(req, url) || '');
  if (d.id === me) throw httpError(400, 'Not this device: make it a work PC from another of your devices');
  if (body.work && d.id === ownPc()?.id) throw httpError(400, 'Beam’s server runs on this PC: it can’t be a work PC');
  if (!body.work && machineTagged(d)) throw httpError(409, `${d.name}’s Tailscale machine has ${workTag()}: take the tag off in Tailscale first`, { reason: 'tagged' });
  if (body.work !== Boolean(d.work)) {
    for (const t of Object.values(tokenStore.tokens)) {
      if (!t.device || resolveAlias(t.device) !== d.id) continue;
      if (body.work) { t.work = true; t.trusted = false; } else delete t.work;
    }
    persistTokens();
    for (const c of clients) if (c.deviceId === d.id) { c.work = body.work; if (body.work) c.trusted = false; }
    if (body.work) for (const x of [...rcSessions.values()]) if (x.viewer === d.id) endRcSession(x, 'revoked', me);
    setWork(d, body.work, nameOf(me) || 'a device');
    record('access', body.work ? 'work' : 'work-off', { req, url, by: me, pc: d.id, what: body.work ? 'made it a work PC' : 'made it one of your own PCs again (not a work PC)',
      ...(!inAuditFeed(d.id) && { d: { feedEnds: true } }) }); // (1.59; 1.60: the monitor feeds' list ends here)
  }
  send(res, 200, { work: body.work });
}

// PUT /api/devices/{id}/audit-feed { on: true|false } (1.60, a trusted sign-in made to last): the monitor feeds' `audit`
// lists one of your own PCs too, as it does a work PC (the user, 2026-12-23: the PCs at the work site, for the hub there).
async function putAuditFeed(req, res, [id], url) {
  requireWorkOwner(req, url, 'choose what the monitor feeds get');
  const body = await readJson(req);
  if (typeof body.on !== 'boolean') throw httpError(400, 'Expected {"on": true|false}');
  const d = targetDevice(id);
  if (d.work) throw httpError(409, `${d.name} is a work PC: the monitor feeds always get its entries`, { reason: 'work' });
  if (body.on && !['windows', 'linux'].includes(d.platform)) throw httpError(400, 'Only a computer’s entries can go to the monitor feeds');
  if (body.on !== Boolean(d.auditFeed)) {
    const by = nameOf(resolveAlias(deviceIdOf(req, url) || '')) || 'a device';
    if (body.on) d.auditFeed = { since: now(), by }; else delete d.auditFeed;
    persistDevices();
    log.info(`The monitor feeds ${body.on ? 'get' : 'no longer get'} ${d.name}'s audit entries (${by})`);
    record('access', body.on ? 'audit-feed' : 'audit-feed-off', { req, url, pc: d.id,
      what: body.on ? 'started sending its audit entries to the monitor feeds' : 'stopped sending its audit entries to the monitor feeds',
      ...(!body.on && { d: { feedEnds: true } }) });
    broadcastDevices();
  }
  send(res, 200, { device: d.id, on: body.on });
}

// The enrollment key (for installing many work PCs at once, through ESET): reusable for `max` PCs until it expires, only
// from a machine tagged tag:work (unless made for any), a work sign-in each time. Kept hashed; shown once.
function enrollSecret(secret, req) {
  if (typeof secret !== 'string' || !secret.startsWith('be_')) return null;
  const hash = sha256hex(secret);
  const e = (settings.workEnroll || []).find(x => x.hash === hash);
  if (!e) return null;
  if (e.expires < now()) return { refused: 'This work enrollment key has run out: make a new one in Settings → Work PCs' };
  if (e.used >= e.max) return { refused: 'This work enrollment key has been used for as many PCs as it was made for' };
  if (!e.anyMachine && !workMachine(req)) return { refused: `This work enrollment key only works on a Tailscale machine tagged ${workTag()}` };
  e.used++;
  persistSettings();
  return { via: 'enroll', work: true, trusted: false };
}
// (1.48) A live key for tagged machines, from a machine Beam doesn't know as tagged yet: Tailscale is asked again first
// (the access control laptop's first try was refused: tagged a moment before, Beam's copy of the tailnet older). Only for
// one of the keys (made-up ones never make Beam ask Tailscale).
function enrollWaits(secret, req) {
  if (typeof secret !== 'string' || !secret.startsWith('be_')) return false;
  const hash = sha256hex(secret);
  const e = (settings.workEnroll || []).find(x => x.hash === hash);
  return Boolean(e && !e.anyMachine && e.expires > now() && e.used < e.max && !workMachine(req));
}
// (1.48) Tailscale's list as it is now, within `ms`: a refresh already on its way may have begun before the change
// that matters, so after it, one more.
async function freshTailnet(ms) {
  const deadline = sleep(ms);
  if (tsRefreshing) await Promise.race([tsRefreshing, deadline]);
  await Promise.race([refreshTailnet(true, true), deadline]); // (1.49: past lib/tailscale's cache too)
}
const publicEnroll = e => ({ id: e.id, created: e.created, expires: e.expires, used: e.used, max: e.max, anyMachine: Boolean(e.anyMachine), by: e.by || null });

function requireWorkOwner(req, url, what) {
  const auth = authOf(req);
  if (auth.session) throw httpError(403, `A sign-in for this browser session only can’t ${what}`, { reason: 'temporary' });
  if (!isTrusted(auth)) throw notTrusted(what);
}

// GET /api/work: the tag and the enrollment keys (never their secrets).
function getWork(req, res, _m, url) {
  requireWorkOwner(req, url, 'look after work PCs');
  send(res, 200, { tag: workTag(), enroll: (settings.workEnroll || []).filter(e => e.expires > now()).map(publicEnroll), feeds: (settings.monitorKeys || []).map(publicFeed) });
}

// POST /api/work/enroll { days?: 1-30 (7), max?: 1-100 (10), anyMachine?: bool } → { key, … }, shown this once.
async function postWorkEnroll(req, res, _m, url) {
  requireWorkOwner(req, url, 'make a work enrollment key');
  const body = await readJson(req, { optional: true });
  const days = body.days === undefined ? 7 : Number(body.days);
  const max = body.max === undefined ? 10 : Number(body.max);
  if (!Number.isInteger(days) || days < 1 || days > 30) throw httpError(400, 'days must be 1 to 30');
  if (!Number.isInteger(max) || max < 1 || max > 100) throw httpError(400, 'max must be 1 to 100');
  if (body.anyMachine !== undefined && typeof body.anyMachine !== 'boolean') throw httpError(400, 'anyMachine must be true or false');
  const key = randomSecret('be_', 24);
  const list = (settings.workEnroll || []).filter(e => e.expires > now()).slice(-19);
  const e = { id: crypto.randomBytes(4).toString('hex'), hash: sha256hex(key), created: now(), expires: now() + days * 86400e3, used: 0, max, ...(body.anyMachine && { anyMachine: true }), by: nameOf(deviceIdOf(req, url)) || null };
  settings.workEnroll = [...list, e];
  persistSettings();
  log.info(`${e.by || 'A device'} made a work enrollment key (${max} PC${max === 1 ? '' : 's'}, ${days} day${days === 1 ? '' : 's'}${e.anyMachine ? ', any machine' : `, ${workTag()} machines only`})`);
  record('access', 'enroll-key', { req, url, what: `made a work enrollment key (${max} PC${max === 1 ? '' : 's'}, ${days} day${days === 1 ? '' : 's'}${e.anyMachine ? ', any machine' : ''})`, d: { max, days, anyMachine: Boolean(e.anyMachine) } }); // (1.59)
  send(res, 201, { key, ...publicEnroll(e) });
}

// DELETE /api/work/enroll/{id}: that key stops working (the PCs it added stay).
function deleteWorkEnroll(req, res, [id], url) {
  requireWorkOwner(req, url, 'remove a work enrollment key');
  const before = (settings.workEnroll || []).length;
  settings.workEnroll = (settings.workEnroll || []).filter(e => e.id !== id);
  if (settings.workEnroll.length !== before) {
    persistSettings();
    log.info(`${nameOf(deviceIdOf(req, url)) || 'A device'} removed a work enrollment key`);
  record('access', 'enroll-key-off', { req, url, what: 'removed a work enrollment key' }); // (1.59)
  }
  send(res, 204);
}

// ---------------------------------------------------------------- monitor feeds (1.48)
// The user (2026-12-03), on his hub (the program that watches a building's network and systems): Beam's monitoring in
// it; then "make sure when we add more info, we feed what we have to the hub too". A read-only feed key (`bm_`, made in Settings → Work PCs by a trusted sign-in, shown
// once, kept hashed) reads GET /api/monitor and nothing else (Authorization: Bearer; no other route takes it, it never
// signs in). The feed: every device (work or not) with its whole status as reported (checked as for Device info; a
// phone's app names left out), its MACs, hostname, Tailscale name, address and state, 7 days of its history, its remote
// control sessions. RULE: a status field added later reaches the feed by itself (feedStatus takes them all): only a
// private one is left out here, on purpose.
const MONITOR_KEY = /^bm_[A-Za-z0-9_-]{32}$/;
const monitorReads = new Limiter(30, 60_000); // per key (the hub reads every 2 minutes)
const monitorBadKeys = new Limiter(20, 10 * 60_000); // per address
const publicFeed = f => ({ id: f.id, name: f.name, created: f.created, by: f.by || null, lastUsed: f.lastUsed || 0, ...(f.lastFrom && { lastFrom: f.lastFrom }) });

// POST /api/work/feeds { name } → 201 { key, … } (the key only now).
async function postMonitorFeed(req, res, _m, url) {
  requireWorkOwner(req, url, 'make a monitor feed key');
  requireLasting(req, url, 'make a monitor feed key');
  const body = await readJson(req);
  const name = inboxLib.oneLine(body.name, 60);
  if (!name) throw httpError(400, 'Expected {"name": "<what reads it>"}');
  const list = settings.monitorKeys || [];
  if (list.length >= 10) throw httpError(409, 'This Beam has 10 monitor feed keys: remove one first');
  const key = randomSecret('bm_', 24);
  const f = { id: crypto.randomBytes(4).toString('hex'), name, hash: sha256hex(key), created: now(), by: nameOf(deviceIdOf(req, url)) || null };
  settings.monitorKeys = [...list, f];
  persistSettings();
  log.info(`${f.by || 'A device'} made a monitor feed key (${name})`);
  record('access', 'feed-key', { req, url, what: `made a monitor feed key (${name})`, d: { name, id: f.id } }); // (1.59)
  send(res, 201, { key, ...publicFeed(f) }, { 'Cache-Control': 'no-store' });
}

// DELETE /api/work/feeds/{id}: that key stops working.
function deleteMonitorFeed(req, res, [id], url) {
  requireWorkOwner(req, url, 'remove a monitor feed key');
  const f = (settings.monitorKeys || []).find(x => x.id === id);
  if (f) {
    settings.monitorKeys = settings.monitorKeys.filter(x => x !== f);
    persistSettings();
    log.info(`${nameOf(deviceIdOf(req, url)) || 'A device'} removed the monitor feed key ${f.name}`);
    record('access', 'feed-key-off', { req, url, what: `removed the monitor feed key ${f.name}`, d: { name: f.name, id: f.id } }); // (1.59)
  }
  send(res, 204);
}

// A device's status for the feed: all of it, as checked when it came, but a phone's app names and its usage by app.
function feedStatus(status) {
  if (!status) return null;
  const out = { ...status };
  if (out.phone) { const { apps, usage, ...phone } = out.phone; out.phone = phone; }
  return out;
}

function feedDevice(d, sessions, base) {
  const ts = tailscaleOf(d);
  const h = history[d.id];
  const { entries, up } = pcHistory.explain(h?.events || [], h?.spells || [], { at: now(), days: 7 });
  return {
    id: d.id, name: d.name, platform: d.platform, work: Boolean(d.work), online: isOnline(d.id), lastSeen: d.lastSeen || 0,
    ...(d.appVersion && { appVersion: d.appVersion }),
    hostname: d.status?.hostname || (d.machine === 'host' ? os.hostname() : null),
    macs: d.status?.macs || [],
    tailscale: ts ? { name: ts.name, dns: ts.dns, ip: ts.ip, ...tsStateOf(ts.ip) } : null,
    status: feedStatus(d.status),
    history: entries, ...(up && { up }),
    rc: sessions.filter(s => s.host === d.id || s.viewer === d.id).map(s => s.id),
    ...(base && { link: `${base}/#device=${encodeURIComponent(d.id)}` }),
    ...(base && feedControl(d) && { control: `${base}/#${feedControl(d)}=${encodeURIComponent(d.id)}` }),
  };
}

// The viewer that controls it (when it allows that): a Windows PC's own (#remote=), else VNC (#vnc=: a work agent, a
// Linux computer).
function feedControl(d) {
  if (d.status?.remoteControl !== true) return null;
  return d.platform === 'windows' ? 'remote' : d.platform === 'work' || d.platform === 'linux' ? 'vnc' : null;
}

// GET /api/monitor (Authorization: Bearer bm_…): { at, version, devices, sessions }. No Beam sign-in: the key is it.
async function handleMonitor(req, res) {
  req.routeName = 'monitor';
  const ip = clientIp(req);
  const reply = (status, body, headers = {}) => send(res, status, body, { 'Cache-Control': 'no-store', ...headers });
  if (req.method !== 'GET' && req.method !== 'HEAD') return reply(405, { error: 'GET only' });
  if (monitorBadKeys.blocked(ip)) return reply(429, { error: 'Too many wrong keys from this address' }, { 'Retry-After': String(monitorBadKeys.retryAfter(ip)) });
  const bearer = /^Bearer\s+(\S+)$/i.exec(String(req.headers.authorization || ''));
  const key = bearer && MONITOR_KEY.test(bearer[1]) ? bearer[1] : null;
  const hash = key ? sha256hex(key) : null;
  const f = hash ? (settings.monitorKeys || []).find(x => x.hash === hash) : null;
  if (!f) {
    monitorBadKeys.hit(ip);
    logOnce(`monitor-key ${ip}`, `Refused a monitor feed read from ${describeWhereSync(req)}: not one of this Beam's feed keys`, n => `Refused ${n} more monitor feed reads from ${describeWhereSync(req)}`);
    return reply(401, { error: 'Not one of this Beam’s monitor feed keys (Beam: Settings → Work PCs)' });
  }
  if (monitorReads.blocked(f.id)) return reply(429, { error: 'Too many reads (30 a minute)' }, { 'Retry-After': String(monitorReads.retryAfter(f.id)) });
  monitorReads.hit(f.id);
  const from = inboxFrom(req);
  if (now() - (f.lastUsed || 0) > 3600e3 || f.lastFrom !== (from || undefined)) {
    if (!f.lastUsed) log.info(`${f.name} read its monitor feed for the first time${from ? ` (from ${from})` : ''}`);
    f.lastUsed = now();
    if (from) f.lastFrom = from; else delete f.lastFrom;
    persistSettings();
  } else f.lastUsed = now();
  await Promise.race([refreshTailnet(), sleep(2000)]);
  const base = await publicBase().catch(() => null);
  const sessions = [...rcSessions.values()].map(s => ({ id: s.id, kind: s.kind, host: s.host, viewer: s.viewer, state: s.state, since: s.since, ...(s.liveSince && { liveSince: s.liveSince }) }));
  const list = Object.values(devices).filter(d => !d.temporary).sort((a, b) => a.name.localeCompare(b.name));
  // (1.59) the audit record's last day for work PCs (1.60: and the PCs added to it): who did what, when (never a
  // command's text, its output or a path)
  // (1.59.2) A record that couldn't be read says so (`auditScope.error`), never an empty list that looks like a quiet day.
  const auditFeed = await auditForFeed().catch(err => {
    log.error(`Audit: the feed's part couldn't be read: ${err.message}`);
    return { audit: [], auditScope: { pcs: hubFeedPcs(), since: now() - AUDIT_FEED_MS, error: true } };
  });
  reply(200, { at: now(), version: VERSION, devices: list.map(d => feedDevice(d, sessions, base)), sessions, ...auditFeed, auditSeq: audit.stats().seq });
}

// ---------------------------------------------------------------- power (1.46, the work agent)
// The user (2026-12-03): "remote restart … all of those IT IT things". POST /api/devices/{id}/power { action: restart |
// shutdown | signout | lock | cancel, delay?: seconds (0-3600, 60), message? } from a trusted, lasting sign-in, to a work
// PC whose agent is connected: the `power` event to its own streams only. Restart and shut down show whoever is at the PC
// Windows' own notice with the time left (cancel takes it back).
const POWER_ACTIONS = { restart: 'restart', shutdown: 'shut down', signout: 'sign out', lock: 'lock', cancel: 'cancel the restart or shutdown of' };
const powerLimit = new Limiter(20, 60_000); // per asking device
async function powerDevice(req, res, [id], url) {
  const auth = authOf(req);
  if (auth.session) throw httpError(403, 'A sign-in for this browser session only can’t restart or shut down a PC', { reason: 'temporary' });
  if (!isTrusted(auth)) throw notTrusted('restart or shut down a PC');
  const body = await readJson(req);
  const action = String(body.action || '');
  if (!Object.hasOwn(POWER_ACTIONS, action)) throw httpError(400, 'action must be restart, shutdown, signout, lock or cancel');
  const delay = body.delay === undefined ? 60 : Number(body.delay);
  if (!Number.isInteger(delay) || delay < 0 || delay > 3600) throw httpError(400, 'delay must be 0 to 3600 seconds');
  if (body.message !== undefined && (typeof body.message !== 'string' || body.message.length > 400)) throw httpError(400, 'message must be text, at most 400 characters');
  const pc = targetDevice(id);
  if (pc.platform !== 'work') throw httpError(409, `${pc.name} isn’t a work PC with Beam’s work agent`, { reason: 'not-work' });
  if (!pc.rcMachine || !appOnline(pc.id)) throw httpError(409, `${pc.name}’s work agent isn’t connected right now`, { reason: 'offline' });
  const me = resolveAlias(deviceIdOf(req, url) || '');
  if (powerLimit.blocked(me)) throw httpError(429, 'Too many; try again in a minute');
  powerLimit.hit(me);
  const data = { id: crypto.randomBytes(8).toString('hex'), action, delay, by: nameOf(me) || 'one of your devices', ...(body.message && { message: statusText(body.message).slice(0, 400) }) };
  sendToPc(pc.id, 'power', data);
  log.info(`${whoName(me)} asked ${pc.name} to ${POWER_ACTIONS[action]}${action === 'restart' || action === 'shutdown' ? ` in ${delay} s` : ''}`);
  record('power', action, { req, url, by: me, pc: pc.id, what: `asked it to ${action === 'cancel' ? 'cancel its restart or shutdown' : POWER_ACTIONS[action]}${action === 'restart' || action === 'shutdown' ? ` in ${delay} s` : ''}`, d: { action, delay, ...(data.message && { message: data.message }) } }); // (1.59)
  send(res, 202, { action, delay });
}

// ---------------------------------------------------------------- owners (Tailscale sign-in)

function addOwner(login, deviceId, how) {
  const known = owners().has(login);
  settings.tailscaleOwners = [...new Set([...(settings.tailscaleOwners || []), login])];
  const sources = (settings.ownerSources ||= {});
  const entry = (sources[login] ||= { since: now(), how, devices: [] });
  if (deviceId && !entry.devices.includes(deviceId)) entry.devices.push(deviceId);
  persistSettings();
  if (!known) {
    log.info(`Tailscale account ${login} is now an owner of this Beam (${how})`);
    broadcast('settings', publicSettings());
  }
}

// Owners learned through a device are forgotten with it (unless another device or a person vouched for them).
function dropOwnerSource(deviceId) {
  let changed = false;
  for (const [login, entry] of Object.entries(settings.ownerSources || {})) {
    if (!entry.devices?.includes(deviceId)) continue;
    entry.devices = entry.devices.filter(d => d !== deviceId);
    if (!entry.devices.length && entry.how === 'learned') {
      settings.tailscaleOwners = (settings.tailscaleOwners || []).filter(l => l !== login);
      delete settings.ownerSources[login];
      log.info(`Tailscale account ${login} is no longer an owner (the device it was learned from was removed)`);
    }
    changed = true;
  }
  for (const [login, entry] of Object.entries(settings.tailscaleSeen || {})) {
    if (!entry.devices.includes(deviceId)) continue;
    entry.devices = entry.devices.filter(d => d !== deviceId);
    if (!entry.devices.length) delete settings.tailscaleSeen[login];
    changed = true;
  }
  if (changed) persistSettings();
}

// (1.7.3, audit S-09) A Tailscale account becomes an owner (every machine of it then signs in by itself) only on
// purpose: the first sign-in on a brand-new Beam, BEAM_TAILSCALE_OWNERS, Settings, or (while a Beam has no owner at
// all) a sign-in made on purpose. Seeing an account isn't enough: a password typed once on a relative's machine
// mustn't let all of that account's machines in. Other accounts that sign in on purpose are noted for Settings.
const ownerChecks = new Map(); // login|device|on purpose -> time checked
function learnOwner(req, deviceId, auth) {
  const header = identityFromHeaders(req);
  if (!header) return;
  const deliberate = isTrusted(auth); // (1.25: was rcSignInOk, which an automatic sign-in naming an app passed)
  const key = `${header.login}|${deviceId || ''}|${deliberate}`;
  if (now() - (ownerChecks.get(key) || 0) < 10 * 60e3) return;
  ownerChecks.set(key, now());
  if (ownerChecks.size > 1000) ownerChecks.clear();
  verifiedIdentity(req).then(id => {
    if (!id || id.mismatch) return;
    if (deviceId) rememberNode(deviceId, id.tsNode);
    if (owners().has(id.login)) {
      const entry = settings.ownerSources?.[id.login];
      if (deviceId && entry && !entry.devices?.includes(deviceId)) addOwner(id.login, deviceId, entry.how);
      return;
    }
    if (!deliberate) return;
    if (!owners().size) addOwner(id.login, deviceId, 'learned');
    else noteSeenAccount(id.login, deviceId);
  }).catch(() => {});
}

function noteSeenAccount(login, deviceId) {
  const seen = (settings.tailscaleSeen ||= {});
  const entry = seen[login];
  if (entry) {
    entry.last = now();
    if (deviceId && !entry.devices.includes(deviceId)) entry.devices = [...entry.devices, deviceId].slice(-10);
    return persistSettings();
  }
  const logins = Object.keys(seen);
  if (logins.length >= 20) delete seen[logins.reduce((a, b) => (seen[a].last <= seen[b].last ? a : b))];
  seen[login] = { since: now(), last: now(), devices: deviceId ? [deviceId] : [] };
  persistSettings();
  log.info(`Tailscale account ${statusText(login)} signed in on ${whoName(deviceId)}, but its machines don't sign in by themselves (it isn't an owner; Settings → Security can allow it)`);
  broadcast('settings', publicSettings());
}

// ---------------------------------------------------------------- activity log
// What happened, for troubleshooting ("did the phone get it?", "did the laptop update?"): connections, items and
// deliveries, transfers, app updates, clean-ups and an hourly status line. Never message text; file names only.

const BIG_TRANSFER = 50 * 1024 * 1024; // start/finish lines (with speed) for transfers at least this big
const shortId = id => String(id || '').slice(0, 6);
const whoName = (id, fallback) => (id && devices[id]?.name) || fallback || (id ? `device ${shortId(id)}` : 'an unknown sender');
const targetsText = to => (!to?.length ? 'all devices' : to.map(t => whoName(t)).join(', '));

function describeItem(item) {
  if (item.kind === 'text') return `text (${(item.textLength ?? item.text?.length ?? 0).toLocaleString('en-US')} characters)`;
  return `file "${cutText(String(item.name || ''), 80)}" (${formatSize(item.size || 0)})`;
}

function durationText(ms) {
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec} s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return h < 48 ? `${h} h ${min % 60} min` : `${Math.round(h / 24)} days`;
}

const speedText = (bytes, ms) => `${formatSize(Math.round(bytes / Math.max(ms / 1000, 0.001)))}/s`;
const percentOf = (part, whole) => (whole ? `${Math.floor((part / whole) * 100)}%` : '0%');

// The app version a client reports (X-Beam-App-Version, `version=` on the event stream, or a Beam/x.y.z user agent).
function appVersionOf(req, url) {
  const raw = String(req.headers['x-beam-app-version'] || url.searchParams.get('version') || /\bBeam\/(\d[\w.+-]*)/.exec(req.headers['user-agent'] || '')?.[1] || '');
  return /^\d+(\.\d+){1,3}([-+][\w.]{1,12})?$/.test(raw) ? raw : '';
}

// Online/offline lines per device. A device that drops and comes back within a minute (a phone switching
// networks, a page reload) is not reported at all.
const onlineSince = new Map(); // device id -> when it came online
const offlinePending = new Map(); // device id -> timer for a pending "went offline" line

function noteOnline(id, req, url) {
  const pending = offlinePending.get(id);
  if (pending) {
    clearTimeout(pending);
    offlinePending.delete(id);
    return;
  }
  endOfflineSpell(id); // (1.18) a spell of 10 minutes or more goes into its history
  onlineSince.set(id, now());
  const d = devices[id];
  const version = appVersionOf(req, url) || d?.appVersion || '';
  // How it connects (1.7.3, audit S-08): https; loopback from this PC itself, which never leaves it (1.7.4: not called
  // plain http any more); or plain http over a network.
  const how = isHttps(req) ? 'https' : !viaTrustedProxy(req) && isLoopback(peerIp(req)) ? 'never leaves this PC' : 'plain http';
  log.info(`${whoName(id)} is online (${d?.platform || 'unknown'}${version ? ` ${version}` : ''}, from ${describeWhereSync(req)}, ${how})`);
}

function noteOffline(id) {
  clearTimeout(offlinePending.get(id));
  const leftAt = now();
  const timer = setTimeout(() => {
    offlinePending.delete(id);
    if (isOnline(id)) return;
    startOfflineSpell(id, leftAt);
    const since = onlineSince.get(id);
    onlineSince.delete(id);
    log.info(`${whoName(id)} went offline${since ? ` after ${durationText(leftAt - since)} online` : ''}`);
    // (1.17) Tailscale notices a machine that lost power or network only after a few minutes: look again then, so its
    // page can say why it's offline.
    setTimeout(() => { if (!isOnline(id)) refreshTailnet(true); }, FAST_TIMEOUTS ? 500 : 4 * 60e3).unref?.();
  }, 60_000);
  timer.unref?.();
  offlinePending.set(id, timer);
}

// Downloads: one line per item and device every 15 minutes (resumed ranges count as the same download).
const downloadSeen = new Map(); // item|device -> time logged

function noteDownload(req, url, item) {
  const deviceId = deviceIdOf(req, url);
  const key = `${item.id}|${deviceId || clientIp(req)}`;
  if (now() - (downloadSeen.get(key) || 0) < 15 * 60e3) return false;
  downloadSeen.set(key, now());
  const resumed = /^bytes=[1-9]\d*-/.test(req.headers.range || '');
  log.info(`${whoName(deviceId, 'A browser')} ${resumed ? 'resumed downloading' : 'is downloading'} ${describeItem(item)} [${shortId(item.id)}]`);
  return true;
}

// Wrong or revoked keys, at most one line per address every 10 minutes.
const badKeyLogged = new Map();
function noteBadKey(req) {
  const ip = clientIp(req);
  if (now() - (badKeyLogged.get(ip) || 0) < 10 * 60e3) return;
  badKeyLogged.set(ip, now());
  log.warn(`Refused a wrong or revoked key from ${describeWhereSync(req)} (an old or signed-out device, or someone guessing)`);
}

// An hourly line to compare against when something seems off, plus a warning when the disk runs low.
async function logStatus() {
  const all = Object.values(devices);
  const online = all.filter(d => isOnline(d.id));
  const disk = await diskInfo().catch(() => null);
  const busyUploads = [...uploads.values()].filter(u => now() - u.touched < 10 * 60e3).length;
  log.info(`Status: ${online.length} of ${all.length} devices online (${online.map(d => d.name).join(', ') || 'none'}); ` +
    `${items.length} items using ${formatSize(storageUsed())}${busyUploads ? `; ${busyUploads} upload${busyUploads > 1 ? 's' : ''} in progress` : ''}` +
    `${noteStats.sharedThisHour ? `; ${noteStats.sharedThisHour} phone notification${noteStats.sharedThisHour > 1 ? 's' : ''} shared` : ''}` +
    `${disk ? `; ${formatSize(disk.free)} free of ${formatSize(disk.total)}` : ''}; up ${durationText(process.uptime() * 1000)}`);
  if (disk && (disk.free < 5 * 1024 ** 3 || disk.free < disk.total * 0.05)) {
    log.warn(`The disk holding Beam's data is almost full: ${formatSize(disk.free)} free. Big files will be refused (507) when it runs out.`);
  }
  noteStats.sharedThisHour = 0;
  for (const [key, at] of downloadSeen) if (now() - at > 3600e3) downloadSeen.delete(key);
  for (const [key, at] of badKeyLogged) if (now() - at > 3600e3) badKeyLogged.delete(key);
}

// ---------------------------------------------------------------- sites (1.31)
// The web pages the user's machines serve over Tailscale (the user, 2026-11-06: every Tailscale site they have,
// listed in Beam). Found: each Beam for Windows (1.24) reports the
// pages its PC serves to the tailnet (status `sites`: a port and the page's title), listed at that PC's Tailscale name;
// only a device with a trusted sign-in counts. Added: an address the user typed (a Raspberry Pi's page, a NAS's).
// data/sites.json keeps the added ones and how found ones are named or hidden. The server checks each site when someone
// looks at the list, at most every SITES_FRESH_MS (does it answer, its title, its icon: lib/sites.js); nothing runs
// while nobody looks. Trusted sign-ins only: the list is a map of the tailnet's services.
const SITES_MAX = 50; // added by hand
const SITES_REPORTED_MAX = 24; // a PC's own
const SITES_FRESH_MS = FAST_TIMEOUTS ? 1500 : 2 * 60e3;
const SITES_ASK_MS = FAST_TIMEOUTS ? 200 : 10e3; // Refresh, at most this often
const SITE_TIMEOUT_MS = FAST_TIMEOUTS ? 2000 : 5000;
const SITE_ICON_MS = 6 * 3600e3; // an icon is fetched again after this
const SITE_ID = /^[a-f0-9]{8}$/;
const FOUND_KEY = /^([A-Za-z0-9_-]{8,64}):(\d{1,5})$/;
const FOUND_ID = /^([A-Za-z0-9_-]{8,64})\.(\d{1,5})$/;
const siteChecks = new Map(); // url -> { up, status?, title?, problem?, ms, at, iconUrl?, icon?, iconAt? }
let sitesChecking = null; // the running check (a promise)
let sitesCheckedAt = 0;
let sitesAskedAt = 0;
const broadcastSites = () => broadcast('sites', { at: now() });

function validateSites(v) {
  const out = { added: [], found: {} };
  if (!isPlainObject(v)) return out;
  for (const s of Array.isArray(v.added) ? v.added : []) {
    const url = sitesLib.parseSiteUrl(s?.url);
    if (!url || !SITE_ID.test(s.id) || out.added.some(a => a.id === s.id || a.url === url)) continue;
    out.added.push({ id: s.id, url, name: sitesLib.siteName(s.name), by: typeof s.by === 'string' && DEVICE_ID.test(s.by) ? s.by : null, at: Number.isFinite(s.at) ? s.at : 0 });
    if (out.added.length >= SITES_MAX) break;
  }
  for (const [k, o] of Object.entries(isPlainObject(v.found) ? v.found : {})) {
    if (!FOUND_KEY.test(k) || !isPlainObject(o)) continue;
    const e = {};
    const name = sitesLib.siteName(o.name);
    if (name) e.name = name;
    if (o.hidden === true) e.hidden = true;
    if (Object.keys(e).length) out.found[k] = e;
  }
  return out;
}

// The PCs' own sites: [{ key, device, port, title, url }], at each PC's Tailscale name (MagicDNS: works from every
// device on the tailnet, a phone's browser too).
function foundSites() {
  const trusted = trustedDevices();
  const out = [];
  for (const d of Object.values(devices)) {
    const list = d.status?.sites;
    if (!Array.isArray(list) || !list.length || d.temporary || !trusted.has(`${d.id}|${d.platform}`)) continue;
    const ts = tailscaleOf(d);
    const host = String(ts?.dns || '').replace(/\.$/, '') || (ts?.ip && net.isIPv4(ts.ip) ? ts.ip : '');
    if (!host) continue;
    for (const s of list) {
      const plain = (s.https && s.port === 443) || (!s.https && s.port === 80);
      out.push({ key: `${d.id}:${s.port}`, device: d, port: s.port, title: s.title, url: `${s.https ? 'https' : 'http'}://${host}${plain ? '' : `:${s.port}`}/` });
    }
  }
  return out;
}

// What the last check said, for the list.
const checkFields = c => (c ? {
  up: c.up, checkedAt: c.at, ms: c.ms,
  ...(c.status && { status: c.status }), ...(c.problem && { problem: c.problem }), ...(c.icon && { icon: c.icon }),
} : {});

// GET /api/sites's list: found ones (hidden ones too, marked) and added ones, by name.
function siteList() {
  const list = [];
  for (const f of foundSites()) {
    const o = sites.found[f.key] || {};
    const host = sitesLib.shortHost(f.url);
    list.push({
      id: `${f.device.id}.${f.port}`, kind: 'found', url: f.url, host, name: o.name || f.title || host, title: f.title,
      ...(o.name && { renamed: true }), ...(o.hidden && { hidden: true }),
      device: f.device.id, deviceName: f.device.name, deviceOnline: isOnline(f.device.id),
      ...checkFields(siteChecks.get(f.url)),
    });
  }
  const foundUrls = new Set(list.map(s => s.url));
  for (const a of sites.added) {
    const c = siteChecks.get(a.url);
    const host = sitesLib.shortHost(a.url);
    list.push({
      id: a.id, kind: 'added', url: a.url, host, name: a.name || c?.title || host,
      ...(a.name && { renamed: true }), ...(c?.title && { title: c.title }), ...(foundUrls.has(a.url) && { alsoFound: true }),
      ...checkFields(c),
    });
  }
  return list.sort((x, y) => (Boolean(x.hidden) - Boolean(y.hidden)) || x.name.localeCompare(y.name, undefined, { sensitivity: 'base' }) || x.url.localeCompare(y.url));
}

async function checkOneSite(url) {
  const r = await sitesLib.checkSite(outbound.request, url, { timeout: SITE_TIMEOUT_MS });
  const before = siteChecks.get(url);
  const { iconUrl, ...entry } = r;
  entry.at = now();
  if (iconUrl && before?.iconUrl === iconUrl && now() - (before.iconAt || 0) < SITE_ICON_MS) Object.assign(entry, { iconUrl, icon: before.icon, iconAt: before.iconAt });
  else if (iconUrl) Object.assign(entry, { iconUrl, icon: await sitesLib.fetchIcon(outbound.request, iconUrl, { timeout: SITE_TIMEOUT_MS }), iconAt: now() });
  else if (!r.up && before?.icon) Object.assign(entry, { iconUrl: before.iconUrl, icon: before.icon, iconAt: before.iconAt }); // down: it keeps its icon
  if (!entry.icon) delete entry.icon;
  siteChecks.set(url, entry);
  return entry;
}

// Checks every site that isn't hidden (all at once), unless the last check is recent. Resolves when done; the `sites`
// event tells the lists.
function checkSitesSoon(force = false) {
  if (sitesChecking) return sitesChecking;
  if (!force && now() - sitesCheckedAt < SITES_FRESH_MS) return null;
  const list = siteList();
  const urls = [...new Set(list.filter(s => !s.hidden).map(s => s.url))];
  const keep = new Set(list.map(s => s.url));
  for (const u of siteChecks.keys()) if (!keep.has(u)) siteChecks.delete(u);
  if (!urls.length) { sitesCheckedAt = now(); return null; }
  sitesChecking = Promise.all(urls.map(u => checkOneSite(u).catch(() => {})))
    .finally(() => { sitesChecking = null; sitesCheckedAt = now(); broadcastSites(); });
  return sitesChecking;
}

function sitesCaller(req, url, change = false) {
  if (!isTrusted(authOf(req))) throw notTrusted(change ? 'change your sites' : 'see your sites');
  if (change) requireLasting(req, url, 'change your sites');
  return resolveAlias(deviceIdOf(req, url) || '');
}

// ---------------------------------------------------------------- weather (1.36)
// LocalCast's weather in Beam (the user, 2026-11-21: "my local cast weather should be part of this app", then "you
// should just implement the page that is served by tailscale into beam, i wont change that link"): a Weather row on
// every device that opens LocalCast's own page at its tailnet address. LocalCast isn't changed: Beam reads its page
// data (lib/weather.js) for the row's summary. Where it is: BEAM_WEATHER_URL ("off": none), else Settings' `weather`
// ({ url }, or false: off), else the first Site titled LocalCast (Desktop's Beam app finds it: Sites).
const WEATHER_FRESH_MS = FAST_TIMEOUTS ? 400 : 60e3;
const WEATHER_TIMEOUT_MS = FAST_TIMEOUTS ? 2000 : 5000;
let weatherCache = null; // { url, at, summary, summaryAt, error }
let weatherReading = null;

function weatherSource() {
  const fromEnv = String(env.BEAM_WEATHER_URL || '').trim();
  if (fromEnv) {
    if (/^off$/i.test(fromEnv)) return null;
    const url = sitesLib.parseSiteUrl(fromEnv);
    return url ? { url, how: 'env' } : null;
  }
  if (settings.weather === false) return null;
  if (settings.weather?.url) return { url: settings.weather.url, how: 'set' };
  const s = siteList().find(x => !x.hidden && /\bLocalCast\b/i.test(`${x.title || ''} ${x.name || ''}`));
  return s ? { url: s.url, how: 'found', name: s.name } : null;
}

// For Settings: where the weather comes from, or why there's none.
function weatherInfo() {
  const src = weatherSource();
  const off = /^off$/i.test(String(env.BEAM_WEATHER_URL || '').trim()) || (!env.BEAM_WEATHER_URL && settings.weather === false);
  return { url: src?.url || null, how: src?.how || null, off, fixed: Boolean(env.BEAM_WEATHER_URL) };
}

// The summary, read again when the last read is older than WEATHER_FRESH_MS (one read at a time). A read that fails
// keeps the last summary, with the reason.
async function weatherNow(src) {
  const fresh = weatherCache?.url === src.url && now() - weatherCache.at < WEATHER_FRESH_MS;
  if (fresh) return weatherCache;
  weatherReading ||= weatherLib.read(outbound.request, src.url, { timeout: WEATHER_TIMEOUT_MS })
    .then(summary => ({ url: src.url, at: now(), summary, summaryAt: now(), error: null }),
      err => {
        const kept = weatherCache?.url === src.url ? weatherCache : null;
        return { url: src.url, at: now(), summary: kept?.summary || null, summaryAt: kept?.summaryAt || null, error: String(err?.message || 'it didn’t answer') };
      })
    .then(c => { weatherCache = c; return c; })
    .finally(() => { weatherReading = null; });
  return weatherReading;
}

// GET /api/weather: { url, how, at, summaryAt, name, locale, units, now, today, hazards, error? }, or { url: null,
// off } when there's none. Trusted sign-ins, as the Sites list (it names a page on the tailnet).
async function getWeather(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('see the weather');
  await refreshTailnet(); // (Sites' found pages are at the PCs' Tailscale names)
  const src = weatherSource();
  if (!src) return send(res, 200, { url: null, off: weatherInfo().off }, { 'Cache-Control': 'no-store' });
  const c = await weatherNow(src);
  send(res, 200, { url: src.url, how: src.how, at: c.at, summaryAt: c.summaryAt, ...(c.summary || {}), ...(c.error && { error: c.error }) }, { 'Cache-Control': 'no-store' });
}

// ---------------------------------------------------------------- the building (1.51)
// The hub's own status as a Building row (the user's list for work PCs, item 12; the hub made a "Status feed key" for
// it: "Copy it into Beam now"). Settings → Work PCs takes the feed's address and key (a trusted, lasting sign-in), read
// once before they're kept. The key stays in settings.json: never sent to a device (a fingerprint tells which one is
// set), never in the log. The feed is read only while someone looks (BUILDING_FRESH_MS), one read at a time; a read
// that fails keeps the last status, with the reason. What's kept of it: lib/building.js.
const BUILDING_FRESH_MS = FAST_TIMEOUTS ? 400 : 30e3;
const BUILDING_TIMEOUT_MS = FAST_TIMEOUTS ? 2000 : 10e3;
let buildingCache = null; // { url, print, at, status, statusAt, error, reason }
let buildingReading = null; // { url, print, promise }
const buildingPrint = key => sha256hex(`beam-building\n${key}`).slice(0, 8);

function buildingNow(b) {
  const print = buildingPrint(b.key);
  if (buildingCache?.url === b.url && buildingCache.print === print && now() - buildingCache.at < BUILDING_FRESH_MS) return buildingCache;
  if (buildingReading?.url === b.url && buildingReading.print === print) return buildingReading.promise;
  const promise = buildingLib.read(outbound.request, b.url, b.key, { timeout: BUILDING_TIMEOUT_MS })
    .then(status => ({ url: b.url, print, at: now(), status, statusAt: now(), error: null }), err => {
      const kept = buildingCache?.url === b.url ? buildingCache : null;
      logOnce(`building ${err.kind || 'down'}`, `The Building row couldn’t read the hub: ${err.message}`, n => `The Building row couldn’t read the hub ${n} more times`);
      return { url: b.url, print, at: now(), status: kept?.status || null, statusAt: kept?.statusAt || null, error: err.message, reason: err.kind || 'down' };
    })
    .then(c => {
      if (settings.building?.url === c.url && buildingPrint(settings.building.key) === c.print) buildingCache = c;
      return c;
    })
    .finally(() => { if (buildingReading?.promise === promise) buildingReading = null; });
  buildingReading = { url: b.url, print, promise };
  return promise;
}

const buildingAnswer = (b, c) => ({
  set: true, url: b.url, key: buildingPrint(b.key), since: b.since || null, by: b.by || null,
  checkedAt: c.at, statusAt: c.statusAt, status: c.status, ...(c.error && { error: c.error, reason: c.reason }),
});
const buildingChanged = () => broadcast('building', { at: now() }, null, c => c.trusted);

// GET /api/building: { set: false }, or { set, url, key (its fingerprint), since, by, checkedAt, statusAt, status: { hub,
// site, link, at, overall, tiles, attention, counts } | null, error?, reason? }. Trusted sign-ins: it's the site's state.
async function getBuilding(req, res) {
  if (!isTrusted(authOf(req))) throw notTrusted('see the building');
  const b = settings.building;
  if (!b?.url || !b?.key) return send(res, 200, { set: false }, { 'Cache-Control': 'no-store' });
  send(res, 200, buildingAnswer(b, await buildingNow(b)), { 'Cache-Control': 'no-store' });
}

// PUT /api/building { url, key? }: the feed's address and key (left out: the one set stays), read once first: 400 with
// `reason` key | down | answer when that fails, and nothing is kept.
async function putBuilding(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('connect the Building row');
  requireLasting(req, url, 'connect the Building row');
  const body = await readJson(req);
  const feed = sitesLib.parseSiteUrl(body.url);
  if (!feed) throw httpError(400, 'url must be the hub’s feed address (http or https)');
  const key = body.key == null ? settings.building?.key : body.key;
  if (typeof key !== 'string' || !buildingLib.KEY.test(key)) throw httpError(400, body.key == null ? 'key is needed: the hub’s status feed key' : 'key must be the hub’s status feed key, as the hub shows it');
  let status;
  try {
    status = await buildingLib.read(outbound.request, feed, key, { timeout: BUILDING_TIMEOUT_MS });
  } catch (err) {
    throw httpError(400, `The hub didn’t take it: ${err.message}`, { reason: err.kind || 'down' });
  }
  const who = resolveAlias(deviceIdOf(req, url) || '');
  settings.building = { url: feed, key, since: now(), by: who && devices[who] ? devices[who].name : null };
  persistSettings();
  buildingCache = { url: feed, print: buildingPrint(key), at: now(), status, statusAt: now(), error: null };
  log.info(`${whoName(who, 'A device')} connected the Building row to ${status.hub || 'a hub'}`);
  record('access', 'building', { req, url, what: `connected the Building row to ${status.hub || 'a hub'}` }); // (1.59)
  buildingChanged();
  send(res, 200, buildingAnswer(settings.building, buildingCache));
}

// DELETE /api/building: the Building row goes (the key with it). 204.
async function deleteBuilding(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('disconnect the Building row');
  requireLasting(req, url, 'disconnect the Building row');
  if (settings.building) {
    delete settings.building;
    persistSettings();
    buildingCache = null;
    log.info(`${whoName(resolveAlias(deviceIdOf(req, url) || ''), 'A device')} disconnected the Building row`);
  record('access', 'building-off', { req, url, what: 'disconnected the Building row' }); // (1.59)
    buildingChanged();
  }
  send(res, 204);
}

// GET /api/sites: { sites, checking, checkedAt }. A check starts when the last one is older than SITES_FRESH_MS.
async function getSites(req, res, _m, url) {
  sitesCaller(req, url);
  await refreshTailnet(); // the PCs' Tailscale names (cached 15 s)
  checkSitesSoon();
  send(res, 200, { sites: siteList(), checking: Boolean(sitesChecking), checkedAt: sitesCheckedAt || null }, { 'Cache-Control': 'no-store' });
}

// POST /api/sites/check: every site again now (Refresh). 202; the `sites` event says when it's done.
async function checkSitesNow(req, res, _m, url) {
  sitesCaller(req, url);
  await refreshTailnet();
  if (now() - sitesAskedAt >= SITES_ASK_MS) { sitesAskedAt = now(); checkSitesSoon(true); }
  send(res, 202, { checking: Boolean(sitesChecking) });
}

const siteNameOf = (body, what = 'name') => {
  if (body[what] === null) return '';
  if (typeof body[what] !== 'string') throw httpError(400, `${what} must be text (or null for the page's own title)`);
  return sitesLib.siteName(body[what]);
};

// POST /api/sites { url, name? }: 201 { site }, checked first (a few seconds at most). A hidden found site with that
// address comes back instead (200).
async function addSite(req, res, _m, url) {
  const me = sitesCaller(req, url, true);
  await refreshTailnet();
  const body = await readJson(req);
  const href = sitesLib.parseSiteUrl(body.url);
  if (!href) throw httpError(400, 'url must be a web address, like http://my-pi:8080');
  const name = body.name === undefined ? '' : siteNameOf(body);
  const found = foundSites().find(f => f.url === href);
  if (found) {
    if (!sites.found[found.key]?.hidden) throw httpError(409, `That site is in the list already (found on ${found.device.name})`);
    delete sites.found[found.key].hidden;
    if (name) sites.found[found.key].name = name;
    if (!Object.keys(sites.found[found.key]).length) delete sites.found[found.key];
    persistSites();
    broadcastSites();
    return send(res, 200, { site: siteList().find(s => s.url === href && s.kind === 'found') });
  }
  if (sites.added.some(a => a.url === href)) throw httpError(409, 'That site is in the list already');
  if (sites.added.length >= SITES_MAX) throw httpError(409, `Beam keeps ${SITES_MAX} sites you add at most`);
  let id;
  do id = crypto.randomBytes(4).toString('hex'); while (sites.added.some(a => a.id === id));
  sites.added.push({ id, url: href, name, by: me || null, at: now() });
  persistSites();
  log.info(`${whoName(me, 'A device')} added the site ${name || sitesLib.shortHost(href)}`);
  await checkOneSite(href).catch(() => {});
  broadcastSites();
  send(res, 201, { site: siteList().find(s => s.id === id) });
}

// PATCH /api/sites/{id} { name?, url?, hidden? }: an added site's name and address; a found one's name and whether it's
// hidden. name null (or empty): the page's own title again.
async function editSite(req, res, [id], url) {
  const me = sitesCaller(req, url, true);
  await refreshTailnet();
  const body = await readJson(req);
  const unknown = Object.keys(body).filter(k => !['name', 'url', 'hidden'].includes(k));
  if (unknown.length) throw httpError(400, `Can't change ${unknown.join(', ')} here`);
  const site = siteList().find(s => s.id === id);
  if (!site) throw httpError(404, 'No such site');
  let recheck = null;
  if (site.kind === 'added') {
    if (body.hidden !== undefined) throw httpError(400, 'A site you added is removed, not hidden');
    const a = sites.added.find(x => x.id === id);
    if (body.url !== undefined) {
      const href = sitesLib.parseSiteUrl(body.url);
      if (!href) throw httpError(400, 'url must be a web address, like http://my-pi:8080');
      if (href !== a.url && (sites.added.some(x => x.url === href) || foundSites().some(f => f.url === href))) throw httpError(409, 'That site is in the list already');
      if (href !== a.url) { a.url = href; recheck = href; }
    }
    if (body.name !== undefined) a.name = siteNameOf(body);
  } else {
    if (body.url !== undefined) throw httpError(400, 'A site found on a PC keeps its address');
    const key = `${site.device}:${id.split('.')[1]}`;
    const o = { ...(sites.found[key] || {}) };
    if (body.name !== undefined) {
      const name = siteNameOf(body);
      if (name) o.name = name; else delete o.name;
    }
    if (body.hidden !== undefined) {
      if (typeof body.hidden !== 'boolean') throw httpError(400, 'hidden must be true or false');
      if (body.hidden) o.hidden = true; else delete o.hidden;
      if (!body.hidden) recheck = site.url;
    }
    if (Object.keys(o).length) sites.found[key] = o; else delete sites.found[key];
  }
  persistSites();
  if (body.hidden !== undefined) log.info(`${whoName(me, 'A device')} ${body.hidden ? 'hid' : 'showed'} the site ${site.name}`);
  if (recheck) await checkOneSite(recheck).catch(() => {});
  broadcastSites();
  send(res, 200, { site: siteList().find(s => s.id === id) });
}

// DELETE /api/sites/{id}: a site you added goes (a found one is hidden instead: PATCH { hidden: true }).
async function deleteSite(req, res, [id], url) {
  const me = sitesCaller(req, url, true);
  await refreshTailnet();
  const a = sites.added.find(x => x.id === id);
  if (!a) {
    if (FOUND_ID.test(id) && siteList().some(s => s.id === id)) throw httpError(400, 'A site found on a PC is hidden, not removed (PATCH {"hidden": true})');
    throw httpError(404, 'No such site');
  }
  sites.added = sites.added.filter(x => x !== a);
  siteChecks.delete(a.url);
  persistSites();
  log.info(`${whoName(me, 'A device')} removed the site ${a.name || sitesLib.shortHost(a.url)}`);
  broadcastSites();
  send(res, 204);
}

// A removed device's names and hiding go with it.
function forgetSitesOf(id) {
  let changed = false;
  for (const k of Object.keys(sites.found)) if (k.startsWith(`${id}:`)) { delete sites.found[k]; changed = true; }
  if (changed) persistSites();
}

// ---------------------------------------------------------------- device status, ring, Wake-on-LAN, Remote Desktop
// Apps report their battery, free storage, OS, network adapters (for Wake-on-LAN) and whether Remote Desktop is on.
// MAC addresses stay on the server: they are used to wake a PC and sent to no client but (1.24) the Beam for Linux
// computers that relay that wake (wakeDevice).

// (1.20) startsWithWindows: the PC's Beam app is in Windows' own startup list; startWanted: its user wants it there
// (1.22) model, bootedAt, temperature, throttled: Beam for Linux (a Raspberry Pi first)
const STATUS_FIELDS = new Set(['battery', 'storage', 'os', 'macs', 'remoteDesktop', 'remoteControl', 'locked', 'update', 'startsWithWindows', 'startWanted',
  'model', 'bootedAt', 'temperature', 'throttled', 'controlProblem', 'uacOnScreen', 'sites', 'commands', 'hwBlackbox', 'rdpGraphics', 'collect', 'phone',
  'hostname', 'health', 'screens']); // (1.50) screens: a work PC's sessions; (1.48) hostname; (1.49) health: a work PC's (the work agent 1.3) the PC's own name (the work agent 1.2, Windows 1.38): a building monitor matches PCs by it
// (1.38, Windows 1.30, the 2026-11-21 audit's RD2) status `rdpGraphics`: the Group Policy settings that decide Remote
// Desktop's picture there (true/false when set, absent when not) and its frame-rate limit when set (DWMFRAMEINTERVAL)
const RDP_GRAPHICS_FLAGS = ['gpu', 'avc444', 'hwEncode'];
// (1.22) What a Raspberry Pi's firmware says about its power and speed (vcgencmd get_throttled), now and since it started.
const THROTTLE_FLAGS = new Set(['undervoltage', 'capped', 'throttled', 'softLimit']);
const HOT_C = 80; // a Pi 4 or 5 slows itself down from 80 °C
// One line of text from a device: no control or direction characters, trimmed.
const statusText = v => typeof v === 'string' ? v.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, ' ').replace(BIDI, '').replace(/\s+/g, ' ').trim() : '';
const MAC = /^([0-9a-f]{2})([:-]?)([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})\2([0-9a-f]{2})$/i;

function normalizeMac(value) {
  const m = MAC.exec(String(value ?? '').trim());
  if (!m) return null;
  const bytes = [m[1], m[3], m[4], m[5], m[6], m[7]].map(h => h.toLowerCase());
  // Unset, broadcast and multicast addresses can't belong to a network card.
  if (bytes.every(b => b === '00') || bytes.every(b => b === 'ff') || parseInt(bytes[0], 16) & 1) return null;
  return bytes.join(':');
}

// (1.35, Windows 1.27) What HW Blackbox (the user's hardware monitor, where a PC runs it) says there: its version, its
// Diagnose counts and the findings that aren't fine, the last time the PC went off without shutting down (with the power
// supply's last readings), its dashboard's port (for its own PC's window), when it looked. Keys it doesn't know are
// left out (newer apps may say more).
const HWB_LEVELS = new Set(['bad', 'warn', 'info']);
// (1.54) what a new service's or task's arguments say (worked out on the PC; the arguments never leave it)
const HEALTH_FLAGS = new Set(['encoded', 'download', 'script', 'hidden']);
// (1.49, the work agent 1.3) A work PC's health, read as SYSTEM: readings and findings (`checks`, as HW Blackbox's).
// Lenient for what it doesn't know (a newer agent's fields are dropped until this server knows them), strict for what it
// keeps: numbers in range, text cut, lists capped.
function parseHealth(v) {
  const bad = what => httpError(400, `health: ${what}`);
  if (!isPlainObject(v)) throw bad('must be an object');
  const n = (x, lo, hi) => (typeof x === 'number' && Number.isFinite(x) && x >= lo && x <= hi ? x : undefined);
  const int = (x, lo, hi) => (Number.isSafeInteger(x) && x >= lo && x <= hi ? x : undefined);
  const text = (x, max) => { const s = statusText(x); return s ? [...s].slice(0, max).join('') : ''; };
  const TB = 1024 ** 5;
  const out = { at: int(v.at, Date.UTC(2000, 0, 1), now() + 86400e3) || now() };
  if (isPlainObject(v.cpu) && n(v.cpu.load, 0, 100) !== undefined) out.cpu = { load: Math.round(v.cpu.load) };
  if (isPlainObject(v.memory)) {
    const used = int(v.memory.used, 0, TB), total = int(v.memory.total, 1, TB);
    if (used !== undefined && total !== undefined && used <= total) out.memory = { used, total };
  }
  if (Array.isArray(v.drives)) {
    out.drives = v.drives.slice(0, 26).filter(isPlainObject).map(d => {
      const name = text(d.name, 8), label = text(d.label, 60), free = int(d.free, 0, 64 * TB), total = int(d.total, 1, 64 * TB);
      return name && free !== undefined && total !== undefined && free <= total ? { name, ...(label && { label }), free, total } : null;
    }).filter(Boolean);
    if (!out.drives.length) delete out.drives;
  }
  if (Array.isArray(v.disks)) {
    out.disks = v.disks.slice(0, 16).filter(isPlainObject).map(d => {
      const model = text(d.model, 80);
      if (!model) return null;
      const media = ['SSD', 'HDD'].includes(d.media) ? d.media : 'unknown';
      const health = ['healthy', 'warning', 'unhealthy'].includes(d.health) ? d.health : 'unknown';
      const size = int(d.size, 1, 64 * TB), temp = int(d.temp, 1, 119), wear = int(d.wear, 0, 100), hours = int(d.hours, 0, 1e6);
      const readErrors = int(d.readErrors, 0, 1e12), writeErrors = int(d.writeErrors, 0, 1e12);
      // (1.49.2, the agent 1.3.2) Windows' disk number, its drive letters, its 7 days of retries / bad blocks
      const number = int(d.number, 0, 255), resets = int(d.resets, 1, 1e6), badBlocks = int(d.badBlocks, 1, 1e6);
      const letters = Array.isArray(d.letters) ? d.letters.filter(x => typeof x === 'string' && /^[A-Z]:$/.test(x)).slice(0, 26) : [];
      return { model, media, health, ...(d.failing === true && { failing: true }), ...(size !== undefined && { size }), ...(temp !== undefined && { temp }),
        ...(wear !== undefined && { wear }), ...(hours !== undefined && { hours }), ...(readErrors && { readErrors }), ...(writeErrors && { writeErrors }),
        ...(number !== undefined && { number }), ...(letters.length && { letters }), ...(resets && { resets }), ...(badBlocks && { badBlocks }) };
    }).filter(Boolean);
    if (!out.disks.length) delete out.disks;
  }
  if (isPlainObject(v.battery) && int(v.battery.health, 1, 100) !== undefined) {
    out.battery = { health: v.battery.health, ...(int(v.battery.cycles, 1, 1e5) !== undefined && { cycles: v.battery.cycles }) };
  }
  if (Array.isArray(v.antivirus)) {
    out.antivirus = v.antivirus.slice(0, 6).filter(a => isPlainObject(a) && text(a.name, 60)).map(a => ({ name: text(a.name, 60), on: a.on === true, current: a.current !== false }));
    if (!out.antivirus.length) delete out.antivirus;
  }
  if (v.restartPending === true) out.restartPending = true;
  // (1.54, the work agent 1.6: the building hub's checks on every work PC; data only, the hub judges them) remote-access
  // tools, services and scheduled tasks new since the agent's first look (a program's path and flags, never its
  // arguments), Windows Update, BitLocker
  const ms = x => int(x, Date.UTC(2000, 0, 1), now() + 86400e3);
  if (Array.isArray(v.remoteTools)) {
    out.remoteTools = v.remoteTools.slice(0, 30).filter(isPlainObject).map(t => {
      const name = text(t.name, 60), version = text(t.version, 40);
      return name ? { name, ...(version && { version }), running: t.running === true } : null;
    }).filter(Boolean);
  }
  // (1.55, the agent 1.7) `removed` too, and autostart's entries (where they're set: a Run key, a Startup folder, WMI…)
  const gone = list => (Array.isArray(list) ? list : []).slice(0, 20).filter(isPlainObject).map(r => {
    const at = ms(r.at), name = text(r.name, 256), where = text(r.where, 40), account = text(r.account, 100);
    return at !== undefined && name ? { name, ...(where && { where }), ...(account && { account }), at } : null;
  }).filter(Boolean);
  for (const kind of ['services', 'tasks', 'autostart']) {
    const x = v[kind];
    if (!isPlainObject(x) || int(x.total, 0, 1e5) === undefined) continue;
    const added = (Array.isArray(x.added) ? x.added : []).slice(0, 20).filter(isPlainObject).map(a => {
      const name = text(a.name, 256), at = ms(a.at);
      if (!name || at === undefined) return null;
      const display = text(a.display, 100), start = text(a.start, 20), run = text(a.run, 260), account = text(a.account, 100), where = text(a.where, 40);
      const flags = Array.isArray(a.flags) ? [...new Set(a.flags.filter(f => HEALTH_FLAGS.has(f)))] : [];
      return { ...(where && { where }), name, ...(display && { display }), ...(start && { start }), run, ...(flags.length && { flags }), ...(account && { account }), at };
    }).filter(Boolean);
    const more = int(x.more, 1, 1e5), removed = gone(x.removed);
    out[kind] = { total: x.total, added, ...(removed.length && { removed }), ...(more && { more }) };
  }
  if (isPlainObject(v.network)) out.network = parseNetwork(v.network, text);
  if (isPlainObject(v.accounts)) out.accounts = parseAccounts(v.accounts, text, ms);
  if (isPlainObject(v.programs) && int(v.programs.total, 0, 1e5) !== undefined && /^[0-9a-f]{64}$/.test(v.programs.hash)) {
    const p = v.programs;
    const prog = (x, withAt) => {
      if (!isPlainObject(x)) return null;
      const name = text(x.name, 200), publisher = text(x.publisher, 120), version = text(x.version, 60), at = withAt ? ms(x.at) : 0;
      const installed = typeof x.installed === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.installed) ? x.installed : '';
      return name && at !== undefined ? { name, ...(publisher && { publisher }), ...(version && { version }), ...(installed && { installed }), ...(withAt && { at }) } : null;
    };
    const more = int(p.more, 1, 1e5);
    out.programs = { total: p.total, hash: p.hash,
      ...(Array.isArray(p.items) && { items: p.items.slice(0, 1000).map(x => prog(x, false)).filter(Boolean) }),
      added: (Array.isArray(p.added) ? p.added : []).slice(0, 20).map(x => prog(x, true)).filter(Boolean),
      removed: (Array.isArray(p.removed) ? p.removed : []).slice(0, 20).map(x => prog(x, true)).filter(Boolean), ...(more && { more }) };
  }
  if (isPlainObject(v.security)) out.security = parseHardening(v.security, text, ms);
  if (isPlainObject(v.logons)) out.logons = parseLogons(v.logons, text);
  // (1.56, the work agent 1.8 / Windows 1.44) sessions in through remote tools (24 h) and a VPN connected now
  const r = v.remoteSessions;
  if (isPlainObject(r) && ISO_UTC.test(r.since ?? '') && ISO_UTC.test(r.until ?? '')) {
    out.remoteSessions = { since: r.since, until: r.until,
      sessions: (Array.isArray(r.sessions) ? r.sessions : []).slice(0, 100).filter(s => isPlainObject(s) && ISO_UTC.test(s.at ?? '') && text(s.tool, 40)).map(s => {
        const from = text(s.from, 80), who = text(s.who, 120), user = text(s.user, 100), via = text(s.via, 80);
        return { tool: text(s.tool, 40), at: s.at, ...(ISO_UTC.test(s.end ?? '') && { end: s.end }), ...(from && { from }), ...(who && { who }), ...(user && { user }), ...(via && { via }), direction: 'in' };
      }),
      connected: (Array.isArray(r.connected) ? r.connected : []).slice(0, 10).filter(c => isPlainObject(c) && text(c.tool, 40)).map(c => {
        const adapter = text(c.adapter, 80);
        return { tool: text(c.tool, 40), ...(adapter && { adapter }), ipv4: strs(c.ipv4, 4, x => /^\d{1,3}(\.\d{1,3}){3}$/.test(x)) };
      }) };
  }
  if (isPlainObject(v.updates) && int(v.updates.pending, 0, 1e4) !== undefined && ms(v.updates.checkedAt) !== undefined) {
    const u = v.updates;
    out.updates = { pending: u.pending, ...(u.pending > 0 && ms(u.pendingSince) !== undefined && { pendingSince: u.pendingSince }),
      ...(ms(u.lastInstalled) !== undefined && { lastInstalled: u.lastInstalled }), rebootRequired: u.rebootRequired === true, checkedAt: u.checkedAt,
      ...(ms(u.searchedAt) !== undefined && { searchedAt: u.searchedAt }) };
  }
  if (Array.isArray(v.bitlocker)) {
    out.bitlocker = v.bitlocker.slice(0, 26).filter(b => isPlainObject(b) && typeof b.drive === 'string' && /^[A-Z]:$/.test(b.drive)).map(b => ({
      drive: b.drive, protection: ['on', 'off', 'suspended'].includes(b.protection) ? b.protection : 'unknown', encrypted: int(b.encrypted, 0, 100) ?? 0 }));
  }
  if (isPlainObject(v.events)) {
    const e = {};
    for (const k of ['days', 'hardware', 'hardwareFatal', 'disk', 'badBlocks', 'diskResets', 'corruption', 'unexpected', 'serviceCrashes']) {
      const x = int(v.events[k], 0, 1e6);
      if (x !== undefined) e[k] = x;
    }
    // (1.50, the work agent 1.4) which services stopped unexpectedly, and how often (10 at most)
    if (Array.isArray(v.events.services)) {
      const services = v.events.services.slice(0, 10).filter(isPlainObject).map(x => ({ name: text(x.name, 60), count: int(x.count, 1, 1e6) })).filter(x => x.name && x.count);
      if (services.length) e.services = services;
    }
    if (Object.keys(e).length) out.events = e;
  }
  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks) || v.checks.length > 12) throw bad('checks: a list of at most 12');
    out.checks = v.checks.map(c => {
      if (!isPlainObject(c) || !HWB_LEVELS.has(c.level)) throw bad('checks: each {"id", "level": "bad"|"warn"|"info", "title", "summary"?}');
      const id = text(c.id, 80), title = text(c.title, 80), summary = text(c.summary, 300);
      if (!title) throw bad('checks: each needs a title');
      return { ...(id && { id }), level: c.level, title, ...(summary && { summary }) };
    });
  } else out.checks = [];
  return out;
}

// (1.55, the agent 1.7 / Windows 1.43: the building hub's second list) Each part checked and cut like the rest of health;
// what doesn't fit is left out, never a 400 (an agent newer than this server keeps reporting).
const IP_TEXT = /^[0-9a-fA-F:.%]{2,45}$/;
const SID_TEXT = /^S-1(-\d+){1,15}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const strs = (list, max, ok) => (Array.isArray(list) ? list : []).filter(x => typeof x === 'string' && ok(x)).slice(0, max);

function parseNetwork(v, text) {
  const adapters = (Array.isArray(v.adapters) ? v.adapters : []).slice(0, 16).filter(isPlainObject).map(a => {
    const name = text(a.name, 80);
    if (!name) return null;
    const description = text(a.description, 120), mac = normalizeMac(a.mac), ssid = text(a.ssid, 64);
    return { name, ...(description && { description }), ...(mac && { mac }), dhcp: a.dhcp === true,
      ipv4: strs(a.ipv4, 8, x => /^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/.test(x)), gateway: strs(a.gateway, 4, x => IP_TEXT.test(x)), dns: strs(a.dns, 8, x => IP_TEXT.test(x)),
      ...(ssid && { ssid }) };
  }).filter(Boolean);
  const p = isPlainObject(v.proxy) ? v.proxy : {};
  const winhttp = text(p.winhttp, 200);
  const users = (Array.isArray(p.users) ? p.users : []).slice(0, 10).filter(isPlainObject).map(u => {
    const user = text(u.user, 100), server = text(u.server, 200), autoConfig = text(u.autoConfig, 200);
    return user ? { user, enabled: u.enabled === true, ...(server && { server }), ...(autoConfig && { autoConfig }) } : null;
  }).filter(Boolean);
  return { adapters, proxy: { ...(winhttp && { winhttp }), users } };
}

function parseAccounts(v, text, ms) {
  const members = list => (Array.isArray(list) ? list : []).slice(0, 100).filter(isPlainObject).map(m => {
    const name = text(m.name, 120);
    return name ? { name, ...(typeof m.sid === 'string' && SID_TEXT.test(m.sid) && { sid: m.sid }) } : null;
  }).filter(Boolean);
  const users = (Array.isArray(v.users) ? v.users : []).slice(0, 200).filter(isPlainObject).map(u => {
    const name = text(u.name, 100), lastLogon = ms(u.lastLogon), passwordSet = ms(u.passwordSet);
    return name ? { name, enabled: u.enabled === true, ...(lastLogon !== undefined && { lastLogon }), ...(passwordSet !== undefined && { passwordSet }) } : null;
  }).filter(Boolean);
  const rdp = isPlainObject(v.rdp) ? { enabled: v.rdp.enabled === true, nla: v.rdp.nla === true } : undefined;
  return { users, admins: members(v.admins), rdpUsers: members(v.rdpUsers), ...(rdp && { rdp }), laps: ['windows', 'legacy', 'none'].includes(v.laps) ? v.laps : 'none' };
}

function parseHardening(v, text, ms) {
  const bools = (x, keys) => (isPlainObject(x) ? Object.fromEntries(keys.filter(k => typeof x[k] === 'boolean').map(k => [k, x[k]])) : {});
  const out = { firewall: bools(v.firewall, ['domain', 'private', 'public']), smb1: bools(v.smb1, ['server', 'client']) };
  if (isPlainObject(v.hosts) && /^[0-9a-f]{64}$/.test(v.hosts.sha256) && Number.isSafeInteger(v.hosts.lines) && v.hosts.lines >= 0) {
    out.hosts = { sha256: v.hosts.sha256, lines: v.hosts.lines };
    // (1.56.1) Tailscale's own MagicDNS entries, left out of sha256 and lines by the agent 1.8.1 / Windows 1.44.1
    if (Number.isSafeInteger(v.hosts.tailscale) && v.hosts.tailscale > 0) out.hosts.tailscale = v.hosts.tailscale;
  }
  const r = v.roots;
  if (isPlainObject(r) && Number.isSafeInteger(r.total) && r.total >= 0 && /^[0-9a-f]{64}$/.test(r.hash)) {
    const cert = (c, full) => {
      if (!isPlainObject(c) || typeof c.thumbprint !== 'string' || !/^[0-9A-Fa-f]{40}$/.test(c.thumbprint) || !['Root', 'AuthRoot'].includes(c.store)) return null;
      const at = ms(c.at), subject = text(c.subject, 200);
      return at !== undefined ? { thumbprint: c.thumbprint.toUpperCase(), store: c.store, ...(full && subject && { subject }), at } : null;
    };
    const more = Number.isSafeInteger(r.more) && r.more > 0 ? r.more : 0;
    out.roots = { total: r.total, hash: r.hash, added: (Array.isArray(r.added) ? r.added : []).slice(0, 20).map(c => cert(c, true)).filter(Boolean),
      removed: (Array.isArray(r.removed) ? r.removed : []).slice(0, 20).map(c => cert(c, false)).filter(Boolean), ...(more && { more }) };
  }
  return out;
}

// Windows' sign-ins (agents only): a rolling window of groups; times as ISO UTC as the hub's probe gives them.
function parseLogons(v, text) {
  if (typeof v.since !== 'string' || !ISO_UTC.test(v.since) || typeof v.until !== 'string' || !ISO_UTC.test(v.until)) return undefined;
  const group = (g, failed) => {
    if (!isPlainObject(g) || !Number.isSafeInteger(g.n) || g.n < 1 || !ISO_UTC.test(g.first ?? '') || !ISO_UTC.test(g.last ?? '')) return null;
    const user = text(g.user, 120);
    if (!user) return null;
    const out = { user, type: /^\d{1,2}$/.test(g.type ?? '') ? g.type : '', ip: text(g.ip, 45), workstation: text(g.workstation, 64), via: text(g.via, 40), process: text(g.process, 80) };
    if (failed) { out.status = /^0x[0-9a-f]{8}$/.test(g.status ?? '') ? g.status : ''; out.subStatus = /^0x[0-9a-f]{8}$/.test(g.subStatus ?? '') ? g.subStatus : ''; }
    return { ...out, n: g.n, first: g.first, last: g.last };
  };
  const other = (Array.isArray(v.other) ? v.other : []).slice(0, 200).filter(o => isPlainObject(o) && [4740, 4720, 4728, 4732, 4756, 1102].includes(o.id) && ISO_UTC.test(o.at ?? '')).map(o => {
    const user = text(o.user, 120), member = text(o.member, 200), by = text(o.by, 120);
    return { id: o.id, at: o.at, user, ...(member && { member }), ...(typeof o.member_sid === 'string' && SID_TEXT.test(o.member_sid) && { member_sid: o.member_sid }), ...(by && { by }) };
  });
  const more = isPlainObject(v.more) ? Object.fromEntries(['ok', 'failed', 'other'].filter(k => Number.isSafeInteger(v.more[k]) && v.more[k] > 0).map(k => [k, v.more[k]])) : {};
  return { since: v.since, until: v.until, first: v.first === true,
    ok: (Array.isArray(v.ok) ? v.ok : []).slice(0, 200).map(g => group(g, false)).filter(Boolean),
    failed: (Array.isArray(v.failed) ? v.failed : []).slice(0, 200).map(g => group(g, true)).filter(Boolean),
    other, ...(Object.keys(more).length && { more }) };
}

// (1.49) A work PC's findings: a new `bad` one raises the `health` alert (as HW Blackbox's: once until gone for 6 hours,
// forgotten after 7 days gone); those already there at its first report are taken as known.
function healthFindings(device, before) {
  const checks = device.status?.health?.checks;
  if (!Array.isArray(checks)) return;
  const flags = (device.alerted ||= {});
  const quiet = !isPlainObject(flags.health) && before;
  const known = isPlainObject(flags.health) ? flags.health : {};
  const t = now();
  const badOnes = new Map(checks.filter(c => c.level === 'bad').map(c => [c.id || c.title, c]));
  const fresh = [];
  for (const [key, c] of badOnes) {
    const k = known[key];
    if (k && !(k.gone && t - k.gone >= HWB_REARM_MS)) { delete k.gone; continue; }
    known[key] = { at: t };
    fresh.push(c);
  }
  for (const [key, k] of Object.entries(known)) {
    if (badOnes.has(key)) continue;
    if (!k.gone) k.gone = t;
    else if (t - k.gone > HWB_FORGET_MS) delete known[key];
  }
  flags.health = known;
  if (!fresh.length) return;
  const n = fresh.length;
  if (quiet) {
    log.info(`${device.name}: ${n} health problem${n === 1 ? '' : 's'} on its page already ${n === 1 ? 'is' : 'are'} taken as known (no alert until gone and back)`);
    return;
  }
  const one = c => `${c.title}${c.summary ? ` (${c.summary})` : ''}`;
  const text = `${device.name}: ${n === 1 ? one(fresh[0]) : `${n} problems: ${fresh.map(one).join('; ')}`}`;
  // (1.54.1, Windows 1.42: a PC's own app reports health too) where HW Blackbox runs, its findings already alert
  // (hwbFindings): this PC's health is on its page and in the log, without a second alert
  if (device.platform !== 'work' && device.status?.hwBlackbox?.version) {
    log.info(`Health (HW Blackbox there alerts): ${text}`);
    return;
  }
  // (1.49.1, the user: "it should be logged") with its words: hardware facts, not messages
  if (alertSettings().health) raiseAlert('health', device.id, 'warn', text, { title: 'Health' });
  else log.warn(`Health (its alert is off): ${text}`);
}

// (1.49.1) The whole list in the log whenever it changes (problems, warnings, worth a look; or that all is fine).
// (1.49.3) Changes = a finding appears, goes or changes level: not its numbers (free space moves every report).
function healthLogged(device, before) {
  const key = cs => (cs || []).map(c => `${c.level}|${c.id || c.title}`).sort().join('\n');
  const now_ = device.status?.health?.checks || [];
  if (key(before) === key(now_)) return;
  log.info(`${device.name}'s health: ${now_.length ? now_.map(c => `${c.level}: ${c.title}${c.summary ? ` (${c.summary})` : ''}`).join('; ') : 'nothing to look at'}`);
}

function parseHwBlackbox(v) {
  const bad = () => httpError(400, 'hwBlackbox must be {"version", "counts"?, "checks"?: [{"level": "bad"|"warn"|"info", "title", "summary"?, "id"?}], "powerOff"?: {"up", "down"?, "why"?, "rails"?}, "port"?, "at"?, "ups"?: {"state", …} (docs/API.md)}');
  if (!isPlainObject(v)) throw bad();
  const version = statusText(v.version);
  if (!/^\d{1,4}(\.\d{1,4}){1,3}$/.test(version)) throw bad();
  const out = { version };
  const time = x => Number.isSafeInteger(x) && x > Date.UTC(2000, 0, 1) && x < now() + 86400e3;
  if (v.counts !== undefined) {
    if (!isPlainObject(v.counts)) throw bad();
    out.counts = {};
    for (const k of ['bad', 'warn', 'info', 'ok']) {
      const n = v.counts[k];
      if (n === undefined) continue;
      if (!Number.isSafeInteger(n) || n < 0 || n > 1000) throw bad();
      out.counts[k] = n;
    }
  }
  if (v.checks !== undefined) {
    if (!Array.isArray(v.checks) || v.checks.length > 12) throw bad();
    out.checks = v.checks.map(c => {
      if (!isPlainObject(c) || !HWB_LEVELS.has(c.level)) throw bad();
      const id = statusText(c.id), title = statusText(c.title), summary = statusText(c.summary);
      if (!title || [...title].length > 80 || [...summary].length > 300 || [...id].length > 80) throw bad();
      return { ...(id && { id }), level: c.level, title, ...(summary && { summary }) };
    });
  }
  if (v.powerOff !== undefined && v.powerOff !== null) {
    const p = v.powerOff;
    if (!isPlainObject(p) || !time(p.up) || (p.down !== undefined && (!time(p.down) || p.down > p.up))) throw bad();
    const off = { up: p.up, ...(p.down !== undefined && { down: p.down }) };
    const why = statusText(p.why);
    if ([...why].length > 200) throw bad();
    if (why) off.why = why;
    if (p.rails !== undefined) {
      if (!isPlainObject(p.rails)) throw bad();
      const rails = {};
      for (const k of ['v12', 'v5', 'v33']) {
        const x = p.rails[k];
        if (x === undefined) continue;
        if (typeof x !== 'number' || !Number.isFinite(x) || x <= 0 || x >= 30) throw bad();
        rails[k] = Math.round(x * 1000) / 1000;
      }
      if (Object.keys(rails).length) off.rails = rails;
    }
    out.powerOff = off;
  }
  if (v.port !== undefined) {
    if (!Number.isInteger(v.port) || v.port < 1 || v.port > 65535) throw bad();
    out.port = v.port;
  }
  if (v.at !== undefined) {
    if (!time(v.at)) throw bad();
    out.at = v.at;
  }
  if (v.ups !== undefined && v.ups !== null) out.ups = parseHwbUps(v.ups, bad, time);
  return out;
}

// (1.58, Windows 1.46) The UPS HW Blackbox reads there over USB (HW Blackbox 1.3+), for Device info and the monitor feed
// (the user asked for the UPS in the hub's feed, 2026-12-16): its state, readings, ratings, self-test,
// flags, last event, the wall voltage out of its range now, its runtime against its best day, and the wall voltage's
// last 24 hours. Each field is checked; keys it doesn't know are left out.
const HWB_UPS_STATES = new Set(['on wall power', 'on battery', 'not answering', 'not connected']);
const HWB_UPS_NUMBERS = { inputV: 400, outputV: 400, batteryV: 100, loadPct: 200, loadW: 1e5, chargePct: 100, runtimeMin: 1e4, ratedVA: 1e5, ratedW: 1e5, nominalV: 400, transferLowV: 400, transferHighV: 400, batteryNominalV: 100 };

function parseHwbUps(u, bad, time) {
  if (!isPlainObject(u) || !HWB_UPS_STATES.has(u.state)) throw bad();
  const num = (x, max) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= max;
  const text = (x, max) => { const t = statusText(x); if ([...t].length > max) throw bad(); return t; };
  const pair = (x, max) => Array.isArray(x) && x.length === 2 && x.every(y => num(y, max));
  const count = x => Number.isSafeInteger(x) && x >= 0 && x <= 1e6;
  const out = { state: u.state };
  const model = text(u.model, 80);
  if (model) out.model = model;
  for (const [k, max] of Object.entries(HWB_UPS_NUMBERS)) {
    if (u[k] === undefined) continue;
    if (!num(u[k], max)) throw bad();
    out[k] = Math.round(u[k] * 10) / 10;
  }
  for (const k of ['since', 'readAt']) {
    if (u[k] === undefined) continue;
    if (!time(u[k])) throw bad();
    out[k] = u[k];
  }
  const test = text(u.test, 40);
  if (test) out.test = test;
  if (u.flags !== undefined) {
    if (!Array.isArray(u.flags) || u.flags.length > 12) throw bad();
    const flags = u.flags.map(f => text(f, 40)).filter(Boolean);
    if (flags.length) out.flags = flags;
  }
  if (u.lastEvent !== undefined) {
    const e = u.lastEvent;
    if (!isPlainObject(e) || !time(e.at)) throw bad();
    const t = text(e.text, 80);
    if (!t) throw bad();
    out.lastEvent = { at: e.at, text: t };
  }
  if (u.wallSpell !== undefined) {
    const w = u.wallSpell;
    if (!isPlainObject(w) || (w.kind !== 'low' && w.kind !== 'high') || !time(w.since)
      || (w.lowestV !== undefined && !num(w.lowestV, 400)) || (w.highestV !== undefined && !num(w.highestV, 400))) throw bad();
    out.wallSpell = { kind: w.kind, since: w.since, ...(w.lowestV !== undefined && { lowestV: w.lowestV }), ...(w.highestV !== undefined && { highestV: w.highestV }) };
  }
  if (u.runtime !== undefined) {
    const r = u.runtime;
    if (!isPlainObject(r) || !num(r.pct, 1000) || !num(r.nowMin, 1e4) || !num(r.bestMin, 1e4) || typeof r.bestDay !== 'string'
      || !/^\d{4}-\d{2}-\d{2}$/.test(r.bestDay) || !count(r.days) || (r.bandW !== undefined && !pair(r.bandW, 1e5))) throw bad();
    out.runtime = { pct: Math.round(r.pct), nowMin: r.nowMin, bestMin: r.bestMin, bestDay: r.bestDay, days: r.days, ...(r.bandW && { bandW: r.bandW }) };
  }
  if (u.wall !== undefined) {
    const w = u.wall;
    if (!isPlainObject(w) || !num(w.medianV, 400) || !pair(w.usualV, 400) || !num(w.lowestV, 400) || !num(w.highestV, 400)
      || (w.lowestAt !== undefined && !time(w.lowestAt)) || (w.highestAt !== undefined && !time(w.highestAt))
      || !count(w.dips) || !count(w.rises) || !count(w.outside) || (w.rangeV !== undefined && !pair(w.rangeV, 400))) throw bad();
    out.wall = {
      medianV: w.medianV, usualV: w.usualV, lowestV: w.lowestV, ...(w.lowestAt !== undefined && { lowestAt: w.lowestAt }),
      highestV: w.highestV, ...(w.highestAt !== undefined && { highestAt: w.highestAt }), dips: w.dips, rises: w.rises, outside: w.outside,
      ...(w.rangeV && { rangeV: w.rangeV }),
    };
  }
  return out;
}

// (1.58) The UPS there switching (on battery, back, not answering): in the log, as a PC going offline is.
function hwbUpsLogged(device, before) {
  const u = device.status?.hwBlackbox?.ups;
  if (!u || !before || u.state === before) return;
  const left = u.state === 'on battery' ? [Number.isFinite(u.chargePct) && `battery ${u.chargePct} %`, Number.isFinite(u.runtimeMin) && `about ${Math.round(u.runtimeMin)} min left`].filter(Boolean) : [];
  log.info(`${device.name}'s UPS: ${u.state} (was ${before})${left.length ? `, ${left.join(', ')}` : ''}`);
}

// (1.45, Android 1.24) A phone's health, as its Beam app reads it (Device info's Phone health; the user: "monitor my
// phone like we do with hwblackbox"): the battery in detail, heat, battery saver and doze, the screen, memory, Android
// and its security patch, the network, data since it started and, with Android's Usage access, today's app use. Keys
// it doesn't know are left out (newer apps may say more); each known one is checked.
const PHONE_PLUGS = new Set(['ac', 'usb', 'wireless', 'dock', '']);
const PHONE_HEALTH = new Set(['good', 'overheat', 'dead', 'over-voltage', 'cold', 'failure', 'unknown']);
const PHONE_THERMAL = ['none', 'light', 'moderate', 'severe', 'critical', 'emergency', 'shutdown'];
const PHONE_NETS = new Set(['wifi', 'cellular', 'ethernet', 'vpn', 'none']);
const PHONE_APPS_MAX = 12;
function parsePhone(v) {
  const bad = what => httpError(400, `phone: ${what}`);
  if (!isPlainObject(v)) throw bad('must be an object');
  const num = (x, lo, hi, what, digits = 0) => {
    if (typeof x !== 'number' || !Number.isFinite(x) || x < lo || x > hi) throw bad(`${what} must be a number from ${lo} to ${hi}`);
    const k = 10 ** digits;
    return Math.round(x * k) / k;
  };
  const int = (x, lo, hi, what) => {
    if (!Number.isSafeInteger(x) || x < lo || x > hi) throw bad(`${what} must be a whole number from ${lo} to ${hi}`);
    return x;
  };
  const bool = (x, what) => { if (typeof x !== 'boolean') throw bad(`${what} must be true or false`); return x; };
  const opt = (o, k, f) => (o[k] === undefined || o[k] === null ? undefined : f(o[k]));
  const BIG = Number.MAX_SAFE_INTEGER;
  const out = {};
  out.at = opt(v, 'at', x => int(x, Date.UTC(2000, 0, 1), now() + 86400e3, 'at')) || now();
  if (v.battery !== undefined && v.battery !== null) {
    const b = v.battery;
    if (!isPlainObject(b)) throw bad('battery must be an object');
    const o = {};
    o.level = num(b.level, 0, 100, 'battery.level');
    o.charging = bool(b.charging, 'battery.charging');
    const plug = opt(b, 'plug', x => { if (!PHONE_PLUGS.has(x)) throw bad('battery.plug must be ac, usb, wireless, dock or ""'); return x; });
    if (plug) o.plug = plug;
    const n = (k, lo, hi, d = 0) => { const x = opt(b, k, y => num(y, lo, hi, `battery.${k}`, d)); if (x !== undefined) o[k] = x; };
    n('tempC', -40, 100, 1);
    n('voltageMv', 0, 10000);
    n('currentMa', -30000, 30000);
    n('cycles', 0, 100000);
    n('fullMah', 0, 50000);
    const health = opt(b, 'health', x => { if (!PHONE_HEALTH.has(x)) throw bad(`battery.health must be one of ${[...PHONE_HEALTH].join(', ')}`); return x; });
    if (health) o.health = health;
    out.battery = o;
  }
  const thermal = opt(v, 'thermal', x => { if (!PHONE_THERMAL.includes(x)) throw bad(`thermal must be one of ${PHONE_THERMAL.join(', ')}`); return x; });
  if (thermal) out.thermal = thermal;
  const headroom = opt(v, 'headroom', x => num(x, 0, 10, 'headroom', 2));
  if (headroom !== undefined) out.headroom = headroom;
  for (const k of ['saver', 'idle', 'screen']) { const x = opt(v, k, y => bool(y, k)); if (x !== undefined) out[k] = x; }
  if (v.memory !== undefined && v.memory !== null) {
    const m = v.memory;
    if (!isPlainObject(m)) throw bad('memory must be an object');
    const total = int(m.total, 1, BIG, 'memory.total');
    const avail = int(m.avail, 0, total, 'memory.avail');
    out.memory = { avail, total, ...(m.low === true && { low: true }) };
  }
  if (v.android !== undefined && v.android !== null) {
    const a = v.android;
    if (!isPlainObject(a)) throw bad('android must be an object');
    const release = statusText(a.release);
    const patch = statusText(a.patch);
    if (!release || [...release].length > 20) throw bad('android.release must be 1 to 20 characters');
    if (patch && !/^\d{4}-\d{2}-\d{2}$/.test(patch)) throw bad('android.patch must be a date like 2026-11-05');
    out.android = { release, ...(Number.isSafeInteger(a.sdk) && a.sdk > 0 && a.sdk < 1000 && { sdk: a.sdk }), ...(patch && { patch }) };
  }
  if (v.net !== undefined && v.net !== null) {
    const n = v.net;
    if (!isPlainObject(n) || !PHONE_NETS.has(n.type)) throw bad(`net.type must be one of ${[...PHONE_NETS].join(', ')}`);
    const o = { type: n.type };
    const metered = opt(n, 'metered', x => bool(x, 'net.metered'));
    if (metered !== undefined) o.metered = metered;
    for (const k of ['downKbps', 'upKbps']) { const x = opt(n, k, y => int(y, 0, 100_000_000, `net.${k}`)); if (x !== undefined) o[k] = x; }
    if (n.wifi !== undefined && n.wifi !== null) {
      const w = n.wifi;
      if (!isPlainObject(w)) throw bad('net.wifi must be an object');
      const wo = {};
      const rssi = opt(w, 'rssi', x => int(x, -127, 0, 'net.wifi.rssi'));
      if (rssi !== undefined) wo.rssi = rssi;
      const link = opt(w, 'linkMbps', x => int(x, 0, 100_000, 'net.wifi.linkMbps'));
      if (link !== undefined) wo.linkMbps = link;
      const freq = opt(w, 'freqMhz', x => int(x, 0, 100_000, 'net.wifi.freqMhz'));
      if (freq !== undefined) wo.freqMhz = freq;
      const std = statusText(w.std);
      if (std && /^[a-z0-9]{1,4}$/.test(std)) wo.std = std;
      o.wifi = wo;
    }
    if (n.cell !== undefined && n.cell !== null) {
      if (!isPlainObject(n.cell)) throw bad('net.cell must be an object');
      o.cell = { level: int(n.cell.level, 0, 4, 'net.cell.level') };
    }
    out.net = o;
  }
  if (v.data !== undefined && v.data !== null) {
    const d = v.data;
    if (!isPlainObject(d)) throw bad('data must be an object');
    const o = {};
    for (const k of ['rx', 'tx', 'mobileRx', 'mobileTx']) { const x = opt(d, k, y => int(y, 0, BIG, `data.${k}`)); if (x !== undefined) o[k] = x; }
    out.data = o;
  }
  const usage = opt(v, 'usage', x => { if (x !== 'on' && x !== 'off') throw bad('usage must be on or off'); return x; });
  if (usage) out.usage = usage;
  if (v.apps !== undefined && v.apps !== null) {
    if (!Array.isArray(v.apps) || v.apps.length > PHONE_APPS_MAX) throw bad(`apps must be a list of up to ${PHONE_APPS_MAX}`);
    out.apps = v.apps.map((a, i) => {
      if (!isPlainObject(a)) throw bad('each app must be an object');
      const name = typeof a.name === 'string' ? a.name.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '').replace(BIDI, '').trim() : '';
      if (!name || [...name].length > 60) throw bad(`apps[${i}].name must be 1 to 60 characters`);
      const o = { name, fgMin: int(a.fgMin, 0, 1440, `apps[${i}].fgMin`) };
      for (const k of ['rx', 'tx']) { const x = opt(a, k, y => int(y, 0, BIG, `apps[${i}].${k}`)); if (x !== undefined) o[k] = x; }
      return o;
    });
  }
  return out;
}

// A status report, validated; null for a field means "no longer known" (e.g. a laptop's battery was removed).
function parseStatus(body) {
  const out = {};
  const bad = message => httpError(400, message);
  for (const [key, value] of Object.entries(body)) {
    if (!STATUS_FIELDS.has(key)) throw bad(`Unknown status field: ${key}`);
    if (value === null) {
      out[key] = null;
      continue;
    }
    if (key === 'battery') {
      if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'level' && k !== 'charging')
        || !Number.isFinite(value.level) || value.level < 0 || value.level > 100
        || (value.charging !== undefined && typeof value.charging !== 'boolean')) {
        throw bad('battery must be {"level": 0-100, "charging": true|false}');
      }
      out.battery = { level: Math.round(value.level), charging: value.charging === true };
    } else if (key === 'storage') {
      if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'free' && k !== 'total')
        || !Number.isSafeInteger(value.free) || !Number.isSafeInteger(value.total) || value.free < 0 || value.total <= 0 || value.free > value.total) {
        throw bad('storage must be {"free": bytes, "total": bytes}');
      }
      out.storage = { free: value.free, total: value.total };
    } else if (key === 'controlProblem') {
      // (1.27.1) Beam for Linux: why its remote control can't be turned on here (no VNC server for its desktop…)
      const text = statusText(value);
      if (!text || [...text].length > 200) throw bad('controlProblem must be 1 to 200 characters');
      out.controlProblem = text;
    } else if (key === 'os' || key === 'model') {
      const name = typeof value === 'string' ? value.toWellFormed().replace(/[\u0000-\u001f\u007f]/g, '').replace(BIDI, '').trim() : '';
      if (!name || [...name].length > 60) throw bad(`${key} must be a name of 1 to 60 characters`);
      out[key] = name;
    } else if (key === 'hostname') {
      if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(value)) throw bad('hostname must be a computer name (letters, digits, - . _)');
      out.hostname = value;
    } else if (key === 'bootedAt') {
      // (1.22) when the device last started, in ms: its "Up since"
      if (!Number.isSafeInteger(value) || value < Date.UTC(2000, 0, 1) || value > now() + 86400e3) throw bad('bootedAt must be a time in milliseconds');
      out.bootedAt = value;
    } else if (key === 'temperature') {
      // (1.22) the CPU's, in °C
      if (typeof value !== 'number' || !Number.isFinite(value) || value < -50 || value > 150) throw bad('temperature must be °C, from -50 to 150');
      out.temperature = Math.round(value * 10) / 10;
    } else if (key === 'throttled') {
      const flags = v => Array.isArray(v) && v.length <= THROTTLE_FLAGS.size && v.every(f => THROTTLE_FLAGS.has(f));
      if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'now' && k !== 'sinceBoot') || !flags(value.now) || !flags(value.sinceBoot)) {
        throw bad(`throttled must be {"now": [...], "sinceBoot": [...]} with ${[...THROTTLE_FLAGS].join(', ')}`);
      }
      out.throttled = { now: [...new Set(value.now)], sinceBoot: [...new Set(value.sinceBoot)] };
    } else if (key === 'macs') {
      const macs = Array.isArray(value) && value.length <= 8 ? value.map(normalizeMac) : [null];
      if (macs.some(m => !m)) throw bad('macs must be a list of up to 8 addresses like aa:bb:cc:dd:ee:ff');
      out.macs = [...new Set(macs)];
    } else if (key === 'screens') {
      // (1.50, the work agent 1.4) who is at which screen: the console session and the Remote Desktop ones with someone
      // in them: [{ id, user?, state: active|disconnected, console?, rdp? }] (an active one can be controlled)
      const shape = 'screens must be a list of up to 16 {"id": 0-65535, "user"?, "state": "active"|"disconnected", "console"?: true, "rdp"?: true}';
      if (!Array.isArray(value) || value.length > 16) throw bad(shape);
      out.screens = value.map(x => {
        if (!isPlainObject(x) || !Number.isInteger(x.id) || x.id < 0 || x.id > 65535 || !['active', 'disconnected'].includes(x.state)) throw bad(shape);
        const user = statusText(x.user).slice(0, 80);
        // (1.56, the work agent 1.8 / Windows 1.44) a Remote Desktop session's client computer: its name and address
        const clientName = x.rdp === true ? statusText(x.clientName).slice(0, 64) : '';
        const clientAddress = x.rdp === true && typeof x.clientAddress === 'string' && IP_TEXT.test(x.clientAddress) ? x.clientAddress : '';
        return { id: x.id, ...(user && { user }), state: x.state, ...(x.console === true && { console: true }), ...(x.rdp === true && { rdp: true }),
          ...(clientName && { clientName }), ...(clientAddress && { clientAddress }) };
      });
    } else if (key === 'remoteDesktop' || key === 'remoteControl' || key === 'locked' || key === 'startsWithWindows' || key === 'startWanted' || key === 'uacOnScreen' || key === 'commands' || key === 'collect') {
      if (typeof value !== 'boolean') throw bad(`${key} must be true or false`);
      out[key] = value;
    } else if (key === 'sites') {
      // (1.31, Windows 1.24) the web pages this PC serves to the tailnet: [{ port, title, https? }]
      const shape = `sites must be a list of up to ${SITES_REPORTED_MAX} {"port": 1-65535, "title": "1 to 80 characters", "https": true|false}`;
      if (!Array.isArray(value) || value.length > SITES_REPORTED_MAX) throw bad(shape);
      const list = [];
      for (const s of value) {
        if (!isPlainObject(s) || Object.keys(s).some(k => !['port', 'title', 'https'].includes(k)) || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535
          || (s.https !== undefined && typeof s.https !== 'boolean')) throw bad(shape);
        const title = sitesLib.oneLine(s.title, 80);
        if (!title) throw bad(shape);
        if (!list.some(x => x.port === s.port)) list.push({ port: s.port, title, ...(s.https && { https: true }) });
      }
      out.sites = list;
    } else if (key === 'hwBlackbox') {
      out.hwBlackbox = parseHwBlackbox(value); // (1.35)
    } else if (key === 'health') {
      out.health = parseHealth(value); // (1.49)
    } else if (key === 'phone') {
      out.phone = parsePhone(value); // (1.45)
    } else if (key === 'rdpGraphics') {
      const shape = 'rdpGraphics must be {"gpu", "avc444", "hwEncode": true|false (each only when set), "fps": 1-60 (only when set)}';
      if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'fps' && !RDP_GRAPHICS_FLAGS.includes(k))) throw bad(shape);
      const g = {};
      for (const k of RDP_GRAPHICS_FLAGS) {
        if (value[k] === undefined) continue;
        if (typeof value[k] !== 'boolean') throw bad(shape);
        g[k] = value[k];
      }
      if (value.fps !== undefined) {
        if (!Number.isInteger(value.fps) || value.fps < 1 || value.fps > 60) throw bad(shape);
        g.fps = value.fps;
      }
      out.rdpGraphics = g;
    } else if (key === 'update') {
      // (1.6.2) an app update that didn't install there, in the system's words
      const version = statusText(value?.version), problem = statusText(value?.problem);
      if (!isPlainObject(value) || Object.keys(value).some(k => k !== 'version' && k !== 'problem')
        || !/^\d{1,4}(\.\d{1,4}){1,3}$/.test(version) || !problem || [...problem].length > 300) {
        throw bad('update must be {"version": "1.6.2", "problem": "1 to 300 characters"}');
      }
      out.update = { version, problem };
    }
  }
  return out;
}

// What other devices see of a status report (no MAC addresses).
function publicStatus(status) {
  const { battery, storage, os, remoteControl, locked, update, startsWithWindows, startWanted, model, bootedAt, temperature, throttled, controlProblem, uacOnScreen, commands, hwBlackbox, rdpGraphics, phone, hostname, health, screens, at } = status;
  return {
    ...(battery && { battery }), ...(storage && { storage }), ...(os && { os }),
    ...(remoteControl !== undefined && { remoteControl }), ...(locked !== undefined && { locked }), ...(update && { update }),
    ...(startsWithWindows !== undefined && { startsWithWindows }), ...(startWanted !== undefined && { startWanted }), // (1.20)
    ...(model && { model }), ...(bootedAt && { bootedAt }), ...(temperature !== undefined && { temperature }), ...(throttled && { throttled }), // (1.22)
    ...(controlProblem && { controlProblem }), // (1.27.1) Beam for Linux: why its remote control can't be on
    ...(uacOnScreen !== undefined && { uacOnScreen }), // (1.30.1) Windows shows its prompts (UAC) on the normal screen there
    ...(commands !== undefined && { commands }), // (1.32) "Allow commands too" there
    ...(hwBlackbox && { hwBlackbox }), // (1.35) HW Blackbox's findings there
    ...(rdpGraphics && { rdpGraphics }), // (1.38) how Remote Desktop's picture is set up there (the audit's RD2)
    ...(phone && { phone }), // (1.45) a phone's health (Android 1.24)
    ...(hostname && { hostname }), // (1.48)
    ...(health && { health }), // (1.49) a work PC's health
    ...(screens && { screens }), // (1.50) a work PC's sessions
    at: at || 0,
  };
}

function describeStatus(status) {
  const parts = [];
  if (status.os) parts.push(status.os);
  if (status.model) parts.push(status.model);
  if (status.temperature !== undefined) parts.push(`${status.temperature} °C`);
  if (status.throttled?.sinceBoot?.length) parts.push(`since it started: ${status.throttled.sinceBoot.join(', ')}`);
  if (status.battery) parts.push(`battery ${status.battery.level}%${status.battery.charging ? ' (charging)' : ''}`);
  if (status.storage) parts.push(`${formatSize(status.storage.free)} free of ${formatSize(status.storage.total)}`);
  if (status.remoteDesktop !== undefined) parts.push(`Remote Desktop ${status.remoteDesktop ? 'on' : 'off'}`);
  if (status.sites?.length) parts.push(`${status.sites.length} site${status.sites.length === 1 ? '' : 's'} on the tailnet`); // (1.31)
  if (status.hwBlackbox) { // (1.35) counts only: its findings' words stay out of the log
    const c = status.hwBlackbox.counts || {};
    parts.push(`HW Blackbox ${status.hwBlackbox.version}${c.bad || c.warn ? ` (${[c.bad && `${c.bad} problem${c.bad === 1 ? '' : 's'}`, c.warn && `${c.warn} warning${c.warn === 1 ? '' : 's'}`].filter(Boolean).join(', ')})` : ''}`);
  }
  if (status.health) { // (1.49) counts only
    const cs = status.health.checks || [];
    const nb = cs.filter(c => c.level === 'bad').length, nw = cs.filter(c => c.level === 'warn').length;
    parts.push(`health${nb || nw ? ` (${[nb && `${nb} problem${nb === 1 ? '' : 's'}`, nw && `${nw} warning${nw === 1 ? '' : 's'}`].filter(Boolean).join(', ')})` : ': fine'}`);
  }
  if (status.phone) parts.push(`phone health${status.phone.battery?.tempC !== undefined ? ` (battery ${status.phone.battery.tempC} °C)` : ''}`); // (1.45; no app names)
  if (status.remoteControl !== undefined) parts.push(`remote control ${status.remoteControl ? 'allowed' : 'off'}`);
  if (status.locked) parts.push('locked');
  if (status.macs?.length) parts.push(`${status.macs.length} network adapter${status.macs.length > 1 ? 's' : ''} for Wake-on-LAN`);
  return parts.join('; ') || 'nothing yet';
}

// The device's Tailscale machine, from the tailnet index: { name, dns, ip } (dns = its MagicDNS name).
function tailscaleOf(device) {
  let ip = null;
  let entry = null;
  if (device.machine === 'host') {
    const self = [...tsIndex].find(([addr, e]) => e.self && net.isIPv4(addr)) || [...tsIndex].find(([, e]) => e.self);
    if (self) [ip, entry] = self;
  } else if (device.machine && tailscale.isTailscaleIp(device.machine)) {
    ip = device.machine;
    entry = tsIndex.get(ip) || null;
  }
  if (!entry && device.tsNode?.ips) {
    const known = device.tsNode.ips.find(a => tsIndex.has(a));
    if (known) [ip, entry] = [known, tsIndex.get(known)];
    else ip ||= device.tsNode.ips.find(a => net.isIPv4(a) && tailscale.isTailscaleIp(a)) || null;
  }
  if (!ip && !entry) return null;
  return { name: entry?.name || device.tsNode?.name || null, dns: entry?.dns || null, ip };
}

// True when a reported app version is at least `min` (numeric parts only; an unknown version is too old).
function versionAtLeast(version, min) {
  if (!version) return false;
  const parts = v => String(v).split(/[-+]/)[0].split('.').map(n => Number(n) || 0);
  const a = parts(version);
  const b = parts(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff) return diff > 0;
  }
  return true;
}

// Ringing needs the 1.3 apps: older ones ignore the event, so the button would do nothing.
const RING_MIN_VERSION = '1.3.0';

function capabilitiesOf(device, ts = tailscaleOf(device)) {
  return {
    ring: (device.platform === 'android' || device.platform === 'windows') && versionAtLeast(device.appVersion, RING_MIN_VERSION),
    wake: Boolean(device.status?.macs?.length),
    remoteDesktop: (device.platform === 'windows' || device.platform === 'work') && device.status?.remoteDesktop === true && Boolean(ts?.dns || ts?.ip),
    ...(device.platform === 'work' && { power: Boolean(device.rcMachine) && isOnline(device.id) }), // (1.46) the work agent: restart, shut down, sign out, lock
    remoteControl: rcAllowed(device) && device.status?.locked !== true,
    // (1.57) at its lock or sign-in screen, its sign-in helper connected: Control signs in through it (kind vnc)
    ...(signinOn(device) && { signIn: rcAllowed(device) && signinServes(device) }),
    log: canSendLog(device), // (1.20) its Beam app sends its log when asked
    apps: canInstallApps(device), // (1.21) its Beam app installs Beam's apps (once allowed there)
    files: canShareFiles(device), // (1.26) its Beam app shares folders chosen there (shared folders)
    files2: canShareMore(device), // (1.28) ...with icons, thumbnails, previews, search and whole folders
    ...((device.platform === 'work' || device.platform === 'windows') && { write: canWriteFiles(device) }), // (1.47) a work PC's files: put, new, rename, delete; (1.52) a Windows PC's, for the devices that may control it
    ...(canStream(device) && { stream: true }), // (1.52) its files read in pieces (GET …/files/stream), and sent to another PC
    commands: canRunCommands(device), // (1.32) its Beam app runs commands from the devices that may control it (on there)
    collect: canCollect(device), // (1.41) its Beam app answers read-only requests (logs, processes…), once allowed there
  };
}

// Status reports can come often (a laptop's battery); the device list goes out at most every 5 s for them.
let statusBroadcastAt = 0;
let statusBroadcastTimer = null;
function broadcastDevicesThrottled() {
  const wait = statusBroadcastAt + 5000 - now();
  if (wait <= 0) {
    statusBroadcastAt = now();
    return broadcastDevices();
  }
  statusBroadcastTimer ??= setTimeout(() => {
    statusBroadcastTimer = null;
    statusBroadcastAt = now();
    broadcastDevices();
  }, wait);
}

// PUT /api/devices/me/status: the calling device reports what it knows; fields it leaves out stay as they were.
async function putStatus(req, res, _m, url) {
  const id = deviceIdOf(req, url);
  const device = id && devices[id];
  if (!device) throw httpError(400, 'X-Beam-Device-Id is required');
  const changes = parseStatus(await readJson(req, { optional: true }));
  await rcStatusFrom(device, req, url, changes);
  const first = !device.status;
  const hwbBefore = Boolean(device.status?.hwBlackbox); // (1.39) its findings were on its page already
  const upsBefore = device.status?.hwBlackbox?.ups?.state; // (1.58)
  const healthBefore = Boolean(device.status?.health); // (1.49)
  const healthChecksBefore = device.status?.health?.checks; // (1.49.1)
  const allowed = device.status?.remoteControl === true;
  const commandsWere = device.status?.commands === true; // (1.32)
  const collectWas = device.status?.collect === true; // (1.41)
  const { update } = changes;
  if (update && (update.version !== device.status?.update?.version || update.problem !== device.status?.update?.problem)) {
    log.warn(`${device.name} couldn't install Beam ${update.version}: ${update.problem}`);
    pilotProblem(device, update); // (1.19) on the PC trying it first: it goes no further
  }
  const sitesChanged = changes.sites !== undefined && JSON.stringify(changes.sites) !== JSON.stringify(device.status?.sites ?? null); // (1.31)
  // (1.55, the agent 1.7) the installed programs' whole list comes only when it changed (or daily): an unchanged one keeps
  // the last list, so Device info and the monitor feed always have it
  const progs = changes.health?.programs;
  const progsBefore = device.status?.health?.programs;
  if (progs && !progs.items && progsBefore?.items && progsBefore.hash === progs.hash) progs.items = progsBefore.items;
  const status = { ...(device.status || {}) };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete status[key];
    else status[key] = value;
  }
  status.at = now();
  device.status = status;
  if (first) log.info(`${device.name} reports its status: ${describeStatus(status)}`);
  if (changes.remoteControl === true && !device.rcMachine) await rcBind(device, req, url);
  else if (device.platform === 'work' && !device.rcMachine) await rcBind(device, req, url); // (1.46) the work agent: from its first report
  if (changes.remoteControl !== undefined) rcSwitchReported(device, allowed);
  if (!first) { // (1.59) a PC's own switches, as it reports them
    const flip = (key, was, on, off) => { if (changes[key] !== undefined && (changes[key] === true) !== was) record('switch', changes[key] === true ? 'on' : 'off', { req, url, by: device.id, pc: device.id, what: changes[key] === true ? on : off, d: { switch: key } }); };
    flip('remoteControl', allowed, 'allowed remote control (at the PC)', 'turned off remote control (at the PC)');
    if (device.platform !== 'work') flip('commands', commandsWere, 'allowed commands (at the PC)', 'turned off commands (at the PC)');
    flip('collect', collectWas, 'let approved devices collect its logs (at the PC)', 'stopped letting devices collect its logs (at the PC)');
  }
  if (changes.commands !== undefined && (changes.commands === true) !== commandsWere) { // (1.32)
    log.info(`${device.name} ${changes.commands === true ? 'runs commands from the devices that may control it now' : 'no longer runs commands'}`);
    if (changes.commands !== true) cmdStopOf(r => r.pc === device.id, `Commands were turned off on ${device.name}`, 'off');
  }
  if (changes.collect !== undefined && (changes.collect === true) !== collectWas) { // (1.41)
    log.info(`${device.name} ${changes.collect === true ? 'lets approved devices collect its logs now' : 'no longer lets devices collect its logs'}`);
  }
  checkStatusAlerts(device);
  if (changes.hwBlackbox) hwbReported(device); // (1.35.1) a power loss's alert may be waiting for it
  if (changes.hwBlackbox) hwbFindings(device, hwbBefore); // (1.39, the audit's F9) a new problem alerts
  if (changes.hwBlackbox) hwbUpsLogged(device, upsBefore); // (1.58) its UPS switching
  if (changes.health) healthFindings(device, healthBefore); // (1.49) a work PC's new problem alerts
  if (changes.health) healthLogged(device, healthChecksBefore); // (1.49.1) the list, when it changes
  if (device.platform === 'work') reofferWorkUpdate(device); // (1.50)
  if (changes.phone) phoneReported(device); // (1.45) a sample for its chart; its findings, a new problem alerts
  persistDevices();
  broadcastDevicesThrottled();
  if (sitesChanged) broadcastSites();
  send(res, 204);
}

// (1.50) A work agent that reports an older version than dist's is told again (at most every 10 minutes): both work PCs
// reconnected just as 1.49.3's restart published agent 1.3.4 and stayed on 1.3.3 (their own check found nothing then).
const workReoffered = new Map(); // device id -> when
function reofferWorkUpdate(device) {
  const offered = readJsonQuiet(path.join(DIST_DIR, `${APPS.work}.json`))?.version;
  if (!offered || !device.appVersion || offered === device.appVersion || !versionAtLeast(offered, device.appVersion)) return;
  if (now() - (workReoffered.get(device.id) || 0) < 10 * 60e3) return;
  workReoffered.set(device.id, now());
  log.info(`${device.name} still runs the work agent ${device.appVersion}: told again about ${offered}`);
  sendTo(new Set([device.id]), 'app-update', { work: { version: offered } });
  unstickWorkAgent(device, now());
}

// (1.50.1) An agent before 1.4.1 had .NET's 2 connections per server: a request made while both were busy could go down
// its event stream's connection, behind the stream, and wait there for good (its 1.3.4 and 1.4.0 downloads did). Told
// about its update and not downloading 20 s later: its stream is ended once, so what waits behind it goes through.
const workDownloadAt = new Map(); // device id -> when it last began downloading the work agent
function unstickWorkAgent(device, toldAt) {
  if (versionAtLeast(device.appVersion, '1.4.1')) return;
  setTimeout(() => {
    if ((workDownloadAt.get(device.id) || 0) >= toldAt) return;
    let ended = 0;
    for (const c of clients) if (c.kind === 'app' && c.deviceId && resolveAlias(c.deviceId) === device.id) { c.res.end(); ended++; }
    if (ended) log.info(`${device.name} didn’t start downloading its update: its event stream ended so a request stuck behind it goes through`);
  }, FAST_TIMEOUTS ? 1500 : 20_000).unref();
}

// PUT /api/devices/me/name { name } (1.23.2): a Linux computer renamed in Beam's window there (a browser linked to its
// Beam for Linux, whose requests never rename it: touchDevice). The name is the computer's at once; its app hears it
// (`rename`, now or when it next connects) and keeps it in its own settings. The user's report: the Pi renamed in its
// window still showed as "Pi" everywhere else.
async function putDeviceName(req, res, _m, url) {
  const id = deviceIdOf(req, url);
  const device = id && devices[id];
  if (!device) throw httpError(400, 'X-Beam-Device-Id is required');
  if (device.platform !== 'linux') throw httpError(400, 'Only a computer with Beam for Linux is renamed here (a browser renames itself with each request; Beam for Windows and Android in their settings)');
  const name = cleanName((await readJson(req)).name);
  if (!name) throw httpError(400, 'Expected {"name": "<the new name>"}');
  if (name !== device.name) log.info(`${device.name} is now called ${name}`);
  device.name = name;
  device.renaming = name;
  persistDevices();
  broadcastDevices();
  renameApp(device);
  send(res, 200, { name });
}

// (1.27.1) Beam for Linux's window switches its own computer's remote control (the user: "it can be a per device setting
// in the app gui settings on that device"): only that computer's sign-in (its window is linked to it), never another
// device's; its agent does what `beam control on|off` does (checks it can, keeps it, reports it in its status).
async function putDeviceControl(req, res, _m, url) {
  const id = deviceIdOf(req, url);
  const device = id && devices[id];
  if (!device) throw httpError(400, 'X-Beam-Device-Id is required');
  if (device.platform !== 'linux') throw httpError(400, 'Only a computer with Beam for Linux is switched here (Beam for Windows has the switch in its own settings)');
  const body = await readJson(req);
  if (typeof body.on !== 'boolean') throw httpError(400, 'Expected {"on": true|false}');
  const msg = `event: control-set\ndata: ${JSON.stringify({ on: body.on })}\n\n`;
  let reached = 0;
  for (const c of clients) {
    if (c.kind !== 'app' || c.deviceId !== device.id || !streamOpen(c)) continue;
    c.events++;
    writeTo(c, msg);
    reached++;
  }
  if (!reached) throw httpError(409, 'Beam for Linux isn\'t running on this computer just now');
  log.info(`${device.name}'s own window turned its remote control ${body.on ? 'on' : 'off'}`);
  send(res, 202, { on: body.on });
}

function renameApp(device, only = null) {
  if (!device.renaming) return;
  const msg = `event: rename\ndata: ${JSON.stringify({ name: device.renaming })}\n\n`;
  for (const c of only ? [only] : clients) {
    if (c.kind !== 'app' || c.deviceId !== device.id || !streamOpen(c)) continue;
    c.events++;
    writeTo(c, msg);
  }
}

function targetDevice(id) {
  const device = devices[resolveAlias(id)];
  if (!device) throw httpError(404, 'No such device');
  return device;
}

// POST /api/devices/{id}/ring: every client hears it; only the target rings (or stops ringing).
async function ringDevice(req, res, [id], url) {
  const target = targetDevice(id);
  const body = await readJson(req, { optional: true });
  const unknown = Object.keys(body).filter(k => k !== 'stop');
  if (unknown.length) throw httpError(400, `Can't use ${unknown.join(', ')} here`);
  if (body.stop !== undefined && typeof body.stop !== 'boolean') throw httpError(400, 'stop must be true or false');
  if (!capabilitiesOf(target).ring) throw httpError(409, `${target.name} can't ring (that needs the Beam app ${RING_MIN_VERSION} or later for Android or Windows)`);
  const stop = body.stop === true;
  const me = deviceIdOf(req, url);
  const by = whoName(me, deviceNameOf(req, url) || 'Beam');
  const online = isOnline(target.id);
  broadcast('ring', { device: target.id, by, from: me || null, stop, at: now() });
  log.info(stop ? `${by} stopped ${target.name} ringing` : `${by} rang ${target.name}${online ? '' : ' (it is offline, so it won\u2019t hear it)'}`);
  record('power', stop ? 'ring-stop' : 'ring', { req, url, pc: target.id, what: stop ? 'stopped it ringing' : `rang it${online ? '' : ' (it was offline)'}` }); // (1.59)
  send(res, 202, { online });
}

function magicPacket(mac) {
  const bytes = Buffer.from(mac.split(':').map(h => parseInt(h, 16)));
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(bytes)]);
}

// Where magic packets go: the limited broadcast address and each LAN's directed broadcast, on ports 9 and 7.
// BEAM_WOL_TARGETS (address[:port], comma-separated) replaces that list.
function wakeTargets() {
  if (env.BEAM_WOL_TARGETS) {
    return env.BEAM_WOL_TARGETS.split(',').map(s => s.trim()).filter(Boolean).map(entry => {
      const [address, port] = entry.split(':');
      return { address, port: Number(port) || 9 };
    });
  }
  const addresses = new Set(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask || a.address.startsWith('169.254.') || tailscale.isTailscaleIp(a.address)) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      addresses.add(ip.map((b, i) => (b & mask[i]) | (~mask[i] & 255)).join('.'));
    }
  }
  return [...addresses].flatMap(address => [9, 7].map(port => ({ address, port })));
}

// Three rounds, 300 ms apart, to every target for every adapter. Resolves to the number of packets sent.
async function sendMagicPackets(macs) {
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      socket.setBroadcast(true);
      resolve();
    });
  });
  let sent = 0;
  try {
    const targets = wakeTargets();
    for (let round = 0; round < 3; round++) {
      if (round) await sleep(300);
      for (const mac of macs) {
        const packet = magicPacket(mac);
        for (const target of targets) {
          await new Promise(resolve => socket.send(packet, target.port, target.address, err => {
            if (!err) sent++;
            resolve();
          }));
        }
      }
    }
  } finally {
    socket.close();
  }
  return sent;
}

// (1.24) The Beam for Linux that sends a device's magic packets on its own network(s) too (wake-relay).
const WAKE_RELAY_MIN_VERSION = '1.3.0';

// The connected Beam for Linux computers that can relay a wake (one stream each), other than the target itself.
function wakeRelays(target) {
  const out = new Map();
  for (const c of clients) {
    if (c.kind !== 'app' || !streamOpen(c) || !c.deviceId || c.deviceId === target.id || out.has(c.deviceId)) continue;
    const d = devices[c.deviceId];
    if (d?.platform === 'linux' && versionAtLeast(d.appVersion, WAKE_RELAY_MIN_VERSION)) out.set(d.id, { device: d, stream: c });
  }
  return [...out.values()];
}

// POST /api/devices/{id}/wake: Wake-on-LAN. The server sends the magic packets on its own network(s) (in Docker: host
// networking), and (1.24) every connected Beam for Linux 1.3+ sends them on its own: a Pi at the office wakes the
// office's PCs though Beam runs at home. The PC and its network card need Wake-on-LAN enabled. Only those relays get
// the MAC addresses, for that one wake (no other client ever sees them).
async function wakeDevice(req, res, [id], url) {
  const target = targetDevice(id);
  await readJson(req, { optional: true });
  // (2026-11-05, the user's review M22) Only a PC whose Beam app proves itself (its device key: the MACs are its own),
  // and a few a minute per asking device: any sign-in could report MACs for itself and make every relay broadcast.
  if (!target.keyHash) throw httpError(409, `${target.name} can't be woken by Beam (only PCs with the Beam app for Windows)`);
  const asker = resolveAlias(deviceIdOf(req, url) || '') || clientIp(req);
  if (wakeRate.blocked(asker)) throw Object.assign(httpError(429, 'Too many wakes; try again in a minute'), { headers: { 'Retry-After': String(wakeRate.retryAfter(asker)) } });
  wakeRate.hit(asker);
  const macs = target.status?.macs || [];
  if (!macs.length) throw httpError(409, `${target.name} hasn't told Beam its network adapters yet (the Beam app on that PC does, once it has run there)`);
  const by = whoName(deviceIdOf(req, url), 'A device');
  const relays = wakeRelays(target);
  const msg = `event: wake-relay\ndata: ${JSON.stringify({ device: target.id, name: target.name, macs, by })}\n\n`;
  for (const { stream } of relays) {
    stream.events++;
    writeTo(stream, msg);
  }
  const sent = await sendMagicPackets(macs);
  const through = relays.length ? `; also through ${relays.map(r => r.device.name).join(', ')}` : '';
  log.info(`${by} sent Wake-on-LAN to ${target.name} (${macs.length} network adapter${macs.length > 1 ? 's' : ''}, ${sent} packets${through})`);
  record('power', 'wake', { req, url, pc: target.id, what: 'woke it (Wake-on-LAN)', d: { adapters: macs.length, packets: sent, relays: relays.map(r => r.device.name) } }); // (1.59)
  send(res, 200, { sent, macs: macs.length, relays: relays.map(r => r.device.name) });
}

// GET /api/devices/{id}/remote-desktop.rdp: a Remote Desktop connection file for the device's Tailscale address.
function remoteDesktopFile(req, res, [id], url) {
  const target = targetDevice(id);
  const ts = tailscaleOf(target);
  const host = ts?.dns || ts?.ip;
  if (!host || !/^[A-Za-z0-9.:-]{1,253}$/.test(host)) throw httpError(404, `Beam doesn't know an address for ${target.name}`);
  const address = net.isIPv6(host) ? `[${host}]` : host;
  // (1.38, the 2026-11-21 audit's RD1) not only the address: reconnect by itself after a blip, the session's size
  // following the window, the network type detected (not a fixed "modem"/"LAN" profile), the clipboard on. Microsoft's
  // client doesn't save a window's place back into a file, so there's nothing per PC to remember.
  const body = [`full address:s:${address}`, 'prompt for credentials:i:1', 'screen mode id:i:2',
    'autoreconnection enabled:i:1', 'dynamic resolution:i:1', 'smart sizing:i:0',
    'networkautodetect:i:1', 'bandwidthautodetect:i:1', 'connection type:i:7', 'redirectclipboard:i:1', ''].join('\r\n');
  log.info(`${whoName(deviceIdOf(req, url), 'A browser')} opened Remote Desktop to ${target.name} (${host})`);
  record('control', 'rdp', { req, url, pc: target.id, what: 'opened Remote Desktop to it (its .rdp file)', d: { host } }); // (1.59)
  send(res, 200, body, {
    'Content-Type': 'application/x-rdp',
    'Content-Disposition': contentDisposition('attachment', sanitizeName(`${target.name}.rdp`)),
    'X-Content-Type-Options': 'nosniff',
  });
}

// ---------------------------------------------------------------- alerts
// Low battery or storage on a device, a watched device going offline, and the server's own disk running low.
// Each goes out once (SSE `alert`, data/alerts.json, the activity log and ntfy) and re-arms when things recover.

function alertSettings() {
  const a = settings.alerts || {};
  return {
    battery: a.battery !== false,
    storage: a.storage !== false,
    serverDisk: a.serverDisk !== false,
    tailscaleKey: a.tailscaleKey !== false, // (1.17)
    powerLoss: a.powerLoss !== false, // (1.18) a PC came back from a power loss, a blue screen or a forced power-off
    setup: a.setup !== false, // (1.20) the setup check found something wrong
    hardware: a.hardware !== false, // (1.22) a Raspberry Pi or another Linux computer too hot, or short of power
    down: a.down !== false, // (1.27.2) Beam itself was down (said once it's back)
    health: a.health !== false, // (1.39) HW Blackbox found a new problem on a PC (hwbFindings)
    problems: a.problems !== false, // (1.53) Beam itself ran into something new on a device, or something it knows a lot more often
    offline: Array.isArray(a.offline) ? a.offline.filter(id => typeof id === 'string') : [],
  };
}

// (1.39) logText: what the log says instead of the text (HW Blackbox's findings: their words stay out of the log).
function raiseAlert(kind, deviceId, level, text, { logText = '', title = '' } = {}) {
  text = statusText(String(text)).slice(0, 1000); // (1.25, security review L-3: one line in the log and in ntfy, whatever a device sent)
  const alert = { id: crypto.randomBytes(6).toString('hex'), kind, device: deviceId || null, level, text, at: now() };
  alerts.unshift(alert);
  if (alerts.length > MAX_ALERTS) alerts.length = MAX_ALERTS;
  persistAlerts();
  broadcast('alert', alert);
  inboxFromBeam(alert, title); // (1.33) in the alerts inbox too, as "Beam" ((1.49) with its own title when given)
  (level === 'warn' ? log.warn : log.info)(`Alert: ${logText ? statusText(String(logText)).slice(0, 300) : text}`);
  ntfyPost({ title: level === 'warn' ? 'Beam alert' : 'Beam', message: text, tags: [level === 'warn' ? 'warning' : 'information_source'], priority: level === 'warn' ? 4 : 3 });
  return alert;
}

// (1.27.2) Beam itself down (2026-10-28: ESET installed a Node.js update by itself, its installer closed every
// node.exe, and nothing said so for 14 minutes): a heartbeat in data/alive.json every minute, marked when Beam stops on
// purpose. A run that ended without the mark more than 2 minutes before this start raises a `down` alert once the
// devices are back: how long, and why when Beam can tell (Node.js changed meanwhile, the computer restarted).
const ALIVE_MS = FAST_TIMEOUTS ? 200 : 60_000;
const DOWN_MIN_MS = 2 * 60_000;

// (1.53) `controlling`: remote control sessions going on (written as one starts or ends too), for a deploy to wait for
// (the 2026-12-08 look through the logs: deploys had ended two of the user's sessions, the server forgets them).
function writeAlive(stopped = false) {
  let controlling = 0;
  for (const s of rcSessions.values()) if (s.state === 'live') controlling++;
  try { fs.writeFileSync(FILE.alive, JSON.stringify({ at: now(), version: VERSION, node: process.version, controlling, ...(stopped && { stopped: true }) })); } catch {}
}

function lastRunDown() {
  const prev = readJsonQuiet(FILE.alive);
  if (!prev || !Number.isFinite(prev.at) || prev.stopped || now() - prev.at < DOWN_MIN_MS) return null;
  const why = typeof prev.node === 'string' && prev.node !== process.version
    ? `Node.js was updated meanwhile (${prev.node.slice(0, 20)} → ${process.version}), and its installer closes the programs that use it`
    : now() - os.uptime() * 1000 > prev.at ? 'the computer restarted'
      : 'something closed it (it didn’t stop on its own)';
  return { from: prev.at, back: now(), why };
}

function spanText(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 120) return `${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.round(min / 60);
  return h < 48 ? `about ${h} hours` : `about ${Math.round(h / 24)} days`;
}

function noteDown(d) {
  const text = `Beam was down for ${spanText(d.back - d.from)} (from about ${clockText(d.from)} to ${clockText(d.back)}): ${d.why}.`;
  if (alertSettings().down) raiseAlert('down', null, 'warn', text);
  else log.warn(text);
}

// (1.27.2) An import writing the data folder (its pid in data/importing): Beam doesn't start until it's done (the
// scheduled task of install-windows.ps1 -AtBoot starts Beam every 5 minutes). A marker whose process is gone is removed.
// (2026-11-05, the user's review M17) An import that failed leaves it marked `failed`: Beam doesn't start on a
// half-written folder (it would move every file to orphaned/) until the import is run again (--force) or the marker
// removed. 'failed', true (running) or false.
function importRunning() {
  let pid;
  try {
    const m = JSON.parse(fs.readFileSync(FILE.importing, 'utf8'));
    if (m.failed) return 'failed';
    pid = Number(m.pid);
  } catch { return false; }
  try { process.kill(pid, 0); return true; } catch {}
  try { fs.rmSync(FILE.importing, { force: true }); } catch {}
  return false;
}

// Battery: at or below 15 % and not charging alerts once; above 25 % or charging re-arms. Storage: free space under
// max(2 GB, 5 %) alerts once; 20 % more than that re-arms. Crossings are logged even with the alert turned off.
function checkStatusAlerts(device) {
  const status = device.status;
  const enabled = alertSettings();
  const flags = (device.alerted ||= {});
  const battery = status.battery;
  if (battery) {
    if (battery.level <= 15 && !battery.charging && !flags.battery) {
      flags.battery = true;
      const text = `${device.name}'s battery is at ${battery.level}%`;
      if (enabled.battery) raiseAlert('battery', device.id, 'warn', text);
      else log.warn(text);
    } else if ((battery.level > 25 || battery.charging) && flags.battery) {
      flags.battery = false;
    }
  }
  const storage = status.storage;
  if (storage) {
    const limit = Math.max(2 * 1024 ** 3, storage.total * 0.05);
    if (storage.free < limit && !flags.storage) {
      flags.storage = true;
      const text = `${device.name} is running out of storage: ${formatSize(storage.free)} free`;
      if (enabled.storage) raiseAlert('storage', device.id, 'warn', text);
      else log.warn(text);
    } else if (storage.free > limit * 1.2 && flags.storage) {
      flags.storage = false;
    }
  }
  // (1.22) a Raspberry Pi (or another Linux computer) running hot, or its power supply too weak
  const hardware = text => (enabled.hardware ? raiseAlert('hardware', device.id, 'warn', text) : log.warn(text));
  const temp = status.temperature;
  if (Number.isFinite(temp)) {
    if (temp >= HOT_C && !flags.hot) {
      flags.hot = true;
      const slowing = status.throttled?.now?.some(f => f === 'throttled' || f === 'softLimit');
      hardware(`${device.name} is too hot: ${Math.round(temp)} °C${slowing ? ', and it is slowing itself down' : ''}`);
    } else if (temp < HOT_C - 10 && flags.hot) {
      flags.hot = false;
    }
  }
  const power = status.throttled;
  if (power) {
    // Once per start of the device: the firmware remembers it until then.
    const underNow = power.now.includes('undervoltage');
    const under = underNow || power.sinceBoot.includes('undervoltage');
    const boot = status.bootedAt || 1;
    if (under && flags.undervoltage !== boot) {
      flags.undervoltage = boot;
      hardware(`${device.name}'s power supply is too weak: under-voltage ${underNow ? 'right now' : 'since it started'} (it can slow down or restart)`);
    } else if (!under && flags.undervoltage) {
      flags.undervoltage = false;
    }
  }
}

// A watched device that stays offline for 10 minutes raises an alert; coming back raises an "info" one.
const offlineTimers = new Map(); // device id -> timer

function watchOffline(id) {
  if (!alertSettings().offline.includes(id) || devices[id]?.alerted?.offline) return;
  clearTimeout(offlineTimers.get(id));
  const timer = setTimeout(async () => {
    offlineTimers.delete(id);
    await refreshTailnet(true); // (1.17: why, as Tailscale sees it now)
    const device = devices[id];
    if (!device || isOnline(id) || !alertSettings().offline.includes(id) || device.alerted?.offline) return;
    (device.alerted ||= {}).offline = true;
    persistDevices();
    raiseAlert('offline', id, 'warn', `${device.name} has been offline for ${durationText(OFFLINE_ALERT_MS)}${offlineReason(device)}`);
  }, OFFLINE_ALERT_MS);
  timer.unref?.();
  offlineTimers.set(id, timer);
}

function stopOfflineWatch(id) {
  clearTimeout(offlineTimers.get(id));
  offlineTimers.delete(id);
}

// (1.17) Why a device is offline, as Tailscale sees its machine: ": <reason>" for the alert, or '' when it can't tell.
function offlineReason(device) {
  const state = tsStateOf(tailscaleOf(device)?.ip);
  if (!state) return '';
  if (state.expired) return ': its Tailscale sign-in has run out';
  if (state.online) return device.platform === 'windows' || device.platform === 'work' ? ': the PC is still on Tailscale, so Beam itself isn\'t running there' : ': it\'s still on Tailscale, so Beam itself isn\'t connected';
  return ': Tailscale can\'t reach it either (off, asleep or without internet)';
}

function backOnline(id) {
  stopOfflineWatch(id);
  const device = devices[id];
  if (!device?.alerted?.offline) return;
  device.alerted.offline = false;
  persistDevices();
  if (alertSettings().offline.includes(id)) raiseAlert('online', id, 'info', `${device.name} is back online`);
}

// The server's own disk: under max(5 GB, 5 %) free alerts at most every 12 hours while it lasts.
async function checkServerDisk() {
  if (!alertSettings().serverDisk) return;
  const disk = await diskInfo();
  if (!disk) return;
  const limit = Math.max(5 * 1024 ** 3, disk.total * 0.05);
  if (disk.free < limit && now() - (settings.serverDiskAlertAt || 0) > SERVER_DISK_REPEAT_MS) {
    settings.serverDiskAlertAt = now();
    persistSettings();
    raiseAlert('serverDisk', null, 'warn', `The Beam server's disk is almost full: ${formatSize(disk.free)} free of ${formatSize(disk.total)}`);
  }
}

function getAlerts(req, res) {
  send(res, 200, { alerts });
}

// ---------------------------------------------------------------- connections (1.17)
// How tailscaled on this server reaches each device's machine (web Settings → Connections): the path it last took
// (seen while they talk, or tested: a few disco pings), Tailscale's own online state, and when each key runs out.

const tsTests = new Map(); // machine key -> the test going on

const pathText = p => (p.via === 'direct' ? (p.lan ? 'direct on the same network' : 'direct over the internet')
  : p.via === 'peer-relay' ? 'through a peer relay' : `through Tailscale's relay${p.relay ? ` (${p.relay})` : ''}`);

// One row per machine, named after its Beam app (a browser on it shares the row): online when any of them is.
// (1.18) Also its latest speed test (any of its devices'), whether its app can be asked for one, and `here` for the
// asking device's own machine (that one tests in its own page).
function connectionList(askingId = null) {
  const machines = new Map(); // machine key -> { t: tailscaleOf, list: [device] }
  for (const d of Object.values(devices)) {
    const t = tailscaleOf(d);
    if (!t?.ip) continue;
    const key = tsIndex.get(t.ip)?.key || t.ip;
    const m = machines.get(key) || { t, list: [] };
    m.list.push(d);
    machines.set(key, m);
  }
  return [...machines].map(([key, { t, list }]) => {
    const d = list.find(x => APP_PLATFORMS.has(x.platform)) || list[0];
    const self = tsFacts.get(t.ip)?.self === true;
    const speed = list.map(x => x.speed).filter(Boolean).sort((a, b) => b.at - a.at)[0] || null;
    return {
      id: d.id, name: d.name, platform: d.platform, online: list.some(x => isOnline(x.id)),
      machine: { name: t.name, ip: t.ip, ...(self && { self: true }), ...tsStateOf(t.ip) },
      path: self ? null : tsPaths.get(key) || null,
      speed: speedOut(speed), ...(canTestSpeed(d) && { speedTest: true }), ...(askingId && list.some(x => x.id === askingId) && { here: true }),
    };
  }).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
}

async function getConnections(req, res, _m, url) {
  await refreshTailnet(true);
  const self = [...tsFacts.values()].find(f => f.self);
  send(res, 200, {
    tailscale: Boolean(self),
    ...(self && { server: { name: tsSelfName, keyExpiry: self.keyExpiry, ...(self.expired && { expired: true }) } }),
    machines: connectionList(resolveAlias(deviceIdOf(req, url) || '')),
    at: now(),
  });
}

// POST /api/connections/{id}/test: ping the device's machine now. One test per machine at a time (a second request
// gets the same answer). { path: { via, lan?, relay?, ms, at, tested } }, or { path: null } when nothing answered.
async function testConnection(req, res, [id], url) {
  const target = targetDevice(id);
  await readJson(req, { optional: true });
  const t = tailscaleOf(target);
  if (!t?.ip || ts.source === 'off') throw httpError(409, `Beam doesn't know how to reach ${target.name} over Tailscale`);
  if (tsFacts.get(t.ip)?.self) throw httpError(409, `${target.name} is on this server's own machine`);
  const key = tsIndex.get(t.ip)?.key || t.ip;
  const mine = !tsTests.has(key);
  if (mine) tsTests.set(key, ts.ping(t.ip).catch(() => null).finally(() => tsTests.delete(key)));
  const r = await tsTests.get(key) ?? null;
  const by = whoName(deviceIdOf(req, url), 'A browser');
  if (!r) {
    if (mine) log.info(`${by} tested the connection to ${target.name}: no answer`);
    return send(res, 200, { path: null });
  }
  const path = { via: r.via, ...(r.via === 'direct' && { lan: r.lan }), ...(r.relay && { relay: r.relay }), ms: r.ms, at: now(), tested: true };
  if (mine) {
    tsPaths.set(key, path);
    log.info(`${by} tested the connection to ${target.name}: ${pathText(path)}, ${r.ms} ms`);
  }
  send(res, 200, { path });
}

// ---------------------------------------------------------------- speed tests (1.18)
// How fast Beam's own way is between a device and this server (web Settings → Connections; the user: "we should do the
// history for each pc and the speed test"): the device downloads and uploads test data through the address its
// transfers use, about 3 s each way (64 MB at most each), and reports what it measured, kept as its latest. Another
// device can ask a PC's Beam app (Windows 1.13 or later) to test now: the `speed-test` event, answered with the result.

const SPEED_MAX_BYTES = 64 * MB;
const SPEED_ANSWER_MS = FAST_TIMEOUTS ? 5000 : 60_000;
const SPEED_APP_MIN = '1.13.0';
let speedNoise = null; // 1 MB of random bytes, sent over and over: nothing on the way can compress it
const speedAsks = new Map(); // request id -> { target, done(speed) }

const canTestSpeed = d => d?.platform === 'windows' && versionAtLeast(d.appVersion, SPEED_APP_MIN);
const speedOut = s => s && { down: s.down, up: s.up, at: s.at }; // (1.29.4: never its `where`)

// GET /api/speedtest/down?bytes=N: N bytes of noise (8 MB unless asked; 64 MB at most), never cached.
function speedDown(req, res, _m, url) {
  const bytes = Math.min(SPEED_MAX_BYTES, Math.max(1, Math.floor(Number(url.searchParams.get('bytes')) || 8 * MB)));
  speedNoise ||= crypto.randomBytes(MB);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': bytes, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  let left = bytes;
  res.once('close', () => { left = 0; });
  const pump = () => {
    while (left > 0) {
      const chunk = left >= MB ? speedNoise : speedNoise.subarray(0, left);
      left -= chunk.length;
      if (!res.write(chunk)) return void res.once('drain', pump);
    }
    if (!res.writableEnded) res.end();
  };
  pump();
}

// POST /api/speedtest/up: reads the body (64 MB at most) and keeps none of it. { bytes }.
async function speedUp(req, res) {
  let bytes = 0;
  await new Promise((resolve, reject) => {
    req.on('data', c => {
      bytes += c.length;
      if (bytes > SPEED_MAX_BYTES) { reject(httpError(413, 'A speed test sends 64 MB at most')); req.destroy(); }
    });
    req.once('end', resolve);
    req.once('error', reject);
    req.once('close', resolve); // (a sender that gave up: nothing to answer)
  });
  send(res, 200, { bytes });
}

// POST /api/speedtest/result { down, up (Mbit/s), id? (when asked) }: what this device measured.
async function speedResult(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req);
  const mbps = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 1e6 ? Math.round(v * 10) / 10 : null);
  const down = mbps(body.down);
  const up = mbps(body.up);
  if (down === null || up === null) throw httpError(400, 'Expected {"down": <Mbit/s>, "up": <Mbit/s>}');
  // (1.29.4) Where it was taken (lib/tailscale.js whereOf: its direct path's address, hashed), so remote control sizes
  // a floor from it only while the device is there (rcLinkMbps). Tailscale's look right after the test, while the
  // path is in use.
  await refreshTailnet(true);
  const ip = tailscaleOf(d)?.ip;
  const where = (ip && tsFacts.get(ip)?.where) || null;
  d.speed = { down, up, at: now(), ...(where && { where }) };
  persistDevices();
  log.info(`${d.name} tested its speed to this server: ${down} Mbit/s down, ${up} Mbit/s up`);
  const ask = typeof body.id === 'string' ? speedAsks.get(body.id) : null;
  if (ask && ask.target === d.id) ask.done(speedOut(d.speed));
  send(res, 200, { speed: speedOut(d.speed) });
}

// POST /api/connections/{id}/speed: asks that device's Beam app (Windows 1.13 or later, online) to test now. { speed },
// or 409 when it can't or didn't finish within a minute (not 504: the apps take that for "the server is unreachable").
async function askSpeedTest(req, res, [id], url) {
  const target = targetDevice(id);
  await readJson(req, { optional: true });
  const by = resolveAlias(deviceIdOf(req, url) || '');
  if (target.id === by) throw httpError(409, 'This device tests its own speed itself');
  if (!canTestSpeed(target)) throw httpError(409, `${target.name} can’t run a speed test when asked (that needs Beam for Windows ${SPEED_APP_MIN} or later)`);
  if (!isOnline(target.id)) throw httpError(409, `${target.name} is offline`);
  if ([...speedAsks.values()].some(a => a.target === target.id)) throw httpError(409, `${target.name} is testing already`);
  const askId = crypto.randomBytes(8).toString('hex');
  log.info(`${whoName(by, 'A browser')} asked ${target.name} for a speed test`);
  const speed = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), SPEED_ANSWER_MS);
    speedAsks.set(askId, { target: target.id, done: s => { clearTimeout(timer); resolve(s); } });
    sendTo(new Set([target.id]), 'speed-test', { id: askId });
  });
  speedAsks.delete(askId);
  if (!speed) throw httpError(409, `${target.name} didn’t finish a speed test within a minute`);
  send(res, 200, { speed });
}

// ---------------------------------------------------------------- each PC's history (1.18)
// What happened to a device, newest first (web: its Device info; the user: "we should do the history for each pc"):
// Windows' records of each restart or shutdown and who asked, power losses, blue screens and sign-ins, and Beam's own
// crashes, sent by the PC's Beam app when it connects (lib/history.js explains them); this server's own PC's, read at
// start (lib/winevents.js), so a power loss here is known before anyone signs in; and the spells Beam saw a device
// offline for 10 minutes or more. A PC that comes back from a power loss, a blue screen or a forced power-off raises a
// `powerLoss` alert (once, and only when Beam learns of it within a day).

const OWN_HISTORY = Boolean(env.BEAM_TEST_OWN_EVENTS) || (process.platform === 'win32' && env.BEAM_OWN_HISTORY !== 'off' && env.BEAM_TAILSCALE !== 'off');
const historyOf = id => (history[id] ||= { events: [], spells: [], alerted: [] });
const keepsSpells = id => APP_PLATFORMS.has(devices[id]?.platform) && devices[id]?.platform !== 'cli';

function startOfflineSpell(id, from) {
  if (!keepsSpells(id)) return;
  historyOf(id).offlineFrom = from;
  persistHistory();
}

function endOfflineSpell(id) {
  const h = history[id];
  if (!Number.isFinite(h?.offlineFrom)) return;
  h.spells = pcHistory.addSpell(h.spells, h.offlineFrom, now(), now());
  delete h.offlineFrom;
  persistHistory();
}

// "2:14 AM", or "Oct 6, 2:14 AM" when it isn't today (this server's time zone: the household's).
function clockText(ms) {
  const d = new Date(ms);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now()).toDateString() ? time : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${time}`;
}

function incidentText(device, e) {
  const back = `started again at ${clockText(e.up)}`;
  const text = e.kind === 'crash' ? `${device.name} crashed with a blue screen${e.detail ? ` (${e.detail.replace(/^Stop code/, 'stop code')})` : ''} and ${back}`
    : e.kind === 'forced-off' ? `${device.name} was forced off with its power button and ${back}`
      : `${device.name} went down without warning${e.down ? ` after ${clockText(e.down)}` : ''} (it lost power or froze) and ${back}`;
  return `${text}.${e.signedIn ? '' : ' Nobody has signed in on it since, so its Beam app isn’t running yet.'}`;
}

// (1.35.1) A power loss on a PC that runs HW Blackbox: HW Blackbox's report of that power-off (status
// hwBlackbox.powerOff: the last reading before it went down, the power supply's last voltages) goes with the alert. The
// PC's Beam app sends it within a minute or two of its start (Windows 1.27.1), so while the app is connected the alert
// waits for it, POWERLOSS_HOLD_MS at most. Nobody signed in yet (this server's own PC at boot), or no app connected:
// the alert goes at once, and the report follows as a short second alert when it comes (within POWERLOSS_FOLLOW_MS).
const POWERLOSS_HOLD_MS = FAST_TIMEOUTS ? 1500 : 5 * 60_000;
const POWERLOSS_FOLLOW_MS = 12 * 3600e3;
const powerLossWaits = new Map(); // device id -> { e, timer?, at }

// HW Blackbox's report of the power-off `e` came back from (its boot within 3 minutes of Windows' start: the same
// boot, seconds apart; another power-off minutes later is another one), or null.
function hwbPowerOffFor(device, e) {
  const p = device.status?.hwBlackbox?.powerOff;
  return p && Number.isFinite(p.up) && Math.abs(p.up - e.up) <= 3 * 60_000 ? p : null;
}

function hwbPowerOffText(p) {
  const r = p.rails || {};
  const rails = [r.v12 && `12 V rail ${r.v12.toFixed(2)} V`, r.v5 && `5 V ${r.v5.toFixed(2)} V`, r.v33 && `3.3 V ${r.v33.toFixed(2)} V`].filter(Boolean);
  const at = Number.isFinite(p.down) ? new Date(p.down).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }) : null;
  if (!at && !rails.length) return '';
  return `HW Blackbox's last reading before it went down${at ? ` was at ${at}` : ''}${rails.length ? `${at ? ';' : ':'} the power supply then: ${rails.join(', ')}` : ''}.`;
}

function sendPowerLoss(device, e, p) {
  const extra = p ? hwbPowerOffText(p) : '';
  const text = `${incidentText(device, e)}${extra ? ` ${extra}` : ''}`;
  if (alertSettings().powerLoss) raiseAlert('powerLoss', device.id, 'warn', text);
  else log.warn(text);
}

function powerLossAlert(device, e) {
  const p = hwbPowerOffFor(device, e);
  if (p || !device.status?.hwBlackbox) return sendPowerLoss(device, e, p);
  const connected = [...clients].some(c => c.deviceId === device.id && !c.res.destroyed && !c.res.writableEnded);
  const before = powerLossWaits.get(device.id);
  if (before?.timer) { clearTimeout(before.timer); sendPowerLoss(device, before.e, null); } // (another one meanwhile: the first goes as it is)
  if (connected && e.signedIn) {
    const timer = setTimeout(() => { powerLossWaits.delete(device.id); sendPowerLoss(device, e, null); }, POWERLOSS_HOLD_MS);
    powerLossWaits.set(device.id, { e, timer, at: now() });
    log.info(`${device.name} is back from a power-off: its alert waits up to ${Math.round(POWERLOSS_HOLD_MS / 1000)} s for HW Blackbox's report of it`);
    return;
  }
  sendPowerLoss(device, e, null);
  powerLossWaits.set(device.id, { e, at: now() });
}

// A status report with HW Blackbox's findings: the report a waiting (or sent) power-loss alert wants?
function hwbReported(device) {
  const w = powerLossWaits.get(device.id);
  if (!w) return;
  const p = hwbPowerOffFor(device, w.e);
  if (!p) {
    if (!w.timer && now() - w.at > POWERLOSS_FOLLOW_MS) powerLossWaits.delete(device.id);
    return;
  }
  powerLossWaits.delete(device.id);
  if (w.timer) {
    clearTimeout(w.timer);
    sendPowerLoss(device, w.e, p);
    return;
  }
  const text = hwbPowerOffText(p);
  if (!text || now() - w.at > POWERLOSS_FOLLOW_MS) return;
  const follow = `${device.name}, back since ${clockText(w.e.up)}: ${text}`;
  if (alertSettings().powerLoss) raiseAlert('powerLoss', device.id, 'info', follow);
  else log.info(follow);
}

// (1.39, the 2026-11-21 audit's F9) Health alerts: a "Problem" (level bad) among HW Blackbox's findings on a PC alerts
// once (one alert for the ones new in a report). It alerts again only after it has been gone HWB_REARM_MS, so a
// finding that comes and goes doesn't alert each time; one gone a week is forgotten. What a PC showed in Device info
// already when this came in (Beam 1.35-1.38 kept no record) is taken as known: no alert for it until it's gone and
// back. device.alerted.hwb = { <finding id>: { at, gone? } } (devices.json). The alert has the finding's title and
// summary; the log only says how many (as the status line, its words stay out of the log).
const HWB_REARM_MS = FAST_TIMEOUTS ? 600 : 6 * 3600e3;
const HWB_FORGET_MS = 7 * 86400e3;

function hwbFindings(device, before) {
  const checks = device.status?.hwBlackbox?.checks;
  if (!Array.isArray(checks)) return;
  const flags = (device.alerted ||= {});
  const quiet = !isPlainObject(flags.hwb) && before;
  const known = isPlainObject(flags.hwb) ? flags.hwb : {};
  const t = now();
  const bad = new Map(checks.filter(c => c.level === 'bad').map(c => [c.id || c.title, c]));
  const fresh = [];
  for (const [key, c] of bad) {
    const k = known[key];
    if (k && !(k.gone && t - k.gone >= HWB_REARM_MS)) { delete k.gone; continue; }
    known[key] = { at: t };
    fresh.push(c);
  }
  for (const [key, k] of Object.entries(known)) {
    if (bad.has(key)) continue;
    if (!k.gone) k.gone = t;
    else if (t - k.gone > HWB_FORGET_MS) delete known[key];
  }
  flags.hwb = known;
  if (!fresh.length) return;
  const n = fresh.length;
  if (quiet) {
    log.info(`${device.name}: HW Blackbox's ${n} problem${n === 1 ? '' : 's'} on its page already ${n === 1 ? 'is' : 'are'} taken as known (no alert until gone and back)`);
    return;
  }
  const one = c => `${c.title}${c.summary ? ` (${c.summary})` : ''}`;
  const text = `HW Blackbox on ${device.name} found ${n === 1 ? `a problem: ${one(fresh[0])}` : `${n} problems: ${fresh.map(one).join('; ')}`}`;
  const logText = `HW Blackbox on ${device.name} found ${n === 1 ? 'a problem' : `${n} problems`} (its Device info says which)`;
  if (alertSettings().health) raiseAlert('health', device.id, 'warn', text, { logText });
  else log.warn(logText);
}

// (1.45, Android 1.24) A phone's health over time: a sample of each report (at most one every 4 minutes, 48 hours) for
// Device info's chart and the findings that need a while (a charger that doesn't charge, the battery going down with
// the screen off). history[id].phone = [{ at, l: level, c: charging 0|1, t: °C, p: W (+ into the battery), s: screen
// 0|1, w: Wi-Fi dBm, h: thermal step }] (history.json).
const PHONE_SAMPLE_MS = FAST_TIMEOUTS ? 0 : 4 * 60e3;
const PHONE_KEEP_MS = 48 * 3600e3;
const PHONE_SAMPLES_MAX = 800;
const PHONE_REARM_MS = FAST_TIMEOUTS ? 600 : 6 * 3600e3;

function phoneReported(device) {
  const ph = device.status?.phone;
  if (!ph) return;
  const h = historyOf(device.id);
  const list = Array.isArray(h.phone) ? h.phone : [];
  const b = ph.battery || {};
  const s = { at: ph.at || now() };
  if (Number.isFinite(b.level)) s.l = Math.round(b.level);
  if (typeof b.charging === 'boolean') s.c = b.charging ? 1 : 0;
  if (Number.isFinite(b.tempC)) s.t = b.tempC;
  if (Number.isFinite(b.voltageMv) && Number.isFinite(b.currentMa)) s.p = Math.round(b.voltageMv * b.currentMa / 1e5) / 10;
  if (typeof ph.screen === 'boolean') s.s = ph.screen ? 1 : 0;
  if (ph.net?.type === 'wifi' && Number.isFinite(ph.net.wifi?.rssi)) s.w = ph.net.wifi.rssi;
  if (ph.thermal) s.h = PHONE_THERMAL.indexOf(ph.thermal);
  const last = list[list.length - 1];
  // (one every 4 minutes; a plug or unplug, or the screen going on or off, at once)
  if (!last || (s.at > last.at && (s.at - last.at >= PHONE_SAMPLE_MS || last.c !== s.c || last.s !== s.s))) list.push(s);
  const cut = now() - PHONE_KEEP_MS;
  h.phone = list.filter(x => x.at >= cut).slice(-PHONE_SAMPLES_MAX);
  persistHistory();
  phoneAlerts(device);
}

const cToF = c => Math.round(c * 9 / 5 + 32);
const PHONE_HEALTH_WORDS = { overheat: 'overheating', dead: 'dead', 'over-voltage': 'getting too much voltage', cold: 'too cold', failure: 'failing' };

// What's worth a look on a phone now, most serious first: { id, level: bad|warn, title, summary? }.
function phoneFindings(device, samples = history[device.id]?.phone || []) {
  const ph = device.status?.phone;
  if (!ph) return [];
  const out = [];
  const b = ph.battery || {};
  if (Number.isFinite(b.tempC) && b.tempC >= 40) {
    out.push({ id: 'hot', level: b.tempC >= 45 ? 'bad' : 'warn', title: `The battery is ${b.tempC >= 45 ? 'hot' : 'warm'}: ${b.tempC} °C (${cToF(b.tempC)} °F)`,
      summary: b.tempC >= 45 ? 'Heat wears a battery out: let it cool (off the charger, out of the sun, a lighter case).' : 'Over 40 °C: worth keeping an eye on.' });
  }
  const step = PHONE_THERMAL.indexOf(ph.thermal);
  if (step >= 2) {
    out.push({ id: 'thermal', level: step >= 3 ? 'bad' : 'warn', title: `Android is slowing the phone down to cool it (${ph.thermal})`,
      summary: 'Something is working it hard or it is somewhere hot.' });
  }
  if (b.health && PHONE_HEALTH_WORDS[b.health]) {
    out.push({ id: 'health', level: 'bad', title: `Android says the battery is ${PHONE_HEALTH_WORDS[b.health]}`, summary: 'A battery like that may need replacing.' });
  }
  // Plugged in for 20 minutes or more without the level going up: a weak charger, a worn cable, a pad it isn't seated on.
  const run = [];
  for (let i = samples.length - 1; i >= 0 && samples[i].c === 1; i--) run.unshift(samples[i]);
  if (b.charging && run.length >= 3 && run[run.length - 1].at - run[0].at >= 20 * 60e3 && Number.isFinite(run[0].l) && Number.isFinite(run[run.length - 1].l)
    && run[run.length - 1].l <= run[0].l && run[run.length - 1].l < 99) {
    const min = Math.round((run[run.length - 1].at - run[0].at) / 60e3);
    out.push({ id: 'charger', level: 'bad', title: 'Plugged in but not charging',
      summary: `${run[0].l}% → ${run[run.length - 1].l}% over ${min} minutes: a weak charger, a worn cable, or the phone not seated on its pad.` });
  }
  // The battery going down with the screen off (the latest stretch of it, an hour or more): something keeps it busy.
  const off = [];
  for (let i = samples.length - 1; i >= 0 && samples[i].c === 0 && samples[i].s === 0; i--) off.unshift(samples[i]);
  if (off.length >= 3 && Number.isFinite(off[0].l) && Number.isFinite(off[off.length - 1].l)) {
    const hours = (off[off.length - 1].at - off[0].at) / 3600e3;
    const rate = hours >= 1 ? (off[0].l - off[off.length - 1].l) / hours : 0;
    if (rate >= 3) {
      out.push({ id: 'drain', level: 'warn', title: `Using ${rate.toFixed(1)}% an hour with the screen off`,
        summary: 'Something keeps it busy: the phone’s Settings → Battery → Battery usage says which app.' });
    }
  }
  if (ph.net?.type === 'wifi' && Number.isFinite(ph.net.wifi?.rssi) && ph.net.wifi.rssi <= -78) {
    out.push({ id: 'wifi', level: 'warn', title: `Weak Wi-Fi: ${ph.net.wifi.rssi} dBm`, summary: 'Slow and unsteady here; closer to the access point it improves.' });
  }
  if (ph.memory?.low) out.push({ id: 'memory', level: 'warn', title: 'Low on memory', summary: 'Android is closing apps to make room.' });
  if (ph.android?.patch) {
    const days = Math.floor((now() - Date.parse(`${ph.android.patch}T00:00:00Z`)) / 86400e3);
    if (days > 90) out.push({ id: 'patch', level: 'warn', title: `Security update from ${ph.android.patch} (${Math.round(days / 30)} months old)`, summary: 'Settings → System → Software updates.' });
  }
  return out.sort((x, y) => (x.level === y.level ? 0 : x.level === 'bad' ? -1 : 1));
}

// A "Problem" on a phone alerts once (all the new ones in one alert), under the alert switch for devices' health
// (HW Blackbox's too); again only after it has been gone PHONE_REARM_MS. device.alerted.phone = { <id>: { at, gone? } }.
function phoneAlerts(device) {
  const flags = (device.alerted ||= {});
  const known = isPlainObject(flags.phone) ? flags.phone : {};
  const t = now();
  const bad = new Map(phoneFindings(device).filter(f => f.level === 'bad').map(f => [f.id, f]));
  const fresh = [];
  for (const [id, f] of bad) {
    const k = known[id];
    if (k && !(k.gone && t - k.gone >= PHONE_REARM_MS)) { delete k.gone; continue; }
    known[id] = { at: t };
    fresh.push(f);
  }
  for (const [id, k] of Object.entries(known)) {
    if (bad.has(id)) continue;
    if (!k.gone) k.gone = t;
    else if (t - k.gone > HWB_FORGET_MS) delete known[id];
  }
  flags.phone = known;
  if (!fresh.length) return;
  const text = `${device.name}: ${fresh.map(f => `${f.title}${f.summary ? ` (${f.summary})` : ''}`).join('; ')}`;
  if (alertSettings().health) raiseAlert('phone', device.id, 'warn', text);
  else log.warn(text);
}

// GET /api/devices/{id}/phone: { device, samples (oldest first), findings, at } (the phone's chart and what's worth a look).
function getPhone(req, res, [id]) {
  const target = targetDevice(id);
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read a device’s health');
  if (!isTrusted(authOf(req))) throw notTrusted('read a device’s health');
  const samples = history[target.id]?.phone || [];
  send(res, 200, { device: target.id, samples, findings: phoneFindings(target, samples), at: now() });
}

// Adds a PC's records to its history; a new power loss, blue screen or forced power-off alerts. Returns how many were new.
function ingestHistory(device, records) {
  const h = historyOf(device.id);
  const { events, added } = pcHistory.mergeEvents(h.events, records, now());
  h.events = events;
  if (!added) return 0;
  const { entries } = pcHistory.explain(h.events, [], { at: now(), days: 2 });
  for (const e of pcHistory.alertable(entries, h.alerted, now())) {
    h.alerted = [...h.alerted, `up:${e.up}`].slice(-30);
    powerLossAlert(device, e);
  }
  persistHistory();
  return added;
}

// GET /api/devices/me/history/since: where this PC's next report starts ({ System, Application }: ISO or null).
function getHistorySince(req, res, _m, url) {
  const id = deviceIdOf(req, url);
  if (!devices[id]) throw httpError(400, 'X-Beam-Device-Id is required');
  send(res, 200, pcHistory.sinceOf(history[id]?.events));
}

// POST /api/devices/me/history { events: [{ log, id, provider, time, rec, data }] }: Windows' records on this PC (the
// kinds lib/history.js WANTED lists; others are skipped). { added, since }.
async function postHistory(req, res, _m, url) {
  const device = devices[deviceIdOf(req, url)];
  if (!device) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: 4 * MB });
  if (!Array.isArray(body.events) || body.events.length > pcHistory.MAX_REPORT) throw httpError(400, `Expected {"events": [...]} with at most ${pcHistory.MAX_REPORT} records`);
  const added = ingestHistory(device, body.events);
  if (added) log.info(`${device.name} sent ${added} new record${added === 1 ? '' : 's'} for its history`);
  send(res, 200, { added, since: pcHistory.sinceOf(history[device.id]?.events) });
}

// GET /api/devices/{id}/history[?days=30]: { device, name, entries (newest first), up, at }.
function getHistory(req, res, [id], url) {
  const target = targetDevice(id);
  // (1.25.4, the user's audit M1) what each PC did and when: as a PC's log
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read a device’s history');
  if (!isTrusted(authOf(req))) throw notTrusted('read a device’s history');
  const days = Math.min(120, Math.max(1, Math.floor(Number(url.searchParams.get('days')) || 30)));
  const h = history[target.id];
  // (offline now for 10 minutes or more: that spell too, still going)
  const ongoing = Number.isFinite(h?.offlineFrom) && !isOnline(target.id) && now() - h.offlineFrom >= pcHistory.SPELL_MIN_MS;
  const spells = [...(h?.spells || []), ...(ongoing ? [{ from: h.offlineFrom, until: now() }] : [])];
  const { entries, up } = pcHistory.explain(h?.events || [], spells, { at: now(), days });
  if (ongoing) for (const e of entries) if (e.kind === 'offline' && e.at === h.offlineFrom) e.ongoing = true;
  send(res, 200, { device: target.id, name: target.name, entries, up, at: now() });
}

// This server's own PC (its Beam app's device), whose records the server can read itself.
function ownPc() {
  return Object.values(devices).filter(d => d.machine === 'host' && d.platform === 'windows' && !d.temporary)
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))[0] || null;
}

async function readOwnHistory() {
  const pc = ownPc();
  if (!pc) return 0;
  const since = pcHistory.sinceOf(history[pc.id]?.events).System;
  const from = since ? Date.parse(since) - 60e3 : now() - 30 * 86400e3;
  const added = ingestHistory(pc, await winevents.readOwnEvents({ since: new Date(from).toISOString(), env }));
  if (added) log.info(`${pc.name} (this server's PC): ${added} new record${added === 1 ? '' : 's'} for its history, from Windows`);
  return added;
}

// (1.42.1, the user, after a power blip at 10:09: "tailscale showed it online, beam didn't though") This server's own PC
// while its Beam app is away is on all the same (the server runs there): since when, and whether anyone has signed in
// since then (its Windows records; null when they can't be read here). The web says "On, nobody signed in" instead of
// "Last seen", and offers Remote Desktop first.
function ownPcOn(d) {
  if (!OWN_HISTORY) return { signedIn: null };
  const up = pcHistory.explain(history[d.id]?.events || [], [], { at: now(), days: 1 }).up;
  return { ...(up?.since && { since: up.since }), signedIn: up ? Boolean(up.signedIn) : null };
}

// ---------------------------------------------------------------- the setup check (1.20)
// Beam looks at its own setup (web Settings → Server → Setup; the user, 2026-10-07, on my list: after a week where
// Desktop's Beam app hadn't started with Windows for days, and Tailscale wasn't unattended, without anything saying so):
// that the servers start when Windows does, that Tailscale doesn't wait for a sign-in, the https address, backups, disk
// space, every PC on the latest Beam and starting with Windows, Tailscale sign-ins not running out. Two minutes after
// start, every 6 hours and when asked; a check that goes wrong raises a `setup` alert (once, until it's right again).

const SETUP_EVERY_MS = 6 * 3600e3;
// A real install looks by itself (not a test's scratch server: BEAM_SETUP_CHECK=on|off decides otherwise).
const SETUP_AUTO = env.BEAM_SETUP_CHECK ? env.BEAM_SETUP_CHECK === 'on' : env.BEAM_TAILSCALE !== 'off' && !FAST_TIMEOUTS;
let setupState = null; // { checks: [{ id, title, ok: true | false | null, detail, fix? }], at }
let setupRun = null;

const setupItem = (id, title, ok, detail, fix) => ({ id, title, ok, detail, ...(fix && ok === false && { fix }) });
const recentApps = () => windowsApps().filter(d => now() - (d.lastSeen || 0) < 14 * 86400e3);

async function setupChecks() {
  const out = [];
  // the servers start when Windows does (Windows servers: a scheduled task with a boot trigger, as install-windows.ps1
  // -AtBoot makes); not for a test's scratch server unless it brings its own task list
  if ((process.platform === 'win32' && env.BEAM_TAILSCALE !== 'off' && !FAST_TIMEOUTS) || env.BEAM_TEST_BOOT_TASKS) {
    try {
      const tasks = await winsetup.serverTasks({ env });
      const parts = [['Beam', path.join(__dirname, 'server.js')], ...(FAMILY_URL ? [['Beam Family', path.join(__dirname, 'family', 'server.js')]] : [])]
        .map(([name, script]) => { const t = winsetup.taskFor(tasks, script); return { name, ok: Boolean(t?.boot), how: t ? (t.boot ? `task "${t.name}" at boot` : `task "${t.name}", not at boot`) : 'no scheduled task' }; });
      const ok = parts.every(p => p.ok);
      out.push(setupItem('boot', 'The servers start when Windows does', ok, parts.map(p => `${p.name}: ${p.how}`).join('; '),
        'Run scripts\\install-windows.ps1 -AtBoot on this PC (Windows asks once): they then start before anyone signs in.'));
    } catch (err) { out.push(setupItem('boot', 'The servers start when Windows does', null, `Windows' task list couldn't be read (${err.message})`)); }
  }
  // Tailscale doesn't wait for a sign-in (Windows: "Run unattended")
  if (process.platform === 'win32' && ts.source !== 'off') {
    const p = await ts.prefs();
    const ok = p ? p.ForceDaemon === true : null;
    out.push(setupItem('unattended', 'Tailscale runs before anyone signs in', ok, ok === null ? 'tailscaled\'s settings couldn\'t be read' : ok ? 'Run unattended is on' : 'Tailscale connects only once someone signs in to this PC',
      'Tailscale\'s tray icon → Run unattended, or run "tailscale set --unattended" on this PC.'));
  }
  // the https address devices use
  const remote = await publicBase();
  out.push(setupItem('https', 'Devices reach Beam over https', /^https:/.test(remote || '') ? true : remote ? false : null,
    remote ? `At ${remote}` : 'No address known yet (one is learned from the first device that signs in through it)',
    'Share Beam with "tailscale serve" (the manual: docs/SERVER.md, Tailscale, ports and firewalls) so every device comes in over https.'));
  // backups
  if (BACKUP_HOURS > 0) {
    const list = await listBackups().catch(() => null);
    const last = list?.[0];
    const age = last ? now() - last.at : null;
    const ok = last ? age < 2 * BACKUP_HOURS * 3600e3 : process.uptime() * 1000 < BACKUP_HOURS * 3600e3 ? null : false;
    out.push(setupItem('backups', 'Backups are recent', ok, last ? `The last one ${durationText(age)} ago, in ${BACKUP_DIR}` : `None yet (every ${BACKUP_HOURS} h into ${BACKUP_DIR})`,
      'Look at Settings → Server → Backups (Back up now) and the server log.'));
  } else {
    out.push(setupItem('backups', 'Backups are recent', false, 'Automatic backups are off (BEAM_BACKUP_HOURS=0)', 'Set BEAM_BACKUP_HOURS (24 is the default) in .env and restart Beam.'));
  }
  // disk space
  const disk = await diskInfo();
  if (disk) {
    const limit = Math.max(5 * 1024 ** 3, disk.total * 0.05);
    out.push(setupItem('disk', 'Room on the server\'s disk', disk.free >= limit, `${formatSize(disk.free)} free of ${formatSize(disk.total)}`, 'Free some space, or lower BEAM_MAX_STORAGE_GB or how long items are kept.'));
  }
  // every PC on the latest Beam for Windows, and starting with Windows
  const offer = (await appUpdates().catch(() => ({}))).windows?.version;
  const pcs = recentApps();
  if (offer && pcs.length) {
    // Behind is a problem only for a PC that's online and was offered it a while ago: not while the build goes to one
    // PC first (or stopped there: the `update` alert said so), not in the half hour after it went to every PC, and not
    // for a PC that's off (it updates when it connects).
    const r = settings.rollout;
    const waiting = Boolean(activeRollout() || r?.halted) || (r?.released && now() - r.released < 30 * 60e3);
    const behind = pcs.filter(d => !versionAtLeast(d.appVersion, offer));
    const stuck = behind.filter(d => isOnline(d.id));
    out.push(setupItem('versions', 'Every PC runs the latest Beam', behind.length === 0 ? true : !waiting && stuck.length ? false : null,
      behind.length ? `${behind.map(d => `${d.name} (${d.appVersion}${isOnline(d.id) ? '' : ', off'})`).join(', ')}: Beam for Windows ${offer} is out${activeRollout() ? ', going to one PC first' : ''}` : `All ${pcs.length} run Beam for Windows ${offer} or later`,
      'An online PC that stays behind may have updates turned off, or skipped this version after it failed there: look at its Beam log.'));
  }
  const told = pcs.filter(d => typeof d.status?.startsWithWindows === 'boolean');
  if (told.length) {
    const off = told.filter(d => d.status.startsWithWindows === false && d.status.startWanted !== false);
    out.push(setupItem('autostart', 'Beam starts with Windows on each PC', off.length === 0,
      off.length ? `Not on ${off.map(d => d.name).join(', ')}` : `On all ${told.length} that say${pcs.length > told.length ? ` (${pcs.length - told.length} more tell with Beam for Windows 1.14)` : ''}`,
      'On that PC: Beam\'s Settings → This PC → "Start Beam when I sign in to Windows" (started normally, not from another app).'));
  }
  // Tailscale sign-ins (keys) of this server's and the devices' machines that run out within 30 days
  const mine = new Set(Object.values(devices).map(d => tailscaleOf(d)?.ip).filter(Boolean));
  const machines = new Map(); // machine name -> its facts (its IPv4 and IPv6 address once)
  for (const [ip, f] of tsFacts) if (f.self || mine.has(ip)) machines.set(tsIndex.get(ip)?.name || ip, f);
  if (machines.size) {
    const soon = [...machines].filter(([, f]) => f.expired || (Number.isFinite(f.keyExpiry) && f.keyExpiry - now() < 30 * 86400e3));
    const first = [...machines.values()].map(f => f.keyExpiry).filter(Number.isFinite).sort((a, b) => a - b)[0];
    out.push(setupItem('keys', 'No Tailscale sign-in runs out soon', soon.length === 0,
      soon.length ? soon.map(([name, f]) => `${name}${f.expired ? ' (ran out)' : ` (${new Date(f.keyExpiry).toISOString().slice(0, 10)})`}`).join(', ') : first ? `The first runs out ${new Date(first).toISOString().slice(0, 10)}` : 'None runs out',
      'Turn off key expiry for PCs that stay put in Tailscale\'s admin console (Machines → … → Disable key expiry).'));
  }
  // Beam Family answers
  if (FAMILY_URL) {
    let ok = false;
    try { ok = (await fetch(`${FAMILY_LOCAL}/api/hello`, { signal: AbortSignal.timeout(5000) })).ok; } catch {}
    out.push(setupItem('family', 'Beam Family answers', ok, ok ? `At ${FAMILY_URL}` : `Nothing answers at ${FAMILY_LOCAL}`, 'Start it (the "Beam Family" task) and look at its log.'));
  }
  return out;
}

// Runs the checks (one run at a time) and alerts each one that went wrong since the last run.
function runSetupCheck() {
  setupRun ||= (async () => {
    try {
      const checks = await setupChecks();
      const alerted = new Set(settings.setupAlerted || []);
      for (const c of checks) {
        if (c.ok === false && !alerted.has(c.id)) {
          alerted.add(c.id);
          // (1.35.2, the audit's finding 11) what's wrong first
          const text = `Setup check: ${c.detail} (“${c.title}”).${c.fix ? ` ${c.fix}` : ''}`;
          if (alertSettings().setup) raiseAlert('setup', null, 'warn', text); else log.warn(text);
        } else if (c.ok === true) alerted.delete(c.id);
      }
      if (JSON.stringify([...alerted]) !== JSON.stringify(settings.setupAlerted || [])) { settings.setupAlerted = [...alerted]; persistSettings(); }
      setupState = { checks, at: now() };
    } catch (err) { log.warn(`The setup check failed: ${err.message}`); }
    return setupState;
  })().finally(() => { setupRun = null; });
  return setupRun;
}

// GET /api/setup[?refresh=1]: { checks, at } (refresh: now, at most every 10 s; the first ask runs them).
async function getSetup(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('see the setup check'); // (2026-11-05: its folders, tasks and versions)
  const fresh = url.searchParams.get('refresh') === '1' && now() - (setupState?.at || 0) > (FAST_TIMEOUTS ? 200 : 10_000);
  send(res, 200, (!setupState || fresh ? await runSetupCheck() : setupState) || { checks: [], at: 0 });
}

// ---------------------------------------------------------------- a PC's log, from anywhere (1.20)
// "Beam log" in a PC's Device info: its Beam app (Windows 1.14 or later, online) sends the end of its beam.log (never
// message text, keys or tokens: Beam doesn't log those), which goes straight to the device that asked; nothing is kept
// here. For the History's "Beam crashed" on a PC that's out of reach.

const LOG_APP_MIN = '1.14.0';
const LOG_MAX_BYTES = 1024 * 1024;
const LOG_ANSWER_MS = FAST_TIMEOUTS ? 4000 : 30_000;
const logAsks = new Map(); // request id -> { target, done(log) }

const LOG_ANDROID_MIN = '1.29.0'; // (1.53) the Android app keeps a log of its own from 1.29
const canSendLog = d => (d?.platform === 'windows' && versionAtLeast(d.appVersion, LOG_APP_MIN)) || d?.platform === 'work' // (1.46)
  || (d?.platform === 'linux' && Boolean(d.appVersion)) // (1.22) Beam for Linux, from its first version
  || (d?.platform === 'android' && versionAtLeast(d.appVersion, LOG_ANDROID_MIN));

// POST /api/devices/{id}/log: { name, text, size, at }, or 409 when it can't (too old, offline, didn't answer in time).
async function askDeviceLog(req, res, [id], url) {
  const target = targetDevice(id);
  await readJson(req, { optional: true });
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read a PC’s log');
  if (!isTrusted(authOf(req))) throw notTrusted('read a PC’s log'); // (1.25.4, the user's audit M1)
  if (!canSendLog(target)) throw httpError(409, `${target.name} can’t send its log (that needs Beam for Windows ${LOG_APP_MIN} or later, Beam for Android ${LOG_ANDROID_MIN} or later, or Beam for Linux)`);
  if (!isOnline(target.id)) throw httpError(409, `${target.name} is offline`);
  const askId = crypto.randomBytes(8).toString('hex');
  const got = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), LOG_ANSWER_MS);
    logAsks.set(askId, { target: target.id, done: l => { clearTimeout(timer); resolve(l); } });
    sendTo(new Set([target.id]), 'log-request', { id: askId });
  });
  logAsks.delete(askId);
  if (!got) throw httpError(409, `${target.name} didn’t send its log in time`);
  log.info(`${whoName(resolveAlias(deviceIdOf(req, url) || ''), 'A browser')} got ${target.name}'s Beam log (${formatSize(got.size)})`);
  record('collect', 'beam-log', { req, url, pc: target.id, what: 'read its Beam log', d: { size: got.size } }); // (1.59)
  send(res, 200, got, { 'Cache-Control': 'no-store' });
}

// POST /api/devices/me/log { id, name, text }: a PC's answer to a log request.
async function postDeviceLog(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: LOG_MAX_BYTES * 2 + 4096 });
  const ask = typeof body.id === 'string' ? logAsks.get(body.id) : null;
  if (!ask || ask.target !== d.id) throw httpError(404, 'No such request (it may have timed out)');
  if (typeof body.text !== 'string') throw httpError(400, 'Expected {"id", "name", "text"}');
  const text = body.text.length > LOG_MAX_BYTES ? body.text.slice(-LOG_MAX_BYTES) : body.text;
  ask.done({ name: statusText(body.name).slice(0, 80) || 'beam.log', text, size: Buffer.byteLength(text), at: now() });
  send(res, 204);
}

// ---------------------------------------------------------------- Beam's own problems (1.53)
// lib/problems.js says why and how. POST /api/devices/me/problems from each Beam app (Windows 1.41, Android 1.29);
// GET /api/problems for Device info, Settings → Alerts and `beam problems`; DELETE /api/problems?of= once something is
// fixed. Only trusted sign-ins read them: an error's words can name a file or a folder there. The server's own errors
// (log.error) count too, as "server".

const PROBLEM_PLATFORMS = new Set(['windows', 'android', 'linux', 'work']);
const problemsLimit = new Limiter(20, 60_000); // reports per device a minute (each app sends one a minute at most)

// POST /api/devices/me/problems { problems: [{ kind, count, sample?, at? }] }: what this device's Beam app counted since
// its last report.
async function postProblems(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  if (!PROBLEM_PLATFORMS.has(d.platform)) throw httpError(403, 'Only Beam’s apps report their own problems');
  if (problemsLimit.blocked(d.id)) throw Object.assign(httpError(429, 'Too many reports; try again in a minute'), { headers: { 'Retry-After': String(problemsLimit.retryAfter(d.id)) } });
  problemsLimit.hit(d.id);
  const body = await readJson(req, { limit: 64 * 1024 });
  let list;
  try { list = problemsLib.parseReport(body, now()); } catch (err) { throw httpError(400, err.message); }
  noteProblems(d.id, list);
  send(res, 204);
}

// Adds a report (`id`: a device, or 'server'), and raises the alerts it calls for: a kind new to that device, a kind
// that suddenly happens far more often (lib/problems.js). At most 3 a device a day, then one saying so, then quiet.
function noteProblems(id, list) {
  const server = id === 'server';
  const { entry, added, bursts } = problemsLib.addReport(server ? problems.server : problems.devices[id], list, now());
  if (server) problems.server = entry;
  else problems.devices[id] = entry;
  persistProblems();
  const who = server ? 'Beam’s server' : `Beam on ${nameOf(id)}`;
  const today = problemsLib.dayOf(now());
  const texts = [
    ...added.map(kind => `${who} ran into something new: ${problemsLib.describe(kind, entry.kinds[kind]?.sample)}`),
    ...bursts.map(kind => `${who} keeps running into ${kind}: ${entry.kinds[kind].days[today]} times today, far more than usual`),
  ];
  for (const text of texts) {
    const may = alertSettings().problems ? problemsLib.takeAlert(entry, now()) : 'no';
    if (may === 'no') { log.warn(`Beam’s own problems: ${text}`); continue; }
    raiseAlert('problems', server ? null : id, 'info', may === 'last' ? `${text}. More are in ${server ? 'Settings → Alerts' : 'its Device info'} (no more of these alerts today)` : text, { title: 'Beam’s own problems' });
  }
  if (texts.length) persistProblems(); // (its alert count)
}

// The server's own errors among them (log.error, hooked where the log is made): the words before the error and its
// type as the kind, its message as the sample. A client that went away mid-request isn't one.
const CLIENT_GONE = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE']);
function noteServerError(parts) {
  if (!problemsLoaded) return;
  const err = parts.find(p => p instanceof Error);
  if (err && (CLIENT_GONE.has(err.code) || err.message === 'aborted')) return;
  const words = parts.filter(p => typeof p === 'string').join(' ').replace(/:\s*$/, '');
  const kind = problemsLib.normalizeKind(`${words}${err ? `${words ? ': ' : ''}${err.name || 'Error'}` : ''}`);
  if (!kind) return;
  noteProblems('server', [{ kind, count: 1, sample: err ? String(err.message || '').slice(0, 300) : '', at: now() }]);
}

// GET /api/problems[?of=<device id>|server]: { days, devices: [{ id, name, platform, online, problems }], server? }
// (each list most recent first, lib/problems.js summarize).
async function getProblems(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('see Beam’s own problems');
  const of = url.searchParams.get('of');
  const t = now();
  const out = { days: problemsLib.KEEP_DAYS, devices: [] };
  if (!of || of === 'server') out.server = problemsLib.summarize(problems.server, t);
  if (of !== 'server') {
    const ids = of ? [resolveAlias(of)] : Object.keys(problems.devices);
    if (of && !devices[ids[0]]) throw httpError(404, 'No such device');
    for (const id of ids) {
      const d = devices[id];
      if (!d) continue;
      out.devices.push({ id, name: d.name, platform: d.platform, online: isOnline(id), ...(d.appVersion && { appVersion: d.appVersion }), problems: problemsLib.summarize(problems.devices[id], t) });
    }
    out.devices.sort((a, b) => (b.problems[0]?.last || 0) - (a.problems[0]?.last || 0));
  }
  send(res, 200, out, { 'Cache-Control': 'no-store' });
}

// DELETE /api/problems?of=<device id>|server[&kind=<kind>]: forget them (fixed); a new one alerts again.
async function clearProblems(req, res, _m, url) {
  if (!isTrusted(authOf(req))) throw notTrusted('clear Beam’s own problems');
  const of = url.searchParams.get('of');
  const kind = url.searchParams.get('kind');
  const id = of === 'server' ? 'server' : of && resolveAlias(of);
  const entry = id === 'server' ? problems.server : problems.devices[id];
  if (!of || (id !== 'server' && !devices[id])) throw httpError(400, 'Which device? ?of=<device id> or ?of=server');
  if (entry) {
    if (kind) delete entry.kinds[kind];
    else entry.kinds = {};
    persistProblems();
  }
  log.info(`${whoName(deviceIdOf(req, url) || '', 'A browser')} cleared ${kind ? 'a problem' : 'the problems'} of ${id === 'server' ? 'Beam’s server' : nameOf(id)}`);
  send(res, 204);
}

// ---------------------------------------------------------------- collecting from a PC, read only (1.41)
// The user, 2026-11-23: "there should be a way to gather logs and other things from other devices … the claude code
// chat on this computer … can utlize beam for some things it may need from that computer" (their picks: "Read-only
// first", "The beam command"). Fixed read-only requests, never code, answered by a PC's Beam app (Windows 1.32+) once
// "Let approved devices collect logs" is on there (status `collect`, turned on only at that PC): Windows' event logs,
// the files in the log folders chosen there, its processes, services and system. Who may ask: a trusted, lasting
// sign-in, the beam command included (how a Claude Code session reaches it). Nothing is kept here; the log says who
// collected what kind from which PC, never what came back. (Beam-dev\plan\collect.md)

const COLLECT_APP_MIN = '1.32.0';
const COLLECT_ANSWER_MS = FAST_TIMEOUTS ? 4000 : 45_000;
const COLLECT_MAX_BYTES = 4 * MB;
const COLLECT_KINDS = ['events', 'folders', 'files', 'file', 'processes', 'services', 'system', 'pull', 'counters']; // (1.42: pull, counters)
const COLLECT_PULL_PIECE = 2 * MB; // (1.42) a pull's piece at most
const COLLECT_LEVELS = ['critical', 'error', 'warning', 'info', 'all'];
const COLLECT_REASON = /^[a-z][a-z-]{0,29}$/;
const collectAsks = new Map(); // request id -> { target, done(answer) }
const collectLimit = new Limiter(240, 60_000); // per asking device (1.42: 240, a pull comes in pieces)

const COLLECT_WORK_MIN = '1.4.0'; // (1.50) the work agent answers them too (always: a work PC is looked after from here)
const collectApp = d => (d?.platform === 'windows' && versionAtLeast(d.appVersion, COLLECT_APP_MIN)) || (d?.platform === 'work' && versionAtLeast(d.appVersion, COLLECT_WORK_MIN));
const canCollect = d => collectApp(d) && d.status?.collect === true;

// The request's own fields, checked (the PC checks them again): { what, params }.
function collectParams(body) {
  const what = body.what;
  if (!COLLECT_KINDS.includes(what)) throw httpError(400, `what must be one of ${COLLECT_KINDS.join(', ')}`);
  const str = (key, max, re) => {
    const v = body[key];
    if (v === undefined || v === null || v === '') return undefined;
    let control = false;
    if (typeof v === 'string') for (let i = 0; i < v.length && !control; i++) control = v.charCodeAt(i) < 32;
    if (typeof v !== 'string' || v.length > max || control || (re && !re.test(v))) throw httpError(400, `${key} isn't valid here`);
    return v;
  };
  const int = (key, min, max) => {
    const v = body[key];
    if (v === undefined || v === null) return undefined;
    if (!Number.isInteger(v) || v < min || v > max) throw httpError(400, `${key} must be a whole number from ${min} to ${max}`);
    return v;
  };
  const p = {};
  if (what === 'events') {
    p.log = str('log', 200, /^[\w .\-/]+$/) ?? 'System';
    p.since = int('since', 1, 43_200) ?? 60; // minutes, 30 days at most
    p.level = body.level ?? 'warning';
    if (!COLLECT_LEVELS.includes(p.level)) throw httpError(400, `level must be one of ${COLLECT_LEVELS.join(', ')}`);
    const source = str('source', 200, /^[^'"<>&]+$/);
    if (source) p.source = source;
    const event = int('event', 0, 65_535);
    if (event !== undefined) p.event = event;
    p.max = int('max', 1, 1000) ?? 200;
  } else if (what === 'files' || what === 'file' || what === 'pull') {
    p.folder = str('folder', 100);
    if (!p.folder) throw httpError(400, 'folder is required (folders lists that PC’s log folders)');
    const rel = str('path', 1000);
    if (rel) p.path = rel;
    if (what !== 'files' && !p.path) throw httpError(400, 'path is required: the file inside the folder');
    if (what === 'file') {
      // (1.42) filtered at the PC: a regex, a time window, from a byte offset on, a .gz unpacked; `max` the line limit too
      const grep = str('grep', 300);
      if (grep) p.grep = grep;
      const max = int('max', 1, 20_000);
      p.tail = int('tail', 1, 20_000) ?? max ?? (grep ? 1000 : 200);
      const since = int('since', 1, 43_200);
      if (since !== undefined) p.since = since;
      const after = int('after', 0, Number.MAX_SAFE_INTEGER);
      if (after !== undefined) p.after = after;
      if (body.gunzip !== undefined && typeof body.gunzip !== 'boolean') throw httpError(400, 'gunzip must be true or false');
      if (body.gunzip) p.gunzip = true;
    } else if (what === 'pull') {
      p.offset = int('offset', 0, Number.MAX_SAFE_INTEGER) ?? 0;
      p.length = int('length', 1, COLLECT_PULL_PIECE) ?? COLLECT_PULL_PIECE;
    }
  } else if (what === 'processes' || what === 'services') {
    const name = str('name', 100);
    if (name) p.name = name;
    if (what === 'processes') {
      const sample = int('sample', 1, 60); // (1.42) seconds: each process's share of one core over them
      if (sample !== undefined) p.sample = sample;
    }
  } else if (what === 'counters') {
    // (1.42) performance counters, read only: \Category(instance)\Counter, * in the instance for all of them
    const paths = body.paths;
    const ok = s => typeof s === 'string' && s.length <= 200 && /^\\[^\\]+\\[^\\]+$/.test(s) && ![...s].some(c => c.charCodeAt(0) < 32);
    if (!Array.isArray(paths) || !paths.length || paths.length > 20 || !paths.every(ok)) throw httpError(400, 'paths must be 1 to 20 counter paths like \\Memory\\Available MBytes');
    p.paths = paths;
    p.sample = int('sample', 1, 10) ?? 1;
  }
  return { what, params: p };
}

// POST /api/devices/{id}/collect { what, … } → { …what the PC sent, what, pc: { id, name }, at }; 409 { reason } when it
// can't (not-windows, old-app, off, offline, no-answer, or the PC's own: not-found, denied, …).
async function askCollect(req, res, [id], url) {
  const target = targetDevice(id);
  const body = await readJson(req);
  const auth = authOf(req);
  if (auth.session) throw httpError(403, 'A sign-in for this browser session only can’t collect from a PC', { reason: 'temporary' });
  if (!isTrusted(auth)) throw notTrusted('collect logs from a PC');
  const { what, params } = collectParams(body);
  const why = target.platform !== 'windows' && target.platform !== 'work' ? ['not-windows', `${target.name} can’t be collected from (only PCs with the Beam app for Windows or Beam’s work agent can)`]
    : !collectApp(target) ? ['old-app', target.platform === 'work' ? `${target.name} needs the work agent ${COLLECT_WORK_MIN} or later (it updates itself)` : `${target.name} needs the Beam app ${COLLECT_APP_MIN} or later`]
    : target.status?.collect !== true ? ['off', `Collecting is off on ${target.name}: turn on “Let approved devices collect logs” in Beam’s Settings → This PC there`]
    : !isOnline(target.id) ? ['offline', `${target.name} is offline`] : null;
  if (why) throw httpError(409, why[1], { reason: why[0] });
  const me = resolveAlias(deviceIdOf(req, url) || '') || 'unknown';
  if (collectLimit.blocked(me)) throw Object.assign(httpError(429, 'Too many requests; try again in a minute'), { headers: { 'Retry-After': String(collectLimit.retryAfter(me)) } });
  collectLimit.hit(me);
  const askId = crypto.randomBytes(8).toString('hex');
  const by = { id: me, name: nameOf(me) || deviceNameOf(req, url) || 'A device' };
  grantWork(target.id, me); // (1.46) a work PC may send what it pulls back to the asker
  const got = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), COLLECT_ANSWER_MS + (params.sample || 0) * 1000); // (1.42: a sample's own seconds too)
    collectAsks.set(askId, { target: target.id, done: a => { clearTimeout(timer); resolve(a); } });
    sendTo(new Set([target.id]), 'collect-request', { id: askId, what, params, by });
  });
  collectAsks.delete(askId);
  const who = whoName(me, 'A browser');
  const audited = (words, extra) => record('collect', what, { req, url, by: me, pc: target.id, what: words, d: { what, params, ...extra } }); // (1.59)
  if (!got) {
    log.info(`${who} asked ${target.name} for ${what}: no answer in time`);
    audited(`asked it for ${what}: no answer in time`, { answered: false });
    throw httpError(409, `${target.name} didn’t answer in time`, { reason: 'no-answer' });
  }
  if (got.error) {
    log.info(`${who} asked ${target.name} for ${what}: not given (${got.reason})`);
    audited(`asked it for ${what}: not given (${got.reason})`, { refused: got.reason });
    throw httpError(409, `${target.name}: ${got.error}`, { reason: got.reason });
  }
  log.info(`${who} collected ${what} from ${target.name} (${formatSize(got.size)})`);
  audited(`collected ${what} from it`, { size: got.size });
  send(res, 200, { ...got.data, what, pc: { id: target.id, name: target.name }, at: now() }, { 'Cache-Control': 'no-store' });
}

// POST /api/devices/me/collect { id, data } or { id, error, reason }: a PC's answer to a collect request.
async function postCollect(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: COLLECT_MAX_BYTES + 4096 });
  const ask = typeof body.id === 'string' ? collectAsks.get(body.id) : null;
  if (!ask || ask.target !== d.id) throw httpError(404, 'No such request (it may have timed out)');
  if (typeof body.error === 'string') {
    ask.done({ error: statusText(body.error).slice(0, 300) || 'it couldn’t', reason: COLLECT_REASON.test(body.reason || '') ? body.reason : 'refused' });
  } else if (isPlainObject(body.data)) {
    ask.done({ data: body.data, size: Number(req.headers['content-length']) || 0 });
  } else throw httpError(400, 'Expected {"id", "data"} or {"id", "error", "reason"}');
  send(res, 204);
}

// ---------------------------------------------------------------- commands on a PC (1.32)
// The user, 2026-11-06: "being able to remotely run powershell or other commands through beam". A PowerShell or Command
// Prompt command on one of the user's PCs (Beam for Windows 1.25+), its output back while it runs. Who may: the
// devices that may control that PC (the same sign-ins as remote control: trusted, lasting, never the CLI or a Linux
// computer, of one of this Beam's Tailscale owners; the PC checks its own list again, each device pinned to its
// Tailscale machine), and only once "Commands too" is on at that PC itself. Commands give no more than remote control
// already does (a PowerShell window there). It runs as the PC's signed-in user, never as administrator or a service.
// Nothing is kept here: the output goes straight to the sign-in that asked (the answer to its POST is an event stream
// of its own), with the last CMD_BUFFER of it held for a minute should that connection drop (GET /api/commands/{run}
// ?from=<seq> picks it up again; nobody back by then: the command is stopped). The log says who ran one where and how
// it ended, never the command or its output (commands can hold passwords). (Beam-dev\plan\commands.md)

const CMD_APP_MIN = '1.25.0';
const CMD_SHELLS = { powershell: 'PowerShell', cmd: 'Command Prompt' };
const CMD_MAX_CHARS = 8000;
const CMD_RUNNING_MAX = 4; // commands running on one PC at once
const CMD_BUFFER = 1024 * 1024; // output held for a watcher that comes back
const CMD_STALL = 4 * CMD_BUFFER; // a watcher that stopped reading is dropped (it can come back for what's held)
const CMD_CHUNK_MAX = 256 * 1024; // characters in one post from the PC
const CMD_GRACE_MS = FAST_TIMEOUTS ? 3000 : 60_000; // the watcher gone: how long the command waits for it
const CMD_QUIET_MS = FAST_TIMEOUTS ? 4000 : 90_000; // nothing from the PC (it posts every 30 s while one runs): lost
const CMD_ANSWER_MS = FAST_TIMEOUTS ? 3000 : 20_000; // the PC's first word (running, or refused)
const CMD_KEEP_MS = FAST_TIMEOUTS ? 3000 : 60_000; // an ended command, for a watcher that comes back late
const CMD_PING_MS = FAST_TIMEOUTS ? 1000 : 20_000;
const CMD_REASON = /^[a-z][a-z-]{0,29}$/;
const cmdStarts = new Limiter(30, 60_000); // per asking device
const cmdRuns = new Map(); // run id -> the command, in memory only
const cmdStats = { started: 0, refused: 0, ended: 0, stopped: 0, lost: 0 };
let cmdPinger = null;

const commandsApp = d => d?.platform === 'windows' && versionAtLeast(d.appVersion, CMD_APP_MIN);
// (1.46) The work agent takes commands whenever it's tied to its machine (it's the user's own IT agent: no switch at the PC).
const canRunCommands = d => (d?.platform === 'work' ? Boolean(d.rcMachine) && !d.rcDisable : commandsApp(d) && rcAllowed(d)) && d.status?.commands === true;
const cmdOpen = run => run.state !== 'ended';

function commandsOff(pc) {
  if (pc.platform === 'work') return `${pc.name}’s work agent isn’t ready for commands yet (it hasn’t reported from its machine)`; // (1.46)
  if (pc.platform !== 'windows') return `${pc.name} can’t run commands (only PCs with the Beam app for Windows can)`;
  if (!commandsApp(pc)) return `${pc.name} needs the Beam app ${CMD_APP_MIN} or later to run commands`;
  if (!rcAllowed(pc)) return `Remote control is off on ${pc.name}: commands go only to the devices that may control it (both are turned on at that PC)`;
  return `Commands are off on ${pc.name} (“Allow commands too” is turned on at that PC: Beam’s menu in its taskbar corner, or Settings → Security there)`;
}

function cmdRefused(me, pc, reason, message, status = 409) {
  cmdStats.refused++;
  logOnce(`cmd-refused ${reason} ${me} ${pc.id}`, `Refused a command on ${pc.name} for ${whoName(me)}: ${message}`,
    n => `Refused ${n} more command${n === 1 ? '' : 's'} on ${pc.name} for ${whoName(me)} (${reason})`);
  return httpError(status, message, { reason });
}

const CMD_INELIGIBLE = {
  'sign-in': 'To run commands on PCs from here, sign in to Beam on this device with a pairing link, an approval from another device or the password',
  trusted: 'This device can’t run commands on PCs until it’s approved: in Beam on your phone or one of your PCs, open Settings → Devices and let it (“Can control PCs and install apps”)',
  linux: 'A computer with Beam for Linux doesn’t run commands on other devices',
};

// The command asked for: its text (line breaks as \n), checked for its shell.
function commandText(body) {
  if (!Object.hasOwn(CMD_SHELLS, body.shell) || typeof body.command !== 'string') {
    throw httpError(400, 'Expected {"shell": "powershell" or "cmd", "command": "<the command>"}');
  }
  const text = body.command.toWellFormed().replace(/\r\n?/g, '\n');
  if (!text.trim()) throw httpError(400, 'The command is empty');
  if (text.length > CMD_MAX_CHARS) throw httpError(400, `A command can be at most ${CMD_MAX_CHARS} characters`);
  if (text.includes('\0')) throw httpError(400, 'A command can’t hold a NUL character');
  if (body.shell === 'cmd' && text.trim().includes('\n')) {
    throw httpError(400, 'Command Prompt takes one line (chain commands with &, or pick PowerShell for more lines)', { reason: 'one-line' });
  }
  return body.shell === 'cmd' ? text.trim() : text;
}

const cmdEventText = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

// An event of the command's own stream: held (the newest CMD_BUFFER of them) and written to whoever watches now.
function cmdEmit(run, event, data) {
  const seq = ++run.seq;
  const text = cmdEventText(event, { seq, ...data });
  run.held.push({ seq, text });
  run.heldChars += text.length;
  while (run.heldChars > CMD_BUFFER && run.held.length > 1) {
    const gone = run.held.shift();
    run.heldChars -= gone.text.length;
    run.dropped = gone.seq;
  }
  cmdWrite(run, text);
}

function cmdWrite(run, text) {
  const res = run.watcher;
  if (!res || res.writableEnded || res.destroyed) return;
  if (res.writableLength > CMD_STALL) return void res.destroy(); // (it comes back for what's held)
  res.write(text);
}

// This answer watches the command from event `from` on (0: from its start). The newest watcher wins.
function cmdWatch(run, req, res, from) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  req.socket.setNoDelay(true);
  const old = run.watcher;
  run.watcher = null;
  if (old && !old.writableEnded) old.end();
  clearTimeout(run.grace);
  run.grace = null;
  if (from > 0 && run.dropped > from) res.write(cmdEventText('gap', { from: from + 1, to: run.dropped }));
  const replay = run.held.filter(x => x.seq > from).map(x => x.text).join('');
  if (replay) res.write(replay);
  if (!cmdOpen(run)) return void res.end();
  run.watcher = res;
  res.on('close', () => cmdWatcherGone(run, res));
  cmdPinger ||= setInterval(() => { for (const r of cmdRuns.values()) if (r.watcher) cmdWrite(r, ': ping\n\n'); }, CMD_PING_MS).unref();
}

function cmdWatcherGone(run, res) {
  if (run.watcher !== res) return;
  run.watcher = null;
  if (!cmdOpen(run)) return;
  clearTimeout(run.grace);
  run.grace = setTimeout(() => {
    run.grace = null;
    if (run.watcher || !cmdOpen(run)) return;
    log.info(`A command from ${whoName(run.by)} on ${nameOf(run.pc)} is being stopped: nothing watched its output for ${Math.round(CMD_GRACE_MS / 1000)} s`);
    cmdAskStop(run, 'gone');
  }, CMD_GRACE_MS);
}

function cmdAskStop(run, why) {
  run.stopAsked ||= why;
  sendToPc(run.pc, 'command-stop', { id: run.id });
}

// Nothing from the PC for CMD_QUIET_MS (it posts every 30 s while a command runs): it's gone.
function cmdHeard(run) {
  clearTimeout(run.quiet);
  run.quiet = setTimeout(() => {
    cmdStats.lost++;
    cmdEnd(run, { error: `${nameOf(run.pc)} stopped answering, so the command’s end isn’t known`, reason: 'lost' });
  }, CMD_QUIET_MS);
}

function cmdEnd(run, end) {
  if (!cmdOpen(run)) return;
  run.state = 'ended';
  for (const t of ['answer', 'quiet', 'grace']) { clearTimeout(run[t]); run[t] = null; }
  cmdEmit(run, 'end', end);
  const res = run.watcher;
  run.watcher = null;
  if (res && !res.writableEnded) res.end();
  cmdStats.ended++;
  if (end.stopped) cmdStats.stopped++;
  const pc = nameOf(run.pc);
  const secs = ((now() - run.at) / 1000).toFixed(1);
  log.info(end.error ? `A command from ${whoName(run.by)} on ${pc} ended without running to its end: ${end.error}`
    : `A command from ${whoName(run.by)} on ${pc} ${end.stopped ? 'was stopped' : 'ended'} (exit code ${end.code ?? 'unknown'}, ${secs} s, ${formatSize(run.outChars)} of output${end.cut ? ', cut' : ''})`);
  setTimeout(() => cmdRuns.delete(run.id), CMD_KEEP_MS).unref();
  if (run.audit) { // (1.59) the end, with the kept output's size and SHA-256
    const writer = run.auditOut;
    run.auditOut = null;
    const start = run.audit;
    (writer ? writer.end() : Promise.resolve({ bytes: 0 })).then(out => record('command', 'ended', {
      by: run.by, pc: run.pc, ref: start.seq,
      what: end.error ? `the command didn’t run to its end (${end.reason || 'refused'})` : `the command ${end.stopped ? 'was stopped' : 'ended'} (exit code ${end.code ?? 'unknown'}, ${secs} s)`,
      d: { ...(end.error ? { error: end.error, reason: end.reason || null } : { code: end.code ?? null, ms: end.ms ?? null, ...(end.stopped && { stopped: true }), ...(end.cut && { cut: true }) }), out },
    }));
  }
}

// Stops (and ends here at once) the commands that match: their device removed or signed out, its trust taken away,
// Beam stopping or moving.
function cmdStopOf(match, error, reason) {
  for (const run of [...cmdRuns.values()]) {
    if (!cmdOpen(run) || !match(run)) continue;
    cmdAskStop(run, reason);
    cmdEnd(run, { error, reason });
  }
}

function cmdRunOf(id, req, url, me) {
  const run = cmdRuns.get(id);
  if (!run || run.by !== me || run.key !== rcCredKey(authOf(req), machineOf(req), profileOf(req, url))) throw httpError(404, 'No such command');
  return run;
}

// POST /api/devices/{id}/commands { shell, command }: runs it on that PC. The answer is the command's own event
// stream: start, running (the PC took it), out { out: [{ s: 'o'|'e', t }] }, end { code, ms, stopped?, cut? } or
// end { error, reason }; each with its seq, and a ping every 20 s.
async function runCommand(req, res, [id], url) {
  const me = rcCaller(req, url);
  const why = rcViewerIneligible(req, url, me);
  if (why) throw httpError(403, CMD_INELIGIBLE[why] || RC_INELIGIBLE[why], { reason: why });
  if (cmdStarts.blocked(me)) {
    throw Object.assign(httpError(429, 'Too many commands; try again in a minute'), { headers: { 'Retry-After': String(cmdStarts.retryAfter(me)) } });
  }
  cmdStarts.hit(me);
  const body = await readJson(req, { limit: CMD_MAX_CHARS * 6 + 1024 });
  const command = commandText(body);
  const pc = targetDevice(id);
  const viewer = devices[me];
  const auth = authOf(req);
  const key = KEY;
  const check = () => {
    if (pc.id === me) throw httpError(409, 'That’s this device: run it here', { reason: 'self' });
    if (!canRunCommands(pc)) throw cmdRefused(me, pc, !commandsApp(pc) ? 'old-app' : !rcAllowed(pc) ? 'not-allowed' : 'off', commandsOff(pc));
    if (!appOnline(pc.id)) throw cmdRefused(me, pc, 'offline', `${pc.name} isn’t connected to Beam right now`);
    if ([...cmdRuns.values()].filter(r => r.pc === pc.id && cmdOpen(r)).length >= CMD_RUNNING_MAX) {
      throw cmdRefused(me, pc, 'busy', `${pc.name} is already running ${CMD_RUNNING_MAX} commands: wait for one to end, or stop one`, 429);
    }
  };
  check();
  const machine = machineOf(req);
  const you = await tailnetIdentity(machine);
  // Things may have changed while whois answered: the asker removed, merged away or signed out; the PC too.
  if (devices[me] !== viewer || (auth.via === 'token' ? !tokenStore.tokens[auth.hash] : KEY !== key)) {
    throw httpError(401, 'This device was signed out or removed meanwhile');
  }
  if (devices[pc.id] !== pc) throw httpError(404, 'No such device');
  check();
  const stillWhy = rcViewerIneligible(req, url, me);
  if (stillWhy) throw httpError(403, CMD_INELIGIBLE[stillWhy] || RC_INELIGIBLE[stillWhy], { reason: stillWhy });
  if (!you) throw cmdRefused(me, pc, 'no-tailscale', 'This device has no Tailscale address the server knows: connect to Beam through Tailscale');
  if (!rcOwnerOk(you.user)) throw cmdRefused(me, pc, 'not-owner', `This device's Tailscale account (${you.user}) isn't one of this Beam's owners`, 403);
  if (res.destroyed || req.socket.destroyed) return; // (the asker went away meanwhile: nothing runs; req.destroyed is true once its body is read)
  const runId = crypto.randomBytes(8).toString('hex');
  const ip = clientIp(req);
  const run = {
    id: runId, pc: pc.id, by: me, key: rcCredKey(auth, machine, profileOf(req, url)), shell: body.shell, at: now(), state: 'asked',
    seq: 0, held: [], heldChars: 0, dropped: 0, watcher: null, pcSeq: 0, outChars: 0, stopAsked: null,
    answer: null, quiet: null, grace: null,
  };
  cmdRuns.set(runId, run);
  cmdStats.started++;
  const request = {
    id: runId, from: me, by: nameOf(me), at: run.at, shell: body.shell, command,
    ...(pc.platform === 'work' && body.as === 'user' && { as: 'user' }), // (1.46) the work agent: as SYSTEM unless asked for the user at the screen
    viewer: { ip: tailscale.isTailscaleIp(ip) ? ip : you.ip4 || you.ip6, ip4: you.ip4, ip6: you.ip6, node: you.node, user: you.user, platform: viewer.platform || null },
  };
  cmdWatch(run, req, res, 0);
  cmdEmit(run, 'start', { id: runId, pc: { id: pc.id, name: pc.name }, shell: body.shell, at: run.at });
  run.answer = setTimeout(() => {
    if (run.state === 'asked') cmdEnd(run, { error: `${pc.name} didn’t take the command (its Beam app didn’t answer)`, reason: 'no-answer' });
  }, CMD_ANSWER_MS);
  cmdHeard(run);
  sendToPc(pc.id, 'command-run', request);
  log.info(`${whoName(me)} runs a ${CMD_SHELLS[body.shell]} command on ${pc.name} (from ${you.node || 'a Tailscale machine'}, ${request.viewer.ip}${you.user ? `, ${you.user}` : ''})`);
  // (1.59) the audit record: the command as it was sent, and what it prints as it comes
  const as = pc.platform === 'work' ? (request.as === 'user' ? 'user' : 'system') : 'user';
  run.audit = record('command', 'run', {
    req, url, by: me, pc: pc.id,
    what: `ran a ${CMD_SHELLS[body.shell]} command ${as === 'system' ? 'as SYSTEM' : 'as the signed-in user'}`,
    d: { shell: body.shell, as, chars: command.length, text: command },
  });
  if (run.audit) run.auditOut = audit.output(run.audit.seq);
}

// GET /api/commands/{run}?from=<seq>: the same sign-in watches its command again (its connection dropped), from the
// event after `from`; a `gap` event first when more came meanwhile than was held.
function watchCommand(req, res, [id], url) {
  const me = rcCaller(req, url);
  const run = cmdRunOf(id, req, url, me);
  const from = Number.parseInt(url.searchParams.get('from') || '0', 10);
  cmdWatch(run, req, res, Number.isSafeInteger(from) && from > 0 ? from : 0);
}

// POST /api/commands/{run}/stop: the PC stops it (its whole process tree); the stream then ends with stopped.
async function stopCommand(req, res, [id], url) {
  const me = rcCaller(req, url);
  const run = cmdRunOf(id, req, url, me);
  await readJson(req, { optional: true });
  if (cmdOpen(run)) cmdAskStop(run, 'asked');
  send(res, 202, {});
}

// POST /api/devices/me/commands { id, seq, running?, out?, end?, error?, reason? }: the PC's word on a command it was
// sent (its own app only), the posts counted from 1 (one sent again is ignored). → { stop } (stop it now); 404 with
// reason "gone": nobody wants it any more (stopped, or ended here): stop it.
async function postCommandOutput(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: CMD_CHUNK_MAX * 6 + 4096 });
  const gone = () => httpError(404, 'No such command (it was stopped, or it ended)', { reason: 'gone' });
  const run = typeof body.id === 'string' ? cmdRuns.get(body.id) : null;
  if (!run || run.pc !== d.id || !cmdOpen(run)) throw gone();
  if (!(await rcFromPc(d, req, url))) throw rcNotFromPc(d, req);
  if (!cmdOpen(run)) throw gone();
  if (!Number.isSafeInteger(body.seq) || body.seq < 1) throw httpError(400, 'seq must count the posts from 1');
  if (body.seq <= run.pcSeq) return send(res, 200, { stop: Boolean(run.stopAsked) });
  const out = [];
  if (body.out !== undefined) {
    const bad = () => httpError(400, `out must be a list of {"s": "o" or "e", "t": "<text>"}, at most ${CMD_CHUNK_MAX} characters in all`);
    if (!Array.isArray(body.out) || body.out.length > 2000) throw bad();
    let chars = 0;
    for (const part of body.out) {
      if (!isPlainObject(part) || (part.s !== 'o' && part.s !== 'e') || typeof part.t !== 'string') throw bad();
      chars += part.t.length;
      if (chars > CMD_CHUNK_MAX) throw bad();
      if (part.t) out.push({ s: part.s, t: part.t.toWellFormed() });
    }
  }
  let end = null;
  if (body.error !== undefined) {
    const error = statusText(body.error).slice(0, 300);
    if (!error) throw httpError(400, 'error must be a reason, in words');
    end = { error, reason: typeof body.reason === 'string' && CMD_REASON.test(body.reason) ? body.reason : 'refused' };
  } else if (body.end !== undefined) {
    const e = body.end;
    if (!isPlainObject(e) || (e.code !== null && !Number.isSafeInteger(e.code)) || (e.ms !== undefined && !(Number.isSafeInteger(e.ms) && e.ms >= 0))
      || (e.stopped !== undefined && typeof e.stopped !== 'boolean') || (e.cut !== undefined && typeof e.cut !== 'boolean')) {
      throw httpError(400, 'end must be {"code": <exit code> or null, "ms"?, "stopped"?, "cut"?}');
    }
    end = { code: e.code, ms: e.ms ?? now() - run.at, ...(e.stopped && { stopped: true }), ...(e.cut && { cut: true }) };
  }
  run.pcSeq = body.seq;
  cmdHeard(run);
  if (run.state === 'asked' && (body.running === true || out.length || end?.code !== undefined)) {
    run.state = 'running';
    clearTimeout(run.answer);
    run.answer = null;
    cmdEmit(run, 'running', {});
  }
  if (out.length) {
    for (const part of out) run.outChars += part.t.length;
    if (run.auditOut) for (const part of out) run.auditOut.write(part.t); // (1.59)
    cmdEmit(run, 'out', { out });
  }
  if (end) {
    if (end.error) cmdStats.refused++;
    cmdEnd(run, end);
  }
  send(res, 200, { stop: Boolean(run.stopAsked) });
}

// ---------------------------------------------------------------- the alerts inbox (1.33)
// The user, 2026-11-10: "yeah lets do the alerts inbox" (IDEAS "One inbox for every app's alerts"): the programs that
// reach the phone their own way (ntfy, webhooks, Home Assistant) post to Beam instead, and every device has them in one
// place, the sidebar's Alerts. Beam is an ntfy server for them (lib/inbox.js reads what they send): the server is
// `<Beam>/notify` and the topic the app's own key, made in Settings → Alerts by a trusted sign-in made to last (shown
// once, kept hashed; it can post alerts and nothing else). Beam's own alerts are there too (sender "beam", without a
// second pop-up). An app can be muted or snoozed; priority 1-2 only lists (ntfy: no sound), 3+ pops up on every
// device. Only trusted sign-ins see the list and hear the events. data/inbox.json (in exports and backups): 30 days,
// 300 an app, 2000 in all. Never in the log: an alert's words (only that an app posted, and from where).
// (Beam-dev\plan\alerts-inbox.md)

const INBOX_SENDERS_MAX = 50;
const INBOX_PER_SENDER = 300;
const INBOX_MAX = 2000;
const INBOX_KEEP_MS = 30 * 86400e3;
const INBOX_LIST = 500; // alerts in GET /api/inbox, newest first
const INBOX_BODY_MAX = 64 * 1024;
const INBOX_SNOOZE_MAX = 7 * 86400e3;
const INBOX_KEY = /^bn_[A-Za-z0-9_-]{32}$/;
const BEAM_SENDER = 'beam';
const inboxPosts = new Limiter(60, 60_000); // per app (ntfy's default: a burst of 60)
const inboxBadKeys = new Limiter(20, 10 * 60_000); // per address: keys that aren't one
let inboxKeys = new Map(); // sha256(key) -> sender

function indexInbox() { inboxKeys = new Map(inbox.senders.map(s => [s.keyHash, s])); }

function validateInbox(v) {
  if (!isPlainObject(v)) return null;
  const senders = (Array.isArray(v.senders) ? v.senders : []).filter(s => isPlainObject(s) && /^[a-f0-9]{8}$/.test(s.id) && typeof s.name === 'string' && /^[a-f0-9]{64}$/.test(s.keyHash || ''));
  const ids = new Set([BEAM_SENDER, ...senders.map(s => s.id)]);
  const alertsIn = (Array.isArray(v.alerts) ? v.alerts : []).filter(a => isPlainObject(a) && /^[a-f0-9]{16}$/.test(a.id) && ids.has(a.sender) && Number.isFinite(a.at) && typeof a.text === 'string');
  const read = {};
  if (isPlainObject(v.read)) for (const [k, at] of Object.entries(v.read)) if (DEVICE_ID.test(k) && Number.isFinite(at)) read[k] = at;
  return { senders, alerts: alertsIn, read };
}

const senderPublic = s => ({
  id: s.id, name: s.name, at: s.at, ...(s.by && { by: whoName(s.by, null) }), muted: Boolean(s.muted), snoozeUntil: s.snoozeUntil > now() ? s.snoozeUntil : 0,
  lastAt: s.lastAt || 0, count: s.count || 0, ...(s.lastFrom && { lastFrom: s.lastFrom }),
});
const BEAM_SENDER_PUBLIC = () => ({ id: BEAM_SENDER, name: 'Beam', builtIn: true, muted: false, snoozeUntil: 0, lastAt: inbox.alerts.find(a => a.sender === BEAM_SENDER)?.at || 0 });
const inboxQuiet = s => Boolean(s.muted) || (s.snoozeUntil || 0) > now();
const inboxChanged = () => broadcast('inbox-changed', { at: now() }, null, c => c.trusted && !c.temporary);

// Oldest first out: past 30 days, past 300 of one app, past 2000 in all.
function trimInbox() {
  const cutoff = now() - INBOX_KEEP_MS;
  const per = new Map();
  inbox.alerts = inbox.alerts.filter(a => {
    if (a.at < cutoff) return false;
    const n = (per.get(a.sender) || 0) + 1;
    per.set(a.sender, n);
    return n <= INBOX_PER_SENDER;
  }).slice(0, INBOX_MAX);
}

// (1.48) What devices see of an alert: an http action's label (and whether it clears), never its request.
function publicAlert(a) {
  if (!a.actions?.some(x => x.http)) return a;
  return { ...a, actions: a.actions.map(x => (x.http ? { label: x.label, http: true, ...(x.clear && { clear: true }) } : x)) };
}

// An alert in: kept, and to every trusted stream (urgent, a pop-up, when `notify`). (1.48) With a sequence id, the
// same app's alerts with it go (an update replaces it: `replaces`, their ids).
function addInboxAlert(senderId, a, from = null) {
  const sender = senderId === BEAM_SENDER ? null : inbox.senders.find(s => s.id === senderId);
  const alert = {
    id: crypto.randomBytes(8).toString('hex'), sender: senderId, at: now(), ...(a.title && { title: a.title }), text: a.text, priority: a.priority,
    ...(a.emojis && { emojis: a.emojis }), ...(a.tags && { tags: a.tags }), ...(a.click && { click: a.click }), ...(a.actions && { actions: a.actions }),
    ...(a.attach && { attach: a.attach }), ...(from && { from }), ...(a.seq && { seq: a.seq }),
  };
  const replaces = a.seq ? inbox.alerts.filter(x => x.sender === senderId && x.seq === a.seq).map(x => x.id) : [];
  if (replaces.length) inbox.alerts = inbox.alerts.filter(x => !replaces.includes(x.id));
  inbox.alerts.unshift(alert);
  trimInbox();
  if (sender) {
    sender.lastAt = alert.at;
    sender.count = (sender.count || 0) + 1;
    if (from) sender.lastFrom = from; else delete sender.lastFrom;
  }
  persistInbox();
  const notify = Boolean(sender) && alert.priority >= 3 && !inboxQuiet(sender);
  broadcast('inbox', { alert: publicAlert(alert), notify, sender: sender ? senderPublic(sender) : BEAM_SENDER_PUBLIC(), ...(replaces.length && { replaces }) }, () => notify, c => c.trusted && !c.temporary);
  if (replaces.length) inboxChanged();
  return alert;
}

// (1.48) ntfy's clear (the alerts with that sequence id done: `cleared`, shown as such) and delete (gone).
function clearInboxSeq(senderId, seq, del) {
  const hit = inbox.alerts.filter(x => x.sender === senderId && x.seq === seq);
  if (!hit.length) return 0;
  if (del) inbox.alerts = inbox.alerts.filter(x => !hit.includes(x));
  else for (const x of hit) x.cleared ||= now();
  persistInbox();
  inboxChanged();
  return hit.length;
}

// Beam's own alerts (raiseAlert) are in the inbox too, as "Beam" (they pop up as before: `alert`).
// (1.35.2, the audit's finding 8) a title by kind: the Alerts row said "Beam: ⚠" with nothing after it
const ALERT_TITLES = {
  battery: 'Battery', storage: 'Storage', serverDisk: 'Server disk', tailscaleKey: 'Tailscale sign-in', powerLoss: 'Power loss',
  setup: 'Setup check', hardware: 'Hardware', down: 'Beam was down', offline: 'Offline', online: 'Back online', update: 'Update',
  health: 'HW Blackbox', // (1.39)
  phone: 'Phone', // (1.45) a phone's health
};

function inboxFromBeam(alert, given = '') {
  try {
    const title = given || ALERT_TITLES[alert.kind] || 'Beam';
    addInboxAlert(BEAM_SENDER, { title, text: inboxLib.multiline(alert.text), priority: alert.level === 'warn' ? 4 : 3, ...(alert.level === 'warn' && { emojis: '⚠️' }) });
  } catch (err) { log.warn(`The inbox didn't take Beam's alert: ${err.message}`); }
}

// The key: the topic, else Authorization (Bearer <key>, or Basic with the key as the password) or ?auth= (base64 of
// such a header), as ntfy takes an access token.
function inboxKeyOf(topic, req, url) {
  if (INBOX_KEY.test(topic || '')) return topic;
  let auth = String(req.headers.authorization || '');
  const q = url.searchParams.get('auth');
  if (!auth && q) { try { auth = Buffer.from(q, 'base64').toString('utf8'); } catch {} }
  const bearer = /^Bearer\s+(\S+)$/i.exec(auth);
  if (bearer && INBOX_KEY.test(bearer[1])) return bearer[1];
  const basic = /^Basic\s+(\S+)$/i.exec(auth);
  if (basic) {
    const pass = Buffer.from(basic[1], 'base64').toString('utf8').split(':').slice(1).join(':');
    if (INBOX_KEY.test(pass)) return pass;
  }
  return null;
}

// Where a post came from, for the list: this PC, or the Tailscale machine's name.
function inboxFrom(req) {
  if (machineOf(req) === 'host') return os.hostname().slice(0, 60) || null;
  return tsIndex.get(clientIp(req))?.name || null;
}

// /notify[/<topic>[/publish|send|trigger]]: an app posting an alert, the ntfy way (or a webhook's JSON). No Beam sign-in:
// the key is the topic (or ntfy's access token). Answers as ntfy does.
async function handleNotify(req, res, url) {
  req.routeName = 'notify';
  const reply = (status, body, headers = {}) => send(res, status, body, { 'Cache-Control': 'no-store', ...headers });
  const fail = (status, code, error, headers) => reply(status, inboxLib.ntfyError(status, code, error), headers);
  const parts = url.pathname.split('/').filter(Boolean);
  const topic = parts[1] || '';
  let verb = parts[2] || '';
  // (1.48) /<topic>/<seq>: a publish with that sequence id (POST, PUT) or its delete (DELETE); /<topic>/<seq>/clear|read:
  // its clear (PUT, POST; GET too, as ntfy's own links).
  let seqPath = null;
  let clearing = false;
  if (verb && !['publish', 'send', 'trigger', 'json', 'sse', 'raw', 'ws', 'auth'].includes(verb) && inboxLib.SEQ.test(verb)) {
    seqPath = verb;
    verb = '';
    if (parts.length === 4 && (parts[3] === 'clear' || parts[3] === 'read')) clearing = true;
    else if (parts.length > 3 || req.method === 'GET' || req.method === 'HEAD') return fail(404, 40401, 'page not found');
  }
  if ((!seqPath && parts.length > 3) || (verb && !['publish', 'send', 'trigger'].includes(verb)) || (topic && !/^[-_A-Za-z0-9]{1,64}$/.test(topic))) return fail(404, 40401, 'page not found');
  const ip = clientIp(req);
  if (inboxBadKeys.blocked(ip)) return fail(429, 42901, 'too many requests from this address', { 'Retry-After': String(inboxBadKeys.retryAfter(ip)) });
  const isGet = req.method === 'GET' || req.method === 'HEAD';
  if (seqPath && (clearing || req.method === 'DELETE')) {
    if (!clearing && parts.length !== 3) return fail(404, 40401, 'page not found');
    if (clearing && !['PUT', 'POST', 'GET'].includes(req.method)) return fail(405, 40501, 'method not allowed');
    if (!isGet) { try { await readBody(req, INBOX_BODY_MAX); } catch { return fail(413, 41301, 'message too large'); } }
    const key = inboxKeyOf(topic, req, url);
    const sender = key ? inboxKeys.get(sha256hex(key)) : null;
    if (!sender) {
      inboxBadKeys.hit(ip);
      return fail(403, 40301, 'forbidden: not the key of one of this Beam\'s apps (Beam: Settings → Alerts)');
    }
    if (inboxPosts.blocked(sender.id)) return fail(429, 42908, `too many alerts from ${sender.name} (60 a minute)`, { 'Retry-After': String(inboxPosts.retryAfter(sender.id)) });
    inboxPosts.hit(sender.id);
    const n = clearInboxSeq(sender.id, seqPath, !clearing);
    if (n) logOnce(`inbox-clear ${sender.id}`, `${sender.name} ${clearing ? 'cleared' : 'deleted'} an alert`, k => `${sender.name} cleared or deleted ${k} more alerts`);
    return reply(200, { id: crypto.randomBytes(6).toString('hex'), time: Math.floor(now() / 1000), event: clearing ? 'message_clear' : 'message_delete', topic, sequence_id: seqPath });
  }
  if (isGet && !(verb && topic)) return fail(405, 40501, 'this Beam takes alerts only (they show in Beam: nothing to subscribe to here)');
  if (!isGet && req.method !== 'POST' && req.method !== 'PUT') return fail(405, 40501, 'method not allowed');
  let body;
  try { body = isGet ? Buffer.alloc(0) : await readBody(req, INBOX_BODY_MAX); } catch { return fail(413, 41301, 'message too large'); }
  // What it is: ntfy's JSON at the root (the topic in it), a webhook's JSON, or ntfy's text and headers.
  let given = topic;
  let read;
  const text = body.toString('utf8');
  const asJson = () => { try { return JSON.parse(text); } catch { return undefined; } };
  if (!topic) {
    const o = asJson();
    if (!isPlainObject(o)) return fail(400, 40024, 'invalid JSON (publishing as JSON goes to the root, with its topic in it)');
    given = typeof o.topic === 'string' ? o.topic : '';
    read = () => inboxLib.fromNtfyJson(o);
  } else if (!isGet && (isJsonType(req) || /^\s*[{[]/.test(text.slice(0, 64)))) {
    const o = asJson();
    read = o !== undefined && typeof o === 'object' && o !== null ? () => inboxLib.fromWebhook(o) : () => inboxLib.fromNtfy({ headers: req.headers, query: url.searchParams, body });
  } else {
    read = () => inboxLib.fromNtfy({ headers: req.headers, query: url.searchParams, body });
  }
  const key = inboxKeyOf(given, req, url);
  const sender = key ? inboxKeys.get(sha256hex(key)) : null;
  if (!sender) {
    inboxBadKeys.hit(ip);
    logOnce(`inbox-key ${ip}`, `Refused an alert from ${describeWhereSync(req)}: not the key of one of this Beam's apps (Settings → Alerts)`,
      n => `Refused ${n} more alerts from ${describeWhereSync(req)} without one of this Beam's keys`);
    return fail(403, 40301, 'forbidden: not the key of one of this Beam\'s apps (Beam: Settings → Alerts)');
  }
  if (inboxPosts.blocked(sender.id)) return fail(429, 42908, `too many alerts from ${sender.name} (60 a minute)`, { 'Retry-After': String(inboxPosts.retryAfter(sender.id)) });
  inboxPosts.hit(sender.id);
  let parsed;
  try { parsed = read(); } catch (err) {
    if (err instanceof inboxLib.InboxError) return fail(err.status, err.code, err.message);
    throw err;
  }
  if (seqPath) parsed.seq = seqPath;
  const from = inboxFrom(req);
  const alert = addInboxAlert(sender.id, parsed, from);
  logOnce(`inbox-post ${sender.id}`, `${sender.name} posted an alert${from ? ` (from ${from})` : ''}`, n => `${sender.name} posted ${n} more alert${n === 1 ? '' : 's'}`);
  reply(200, inboxLib.ntfyAnswer(alert, given || topic));
}

function inboxCaller(req, url, what, { change = false } = {}) {
  if (!isTrusted(authOf(req))) throw notTrusted(what);
  if (change) requireLasting(req, url, what);
  const me = resolveAlias(deviceIdOf(req, url) || '');
  return me && devices[me] ? me : null;
}

// GET /api/inbox → { senders (Beam first), alerts (newest first), read (when this device last looked) }.
function getInbox(req, res, _m, url) {
  const me = inboxCaller(req, url, 'see the alerts');
  send(res, 200, {
    senders: [BEAM_SENDER_PUBLIC(), ...inbox.senders.map(senderPublic)],
    alerts: inbox.alerts.slice(0, INBOX_LIST).map(publicAlert),
    read: (me && inbox.read[me]) || 0,
  }, { 'Cache-Control': 'no-store' });
}

// PUT /api/inbox/read { at }: this device has looked at the alerts up to `at` (its other windows hear it).
async function putInboxRead(req, res, _m, url) {
  const me = inboxCaller(req, url, 'see the alerts');
  const body = await readJson(req);
  if (!Number.isFinite(body.at) || body.at < 0) throw httpError(400, 'Expected {"at": <time in ms>}');
  if (!me) throw httpError(400, 'X-Beam-Device-Id is required');
  const at = Math.min(body.at, now());
  if (at > (inbox.read[me] || 0)) {
    inbox.read[me] = at;
    persistInbox();
    sendTo(new Set([me]), 'inbox-read', { at }, { trustedOnly: true });
  }
  send(res, 200, { read: inbox.read[me] || 0 });
}

// The addresses an app posts to: Beam's tailnet address (https: SHOPTrend takes no other), and this PC's own.
async function inboxAddresses(key) {
  const base = (await publicBase()) || lanBase();
  const local = `http://127.0.0.1:${PORT}`;
  return { server: base ? `${base}/notify` : null, url: base ? `${base}/notify/${key}` : null, localServer: `${local}/notify`, localUrl: `${local}/notify/${key}`, topic: key };
}

const newInboxKey = () => `bn_${crypto.randomBytes(24).toString('base64url')}`;
const inboxName = v => inboxLib.oneLine(v, 60);

// POST /api/inbox/senders { name } → 201 { sender, key, server, url, localServer, localUrl, topic } (the key only now).
async function addInboxSender(req, res, _m, url) {
  const me = inboxCaller(req, url, 'add an app that sends alerts', { change: true });
  const body = await readJson(req);
  const name = inboxName(body.name);
  if (!name) throw httpError(400, 'Expected {"name": "<the app\'s name>"}');
  if (inbox.senders.length >= INBOX_SENDERS_MAX) throw httpError(409, `This Beam has ${INBOX_SENDERS_MAX} apps that send alerts: remove one first`);
  if (inbox.senders.some(s => s.name.toLowerCase() === name.toLowerCase())) throw httpError(409, `There's an app called ${name} already`, { reason: 'exists' });
  const key = newInboxKey();
  let id;
  do id = crypto.randomBytes(4).toString('hex'); while (inbox.senders.some(s => s.id === id));
  const sender = { id, name, keyHash: sha256hex(key), at: now(), by: me, muted: false, snoozeUntil: 0, lastAt: 0, count: 0 };
  inbox.senders.push(sender);
  indexInbox();
  persistInbox();
  inboxChanged();
  log.info(`${whoName(me, 'A browser')} added ${name} to the apps that send alerts`);
  record('access', 'alert-key', { req, url, by: me, what: `added ${name} to the apps that send alerts (a new key)`, d: { app: name } }); // (1.59)
  send(res, 201, { sender: senderPublic(sender), key, ...(await inboxAddresses(key)) }, { 'Cache-Control': 'no-store' });
}

function inboxSenderOf(id) {
  const s = inbox.senders.find(x => x.id === id);
  if (!s) throw httpError(404, 'No such app');
  return s;
}

// PATCH /api/inbox/senders/{id} { name?, muted?, snoozeUntil? (0: not snoozed) }
async function patchInboxSender(req, res, [id], url) {
  const me = inboxCaller(req, url, 'change the apps that send alerts', { change: true });
  const s = inboxSenderOf(id);
  const body = await readJson(req);
  const unknown = Object.keys(body).filter(k => !['name', 'muted', 'snoozeUntil'].includes(k));
  if (unknown.length) throw httpError(400, `Can't change ${unknown.join(', ')}`);
  if (body.name !== undefined) {
    const name = inboxName(body.name);
    if (!name) throw httpError(400, 'name must be 1 to 60 characters');
    if (inbox.senders.some(x => x !== s && x.name.toLowerCase() === name.toLowerCase())) throw httpError(409, `There's an app called ${name} already`, { reason: 'exists' });
    s.name = name;
  }
  if (body.muted !== undefined) {
    if (typeof body.muted !== 'boolean') throw httpError(400, 'muted must be true or false');
    s.muted = body.muted;
  }
  if (body.snoozeUntil !== undefined) {
    const until = body.snoozeUntil === null ? 0 : body.snoozeUntil;
    if (!Number.isFinite(until) || until < 0 || until > now() + INBOX_SNOOZE_MAX) throw httpError(400, 'snoozeUntil must be a time within 7 days (0: not snoozed)');
    s.snoozeUntil = until > now() ? Math.round(until) : 0;
  }
  persistInbox();
  inboxChanged();
  log.info(`${whoName(me, 'A browser')} changed ${s.name} (alerts${s.muted ? ', muted' : ''}${s.snoozeUntil ? ', snoozed' : ''})`);
  send(res, 200, { sender: senderPublic(s) });
}

// POST /api/inbox/senders/{id}/key: a new key for it (the old one stops working at once).
async function newInboxSenderKey(req, res, [id], url) {
  const me = inboxCaller(req, url, 'change the apps that send alerts', { change: true });
  const s = inboxSenderOf(id);
  await readJson(req, { optional: true });
  const key = newInboxKey();
  s.keyHash = sha256hex(key);
  indexInbox();
  persistInbox();
  log.info(`${whoName(me, 'A browser')} made a new key for ${s.name} (the old one stops working)`);
  record('access', 'alert-key', { req, url, by: me, what: `made a new alerts key for ${s.name}`, d: { app: s.name } }); // (1.59)
  send(res, 200, { sender: senderPublic(s), key, ...(await inboxAddresses(key)) }, { 'Cache-Control': 'no-store' });
}

// DELETE /api/inbox/senders/{id}: the app and its alerts go.
function deleteInboxSender(req, res, [id], url) {
  const me = inboxCaller(req, url, 'change the apps that send alerts', { change: true });
  const s = inboxSenderOf(id);
  inbox.senders = inbox.senders.filter(x => x !== s);
  inbox.alerts = inbox.alerts.filter(a => a.sender !== s.id);
  indexInbox();
  persistInbox();
  inboxChanged();
  log.info(`${whoName(me, 'A browser')} removed ${s.name} from the apps that send alerts`);
  record('access', 'alert-key-off', { req, url, by: me, what: `removed ${s.name} from the apps that send alerts`, d: { app: s.name } }); // (1.59)
  send(res, 204);
}

// DELETE /api/inbox/alerts/{id}: one alert. DELETE /api/inbox/alerts?sender=<id>: all of an app's ("beam": Beam's own).
function deleteInboxAlerts(req, res, m, url) {
  inboxCaller(req, url, 'delete alerts', { change: true });
  const id = m?.[0];
  const sender = url.searchParams.get('sender');
  if (!id && !sender) throw httpError(400, 'Name the alert, or ?sender=<the app>');
  const before = inbox.alerts.length;
  inbox.alerts = inbox.alerts.filter(a => (id ? a.id !== id : a.sender !== sender));
  const gone = before - inbox.alerts.length;
  if (id && !gone) throw httpError(404, 'No such alert');
  if (gone) { persistInbox(); inboxChanged(); }
  send(res, 200, { deleted: gone });
}

// POST /api/inbox/alerts/{id}/actions/{n} (a trusted, lasting sign-in): one of an alert's http actions, made by Beam's
// server, only to the machine the app posted the alert from (its Tailscale name, MagicDNS name or address; this PC's
// own for an app here): an app's buttons reach nowhere else. No redirects followed; the answer's body isn't kept.
// `clear`: the alert is cleared once it's answered 2xx. Never in the log: the action's address, headers or body.
// { ok, status, cleared }.
const inboxPresses = new Limiter(30, 60_000); // per device
function inboxActionHostOk(alert, u) {
  const from = String(alert.from || '').toLowerCase();
  if (!from) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (from === os.hostname().slice(0, 60).toLowerCase() && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) return true;
  if (host === from || (host.endsWith('.ts.net') && host.split('.')[0] === from)) return true;
  const entry = tsIndex.get(host) || [...tsIndex.values()].find(e => e.dns && e.dns.toLowerCase() === host);
  return Boolean(entry && !entry.self && String(entry.name || '').toLowerCase() === from);
}

async function pressInboxAction(req, res, [id, n], url) {
  const me = inboxCaller(req, url, 'press an alert’s buttons', { change: true });
  await readJson(req, { optional: true });
  const alert = inbox.alerts.find(a => a.id === id);
  if (!alert) throw httpError(404, 'No such alert');
  const action = alert.actions?.[Number(n)];
  if (!action?.http) throw httpError(404, 'That alert has no such button');
  const sender = inbox.senders.find(s => s.id === alert.sender);
  const app = sender?.name || 'the app';
  let u;
  try { u = new URL(action.url); } catch { throw httpError(409, 'That button’s address isn’t one'); }
  if (!inboxActionHostOk(alert, u)) throw httpError(409, `That button would reach another machine than the one ${app} posts from: Beam doesn’t send it`, { reason: 'host' });
  const key = me || clientIp(req);
  if (inboxPresses.blocked(key)) throw httpError(429, 'Too many; try again in a minute');
  inboxPresses.hit(key);
  let status = 0;
  try {
    const headers = { 'User-Agent': `Beam/${VERSION}`, ...(action.http.headers || {}) };
    if (action.http.body && !Object.keys(headers).some(h => h.toLowerCase() === 'content-type')) headers['Content-Type'] = 'text/plain; charset=utf-8';
    const r = await outbound.request(u.href, { method: action.http.method, headers, body: action.http.body || undefined, timeout: FAST_TIMEOUTS ? 4000 : 15_000 });
    status = r.status;
    r.stream.resume();
  } catch (err) {
    log.info(`${whoName(me, 'A device')} pressed a button on an alert from ${app}: no answer (${err.code || 'failed'})`);
    throw httpError(502, `${app} didn’t answer (${err.code === 'ECONNREFUSED' ? 'nothing listening there' : err.message === 'timed out' ? 'timed out' : 'couldn’t connect'})`, { reason: 'unreachable' });
  }
  const ok = status >= 200 && status < 300;
  alert.pressed = { n: Number(n), at: now(), by: nameOf(me) || null, ok, status };
  if (ok && action.clear) alert.cleared ||= now();
  persistInbox();
  inboxChanged();
  log.info(`${whoName(me, 'A device')} pressed a button on an alert from ${app} (answered ${status})`);
  send(res, ok ? 200 : 502, { ok, status, cleared: Boolean(alert.cleared), ...(!ok && { error: `${app} answered ${status}` }) });
}

// ---------------------------------------------------------------- shared folders (1.26)
// A PC's folders, shared with some of the user's devices (the user: "being able to browser folders on other devices, like
// from my laptop, look at my desktops downloads folder and then copy from that to my laptop", and "maybe being able to
// choose which folders to share with what devices"). Chosen only at the PC (its Beam app, Windows 1.18: the folders, and
// for each the devices that may see it), read-only. The server only relays, for a trusted sign-in made to last, and says
// who asks (`by`, the device as this server resolved it): the PC checks that against the folder's devices and answers.
// A copy is an ordinary send from the PC to the device that asked. Nothing is kept here. (Beam-dev\plan\shared-folders.md)
// (1.28, the user: "we should add like windows type things to it like preview and sort and everything") Also the PC's
// icon for each file type, thumbnails, one file's preview, a search in a folder and its subfolders, and whole folders in
// a copy (Beam for Windows 1.20). What's asked and answered is checked in lib/shares.js.
const FILES_ANSWER_MS = FAST_TIMEOUTS ? 4000 : 15_000;
const FILES_PREVIEW_MS = FAST_TIMEOUTS ? 6000 : 45_000; // (a preview's bytes come over the PC's own connection)
const FILES_MAX_BYTES = 1024 * 1024;
const FILES_PREVIEW_BYTES = 16 * 1024 * 1024; // (an answer from a PC while a preview is waited for)
const FILES_PENDING_MAX = 4; // (each asking device's requests to one PC still waiting)
const filesAsks = new Map(); // request id -> { target, by, event, done(answer) }

// (1.47) A work PC's agent answers them too, with its drives as the roots (and writes: canWriteFiles).
const canShareFiles = d => (d?.platform === 'work' && Boolean(d.rcMachine)) || (d?.platform === 'windows' && versionAtLeast(d.appVersion, sharesLib.APP_MIN));
const canShareMore = d => d?.platform === 'work' ? canShareFiles(d) : canShareFiles(d) && versionAtLeast(d.appVersion, sharesLib.APP_MORE);

// (1.52) Files on every PC: a Windows PC (Beam for Windows 1.40) gives the devices that may control it its drives and
// lets them change files there (the user, 2026-12-04: "I should be able to do that feature to all my computers, not just
// work ones too"; who: remote control's devices). The PC decides: a request to it carries the asker's Tailscale facts
// (`viewer`, as a command's), checked there as a remote control request is (RemoteControl.Vouch). None (an asker that
// couldn't control it anyway): the folders chosen there only, read only, as before.
const canWriteFiles = d => (d?.platform === 'work' && canShareFiles(d)) || (d?.platform === 'windows' && versionAtLeast(d.appVersion, sharesLib.APP_WRITE) && rcAllowed(d));
const canStream = d => (d?.platform === 'windows' && versionAtLeast(d.appVersion, sharesLib.APP_WRITE)) || (d?.platform === 'work' && canShareFiles(d) && versionAtLeast(d.appVersion, sharesLib.AGENT_STREAM));
async function filesViewer(req, url, me, target) {
  if (target.platform !== 'windows' || !versionAtLeast(target.appVersion, sharesLib.APP_WRITE) || !rcAllowed(target)) return null;
  if (rcViewerIneligible(req, url, me)) return null;
  const you = await tailnetIdentity(machineOf(req));
  if (!you || !rcOwnerOk(you.user)) return null;
  const ip = clientIp(req);
  return { ip: tailscale.isTailscaleIp(ip) ? ip : you.ip4 || you.ip6, ip4: you.ip4, ip6: you.ip6, node: you.node, user: you.user, platform: devices[me]?.platform || null };
}

// The checks before a request to the PC: { target, by, viewer }. `pending`: how many may wait at once (a video asks for
// several ranges together).
async function filesAskSetup(req, url, id, { more = false, pending = FILES_PENDING_MAX, event = null } = {}) {
  requireLasting(req, url, 'browse another device’s shared folders');
  if (!isTrusted(authOf(req))) throw notTrusted('browse another device’s shared folders');
  const target = targetDevice(id);
  const by = resolveAlias(deviceIdOf(req, url) || '');
  if (!devices[by]) throw httpError(400, 'X-Beam-Device-Id is required');
  if (by === target.id) throw httpError(409, 'These are this device’s own folders');
  if (!canShareFiles(target)) throw httpError(409, `${target.name} can’t share folders (that needs Beam for Windows ${sharesLib.APP_MIN} or later)`);
  if (more && !canShareMore(target)) throw httpError(409, `${target.name} needs Beam for Windows ${sharesLib.APP_MORE} or later for that`, { reason: 'old-app' });
  if (!isOnline(target.id)) throw httpError(409, `${target.name} is offline`);
  if ([...filesAsks.values()].filter(a => a.target === target.id && a.by === by && (event === 'files-range') === (a.event === 'files-range')).length >= pending) {
    throw httpError(429, `${target.name} is still answering this device`);
  }
  return { target, by, viewer: await filesViewer(req, url, by, target) };
}

// One request to the PC and its answer (or the error it gave, thrown).
async function askPc(target, by, event, fields, wait) {
  const askId = crypto.randomBytes(8).toString('hex');
  const got = await new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), wait);
    filesAsks.set(askId, { target: target.id, by, event, done: a => { clearTimeout(timer); resolve(a); } });
    sendTo(new Set([target.id]), event, { id: askId, by, byName: nameOf(by), ...fields });
  });
  filesAsks.delete(askId);
  if (!got) throw httpError(409, `${target.name} didn’t answer in time`);
  if (!got.ok) {
    const status = got.reason === 'not-found' ? 404 : got.reason === 'no-preview' ? 415 : got.reason === 'busy' || got.reason === 'error' ? 409 : 403;
    throw httpError(status, got.error || `${target.name} said no`, { reason: got.reason });
  }
  return got;
}

// One request to the PC (`files-request`, `files-copy`, …) and its answer, or the error it gave. `more`: one of 1.28's.
async function askFiles(req, url, id, event, fields, { more = false, wait = FILES_ANSWER_MS } = {}) {
  const { target, by, viewer } = await filesAskSetup(req, url, id, { more, event });
  const got = await askPc(target, by, event, { ...fields, ...(viewer && { viewer }) }, wait);
  return { target, by, got };
}

// A request's JSON with these fields only.
async function filesBody(req, fields, optional = false) {
  const body = await readJson(req, { optional });
  const unknown = Object.keys(body).filter(k => !fields.includes(k));
  if (unknown.length) throw httpError(400, `Can't use ${unknown.join(', ')} here`);
  return body;
}

// POST /api/devices/{id}/files { share?, path? }: the folders the PC shares with this device ({ shares }), or what's in
// one of them ({ share, name, path, entries: [{ n, dir?, s, m, c? }], more? }: folders first, 2000 at most).
async function askDeviceFiles(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path'], true);
  const share = sharesLib.shareOf(body.share, false), path = sharesLib.pathOf(body.path);
  const { got } = await askFiles(req, url, id, 'files-request', { share, path });
  const answer = share ? { share: got.share || share, name: got.name || '', path: got.path ?? path, entries: got.entries || [], ...(got.more && { more: true }), ...(got.write && { write: true }) } : { shares: got.shares || [] };
  send(res, 200, answer, { 'Cache-Control': 'no-store' });
}

// POST /api/devices/{id}/files/copy { share, path, names }: the PC sends those files to this device, the way it sends
// anything (they arrive as items from it). (1.28) A name may be inside a folder ("2026/a.jpg", from a search) or a folder
// (sent as a .zip of what's shown in it). → { sending, skipped: [{ n, why }] }.
async function askDeviceFilesCopy(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'names']);
  grantWork(targetDevice(id).id, resolveAlias(deviceIdOf(req, url) || '')); // (1.46) a work PC may send these back
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path);
  const names = sharesLib.namesOf(body.names);
  const { target, by, got } = await askFiles(req, url, id, 'files-copy', { share, path, names });
  const sending = got.sending || 0;
  log.info(`${nameOf(by)} asked ${target.name} for ${sending} file${sending === 1 ? '' : 's'} from a shared folder`);
  record('files', 'copy', { req, url, by, pc: target.id, what: `copied ${sending} file${sending === 1 ? '' : 's'} from it to the device that asked`, d: { share, path, names, sending } }); // (1.59)
  send(res, 200, { sending, skipped: got.skipped || [] });
}

// (1.28) POST /api/devices/{id}/files/icons { exts: [".pdf", "/"…] }: the PC's own icon for each file type ("/": a
// folder), as PNGs in base64, and its name there. → { icons: { ".pdf": "…" }, types: { ".pdf": "PDF Document" } } (a type
// without one is left out).
async function askDeviceFileIcons(req, res, [id], url) {
  const body = await filesBody(req, ['exts']);
  const exts = sharesLib.extsOf(body.exts);
  const { got } = await askFiles(req, url, id, 'files-icons', { exts }, { more: true });
  send(res, 200, { icons: got.icons || {}, types: got.types || {} });
}

// (1.28) POST /api/devices/{id}/files/thumbs { share, path, names, px? }: the PC's thumbnails of those files (pictures,
// videos, PDFs: what Windows makes them for), JPEGs in base64, the longer side at most px (160; 32 to 256).
// → { thumbs: { name: "…" }, none: [names without one] } (a name in neither: not reached in time, ask again).
async function askDeviceFileThumbs(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'names', 'px']);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path);
  const names = sharesLib.namesOf(body.names, sharesLib.MAX_THUMBS), px = sharesLib.pxOf(body.px);
  const { got } = await askFiles(req, url, id, 'files-thumbs', { share, path, names, px }, { more: true });
  send(res, 200, { thumbs: got.thumbs || {}, none: got.none || [] });
}

// (1.28) POST /api/devices/{id}/files/preview { share, path, name }: one file to look at before copying it, through the
// PC: a picture (as it is, or a 2048 px JPEG), the start of a text file (256 KB), a PDF (10 MB at most) or a video's
// frame. → its bytes (Content-Type one of a few: never html or svg), X-Beam-Preview: picture|text|pdf|video,
// X-Beam-Size: the file's size, X-Beam-Truncated: 1 for part of a text. 415 (no-preview) for any other kind of file.
async function askDeviceFilePreview(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'name']);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path);
  const [name] = sharesLib.namesOf(typeof body.name === 'string' ? [body.name] : null, 1);
  const { target, by, got } = await askFiles(req, url, id, 'files-preview', { share, path, name }, { more: true, wait: FILES_PREVIEW_MS });
  if (!got.data) throw httpError(409, 'The PC sent no preview');
  auditOpened(req, url, by, target, share, path, name, 'a preview'); // (1.59)
  send(res, 200, Buffer.from(got.data, 'base64'), {
    'Content-Type': got.type, 'X-Beam-Preview': got.kind, 'X-Beam-Size': String(got.size || 0), ...(got.truncated && { 'X-Beam-Truncated': '1' }),
  });
}

// (1.28) POST /api/devices/{id}/files/search { share, path, q }: names with q in them (case not counting) in that folder
// and its subfolders. → { results: [{ p (the folder inside path), n, dir?, s, m }], more? } (300 at most).
async function askDeviceFileSearch(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'q']);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path), q = sharesLib.searchOf(body.q);
  const { got } = await askFiles(req, url, id, 'files-search', { share, path, q }, { more: true });
  send(res, 200, { results: got.results || [], ...(got.more && { more: true }) });
}

// POST /api/devices/me/files { id, ok, … }: a PC's answer to one of those (only the PC asked; 1 MB at most, 16 MB while
// it has a preview to send).
// ---- (1.47) writing to a work PC's files (its agent, as SYSTEM): only there, from a trusted, lasting sign-in (askFiles)

function workWriteTarget(id) {
  const target = targetDevice(id);
  if (!canWriteFiles(target)) throw httpError(409, target.platform === 'windows' ? `Beam can’t change files on ${target.name}: that needs Beam for Windows ${sharesLib.APP_WRITE} or later, with remote control on` : `${target.name} isn’t a PC whose files Beam can change`, { reason: 'not-work' });
  return target;
}

// POST /api/devices/{id}/files/put { share, path, items }: files this device sent to the work PC alone (uploaded as items
// first), saved into that folder (never over a file: "name (2).ext"). → { saved, skipped: [{ n, why }] }.
async function askDeviceFilesPut(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'items']);
  const target = workWriteTarget(id);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path);
  const me = resolveAlias(deviceIdOf(req, url) || '');
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > sharesLib.MAX_NAMES || !body.items.every(i => typeof i === 'string' && /^[a-f0-9]{16}$/.test(i))) {
    throw httpError(400, `items must be 1 to ${sharesLib.MAX_NAMES} items sent to the PC`);
  }
  for (const i of body.items) {
    const item = findItem(i);
    if (!item || item.kind !== 'file' || item.from !== me || item.to?.length !== 1 || item.to[0] !== target.id) throw httpError(400, 'Each item must be a file this device sent to that PC alone', { reason: 'item' });
    if (target.platform === 'windows' && !item.put) throw httpError(400, 'Each item must be sent with put=1 (a Windows PC saves the others to its Downloads)', { reason: 'item' });
  }
  const { got } = await askFiles(req, url, id, 'files-put', { share, path, items: body.items }, { wait: 10 * 60e3 });
  log.info(`${whoName(me)} put ${got.saved || 0} file${got.saved === 1 ? '' : 's'} on ${target.name}`);
  record('files', 'put', { req, url, by: me, pc: target.id, what: `put ${got.saved || 0} file${got.saved === 1 ? '' : 's'} on it`, d: { share, path, names: body.items.map(i => findItem(i)?.name || i), saved: got.saved || 0, skipped: (got.skipped || []).length } }); // (1.59)
  send(res, 200, { saved: got.saved || 0, skipped: got.skipped || [] });
}

// POST /api/devices/{id}/files/mkdir|new { share, path, name }: a new folder, or a new empty file, in that folder.
async function askDeviceFilesMake(req, res, [id, what], url) {
  const body = await filesBody(req, ['share', 'path', 'name']);
  const target = workWriteTarget(id);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path), name = sharesLib.newNameOf(body.name);
  await askFiles(req, url, id, what === 'mkdir' ? 'files-mkdir' : 'files-new', { share, path, name });
  log.info(`${whoName(resolveAlias(deviceIdOf(req, url) || ''))} made a new ${what === 'mkdir' ? 'folder' : 'file'} on ${target.name}`);
  record('files', what === 'mkdir' ? 'mkdir' : 'new', { req, url, pc: target.id, what: `made a new ${what === 'mkdir' ? 'folder' : 'file'} on it`, d: { share, path, name } }); // (1.59)
  send(res, 200, { name });
}

// POST /api/devices/{id}/files/rename { share, path, name, to }
async function askDeviceFilesRename(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'name', 'to']);
  const target = workWriteTarget(id);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path);
  const [name] = sharesLib.namesOf([body.name], 1);
  const to = sharesLib.newNameOf(body.to);
  await askFiles(req, url, id, 'files-rename', { share, path, name, to });
  log.info(`${whoName(resolveAlias(deviceIdOf(req, url) || ''))} renamed a file on ${target.name}`);
  record('files', 'rename', { req, url, pc: target.id, what: 'renamed a file or folder on it', d: { share, path, name, to } }); // (1.59)
  send(res, 200, { name: to });
}

// POST /api/devices/{id}/files/delete { share, path, names }: to that PC's Recycle Bin. → { saved: how many, skipped }.
async function askDeviceFilesDelete(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'names']);
  const target = workWriteTarget(id);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path), names = sharesLib.namesOf(body.names);
  const { got } = await askFiles(req, url, id, 'files-delete', { share, path, names }, { wait: 60e3 });
  log.info(`${whoName(resolveAlias(deviceIdOf(req, url) || ''))} put ${got.saved || 0} item${got.saved === 1 ? '' : 's'} of ${target.name} in its Recycle Bin`);
  record('files', 'delete', { req, url, pc: target.id, what: `put ${got.saved || 0} item${got.saved === 1 ? '' : 's'} in its Recycle Bin`, d: { share, path, names, deleted: got.saved || 0, skipped: (got.skipped || []).length } }); // (1.59)
  send(res, 200, { deleted: got.saved || 0, skipped: got.skipped || [] });
}

// ---- (1.52) a PC's file read in pieces (Range): a video or music played with seeking, a picture as it is, a whole text
// or PDF. GET /api/devices/{id}/files/stream?share&path&name: with Range, one piece (2 MB at most: 206); without, the
// whole file piece by piece (200). Each piece is a `files-range` { share, path, name, start, length } to the PC, which
// POSTs its bytes to /api/devices/me/files/range?id=<ask> (X-Beam-Size: the file's size). The type comes from the name
// (never html or svg: those as text; anything not in the list is a download), nosniff, sandboxed. A page's own request
// only (Sec-Fetch-Site same-origin for a cookie's). The log counts, never a name.
const FILES_RANGE_CHUNK = 2 * MB;
const FILES_RANGE_MAX = 4 * MB;
const FILES_RANGE_PENDING = 8;
const STREAM_TYPES = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/mp4', webm: 'video/webm', mkv: 'video/webm', ogv: 'video/ogg',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', weba: 'audio/webm',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon',
  pdf: 'application/pdf',
};
const STREAM_TEXT = new Set(['txt', 'log', 'csv', 'tsv', 'ini', 'cfg', 'conf', 'json', 'xml', 'md', 'ps1', 'psm1', 'bat', 'cmd', 'reg', 'yml', 'yaml', 'sql',
  'js', 'mjs', 'cjs', 'ts', 'py', 'cs', 'java', 'c', 'h', 'cpp', 'go', 'rs', 'rb', 'php', 'sh', 'html', 'htm', 'css', 'svg', 'toml', 'properties', 'env', 'srt', 'vtt', 'nfo', 'url']);
function streamTypeOf(name) {
  const ext = (/\.([a-z0-9]{1,10})$/i.exec(name)?.[1] || '').toLowerCase();
  return STREAM_TYPES[ext] || (STREAM_TEXT.has(ext) ? 'text/plain' : null);
}
const STREAM_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox";

async function streamDeviceFile(req, res, [id], url) {
  const auth = authOf(req);
  const site = req.headers['sec-fetch-site'];
  if (auth.source === 'cookie' && site && site !== 'same-origin') throw httpError(403, 'Only Beam’s own pages may open a PC’s files', { reason: 'csrf' });
  const share = sharesLib.shareOf(url.searchParams.get('share'), true), path = sharesLib.pathOf(url.searchParams.get('path') || '');
  const [name] = sharesLib.namesOf([url.searchParams.get('name') || ''], 1);
  const target = targetDevice(id);
  if (!canStream(target)) throw httpError(409, `${target.name} needs a newer Beam app to open its files here`, { reason: 'old-app' });
  const { by, viewer } = await filesAskSetup(req, url, id, { more: true, pending: FILES_RANGE_PENDING, event: 'files-range' });
  const ask = (start, length) => askPc(target, by, 'files-range', { share, path, name, start, length, ...(viewer && { viewer }) }, FILES_PREVIEW_MS);
  const type = streamTypeOf(name.split('/').pop());
  const base = name.split('/').pop();
  const headers = {
    'Content-Type': type || 'application/octet-stream', 'Content-Disposition': contentDisposition(type ? 'inline' : 'attachment', base),
    'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes',
    ...(type !== 'application/pdf' && { 'Content-Security-Policy': STREAM_CSP }), // (Chrome shows no sandboxed PDF)
  };
  logOnce(`stream ${by} ${target.id}`, `${nameOf(by)} opened a file on ${target.name} (a preview, a video or music)`, n => `${nameOf(by)} read ${n} more pieces of files on ${target.name}`);
  auditOpened(req, url, by, target, share, path, name, 'opened'); // (1.59)
  const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || '').trim());
  if (m) {
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : null;
    if (!Number.isSafeInteger(start) || (end !== null && (!Number.isSafeInteger(end) || end < start))) return send(res, 416, '', { 'Content-Range': 'bytes */*' });
    const got = await ask(start, Math.min(FILES_RANGE_CHUNK, end === null ? FILES_RANGE_CHUNK : end - start + 1));
    if (start >= got.size && got.size > 0) return send(res, 416, '', { 'Content-Range': `bytes */${got.size}` });
    const data = got.data || Buffer.alloc(0);
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${start + Math.max(0, data.length - 1)}/${got.size}`, 'Content-Length': data.length });
    return res.end(data);
  }
  // The whole file, piece after piece (a page that left the request is a stop)
  let got = await ask(0, FILES_RANGE_CHUNK);
  const size = got.size;
  res.writeHead(200, { ...headers, 'Content-Length': size });
  let at = 0;
  for (;;) {
    const data = got.data || Buffer.alloc(0);
    if (data.length && !res.write(data)) await new Promise(r => res.once('drain', r));
    at += data.length;
    if (at >= size || !data.length || res.destroyed) break;
    try { got = await ask(at, FILES_RANGE_CHUNK); } catch { res.destroy(); return; }
  }
  res.end();
}

// (1.59) A file looked at or opened on a PC, in the audit record once per device, file and 10 minutes (a video asks for
// many pieces, a picture's preview again on each look).
const auditOpenedAt = new Map();
function auditOpened(req, url, by, target, share, path, name, how) {
  const key = `${by}|${target.id}|${share}|${path}|${name}`;
  if (now() - (auditOpenedAt.get(key) || 0) < 10 * 60e3) return;
  auditOpenedAt.set(key, now());
  if (auditOpenedAt.size > 2000) for (const [k, t] of auditOpenedAt) if (now() - t > 10 * 60e3) auditOpenedAt.delete(k);
  record('files', 'open', { req, url, by, pc: target.id, what: how === 'a preview' ? 'looked at a file (a preview)' : 'opened a file (read it)', d: { share, path, name } });
}

// POST /api/devices/me/files/range?id=<ask>: a PC's bytes for one of those (raw, 4 MB at most; X-Beam-Size).
async function postDeviceFileRange(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const ask = filesAsks.get(url.searchParams.get('id') || '');
  if (!ask || ask.target !== d.id || ask.event !== 'files-range') throw httpError(404, 'No such request (it may have timed out)');
  const size = Number(req.headers['x-beam-size']);
  if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, 'X-Beam-Size must be the file’s size');
  const data = await readBody(req, FILES_RANGE_MAX);
  ask.done({ ok: true, data, size });
  send(res, 204);
}

// ---- (1.52) PC to PC: POST /api/devices/{id}/files/send { share, path, names, to: { device, share, path } }: those files
// from this PC straight into a folder on another, without the asking device in between. The asker may read them here and
// change files there (a work PC: this sign-in; a Windows PC: its Tailscale facts, kept with the ticket and checked there
// when they arrive). The PC sends them to the other with a ticket (items with `put`: not saved to Downloads there); each
// one that arrives is put into the folder (`files-put`, a folder's .zip unpacked into a new folder), then the item goes.
// The asker hears `files-sent` for each. Never between two work PCs (they send to nobody but a device that asked).
const FILES_TICKET_MS = 30 * 60e3;
const filesTickets = new Map(); // ticket -> { source, target, share, path, by, viewer, expires }
const canSendOn = d => (d?.platform === 'windows' && versionAtLeast(d.appVersion, sharesLib.APP_WRITE)) || (d?.platform === 'work' && canShareFiles(d) && versionAtLeast(d.appVersion, sharesLib.AGENT_STREAM));

function ticketFor(id, from, to) {
  const t = typeof id === 'string' ? filesTickets.get(id) : null;
  return t && t.expires > now() && t.source === from && to.length === 1 && to[0] === t.target ? t : null;
}

async function askDeviceFilesSend(req, res, [id], url) {
  const body = await filesBody(req, ['share', 'path', 'names', 'to']);
  const share = sharesLib.shareOf(body.share, true), path = sharesLib.pathOf(body.path), names = sharesLib.namesOf(body.names);
  const dest = body.to && typeof body.to === 'object' && !Array.isArray(body.to) ? body.to : null;
  const target = dest && typeof dest.device === 'string' ? devices[resolveAlias(dest.device)] : null;
  if (!target) throw httpError(400, 'to.device must be the PC to copy them to');
  const source = targetDevice(id);
  if (target.id === source.id) throw httpError(400, 'That’s the same PC: pick a folder on another one');
  if (isWorkDevice(source.id) && isWorkDevice(target.id)) throw httpError(409, 'Work PCs don’t send files to each other: copy them through this device', { reason: 'work' });
  if (!canSendOn(source)) throw httpError(409, `${source.name} needs a newer Beam app to send files to another PC`, { reason: 'old-app' });
  if (!canWriteFiles(target)) throw httpError(409, `Beam can’t change files on ${target.name}${target.platform === 'windows' ? ` (that needs Beam for Windows ${sharesLib.APP_WRITE} or later, with remote control on)` : ''}`, { reason: 'not-work' });
  if (!isOnline(target.id)) throw httpError(409, `${target.name} is offline`);
  const toShare = sharesLib.shareOf(dest.share, true), toPath = sharesLib.pathOf(dest.path);
  const me = resolveAlias(deviceIdOf(req, url) || '');
  requireLasting(req, url, 'copy files between PCs');
  if (!isTrusted(authOf(req))) throw notTrusted('copy files between PCs');
  const viewer = await filesViewer(req, url, me, target);
  if (target.platform === 'windows' && !viewer) throw httpError(403, `This device may not change files on ${target.name}: only the devices that may control it`, { reason: 'not-allowed' });
  const ticket = crypto.randomBytes(9).toString('base64url');
  filesTickets.set(ticket, { source: source.id, target: target.id, share: toShare, path: toPath, by: me, viewer, expires: now() + FILES_TICKET_MS });
  for (const [k, t] of filesTickets) if (t.expires < now()) filesTickets.delete(k);
  grantWork(source.id, target.id); // (a work PC may send them there)
  let got;
  try {
    ({ got } = await askFiles(req, url, id, 'files-copy', { share, path, names, dest: { device: target.id, ticket } }));
  } catch (err) { filesTickets.delete(ticket); throw err; }
  log.info(`${nameOf(me)} copies ${got.sending || 0} item${got.sending === 1 ? '' : 's'} from ${source.name} to ${target.name}`);
  record('files', 'send', { req, url, by: me, pc: source.id, what: `copied ${got.sending || 0} item${got.sending === 1 ? '' : 's'} from it to ${target.name}`, d: { share, path, names, to: { id: target.id, name: target.name, share: toShare, path: toPath } } }); // (1.59)
  send(res, 200, { sending: got.sending || 0, skipped: got.skipped || [], ticket });
}

// A ticket's file arrived at the other PC's Beam: put there, then the item goes; the asker hears how it went.
async function putTicketed(item) {
  const t = filesTickets.get(item.ticket);
  const target = t && devices[t.target];
  const done = () => removeItems(i => i.id === item.id);
  if (!t || !target) return done();
  let ok = false, saved = 0, why = null;
  try {
    const got = await askPc(target, t.by, 'files-put', { share: t.share, path: t.path, items: [item.id], ...(t.viewer && { viewer: t.viewer }), ...(item.folder && { unzip: [item.id] }) }, 10 * 60e3);
    saved = got.saved || 0;
    ok = saved > 0;
    why = ok ? null : got.skipped?.[0]?.why || 'not saved';
  } catch (err) { why = err.message; }
  sendTo(new Set([t.by]), 'files-sent', { ticket: item.ticket, name: item.name, from: nameOf(t.source), to: target.name, ok, saved, ...(why && { why }) });
  done();
}

async function postDeviceFiles(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const previewing = [...filesAsks.values()].some(a => a.target === d.id && a.event === 'files-preview');
  const body = await readJson(req, { limit: previewing ? FILES_PREVIEW_BYTES : FILES_MAX_BYTES });
  const ask = typeof body.id === 'string' ? filesAsks.get(body.id) : null;
  if (!ask || ask.target !== d.id) throw httpError(404, 'No such request (it may have timed out)');
  ask.done(sharesLib.cleanAnswer(body));
  send(res, 204);
}

// ---------------------------------------------------------------- apps on every PC (1.21)
// The user's own apps on their PCs (the user: "i want to be able to easily install it on all my beam devices", for
// their Slate). An app comes from a GitHub repository's latest release (its Windows file, checked against the
// checksum the release publishes when it publishes one), from a file sent here, or from winget (each PC runs winget
// itself). A PC installs it for its signed-in user and never raises itself to administrator (an installer that needs
// that gets Windows' own prompt there), and only once someone at that PC has allowed Beam to: the first request asks
// there (Install, Always allow, Not now; the user's choice: "Allow once per PC"). Any device signed in for good may
// add apps and ask; the PCs say how it went. data/apps.json; the files in data/app-files/<id>/.

const APPS_APP_MIN = '1.16.0';
const APP_MAX_BYTES = 2048 * MB;
const APPS_MAX = 50;
const APPS_CHECK_MS = 6 * 3600e3;
const GITHUB_API = (env.BEAM_GITHUB_API || 'https://api.github.com').replace(/\/+$/, '');
const APP_ID = /^[a-f0-9]{8}$/;
const APP_KINDS = new Set(['github', 'file', 'winget']);
// pending: asked here, not yet there (offline: asked when it connects); asked: waiting for someone at the PC to allow
// it; removing: asked to uninstall. The rest come from the PC.
const APP_ON_STATES = new Set(['pending', 'asked', 'installing', 'installed', 'failed', 'declined', 'removing']);
// (1.35, Windows 1.27) found: on that PC already, not from Beam (its own setup, winget…): nothing was installed there
const APP_REPORTS = new Set(['asked', 'installing', 'installed', 'failed', 'declined', 'removed', 'found']);
const appFetches = new Map(); // app id -> the GitHub fetch under way

const APPS_WORK_MIN = '1.4.0'; // (1.50) the work agent installs them for every user, as SYSTEM, without asking there
const canInstallApps = d => (d?.platform === 'windows' && versionAtLeast(d.appVersion, APPS_APP_MIN)) || (d?.platform === 'work' && versionAtLeast(d.appVersion, APPS_WORK_MIN));

// Only well-formed apps, and per device only the states above; an app whose first fetch a restart cut short says so
// (Check again fetches it).
function validateApps(list) {
  const out = [];
  const str = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
  for (const a of Array.isArray(list) ? list : []) {
    if (!isPlainObject(a) || !APP_ID.test(a.id) || !APP_KINDS.has(a.kind) || typeof a.name !== 'string' || out.some(x => x.id === a.id)) continue;
    const f = a.file;
    const file = isPlainObject(f) && typeof f.name === 'string' && f.name && appsLib.safeFileName(f.name) === f.name && appsLib.fileTypeOf(f.name) === f.type
      && Number.isSafeInteger(f.size) && f.size > 0 && /^[a-f0-9]{64}$/.test(f.sha256 || '') ? { name: f.name, size: f.size, sha256: f.sha256, type: f.type } : null;
    if (a.kind === 'file' && !file) continue;
    const on = {};
    for (const [d, s] of Object.entries(isPlainObject(a.on) ? a.on : {})) {
      if (!DEVICE_ID.test(d) || !isPlainObject(s) || !APP_ON_STATES.has(s.state)) continue;
      on[d] = { state: s.state, at: Number(s.at) || 0, ...(str(s.version, 40) && { version: str(s.version, 40) }), ...(str(s.error, 300) && { error: str(s.error, 300) }) };
    }
    const ready = a.kind === 'winget' || Boolean(file);
    out.push({
      id: a.id, kind: a.kind, name: appsLib.appName(a.name) || 'App', source: str(a.source, 200), version: str(a.version, 40), file,
      state: ready ? 'ready' : 'failed', ...(!ready && { error: str(a.error, 300) || 'Beam restarted while it was fetching it: Check again' }),
      ...(str(a.asset, 200) && { asset: str(a.asset, 200) }), ...(str(a.run, 200) && { run: str(a.run, 200) }), ...(str(a.args, 300) && { args: str(a.args, 300) }),
      ...(Array.isArray(a.choices) && { choices: a.choices.filter(c => typeof c === 'string').slice(0, 8) }),
      ...(a.kind === 'github' && { checksum: str(a.checksum, 200) }), ...(str(a.checkError, 300) && { checkError: str(a.checkError, 300) }),
      addedBy: str(a.addedBy, 64), addedAt: Number(a.addedAt) || 0, checkedAt: Number(a.checkedAt) || 0, updatedAt: Number(a.updatedAt) || 0, on,
    });
  }
  return out;
}

function appById(id) {
  const app = apps.find(a => a.id === id);
  if (!app) throw httpError(404, 'No such app');
  return app;
}

// Who may add, change, install and remove apps: a device signed in for good (not for a browser session only), and
// (1.25, security review R-1) trusted: an app runs a program on every PC that allows apps.
function appsCaller(req, url) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t manage apps', { reason: 'temporary' });
  const me = resolveAlias(deviceIdOf(req, url) || '');
  if (devices[me]?.temporary) throw httpError(403, 'A device signed in for this session only can’t manage apps', { reason: 'temporary' });
  if (!isTrusted(authOf(req))) throw notTrusted('manage apps');
  return me;
}

function publicApp(a) {
  const on = {};
  for (const [d, s] of Object.entries(a.on || {})) if (devices[d]) on[d] = s;
  return {
    id: a.id, kind: a.kind, name: a.name, source: a.source, version: a.version, file: a.file, state: a.state,
    ...(a.asset && { asset: a.asset }), ...(a.run && { run: a.run }), ...(a.args && { args: a.args }),
    ...(a.error && { error: a.error }), ...(a.checkError && { checkError: a.checkError }), ...(a.choices && { choices: a.choices }),
    ...(a.kind === 'github' && { checksum: a.checksum || null }),
    addedAt: a.addedAt, addedBy: a.addedBy, checkedAt: a.checkedAt || 0, updatedAt: a.updatedAt || 0, on,
  };
}

const broadcastApps = () => broadcast('apps', { at: now() });

function newApp({ kind, name, source, by }) {
  let id;
  do id = crypto.randomBytes(4).toString('hex'); while (apps.some(a => a.id === id));
  return { id, kind, name, source, version: null, file: null, state: 'ready', addedBy: by || null, addedAt: now(), checkedAt: 0, updatedAt: 0, on: {} };
}

// A release's files come from GitHub's own addresses only (and in tests the stand-in API's), at every redirect.
function githubAllowed(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  if (env.BEAM_GITHUB_API && url.origin === new URL(GITHUB_API).origin) return true;
  return url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'api.github.com' || url.hostname.endsWith('.githubusercontent.com'));
}

async function githubFetch(u, { timeoutMs = 20_000, accept = 'application/octet-stream' } = {}) {
  let url = u;
  for (let hop = 0; hop < 6; hop++) {
    if (!githubAllowed(url)) throw new Error(`Beam only downloads from GitHub, not ${(() => { try { return new URL(url).host; } catch { return 'that address'; } })()}`);
    const res = await fetch(url, {
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: accept, 'User-Agent': `Beam/${VERSION}`, 'X-GitHub-Api-Version': '2022-11-28' },
    });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!to) return res;
    res.body?.cancel().catch(() => {});
    url = new URL(to, url).href;
  }
  throw new Error('GitHub redirected too many times');
}

async function githubJson(pathname) {
  const res = await githubFetch(`${GITHUB_API}${pathname}`, { accept: 'application/vnd.github+json' });
  if (res.status === 404) throw new Error('GitHub has no published release for it (or the repository is private)');
  if (res.status === 403 || res.status === 429) throw new Error('GitHub’s limit of requests for this hour was reached: try again later');
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return res.json();
}

async function githubText(u) {
  const res = await githubFetch(u);
  if (!res.ok) throw new Error(`its checksum file: GitHub answered ${res.status}`);
  const text = await res.text();
  if (text.length > 1e6) throw new Error('its checksum file is too big');
  return text;
}

// A file into data/app-files/<id>/ (in place of an older version once it's whole), its SHA-256 worked out on the way:
// { name, size, sha256, type }. `expected`: the SHA-256 it must have (a release's own); idleMs: how long the input
// may send nothing.
async function storeAppFile(app, input, name, { expected = null, declared = 0, idleMs = 0 } = {}) {
  const disk = await diskInfo();
  if (disk && declared + DISK_MARGIN > disk.free) throw httpError(507, `Not enough space on the Beam server for ${name} (${formatSize(declared)})`);
  const dir = path.join(DIR.appFiles, app.id);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const part = path.join(dir, `.incoming-${crypto.randomBytes(4).toString('hex')}`);
  const hash = crypto.createHash('sha256');
  let size = 0;
  const idle = idleMs ? setTimeout(() => input.destroy(new Error('nothing arrived for a minute')), idleMs) : null;
  try {
    const count = new Transform({
      transform(chunk, _enc, cb) {
        idle?.refresh();
        size += chunk.length;
        if (size > APP_MAX_BYTES) return cb(httpError(413, `An app's file is ${formatSize(APP_MAX_BYTES)} at most`));
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    await pipeline(input, count, fs.createWriteStream(part, { mode: 0o600 }));
    clearTimeout(idle);
    const sha256 = hash.digest('hex');
    if (!size) throw httpError(400, `${name} is empty`);
    if (expected && sha256 !== expected) throw httpError(422, `${name} doesn't match the SHA-256 its release publishes`);
    const fh = await fsp.open(part, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    await fsp.rename(part, path.join(dir, name));
    for (const f of await fsp.readdir(dir)) if (f !== name && !f.startsWith('.incoming-')) await fsp.rm(path.join(dir, f), { force: true }); // (the old version's)
    return { name, size, sha256, type: appsLib.fileTypeOf(name) };
  } catch (err) {
    clearTimeout(idle);
    await fsp.rm(part, { force: true }).catch(() => {});
    throw err;
  }
}

// An app from GitHub: its latest release's Windows file (the one named `asset` when chosen), checked against the
// release's checksum when it publishes one. A new version goes to the PCs that have the app. In the background:
// an `apps` event when it's done.
function fetchGithubApp(app) {
  if (appFetches.has(app.id)) return appFetches.get(app.id);
  const run = (async () => {
    const was = app.state;
    try {
      const [owner, repo] = app.source.split('/');
      const release = await githubJson(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/latest`);
      const version = appsLib.versionOfTag(release?.tag_name);
      const { asset, candidates } = appsLib.pickAsset(release, repo, app.asset);
      app.checkedAt = now();
      if (!asset) throw new Error(app.asset ? `its latest release (${release?.tag_name || '?'}) has no ${app.asset}` : `its latest release (${release?.tag_name || '?'}) has no Windows file (.exe, .msi or .zip)`);
      if (candidates.length > 1 && !app.asset) app.choices = candidates.slice(0, 8).map(a => a.name);
      else delete app.choices;
      const name = appsLib.safeFileName(asset.name);
      if (!name) throw new Error(`its file's name (${asset.name}) won't do`);
      if (app.file && app.version === version && app.file.name === name) { // nothing new
        delete app.checkError;
        app.state = 'ready';
        return;
      }
      if (Number.isFinite(asset.size) && asset.size > APP_MAX_BYTES) throw new Error(`${asset.name} is over ${formatSize(APP_MAX_BYTES)}`);
      const sums = appsLib.checksumAsset(release, asset.name);
      const expected = sums ? appsLib.checksumIn(await githubText(sums.browser_download_url), asset.name) : null;
      if (sums && !expected) throw new Error(`${sums.name} doesn't give ${asset.name}'s SHA-256`);
      const res = await githubFetch(asset.browser_download_url, { timeoutMs: 30 * 60e3 });
      if (!res.ok || !res.body) throw new Error(`downloading ${asset.name}: GitHub answered ${res.status}`);
      const old = app.version;
      const file = await storeAppFile(app, Readable.fromWeb(res.body), name, { expected, declared: Number(asset.size) || 0 });
      if (!apps.includes(app)) { // (removed from Beam while it downloaded: nothing of it stays)
        await fsp.rm(path.join(DIR.appFiles, app.id), { recursive: true, force: true }).catch(() => {});
        return;
      }
      app.file = file;
      app.version = version || null;
      app.checksum = sums ? sums.name : null;
      app.state = 'ready';
      app.updatedAt = now();
      delete app.error;
      delete app.checkError;
      log.info(`${app.name} ${version || ''}: ${name} (${formatSize(app.file.size)}) fetched from GitHub ${app.source}${expected ? `, matching the SHA-256 in ${sums.name}` : ' (its release publishes no checksum)'}`);
      if (old && old !== app.version) updateInstalled(app);
    } catch (err) {
      app.checkedAt = now();
      const why = String(err?.message || err).slice(0, 300);
      if (was === 'ready' && app.file) app.checkError = why; // (the version it has stays installable)
      else { app.state = 'failed'; app.error = why; }
      log.warn(`${app.name}: couldn't get its latest release from GitHub ${app.source}: ${why}`);
    } finally {
      appFetches.delete(app.id);
      persistApps();
      broadcastApps();
    }
  })();
  appFetches.set(app.id, run);
  return run;
}

// Every 6 hours (and 3 minutes after a start): a new release of each GitHub app.
function checkGithubApps() {
  for (const a of apps) if (a.kind === 'github' && now() - (a.checkedAt || 0) > APPS_CHECK_MS - 60e3) fetchGithubApp(a);
}

// A new version: each PC that has the app (installed through Beam, or found there) gets it too. A PC that updated it
// itself (Slate does) only says so.
function updateInstalled(app) {
  const ids = Object.entries(app.on || {}).filter(([d, s]) => s.state === 'installed' && canInstallApps(devices[d])).map(([d]) => d);
  if (!ids.length) return;
  for (const d of ids) app.on[d] = { ...app.on[d], state: 'pending', at: now() };
  persistApps();
  sendTo(new Set(ids), 'app-install', { id: app.id, update: true });
  log.info(`${app.name} ${app.version || ''}: offered to ${ids.map(d => devices[d].name).join(', ')}, which have it`);
}

// GET /api/apps: { apps } (every signed-in device: the Apps page).
function listApps(req, res, _m, url) {
  // (1.50) a work PC: only the apps asked of it, and nothing about the other devices
  if (authOf(req).work) {
    const me = resolveAlias(deviceIdOf(req, url) || '');
    return send(res, 200, { apps: apps.filter(a => a.on?.[me]).map(a => ({ ...publicApp(a), on: { [me]: a.on[me] }, addedBy: null })) }, { 'Cache-Control': 'no-store' });
  }
  send(res, 200, { apps: apps.map(publicApp) }, { 'Cache-Control': 'no-store' });
}

// POST /api/apps { github: "owner/repo" or a github.com address, asset?, name? } | { winget: "Publisher.App", name? }:
// 201 { app }. A GitHub app is fetched in the background (state "fetching" until then).
async function addApp(req, res, _m, url) {
  const me = appsCaller(req, url);
  const body = await readJson(req);
  if (apps.length >= APPS_MAX) throw httpError(409, `Beam keeps ${APPS_MAX} apps at most`);
  let app;
  if (body.github !== undefined) {
    const repo = appsLib.parseGithubRepo(body.github);
    if (!repo) throw httpError(400, 'github must be "owner/repo" or a github.com address');
    const source = `${repo.owner}/${repo.repo}`;
    if (apps.some(a => a.kind === 'github' && a.source.toLowerCase() === source.toLowerCase())) throw httpError(409, `${repo.repo} is one of Beam's apps already`);
    if (body.asset !== undefined && (typeof body.asset !== 'string' || body.asset.length > 200 || !appsLib.fileTypeOf(body.asset))) throw httpError(400, 'asset must be the name of an .exe, .msi or .zip in the release');
    app = newApp({ kind: 'github', name: appsLib.appName(body.name) || appsLib.appName(repo.repo), source, by: me });
    if (body.asset) app.asset = body.asset;
    app.state = 'fetching';
  } else if (body.winget !== undefined) {
    if (!appsLib.isWingetId(body.winget)) throw httpError(400, 'winget must be a package id, like "7zip.7zip" (winget search shows them)');
    if (apps.some(a => a.kind === 'winget' && a.source.toLowerCase() === body.winget.toLowerCase())) throw httpError(409, `${body.winget} is one of Beam's apps already`);
    app = newApp({ kind: 'winget', name: appsLib.appName(body.name) || appsLib.appName(body.winget.split('.').slice(1).join(' ')) || body.winget, source: body.winget, by: me });
  } else {
    throw httpError(400, 'Expected {"github": "owner/repo"} or {"winget": "Publisher.App"} (a file: PUT /api/apps/file?name=)');
  }
  apps.push(app);
  persistApps();
  log.info(`${whoName(me, 'A device')} added the app ${app.name} (${app.kind === 'github' ? `GitHub ${app.source}` : `winget ${app.source}`})`);
  record('apps', 'add', { req, url, by: me, what: `added the app ${app.name} to Beam`, d: { app: app.name, kind: app.kind, source: app.source } }); // (1.59)
  broadcastApps();
  if (app.kind === 'github') fetchGithubApp(app);
  send(res, 201, { app: publicApp(app) });
}

// PUT /api/apps/file?name=<the file's name>[&label=<the app's name>][&version=][&app=<id>]: the body is an .exe, .msi or
// .zip (2 GB at most): a new app, or (app=) a new version of a file app. 201 { app }.
async function putAppFile(req, res, _m, url) {
  const me = appsCaller(req, url);
  const name = appsLib.safeFileName(url.searchParams.get('name'));
  if (!name || !appsLib.fileTypeOf(name)) throw httpError(400, 'name must be the name of an .exe, .msi or .zip file');
  const declared = Number(req.headers['content-length']) || 0;
  if (declared > APP_MAX_BYTES) throw httpError(413, `An app's file is ${formatSize(APP_MAX_BYTES)} at most`);
  const id = url.searchParams.get('app');
  const existing = id ? appById(id) : null;
  if (existing && existing.kind !== 'file') throw httpError(409, `${existing.name} comes from ${existing.kind === 'github' ? 'GitHub' : 'winget'}, not from a file`);
  if (!existing && apps.length >= APPS_MAX) throw httpError(409, `Beam keeps ${APPS_MAX} apps at most`);
  const app = existing || newApp({ kind: 'file', name: appsLib.appName(url.searchParams.get('label')) || appsLib.appName(name.replace(/\.[^.]+$/, '')) || 'App', source: null, by: me });
  // (an upload route: no 30 s limit for the whole body, but 60 s without data ends it)
  const file = await storeAppFile(app, req, name, { declared, idleMs: BODY_IDLE_MS });
  const version = (url.searchParams.get('version') || '').trim().replace(/[^\w.+-]/g, '').slice(0, 40) || null;
  app.file = file;
  app.version = version;
  app.updatedAt = now();
  if (!existing) apps.push(app);
  persistApps();
  log.info(`${whoName(me, 'A device')} ${existing ? 'sent a new version of' : 'added'} the app ${app.name}${version ? ` ${version}` : ''} (${name}, ${formatSize(file.size)})`);
  record('apps', existing ? 'change' : 'add', { req, url, by: me, what: `${existing ? 'sent a new version of' : 'added'} the app ${app.name} to Beam (a file)`, d: { app: app.name, version: version || null, file: name, size: file.size } }); // (1.59)
  broadcastApps();
  if (existing) updateInstalled(app);
  send(res, existing ? 200 : 201, { app: publicApp(app) });
}

// PATCH /api/apps/{id} { name?, run?, args?, asset? }: its name; the program in a .zip that the shortcut starts (run);
// the switches a setup program is run with (args); another of a GitHub release's files (asset: fetched again).
async function editApp(req, res, [id], url) {
  appsCaller(req, url);
  const app = appById(id);
  const body = await readJson(req);
  if (body.name !== undefined) app.name = appsLib.appName(body.name) || app.name;
  if (body.run !== undefined) {
    if (body.run !== null && (typeof body.run !== 'string' || body.run.length > 200 || !/\.exe$/i.test(body.run) || /(^|[\\/])\.\.([\\/]|$)|^[\\/]|:/.test(body.run))) throw httpError(400, 'run must be the path of an .exe inside the .zip');
    if (body.run) app.run = body.run.replace(/\\/g, '/'); else delete app.run;
  }
  if (body.args !== undefined) {
    if (body.args !== null && (typeof body.args !== 'string' || body.args.length > 300 || /[\r\n\0]/.test(body.args))) throw httpError(400, 'args must be one line of switches');
    if (body.args) app.args = body.args.trim(); else delete app.args;
  }
  let refetch = false;
  if (body.asset !== undefined) {
    if (app.kind !== 'github') throw httpError(400, 'Only an app from GitHub has a release to pick a file from');
    if (body.asset !== null && (typeof body.asset !== 'string' || body.asset.length > 200 || !appsLib.fileTypeOf(body.asset))) throw httpError(400, 'asset must be the name of an .exe, .msi or .zip in the release');
    if ((body.asset || null) !== (app.asset || null)) {
      if (body.asset) app.asset = body.asset; else delete app.asset;
      app.file = null;
      app.version = null;
      app.state = 'fetching';
      refetch = true;
    }
  }
  persistApps();
  broadcastApps();
  if (refetch) fetchGithubApp(app);
  record('apps', 'change', { req, url, what: `changed the app ${app.name} in Beam`, d: { app: app.name, changed: Object.keys(body).filter(k => ['name', 'run', 'args', 'asset'].includes(k)), ...(body.args !== undefined && { args: app.args || null }), ...(body.run !== undefined && { run: app.run || null }) } }); // (1.59)
  send(res, 200, { app: publicApp(app) });
}

// DELETE /api/apps/{id}: gone from Beam and its file from the server (the PCs keep what they installed: Uninstall
// first to remove it there).
async function deleteApp(req, res, [id], url) {
  const me = appsCaller(req, url);
  const app = appById(id);
  apps = apps.filter(a => a !== app);
  persistApps();
  await fsp.rm(path.join(DIR.appFiles, app.id), { recursive: true, force: true }).catch(() => {});
  log.info(`${whoName(me, 'A device')} removed the app ${app.name} from Beam`);
  record('apps', 'remove', { req, url, by: me, what: `removed the app ${app.name} from Beam`, d: { app: app.name } }); // (1.59)
  broadcastApps();
  send(res, 204);
}

// POST /api/apps/{id}/check: a GitHub app's latest release now. { app } once it's done.
async function checkApp(req, res, [id], url) {
  appsCaller(req, url);
  const app = appById(id);
  if (app.kind !== 'github') throw httpError(400, 'Only an app from GitHub has releases to check');
  if (app.state !== 'ready') app.state = 'fetching';
  broadcastApps();
  await fetchGithubApp(app);
  send(res, 200, { app: publicApp(app) });
}

// GET /api/apps/{id}/file: the app's file, for the PCs installing it.
async function getAppFile(req, res, [id], url) {
  const app = appById(id);
  if (authOf(req).work && !app.on?.[resolveAlias(deviceIdOf(req, url) || '')]) throw httpError(404, 'No such app'); // (1.50) only one asked of it
  if (!app.file) throw httpError(404, `${app.name} has no file${app.kind === 'winget' ? ' (winget installs it)' : ' yet'}`);
  await serveFile(req, res, path.join(DIR.appFiles, app.id, app.file.name), app.file.name, 'application/octet-stream', false, { cache: 'no-cache' });
}

// Which PCs a request names: the list, or "all" (every PC that can install apps).
function appTargets(body) {
  if (body.devices === 'all') return Object.values(devices).filter(d => canInstallApps(d) && !d.temporary);
  if (!Array.isArray(body.devices) || !body.devices.length || body.devices.length > 100) throw httpError(400, 'devices must be a list of device ids, or "all"');
  return [...new Set(body.devices.map(x => resolveAlias(String(x))))].map(x => devices[x]).filter(Boolean);
}

// POST /api/apps/{id}/install { devices: [...] | "all" }: each of those PCs (the Windows app 1.16 or later) is asked to
// install it; one that's offline when it connects. { app, asked: [names], cannot: [names] }.
async function installApp(req, res, [id], url) {
  const me = appsCaller(req, url);
  const app = appById(id);
  const body = await readJson(req);
  if (app.state !== 'ready') throw httpError(409, app.state === 'fetching' ? `${app.name} is still being fetched from GitHub` : `${app.name} isn't ready: ${app.error || 'check it again'}`);
  const targets = appTargets(body);
  const can = targets.filter(canInstallApps);
  const cannot = targets.filter(d => !canInstallApps(d)).map(d => d.name);
  if (!can.length) throw httpError(409, `${cannot.length ? `${cannot.join(', ')} can’t install apps` : 'No PC can install apps'} (that needs Beam for Windows ${APPS_APP_MIN} or later, or the work agent ${APPS_WORK_MIN})`);
  for (const d of can) app.on[d.id] = { ...(app.on[d.id]?.version && { version: app.on[d.id].version }), state: 'pending', at: now() };
  persistApps();
  sendTo(new Set(can.map(d => d.id)), 'app-install', { id: app.id });
  log.info(`${whoName(me, 'A device')} asked ${can.map(d => d.name).join(', ')} to install ${app.name}${app.version ? ` ${app.version}` : ''}`);
  for (const d of can) record('apps', 'install', { req, url, by: me, pc: d.id, what: `asked it to install ${app.name}${app.version ? ` ${app.version}` : ''}`, d: { app: app.name, version: app.version || null, kind: app.kind, source: app.source || null } }); // (1.59)
  broadcastApps();
  send(res, 200, { app: publicApp(app), asked: can.map(d => d.name), cannot });
}

// POST /api/apps/{id}/uninstall { devices }: those PCs remove what Beam installed there. { app, asked }.
async function uninstallApp(req, res, [id], url) {
  const me = appsCaller(req, url);
  const app = appById(id);
  const body = await readJson(req);
  // (1.35) never one it found there (not Beam's to remove)
  const targets = appTargets(body).filter(d => app.on[d.id] && app.on[d.id].state !== 'found' && canInstallApps(d));
  if (!targets.length) throw httpError(409, `${app.name} isn't installed on ${body.devices === 'all' ? 'any PC' : 'that PC'} through Beam`);
  for (const d of targets) app.on[d.id] = { ...app.on[d.id], state: 'removing', at: now() };
  persistApps();
  sendTo(new Set(targets.map(d => d.id)), 'app-uninstall', { id: app.id });
  log.info(`${whoName(me, 'A device')} asked ${targets.map(d => d.name).join(', ')} to uninstall ${app.name}`);
  for (const d of targets) record('apps', 'uninstall', { req, url, by: me, pc: d.id, what: `asked it to uninstall ${app.name}`, d: { app: app.name } }); // (1.59)
  broadcastApps();
  send(res, 200, { app: publicApp(app), asked: targets.map(d => d.name) });
}

// POST /api/devices/me/apps { id, state, version?, error?, where? }: a PC says how an install or a removal went
// (asked: waiting for someone at it to allow it; declined: Not now there; (1.35) found: there already, not from Beam,
// `where`).
// PUT /api/devices/me/apps { apps: [{ id, version, found?, where?, also? }] }: what Beam installed there and is still
// there (at its start); (1.35) found: what it found there instead (`where`), also: another install of an app Beam put
// there (a second copy: the user's Slate, 2026-11-17).
async function reportApps(req, res, _m, url) {
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: 64 * 1024 });
  const ver = v => (typeof v === 'string' && v ? v.trim().slice(0, 40) : null);
  const place = v => (typeof v === 'string' && v ? statusText(v).slice(0, 200) || null : null);
  if (req.method === 'PUT') {
    if (!Array.isArray(body.apps)) throw httpError(400, 'Expected {"apps": [{"id", "version"}]}');
    const have = new Map(body.apps.filter(x => isPlainObject(x) && typeof x.id === 'string').slice(0, 200)
      .map(x => [x.id, { version: ver(x.version), found: x.found === true, where: place(x.where), also: place(x.also) }]));
    let changed = false;
    for (const app of apps) {
      const s = app.on[d.id];
      if (have.has(app.id)) {
        const h = have.get(app.id);
        if (!s || s.state === 'installed' || s.state === 'found' || s.state === 'failed') {
          const state = h.found ? 'found' : 'installed';
          const next = { state, at: s?.state === state ? s.at : now(), ...(h.version && { version: h.version }), ...(h.found && h.where && { where: h.where }), ...(!h.found && h.also && { also: h.also }) };
          if (JSON.stringify(next) !== JSON.stringify(s)) { app.on[d.id] = next; changed = true; }
        }
      } else if (s?.state === 'installed' || s?.state === 'found') { // (removed there by hand)
        delete app.on[d.id];
        changed = true;
      }
    }
    if (changed) { persistApps(); broadcastApps(); }
    return send(res, 204);
  }
  const app = apps.find(a => a.id === body.id);
  if (!app) throw httpError(404, 'No such app');
  if (!APP_REPORTS.has(body.state)) throw httpError(400, `state must be one of: ${[...APP_REPORTS].join(', ')}`);
  const error = typeof body.error === 'string' && body.error ? statusText(body.error).slice(0, 300) : null;
  const where = body.state === 'found' ? place(body.where) : null;
  if (body.state === 'removed') delete app.on[d.id];
  else app.on[d.id] = { state: body.state, at: now(), ...(ver(body.version) && { version: ver(body.version) }), ...(error && { error }), ...(where && { where }) };
  persistApps();
  broadcastApps();
  const v = ver(body.version) ? ` ${ver(body.version)}` : '';
  if (body.state === 'installed') log.info(`${d.name} installed ${app.name}${v}`);
  else if (body.state === 'removed') log.info(`${d.name} uninstalled ${app.name}`);
  else if (body.state === 'failed') log.warn(`${d.name} couldn't install ${app.name}: ${error || 'no reason given'}`);
  else if (body.state === 'declined') log.info(`Someone at ${d.name} chose not to install ${app.name} now`);
  else if (body.state === 'asked') log.info(`${d.name} asks whoever is there before installing ${app.name}`);
  else if (body.state === 'found') log.info(`${d.name} has ${app.name}${v} already, not from Beam: not installed again`);
  send(res, 204);
}

// A PC that connects: what it was asked meanwhile (or asked again after a restart there).
function appsOnConnect(c) {
  const d = devices[c.deviceId];
  if (!canInstallApps(d)) return;
  for (const app of apps) {
    const s = app.on[d.id]?.state;
    if (s === 'pending' || s === 'asked') writeTo(c, `event: app-install\ndata: ${JSON.stringify({ id: app.id })}\n\n`);
    else if (s === 'removing') writeTo(c, `event: app-uninstall\ndata: ${JSON.stringify({ id: app.id })}\n\n`);
  }
}

// (1.42) A device's app that (re)connects while files are on their way to it hears of each, as it would have when it
// began: a PC whose stream dropped (or that switched to its device token) just as an upload started saves it while it
// arrives, instead of only once it's whole. (Found by windows-regress: the reconnect came 80 ms after the upload began.)
function uploadsOnConnect(c) {
  for (const u of uploads.values()) {
    if (!u.cancelled && isFor(u, c.deviceId)) writeTo(c, `event: upload\ndata: ${JSON.stringify(uploadEvent(u))}\n\n`);
  }
}

// ---------------------------------------------------------------- phone notifications (1.5)
// A phone shares the notifications of the apps its user picked. Devices with "Show phone notifications" on (the
// audience) see them and can reply, run an action or dismiss; the phone does it and answers. The content lives in
// this process's memory only: never in a file, never in the log (log lines name the app at most). A restart forgets
// everything; a phone sends its active notifications again when the stream's `instance` changes.

const NOTE_MAX_PER_PHONE = 100;
const NOTE_TTL_MS = FAST_TIMEOUTS && env.BEAM_TEST_NOTE_TTL_MS ? Number(env.BEAM_TEST_NOTE_TTL_MS) : 24 * 3600e3;
const NOTE_ANSWER_MS = FAST_TIMEOUTS ? 1500 : 60_000; // a phone that doesn't answer a request in time: "timeout"
const NOTE_BODY_MAX = 16 * 1024;
const ICON_MAX = 300;
const ICON_BYTES = 32 * 1024;
const NOTE_KEY = /^[A-Za-z0-9._~-]{1,200}$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const phoneNotes = new Map(); // phone device id -> Map(key -> Notification), oldest change first
const phoneIcons = new Map(); // SHA-256 hex -> PNG, least recently used first
const phoneRequests = new Map(); // request id -> { id, phone, from, kind, keys, app, timer }
const notePuts = new Limiter(20, 1000); // per phone: about 20 changes a second
// Each request from a PC wakes the phone and makes it act (a reply sent N times): per asking device about 5 a second
// (10 at once), and at most 20 waiting for one phone's answer.
const noteAsks = new Limiter(10, 2000);
const NOTE_PENDING_MAX = 20;
const NOTE_LOG_MS = FAST_TIMEOUTS ? 1000 : 60_000; // see logOnce
const sharingPhones = new Set(); // phones that have shared since they last stopped (for the activity log)
const noteStats = { posted: 0, updated: 0, removed: 0, sharedThisHour: 0, requests: { reply: 0, action: 0, dismiss: 0 }, answers: { ok: 0, failed: 0, timeout: 0 } };

const showsNotes = id => devices[id]?.settings?.phoneNotifications === true;
// Who sees a phone's notifications: every device that shows them, except that phone itself.
const audienceOf = phone => new Set(Object.keys(devices).filter(id => id !== phone && showsNotes(id)));
const phoneConnected = phone => [...clients].some(c => c.deviceId === phone && c.trusted && !c.res.destroyed && !c.res.writableEnded); // (1.25: one that hears requests)

// Events about notifications go only to the devices concerned (no one else's stream is written to), and are urgent:
// a background stream gets them at once.
// (1.25) trustedOnly: only streams of trusted sign-ins (a phone's notifications and the replies to them: a browser that
// same-machine linking merged into a PC or the phone shares that device's id, not its trust).
function sendTo(ids, event, data, { trustedOnly = false } = {}) {
  if (!ids.size) return;
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (!c.deviceId || !ids.has(c.deviceId) || c.res.writableEnded || c.res.destroyed || (trustedOnly && !c.trusted)) continue;
    let m = msg;
    if (c.work) { // (1.46)
      const v = workView(c, event, data, true);
      if (v === null) continue;
      if (v !== data) m = `event: ${event}\ndata: ${JSON.stringify(v)}\n\n`;
    }
    c.events++;
    writeTo(c, m);
  }
}

// Bidi overrides, embeddings and isolates (LRE RLE PDF LRO RLO, LRI RLI FSI PDI) can make text read as something it
// isn't and spill into what is shown around it: they go from everything a phone sends.
const BIDI_CONTROLS = /[\u202a-\u202e\u2066-\u2069]/g;

// Text from the phone, cut to `max`. kind:
// - 'multiline' (text, lines): line breaks (as \n) and tabs stay; other control characters go;
// - 'line' (title, conversation): one line, line breaks and tabs become spaces;
// - 'label' (the app's name, action titles): one line cleaned like a device name, without bidi marks either. Labels
//   are the only phone strings that reach the activity log, so they can't start a line of their own.
function noteText(value, max, field, kind = 'line') {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw httpError(400, `${field} must be text`);
  let text = value.toWellFormed().replace(BIDI_CONTROLS, '');
  text = kind === 'multiline'
    ? text.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')
    : text.replace(/[\t\n\r\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
  if (kind === 'label') text = text.replace(BIDI, '').trim();
  text = cutText(text, max);
  return kind === 'label' ? text.trimEnd() : text;
}

function parseNotification(body, phone, key) {
  if (typeof body.app !== 'string' || !/^[\w.]{1,200}$/.test(body.app)) throw httpError(400, 'app must be the app\'s package name');
  if (body.icon !== undefined && body.icon !== null && !/^[a-f0-9]{64}$/.test(body.icon)) throw httpError(400, 'icon must be the SHA-256 of the icon PNG (64 lowercase hex digits) or null');
  if (body.lines !== undefined && body.lines !== null && !Array.isArray(body.lines)) throw httpError(400, 'lines must be a list of texts');
  if (body.actions !== undefined && body.actions !== null && !Array.isArray(body.actions)) throw httpError(400, 'actions must be a list');
  if (body.when !== undefined && body.when !== null && !(Number.isFinite(body.when) && body.when >= 0)) throw httpError(400, 'when must be a time in milliseconds');
  if (body.silent !== undefined && typeof body.silent !== 'boolean') throw httpError(400, 'silent must be true or false');
  if (body.posted !== undefined && body.posted !== null && !(Number.isFinite(body.posted) && body.posted >= 0)) throw httpError(400, 'posted must be a time in milliseconds');
  if (body.resent !== undefined && typeof body.resent !== 'boolean') throw httpError(400, 'resent must be true or false');
  const lines = (body.lines || []).map((line, i) => noteText(line, 500, `lines[${i}]`, 'multiline')).slice(-10);
  const actions = [];
  for (const [i, a] of (body.actions || []).slice(0, 3).entries()) {
    if (!isPlainObject(a) || typeof a.id !== 'string' || !/^[\w.-]{1,40}$/.test(a.id)) throw httpError(400, `actions[${i}] needs an id (letters, digits, . _ -; at most 40)`);
    if (a.reply !== undefined && typeof a.reply !== 'boolean') throw httpError(400, `actions[${i}].reply must be true or false`);
    if (actions.some(x => x.id === a.id)) throw httpError(400, `actions[${i}] repeats the id ${a.id}`);
    actions.push({ id: a.id, title: noteText(a.title, 40, `actions[${i}].title`, 'label'), ...(a.reply === true && { reply: true }) });
  }
  return {
    id: `${phone}/${key}`, device: phone, deviceName: devices[phone]?.name || 'Phone',
    app: body.app, appName: noteText(body.appName, 100, 'appName', 'label') || body.app, icon: body.icon || null,
    title: noteText(body.title, 200, 'title'), text: noteText(body.text, 4096, 'text', 'multiline'), lines,
    conversation: noteText(body.conversation, 200, 'conversation') || null,
    when: Number.isFinite(body.when) ? Math.round(body.when) : now(),
    // When the phone posted it (when is the app's own time, e.g. an e-mail's), and whether this is a re-send of one it
    // already shared (after a server restart or a reconnect): clients decide from these whether to alert again.
    posted: Number.isFinite(body.posted) ? Math.round(body.posted) : null,
    silent: body.silent === true, resent: body.resent === true, actions, at: now(),
  };
}

// Drops notifications older than a day (they were never removed: a phone that went away).
function expireNotes() {
  const old = now() - NOTE_TTL_MS;
  for (const [phone, list] of phoneNotes) {
    for (const [key, n] of list) {
      if (n.at >= old) continue;
      list.delete(key);
      sendTo(audienceOf(phone), 'notification-removed', { id: n.id });
    }
    if (!list.size) phoneNotes.delete(phone);
  }
}

function notePhone(req, url) {
  const phone = deviceIdOf(req, url);
  if (!phone || !devices[phone]) throw httpError(400, 'X-Beam-Device-Id is required');
  if (!isTrusted(authOf(req))) throw notTrusted('share its notifications'); // (1.25, security review R-1)
  return phone;
}

function noteKey(raw) {
  let key = raw;
  try { key = decodeURIComponent(raw); } catch {}
  if (!NOTE_KEY.test(key)) throw httpError(400, 'The key must be 1 to 200 letters, digits or . _ ~ -');
  return key;
}

function notePutAllowed(phone) {
  if (notePuts.blocked(phone)) throw Object.assign(httpError(429, 'Too many notification changes; slow down'), { headers: { 'Retry-After': '1' } });
  notePuts.hit(phone);
}

// PUT /api/phone/notifications/{key}: the phone shares (or updates) one notification.
async function putPhoneNotification(req, res, [rawKey], url) {
  const phone = notePhone(req, url);
  const key = noteKey(rawKey);
  notePutAllowed(phone);
  const note = parseNotification(await readJson(req, { limit: NOTE_BODY_MAX }), phone, key);
  expireNotes();
  let list = phoneNotes.get(phone);
  if (!list) phoneNotes.set(phone, (list = new Map()));
  const update = list.delete(key);
  list.set(key, note);
  update ? noteStats.updated++ : (noteStats.posted++, noteStats.sharedThisHour++);
  const audience = audienceOf(phone);
  while (list.size > NOTE_MAX_PER_PHONE) {
    const [oldest, n] = list.entries().next().value;
    list.delete(oldest);
    sendTo(audience, 'notification-removed', { id: n.id });
  }
  if (!sharingPhones.has(phone)) {
    sharingPhones.add(phone);
    const names = [...audience].map(id => nameOf(id));
    log.info(`${whoName(phone)} shares notifications with ${names.length ? names.join(', ') : 'no device yet (none has "Show phone notifications" on)'}`);
  }
  sendTo(audience, 'notification', note, { trustedOnly: true });
  send(res, 204);
}

// DELETE /api/phone/notifications/{key}: gone on the phone.
function deletePhoneNotification(req, res, [rawKey], url) {
  const phone = notePhone(req, url);
  const key = noteKey(rawKey);
  notePutAllowed(phone);
  const list = phoneNotes.get(phone);
  const n = list?.get(key);
  if (n) {
    list.delete(key);
    noteStats.removed++;
    sendTo(audienceOf(phone), 'notification-removed', { id: n.id });
  }
  send(res, 204);
}

// DELETE /api/phone/notifications: the phone's switch went off (or it lost notification access).
function clearPhoneNotifications(req, res, _m, url) {
  const phone = notePhone(req, url);
  noteStats.removed += phoneNotes.get(phone)?.size || 0;
  phoneNotes.delete(phone);
  sendTo(audienceOf(phone), 'notification-removed', { device: phone, all: true });
  if (sharingPhones.delete(phone)) log.info(`${whoName(phone)} stopped sharing notifications`);
  send(res, 204);
}

function requireAudience(req, url) {
  const me = deviceIdOf(req, url);
  if (!me || !showsNotes(me)) throw httpError(403, 'Phone notifications are off for this device', { reason: 'off' });
  if (!isTrusted(authOf(req))) throw notTrusted('see the phone’s notifications'); // (1.25: 2FA codes, messages)
  return me;
}

// GET /api/phone/notifications: for devices that show them.
function listPhoneNotifications(req, res, _m, url) {
  const me = requireAudience(req, url);
  expireNotes();
  const all = [];
  for (const [phone, list] of phoneNotes) if (phone !== me) all.push(...list.values());
  all.sort((a, b) => b.at - a.at);
  send(res, 200, { notifications: all });
}

// PUT /api/phone/icons/{sha256}: an app icon (PNG, at most 32 KB) under the SHA-256 of its bytes.
async function putPhoneIcon(req, res, [hash]) {
  if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'image/png') throw httpError(415, 'Send the icon as image/png');
  const data = await readBody(req, ICON_BYTES).catch(err => { throw err.status === 413 ? httpError(413, 'Icons can be at most 32 KB') : err; });
  if (data.length < PNG_SIGNATURE.length || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw httpError(400, "That isn't a PNG");
  if (sha256hex(data) !== hash) throw httpError(400, "The icon's SHA-256 doesn't match its address");
  phoneIcons.delete(hash);
  phoneIcons.set(hash, data);
  while (phoneIcons.size > ICON_MAX) phoneIcons.delete(phoneIcons.keys().next().value);
  send(res, 204);
}

function getPhoneIcon(req, res, [hash]) {
  const data = phoneIcons.get(hash);
  if (!data) return send(res, 404, { error: 'No such icon' });
  phoneIcons.delete(hash);
  phoneIcons.set(hash, data);
  send(res, 200, data, { 'Content-Type': 'image/png', 'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', ETag: `"${hash}"` });
}

// A request from a PC to the phone (reply, action, dismiss): from a device that shows the notifications, about
// notifications the phone still has, while the phone's event stream is open (nothing else would carry it there).
// Activity-log lines about requests: the first of its kind between two devices goes out at once; more of the same
// within a minute are counted and summed up in one line when the minute is over (a flood is two lines, not hundreds).
const requestLogs = new Map();
function logOnce(key, line, more) {
  const e = requestLogs.get(key);
  if (e) {
    e.count++;
    return;
  }
  log.info(line);
  const entry = { count: 0 };
  entry.timer = setTimeout(() => {
    requestLogs.delete(key);
    // (1.35.2, the 2026-11-21 audit's finding 1) a log line can never stop the server: a call without `more` crashed it
    // a minute after a second refused automatic sign-in (as one in 1.7.6 did)
    try { if (entry.count && typeof more === 'function') log.info(more(entry.count)); } catch (err) { log.warn(`A log line failed: ${err.message}`); }
  }, NOTE_LOG_MS);
  entry.timer.unref();
  requestLogs.set(key, entry);
}

const REQUEST_WORDS = { reply: ['reply', 'replies'], action: ['action', 'actions'], dismiss: ['dismissal', 'dismissals'] };

function startPhoneRequest(me, phone, kind, keys, extra, req = null) {
  if (!phoneConnected(phone)) throw httpError(409, `${nameOf(phone)} isn't connected to Beam right now`, { reason: 'offline' });
  if (noteAsks.blocked(me)) throw Object.assign(httpError(429, 'Too many requests to the phone; slow down'), { headers: { 'Retry-After': String(noteAsks.retryAfter(me)) } });
  const waiting = [...phoneRequests.values()].filter(r => r.phone === phone);
  if (waiting.length >= NOTE_PENDING_MAX) {
    const free = Math.min(...waiting.map(r => r.started)) + NOTE_ANSWER_MS;
    throw Object.assign(httpError(429, `${nameOf(phone)} hasn't answered ${waiting.length} requests yet; try again in a moment`, { reason: 'busy' }),
      { headers: { 'Retry-After': String(Math.max(1, Math.ceil((free - now()) / 1000))) } });
  }
  noteAsks.hit(me);
  const app = phoneNotes.get(phone)?.get(keys[0])?.appName || 'an app'; // a label (see noteText): safe in the log
  const id = crypto.randomBytes(8).toString('hex');
  const timer = setTimeout(() => finishPhoneRequest(id, false, 'timeout'), NOTE_ANSWER_MS);
  timer.unref();
  phoneRequests.set(id, { id, phone, from: me, kind, keys, app, timer, started: now() });
  noteStats.requests[kind]++;
  sendTo(new Set([phone]), 'notification-request', { request: id, kind, keys, ...extra, from: me, by: nameOf(me) }, { trustedOnly: true });
  const what = kind === 'reply' ? `replied to a ${app} notification`
    : kind === 'action' ? `used an action on a ${app} notification`
    : keys.length > 1 ? `dismissed ${keys.length} notifications` : `dismissed a ${app} notification`;
  logOnce(`${kind} ${me} ${phone}`, `${whoName(me)} ${what} on ${nameOf(phone)}`,
    n => `${whoName(me)} sent ${nameOf(phone)} ${n} more ${REQUEST_WORDS[kind][n === 1 ? 0 : 1]} in the last minute`);
  // (1.59) never the reply's words: a notification's content never reaches the disk (only the app's name, a label)
  record('phone', kind, { req, by: me, pc: phone, what, d: { app, notifications: keys.length, ...(extra.action && { action: extra.action }) } });
  return id;
}

function finishPhoneRequest(id, ok, error) {
  const r = phoneRequests.get(id);
  if (!r) return false;
  clearTimeout(r.timer);
  phoneRequests.delete(id);
  noteStats.answers[ok ? 'ok' : error === 'timeout' ? 'timeout' : 'failed']++;
  if (!ok && error === 'timeout') {
    logOnce(`timeout ${r.from} ${r.phone}`, `${nameOf(r.phone)} didn't answer ${whoName(r.from)}'s request in time (${r.kind}, ${r.app})`,
      n => `${nameOf(r.phone)} didn't answer ${n} more of ${whoName(r.from)}'s requests in time`);
  } else if (!ok) {
    logOnce(`failed ${r.from} ${r.phone}`, `${nameOf(r.phone)} couldn't do what ${whoName(r.from)} asked (${r.kind}, ${r.app})`,
      n => `${nameOf(r.phone)} couldn't do ${n} more of ${whoName(r.from)}'s requests`);
  }
  sendTo(new Set([r.from]), 'notification-request-done', { request: id, ok, ...(!ok && { error }) }, { trustedOnly: true });
  return true;
}

// The notification a PC refers to, as "<phone>/<key>" (the id); checks that the caller may act on it.
function noteFor(req, url, phone, rawKey) {
  const me = requireAudience(req, url);
  const key = noteKey(rawKey);
  const n = phoneNotes.get(phone)?.get(key);
  if (!n || me === phone || n.at < now() - NOTE_TTL_MS) throw httpError(404, 'That notification is gone');
  return { me, key, n };
}

// POST /api/phone/notifications/{id}/reply { action, text }
async function replyPhoneNotification(req, res, [phone, rawKey], url) {
  const { me, key, n } = noteFor(req, url, phone, rawKey);
  const body = await readJson(req, { limit: NOTE_BODY_MAX });
  const unknown = Object.keys(body).filter(k => k !== 'action' && k !== 'text');
  if (unknown.length) throw httpError(400, `Can't use ${unknown.join(', ')} here`);
  if (!n.actions.some(a => a.id === body.action && a.reply)) throw httpError(400, 'action must be one of the notification\'s reply actions');
  if (typeof body.text !== 'string' || !body.text.trim()) throw httpError(400, 'text must be the reply');
  if (body.text.length > 4096) throw httpError(400, 'A reply can be at most 4096 characters');
  const request = startPhoneRequest(me, phone, 'reply', [key], { action: body.action, text: body.text.toWellFormed() }, req);
  send(res, 202, { request });
}

// POST /api/phone/notifications/{id}/action { action }
async function actPhoneNotification(req, res, [phone, rawKey], url) {
  const { me, key, n } = noteFor(req, url, phone, rawKey);
  const body = await readJson(req);
  const unknown = Object.keys(body).filter(k => k !== 'action');
  if (unknown.length) throw httpError(400, `Can't use ${unknown.join(', ')} here`);
  if (!n.actions.some(a => a.id === body.action && !a.reply)) throw httpError(400, 'action must be one of the notification\'s actions (replies use /reply)');
  const request = startPhoneRequest(me, phone, 'action', [key], { action: body.action }, req);
  send(res, 202, { request });
}

// POST /api/phone/notifications/{id}/dismiss
async function dismissPhoneNotification(req, res, [phone, rawKey], url) {
  const { me, key } = noteFor(req, url, phone, rawKey);
  const body = await readJson(req, { optional: true });
  if (Object.keys(body).length) throw httpError(400, `Can't use ${Object.keys(body).join(', ')} here`);
  const request = startPhoneRequest(me, phone, 'dismiss', [key], {}, req);
  send(res, 202, { request });
}

// POST /api/phone/notifications/dismiss { ids: ["<phone>/<key>", ...] } (one phone's, up to 100)
async function dismissPhoneNotifications(req, res, _m, url) {
  const me = requireAudience(req, url);
  const { ids, ...rest } = await readJson(req);
  if (Object.keys(rest).length) throw httpError(400, `Can't use ${Object.keys(rest).join(', ')} here`);
  if (!Array.isArray(ids) || !ids.length || ids.length > 100 || !ids.every(id => typeof id === 'string')) throw httpError(400, 'Expected {"ids": [...]} (1 to 100 notification ids)');
  const parsed = ids.map(id => /^([A-Za-z0-9_-]{8,64})\/([A-Za-z0-9._~-]{1,200})$/.exec(id));
  if (parsed.some(m => !m)) throw httpError(400, 'Each id is "<phone device id>/<key>"');
  const phones = new Set(parsed.map(m => m[1]));
  if (phones.size > 1) throw httpError(400, 'Dismiss one phone\'s notifications at a time');
  const phone = parsed[0][1];
  const list = phoneNotes.get(phone);
  const keys = [...new Set(parsed.map(m => m[2]))].filter(key => list?.has(key));
  if (!keys.length || phone === me) throw httpError(404, 'Those notifications are gone');
  const request = startPhoneRequest(me, phone, 'dismiss', keys, {}, req);
  send(res, 202, { request });
}

// POST /api/phone/requests/{id} { ok, error? }: the phone's answer, passed on to the device that asked.
async function answerPhoneRequest(req, res, [id], url) {
  const r = phoneRequests.get(id);
  const body = await readJson(req);
  if (!r || r.phone !== deviceIdOf(req, url) || !isTrusted(authOf(req))) return send(res, 404, { error: 'No such request (it may have timed out)' });
  if (typeof body.ok !== 'boolean') throw httpError(400, 'Expected {"ok": true} or {"ok": false, "error": "…"}');
  if (body.error !== undefined && typeof body.error !== 'string') throw httpError(400, 'error must be text');
  finishPhoneRequest(id, body.ok, body.ok ? undefined : noteText(body.error, 200, 'error') || 'failed');
  send(res, 204);
}

// PUT /api/devices/{id|me}/settings { phoneNotifications }: any signed-in device may set it for any device; (1.25) on,
// only a trusted one. (1.27) { appearance }: a device's own look (null: like all the devices), set by that device only.
// (1.48) { notifications: all | alerts | none }: the notifications a PC's Beam app pops up (alerts: Beam's alerts and
// the apps' only; none: nothing), set by any trusted device for any device; its app follows at once.
const NOTIFY_LEVELS = ['all', 'alerts', 'none'];
const NOTIFY_WORDS = { all: 'all its notifications', alerts: 'only alerts', none: 'no notifications' };
const notifyLevel = d => (NOTIFY_LEVELS.includes(d?.settings?.notifications) ? d.settings.notifications : 'all');
async function putDeviceSettings(req, res, [id], url) {
  const target = id ? targetDevice(id) : devices[deviceIdOf(req, url)];
  if (!target) throw httpError(400, 'X-Beam-Device-Id is required');
  if (authOf(req).work && target.id !== resolveAlias(deviceIdOf(req, url) || '')) throw httpError(403, WORK_REFUSED, { reason: 'work' }); // (1.46)
  const body = await readJson(req);
  const unknown = Object.keys(body).filter(k => k !== 'phoneNotifications' && k !== 'appearance' && k !== 'notifications');
  if (unknown.length) throw httpError(400, `Unknown device setting: ${unknown.join(', ')}`);
  if (!('phoneNotifications' in body) && !('appearance' in body) && !('notifications' in body)) throw httpError(400, 'Expected {"phoneNotifications": true|false}, {"appearance": {…}|null} or {"notifications": "all"|"alerts"|"none"}');
  if ('notifications' in body) {
    if (!NOTIFY_LEVELS.includes(body.notifications)) throw httpError(400, 'notifications must be "all", "alerts" or "none"');
    if (!isTrusted(authOf(req))) throw notTrusted('change which notifications a device shows');
    if (notifyLevel(target) !== body.notifications) {
      const next = { ...(target.settings || {}) };
      if (body.notifications === 'all') delete next.notifications; else next.notifications = body.notifications;
      target.settings = next;
      persistDevices();
      log.info(`${target.name} shows ${NOTIFY_WORDS[body.notifications]} now (set on ${whoName(deviceIdOf(req, url), 'a device')})`);
      record('settings', 'device', { req, url, pc: target.id, what: `set it to show ${NOTIFY_WORDS[body.notifications]}`, d: { notifications: body.notifications } }); // (1.59)
      // Its own app at once (as for phone notifications below).
      const own = new Set([target.id]);
      for (const c of clients) if (own.has(c.deviceId)) c.held = c.held.filter(h => h.key !== 'devices');
      sendTo(own, 'devices', { devices: deviceList() });
      broadcastDevices();
    }
    if (!('phoneNotifications' in body) && !('appearance' in body)) return send(res, 204);
  }
  if ('appearance' in body) {
    const look = cleanAppearance(body.appearance);
    if (target.id !== resolveAlias(deviceIdOf(req, url) || '')) throw httpError(403, 'A device’s own look is chosen on that device');
    if (JSON.stringify(appearanceOf(target.settings?.appearance)) !== JSON.stringify(look)) {
      const next = { ...(target.settings || {}) };
      if (look) next.appearance = look; else delete next.appearance;
      target.settings = next;
      persistDevices();
      // Its own app at once (its own windows and tray follow), as for phone notifications below.
      const own = new Set([target.id]);
      for (const c of clients) if (own.has(c.deviceId)) c.held = c.held.filter(h => h.key !== 'devices');
      sendTo(own, 'devices', { devices: deviceList() });
      broadcastDevices();
    }
    if (!('phoneNotifications' in body)) return send(res, 204);
  }
  if (typeof body.phoneNotifications !== 'boolean') throw httpError(400, 'Expected {"phoneNotifications": true|false}');
  if (body.phoneNotifications && !isTrusted(authOf(req))) throw notTrusted('turn on phone notifications');
  if (showsNotes(target.id) !== body.phoneNotifications) {
    log.info(`${target.name} ${body.phoneNotifications ? 'shows phone notifications now' : 'no longer shows phone notifications'} (set on ${whoName(deviceIdOf(req, url), 'a device')})`);
    record('settings', 'device', { req, url, pc: target.id, what: body.phoneNotifications ? 'set it to show the phone’s notifications' : 'set it to stop showing the phone’s notifications', d: { phoneNotifications: body.phoneNotifications } }); // (1.59)
  }
  const changed = showsNotes(target.id) !== body.phoneNotifications;
  target.settings = { ...(target.settings || {}), phoneNotifications: body.phoneNotifications };
  persistDevices();
  if (changed) {
    // The device itself follows at once (a PC's tray checkbox, its panel), even on a background stream: it gets the
    // new device list now. A `devices` event its streams still hold from before the change is dropped first: an
    // urgent event (the first notification) would flush it ahead of the new list, and the device would see its old
    // state for a moment. Switched off, it also drops every notification it shows. Everyone else gets the usual
    // devices event below (held on background streams).
    const own = new Set([target.id]);
    for (const c of clients) if (own.has(c.deviceId)) c.held = c.held.filter(h => h.key !== 'devices');
    if (!body.phoneNotifications) sendTo(own, 'notification-removed', { all: true });
    sendTo(own, 'devices', { devices: deviceList() });
  }
  broadcastDevices();
  send(res, 204);
}

// ---------------------------------------------------------------- the apps' settings backups (1.8.1)

// Each app keeps a copy of its own settings here (the user: "we should definetly have a way to backup setting and
// everything and restore them if needed for all computers"), sent when they change: never a sign-in or a key. One per
// install of the app (`install`, an id the install made up), the newest three per device; they go along when a
// reinstall's new device is linked to the old one, so the new install can offer to put them back. They're part of
// devices.json, so of every export and backup. Any of the owner's devices signed in for good may read them (to set a
// new PC up like an old one); a session-only sign-in may not.
const BACKUP_SETTINGS_MAX = 32 * 1024;
const BACKUPS_PER_DEVICE = 3;

function mergedBackups(...lists) {
  const seen = new Set();
  return lists.flat().filter(Boolean).sort((a, b) => b.at - a.at).filter(b => !seen.has(b.install) && seen.add(b.install)).slice(0, BACKUPS_PER_DEVICE);
}

// PUT /api/devices/me/backup { install, app: "windows" | "android", version, settings: {...} }
async function putDeviceBackup(req, res, _m, url) {
  const auth = authOf(req);
  if (auth.session) throw httpError(403, 'A sign-in for this browser session only keeps no backups');
  const d = devices[deviceIdOf(req, url)];
  if (!d) throw httpError(400, 'X-Beam-Device-Id is required');
  const body = await readJson(req, { limit: BACKUP_SETTINGS_MAX + 4096 });
  const install = typeof body.install === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.install) ? body.install : null;
  const app = ['windows', 'android'].includes(body.app) ? body.app : null;
  const ok = body.settings && typeof body.settings === 'object' && !Array.isArray(body.settings);
  if (!install || !app || !ok) throw httpError(400, 'Expected {"install": "<its id>", "app": "windows" | "android", "version", "settings": {...}}');
  if (JSON.stringify(body.settings).length > BACKUP_SETTINGS_MAX) throw httpError(413, 'Those settings are too big to keep (32 KB at most)');
  const fresh = !(d.backups || []).some(b => b.install === install);
  d.backups = mergedBackups([{ install, app, version: noteText(body.version, 20, 'version') || null, at: now(), settings: body.settings }], (d.backups || []).filter(b => b.install !== install));
  persistDevices();
  if (fresh) log.info(`${d.name}'s Beam app keeps a backup of its settings here now`);
  broadcastDevices();
  send(res, 204);
}

// GET /api/devices/{id|me}/backups: { device, name, backups: [{ install, app, version, at, settings }] }, newest first.
function getDeviceBackups(req, res, [id], url) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read backups');
  const target = id ? targetDevice(id) : devices[deviceIdOf(req, url)];
  if (authOf(req).work && target && target.id !== resolveAlias(deviceIdOf(req, url) || '')) throw httpError(403, WORK_REFUSED, { reason: 'work' }); // (1.46)
  if (!target) throw httpError(400, 'X-Beam-Device-Id is required');
  send(res, 200, { device: target.id, name: target.name, backups: target.backups || [] });
}

// A device that goes away (removed, or merged into another) takes its shared notifications with it.
function dropPhoneNotes(phone) {
  if (!phoneNotes.has(phone)) return;
  const audience = audienceOf(phone);
  phoneNotes.delete(phone);
  sharingPhones.delete(phone);
  sendTo(audience, 'notification-removed', { device: phone, all: true });
}

// ---------------------------------------------------------------- remote control (1.6)
// Seeing and controlling a PC's own signed-in screen from another device. Media and input go directly between the
// two devices over Tailscale (WebRTC); the server only introduces them. It relays a few small signalling messages
// and keeps a table of sessions in memory (never on disk). Log lines name devices, machines and how a session ended,
// never what was sent. The controlled PC enforces every rule itself (its switch, its banner, the lease, the peer's
// Tailscale identity); the server adds what only it knows: who signed in and how, and the Tailscale machines it saw.
//
// Who is who:
// - the PC is its own Beam app: the Tailscale machine and Windows account that first reported "Allow remote
//   control" on (rcMachine, see rcFromPc). Only requests from there act as the PC, its address is attested from
//   there, and the PC's rc events go only to its streams from there;
// - the viewer is the sign-in that started the session (session.viewerKey): its later signals must use it, and the
//   viewer's rc events go only to its streams;
// - both must be sign-ins the user made on purpose (rcIneligible), and with Tailscale, owners' machines.

const RC_MIN_VERSION = '1.6.0';
// (1.16) A session's kind: `view` (the screen, with the mouse and keyboard on it) or `kvm` (another PC's own keyboard
// and mouse, no picture: the viewer's pointer crosses over the edge of its own screen). A kvm session never takes the
// place of someone viewing the PC (busy); someone viewing it ends a kvm session (busy), whose app asks again later.
// (1.23) `vnc`: a Linux computer's own screen sharing (its VNC server, run by its Beam for Linux), relayed by this server
// (see "control of a Linux computer").
const RC_KINDS = new Set(['view', 'kvm', 'vnc']);
const RC_KVM_MIN_VERSION = '1.12.0'; // the Beam app for Windows that takes a kvm session
const RC_LINUX_MIN_VERSION = '1.2.0'; // (1.23) the Beam for Linux that takes a vnc session
// The PC leases every 30 s; a session whose lease is this late ends.
const RC_LEASE_MS = FAST_TIMEOUTS && env.BEAM_TEST_RC_LEASE_MS ? Number(env.BEAM_TEST_RC_LEASE_MS) : 90_000;
const RC_SDP_MAX = 64 * 1024;
const RC_CANDIDATE_MAX = 256; // characters (real ones are under 200)
const RC_CANDIDATES_MAX = 20; // per signal
const RC_SIGNALS_MAX = 300; // per session
const RC_SIGNAL_BYTES_MAX = 512 * 1024; // per session, SDPs and candidates together
const RC_SIGNAL_KINDS = new Set(['offer', 'answer', 'candidates', 'restart']);
// The reasons either party may give for ending; the PC may also say the viewer isn't on its list. Anyone else
// ending a session gives stopped; the server's own reasons are revoked, lease and server.
const RC_END_REASONS = new Set(['stopped', 'declined', 'busy', 'locked', 'failed']);
const RC_PC_END_REASONS = new Set([...RC_END_REASONS, 'not-listed']);
const rcSessions = new Map(); // id -> { id, host, hostKey, viewer, viewerKey, since, state, liveSince, signals, bytes, request, timer, helper? }
const signinStreams = new Map(); // (1.57) device id -> its sign-in helper's stream { res, hash, since, version, desktop, user, ping }
const rcEnded = new Map(); // id -> { reason, host, viewer, at }: its parties get 410 for a while instead of 404
const rcStarts = new Limiter(10, 60_000); // per asking device
const rcDisables = new Limiter(10, 60_000);
const rcStats = { started: 0, refused: 0, ended: {} };

// What the PC allows: the Beam app for Windows 1.6+ (or, 1.23, Beam for Linux 1.2+) with "Allow remote control" on, tied
// to its machine, and not turned off from another device since (a disable that hasn't reached it yet).
const rcAllowed = d => (d.platform === 'windows' ? versionAtLeast(d.appVersion, RC_MIN_VERSION) : d.platform === 'work' || (d.platform === 'linux' && versionAtLeast(d.appVersion, RC_LINUX_MIN_VERSION))) // (1.46: the work agent)
  && d.status?.remoteControl === true && !d.rcDisable && Boolean(d.rcMachine);

// Every /api/rc route: a device signed in for good (a session-only sign-in on a borrowed computer can't).
function rcCaller(req, url) {
  const me = resolveAlias(deviceIdOf(req, url)); // this very request may have merged it (a browser joining its app)
  if (authOf(req)?.session || devices[me]?.temporary) {
    throw httpError(403, 'Remote control needs a device that is signed in for good, not just for this session', { reason: 'temporary' });
  }
  if (!me || !devices[me]) throw httpError(400, 'X-Beam-Device-Id is required');
  if (!windowsKeyShown(authOf(req), req)) {
    throw httpError(403, 'Remote control from the Beam app for Windows needs its device key (X-Beam-Device-Key) on every request', { reason: 'device-key' });
  }
  return me;
}

// Who may take part (start a session, or be and act as the PC): what decides is the sign-in (its token), never the
// device id it names. Either a Beam app's own sign-in (made for Windows or Android; the apps' own pages use it as
// their cookie, and the Android activity's exchange (POST /api/login) keeps it), or a browser sign-in made with something only
// the user has: the password, a pairing link or code, a sign-in approved on another device, or the master key. Never
// a browser signed in by Tailscale identity or because a Beam app runs on the same machine (any Windows account on
// that machine gets those), nor the CLI. And a Beam app's own requests (bearer) say which Windows account they come
// from (X-Beam-Profile). (1.23) Beam for Linux's sign-in counts like the Android app's.
const RC_APP_PLATFORMS = new Set(['windows', 'android', 'linux', 'work']);
const RC_EXPLICIT = new Set(['password', 'pairing', 'login-request', 'key', 'migration']);

function rcSignInOk(auth) {
  if (auth?.via === 'master') return true;
  if (auth?.via !== 'token') return false;
  const platform = tokenPlatform(auth.token);
  if (platform === 'windows') return keyBound(auth.token); // the app's own: made or used with its device key
  if (RC_APP_PLATFORMS.has(platform)) return tokenOrigin(auth.token) !== 'autopair';
  return platform === 'web' && RC_EXPLICIT.has(tokenOrigin(auth.token));
}

function rcIneligible(req, url) {
  const auth = authOf(req);
  if (!rcSignInOk(auth)) return 'sign-in';
  if (auth.source === 'bearer' && APP_PLATFORMS.has(explicitPlatform(req, url)) && !profileOf(req, url)) return 'profile';
  return null;
}

// The PC is its Beam app for Windows: the master key, or a sign-in made for Windows. (1.23) A Linux computer is its Beam
// for Linux: a sign-in made for it (not an automatic one, as for Android).
const rcPcSignIn = auth => auth?.via === 'master' || (auth?.via === 'token' && (((tokenPlatform(auth.token) === 'windows' || tokenPlatform(auth.token) === 'work') && keyBound(auth.token))
  || (tokenPlatform(auth.token) === 'linux' && tokenOrigin(auth.token) !== 'autopair')));

const RC_INELIGIBLE = {
  'sign-in': 'To control PCs from here, sign in to Beam on this device with a pairing link, an approval from another device or the password',
  profile: 'A Beam app must send X-Beam-Profile to use remote control',
  // (1.25, security review R-1)
  trusted: 'This device can’t control PCs until it’s approved: in Beam on your phone or one of your PCs, open Settings → Devices and let it (“Can control PCs and install apps”)',
  linux: 'A computer with Beam for Linux can be controlled, but it doesn’t control other devices',
  work: 'A work PC can be controlled, but it doesn’t control other devices', // (1.46)
};

// (1.25) Who may start a session (the viewer): a trusted sign-in, of the Windows app (key-bound), the Android app or a
// browser (never the CLI, nor a Linux computer: the user, 2026-10-13, the Pi is only ever controlled; 1.23 put `linux`
// in RC_APP_PLATFORMS so its agent can be the PC, which also let it start sessions). Trust replaces rcSignInOk here: that
// one took an automatic sign-in that named an app, and a browser approved later (PUT …/trust) must count.
const RC_VIEWER_PLATFORMS = new Set(['windows', 'android', 'web']);
function rcViewerIneligible(req, url, me) {
  const auth = authOf(req);
  if (auth?.work) return 'work'; // (1.46) the user: work PCs control nothing
  if (devices[me]?.platform === 'linux') return 'linux';
  if (auth?.via !== 'master') {
    const platform = tokenPlatform(auth?.token);
    if (platform === 'linux') return 'linux';
    if (!RC_VIEWER_PLATFORMS.has(platform) || (platform === 'windows' && !keyBound(auth.token))) return 'sign-in';
    if (!isTrusted(auth)) return 'trusted';
  }
  if (auth.source === 'bearer' && APP_PLATFORMS.has(explicitPlatform(req, url)) && !profileOf(req, url)) return 'profile';
  return null;
}

// With Tailscale, a machine's user must be one of this Beam's owners (when the server knows them).
const rcOwnerOk = user => !user || !owners().size || owners().has(user);

// A sign-in, to tell a session's viewer from other sign-ins naming the same device: its token, or for the master key
// its machine and Windows account.
const rcCredKey = (auth, machine, profile) => (auth?.hash ? `t:${auth.hash}` : `m:${machine || ''}|${profile || ''}`);

// A machine's Tailscale addresses, name, user and StableID, as this server knows them. `machine` is what machineOf()
// made of one of its requests: 'host' (the server's own machine) or the Tailscale address the request came from
// through tailscale serve. whois and the tailnet list add the machine's other address, its name and its user. Never
// anything a client says about itself. null when the machine isn't on Tailscale.
async function tailnetIdentity(machine) {
  const ips = new Set();
  let node = null;
  let user = null;
  let stableId = null;
  if (machine === 'host') {
    for (const [addr, e] of tsIndex) {
      if (!e.self) continue;
      ips.add(addr);
      node ||= e.name || null;
      user ||= e.user || null;
      stableId ||= e.id || null;
    }
  } else if (machine && tailscale.isTailscaleIp(machine)) {
    ips.add(machine);
    const entry = tsIndex.get(machine);
    if (entry) for (const [addr, e] of tsIndex) if (e.key === entry.key) ips.add(addr);
    const who = await Promise.race([ts.whois(machine), sleep(3000).then(() => null)]);
    for (const a of who?.ips || []) ips.add(a);
    node = who?.node || entry?.name || null;
    user = who?.login || entry?.user || null;
    stableId = who?.stableId || entry?.id || null;
  }
  const list = [...ips].filter(a => tailscale.isTailscaleIp(a));
  const ip4 = list.find(a => net.isIPv4(a)) || null;
  const ip6 = list.find(a => net.isIPv6(a)) || null;
  return ip4 || ip6 ? { ip4, ip6, node, user, stableId } : null;
}

// Is this request the PC's own app (rcMachine: its machine and Windows account, from an eligible sign-in)? The same
// Tailscale node at a new address (the same whois StableID) still is, and the PC follows it there.
async function rcFromPc(device, req, url) {
  const m = device?.rcMachine;
  if (!m || rcIneligible(req, url) || !rcPcSignIn(authOf(req)) || profileOf(req, url) !== m.profile) return false;
  const machine = machineOf(req);
  if (!machine) return false;
  if (machine === m.machine) return true;
  if (machine === 'host' || m.machine === 'host' || !m.node || !tailscale.isTailscaleIp(machine)) return false;
  const who = await Promise.race([ts.whois(machine), sleep(3000).then(() => null)]);
  if (!who?.stableId || who.stableId !== m.node || device.rcMachine !== m) return false;
  device.rcMachine = { ...m, machine };
  persistDevices();
  log.info(`${device.name}'s remote control follows its Tailscale machine to ${machine}`);
  return true;
}

function rcNotFromPc(device, req) {
  const ip = clientIp(req);
  logOnce(`rc-machine ${device.id} ${ip}`, `Refused a remote control request as ${device.name} from another machine or Windows account (${ip})`,
    n => `Refused ${n} more remote control request${n === 1 ? '' : 's'} as ${device.name} from another machine or Windows account`);
  return httpError(403, `Only ${device.name}'s own Beam app (its machine and Windows account) may do that`, { reason: 'machine' });
}

// The first "Allow remote control: on" that the PC's own app reports ties remote control to its machine and Windows
// account (rcMachine). Without that, the PC can't be controlled.
async function rcBind(device, req, url) {
  const machine = machineOf(req);
  const profile = profileOf(req, url);
  let why = rcIneligible(req, url) === 'sign-in' || !rcPcSignIn(authOf(req)) ? 'from a sign-in that isn\'t the Beam app\'s own'
    : authOf(req)?.source !== 'bearer' || !APP_PLATFORMS.has(explicitPlatform(req, url)) ? 'not from the Beam app itself'
    : !profile ? 'without X-Beam-Profile'
    : machine !== 'host' && !tailscale.isTailscaleIp(machine) ? 'not through Tailscale' : null;
  if (!why) {
    const at = await tailnetIdentity(machine);
    if (!at) why = 'not through Tailscale';
    else if (!rcOwnerOk(at.user) && !device.work) why = `from the Tailscale account ${at.user}, which isn't one of this Beam's owners`; // (1.46: a work PC's machine is tagged)
    else if (!device.rcMachine) {
      device.rcMachine = { machine, profile, node: at.stableId || null, at: now() };
      log.info(`${device.name}'s remote control is tied to its Beam app on ${at.node || 'its machine'} (${machine === 'host' ? 'this server' : machine})`);
      return;
    }
  }
  if (why) {
    logOnce(`rc-bind ${device.id}`, `${device.name} turned on "Allow remote control" ${why}: it can't be controlled`,
      n => `${device.name} reported "Allow remote control" ${n} more time${n === 1 ? '' : 's'} without being able to be controlled`);
  }
}

const rcSessionList = () => [...rcSessions.values()].map(x => ({ id: x.id, host: x.host, viewer: x.viewer, since: x.since, state: x.state, kind: x.kind }));

// rc-sessions, for every device's UI ("Desktop is being controlled from Robin Laptop · End"): not urgent (a
// background stream holds only the latest), and never to session-only sign-ins.
let rcSessionsTimer = null;
function broadcastRcSessions() {
  clearTimeout(rcSessionsTimer);
  rcSessionsTimer = setTimeout(() => broadcast('rc-sessions', { sessions: rcSessionList() }, null, c => !c.temporary), 300);
}

const streamOpen = c => !c.res.writableEnded && !c.res.destroyed;
const rcEventText = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
// The PC's own app streams: its device, from its rcMachine, with an eligible sign-in.
const rcPcStream = (c, pc) => c.deviceId === pc.id && c.rcOk && c.rcPc && Boolean(pc.rcMachine) && c.machine === pc.rcMachine.machine && c.profile === pc.rcMachine.profile;

// rc events to the PC: urgent, to its own app streams only.
function sendToPc(pcId, event, data) {
  const pc = devices[pcId];
  if (!pc) return;
  const msg = rcEventText(event, data);
  for (const c of clients) {
    if (!streamOpen(c) || !rcPcStream(c, pc)) continue;
    c.events++;
    writeTo(c, msg);
  }
}

// rc events to the viewer: urgent, to the streams of the sign-in that started the session only.
function sendToViewer(session, event, data) {
  const msg = rcEventText(event, data);
  for (const c of clients) {
    if (!streamOpen(c) || c.deviceId !== session.viewer || c.credKey !== session.viewerKey || !c.rcKey) continue;
    c.events++;
    writeTo(c, msg);
  }
}

function armRcLease(session) {
  clearTimeout(session.timer);
  session.timer = setTimeout(() => endRcSession(session, 'lease'), RC_LEASE_MS);
  session.timer.unref();
}

const rcDuration = ms => (ms < 60e3 ? `${Math.max(1, Math.round(ms / 1000))} s` : ms < 3600e3 ? `${Math.round(ms / 60e3)} min` : `${(ms / 3600e3).toFixed(1)} h`);

// Ends a session: both parties hear it at once (rc-end), and its lease and signals answer 410 from then on.
function endRcSession(session, reason, by = null, detail = '') {
  if (rcSessions.get(session.id) !== session) return;
  rcSessions.delete(session.id);
  clearTimeout(session.timer);
  rcEnded.set(session.id, { reason, host: session.host, viewer: session.viewer, at: now() });
  for (const [id, e] of rcEnded) {
    if (rcEnded.size <= 200 && now() - e.at < 10 * 60e3) break;
    rcEnded.delete(id);
  }
  rcStats.ended[reason] = (rcStats.ended[reason] || 0) + 1;
  // (1.23) A Linux computer's own words on why it stopped ("wayvnc isn't installed") go to the viewer too: it has no
  // other way to say.
  const data = { id: session.id, reason, from: by, by: by ? nameOf(by) : null, ...(session.kind === 'vnc' && detail && { detail }) };
  sendToPc(session.host, 'rc-end', data);
  if (session.helper) signinSend(session.host, 'rc-end', data); // (1.57)
  sendToViewer(session, 'rc-end', data);
  if (session.relay) vncShut(session, reason);
  const how = (by ? `${reason}, by ${whoName(by)}` : reason) + (detail ? `: ${detail}` : '');
  if (session.kind === 'kvm') {
    log.info(session.state === 'live'
      ? `${whoName(session.viewer)}'s keyboard and mouse stopped reaching ${nameOf(session.host)} after ${rcDuration(now() - session.liveSince)} (${how})`
      : `${whoName(session.viewer)}'s request to share its keyboard and mouse with ${nameOf(session.host)} ended (${how})`);
  } else {
    log.info(session.state === 'live'
      ? `${whoName(session.viewer)} stopped controlling ${nameOf(session.host)} after ${rcDuration(now() - session.liveSince)} (${how})`
      : `${whoName(session.viewer)}'s request to control ${nameOf(session.host)} ended (${how})`);
  }
  if (session.audit) { // (1.59)
    const live = session.state === 'live';
    record('control', 'ended', {
      ...(by && { by }), pc: session.host, ref: session.audit.seq,
      what: live ? `${session.kind === 'kvm' ? 'keyboard and mouse sharing' : 'control'} ended after ${rcDuration(now() - session.liveSince)} (${reason})` : `the request ended before it started (${reason})`,
      d: { reason, live, ...(live && { ms: now() - session.liveSince }), ...(detail && { detail }) },
    });
  }
  broadcastRcSessions();
  if (session.state === 'live') writeAlive(); // (1.53) for a deploy waiting on it
}

// Ends every session these devices are part of (removed, signed out, merged away), or every session.
function endRcSessionsOf(ids, reason, by = null) {
  const set = new Set(ids);
  for (const x of [...rcSessions.values()]) if (set.has(x.host) || set.has(x.viewer)) endRcSession(x, reason, by);
  cmdStopOf(r => set.has(r.pc) || set.has(r.by), 'Its device was removed or signed out', 'revoked'); // (1.32)
}

function endAllRcSessions(reason, by = null) {
  for (const x of [...rcSessions.values()]) endRcSession(x, reason, by);
  cmdStopOf(() => true, 'Beam stopped or moved, so the command was stopped', 'server'); // (1.32)
}

// Sign-ins revoked one by one (signed out, expired) end only the sessions they take part in: as the viewer, the
// sign-in that started it; as the PC, the sign-in its app acts with (before the PC has acted: any Windows sign-in of
// that PC). Removing a device, signing out the others or a merge end all of a device's sessions (endRcSessionsOf).
function endRcSessionsOfTokens(hashes, records) {
  const keys = new Set(hashes.map(h => `t:${h}`));
  const pcs = new Set(records.filter(t => t.device && tokenPlatform(t) === 'windows').map(t => resolveAlias(t.device)));
  for (const x of [...rcSessions.values()]) {
    if (keys.has(x.viewerKey) || (x.hostKey ? keys.has(x.hostKey) : pcs.has(x.host))) endRcSession(x, 'revoked');
  }
  cmdStopOf(r => keys.has(r.key) || pcs.has(r.pc), 'A sign-in it needs was revoked', 'revoked'); // (1.32)
}

// The PC accepted (its first lease or signal).
function rcLive(session) {
  if (session.state === 'live') return;
  session.state = 'live';
  session.liveSince = now();
  log.info(session.kind === 'kvm' ? `${whoName(session.viewer)}'s keyboard and mouse can reach ${nameOf(session.host)}` : `${whoName(session.viewer)} is controlling ${nameOf(session.host)}`);
  broadcastRcSessions();
  writeAlive(); // (1.53) for a deploy waiting on it
}

// The PC's own switch, as its own app reports it. Off: its sessions end, and a pending disable is done with. On
// while a disable is pending: it hears that again.
function rcSwitchReported(device, was) {
  const on = device.status?.remoteControl === true;
  if (!on) {
    delete device.rcDisable;
    for (const x of [...rcSessions.values()]) if (x.host === device.id) endRcSession(x, 'revoked', device.id);
    cmdStopOf(r => r.pc === device.id, `Remote control was turned off on ${device.name}`, 'off'); // (1.32)
  } else if (device.rcDisable) {
    sendTo(new Set([device.id]), 'rc-disable', { from: device.rcDisable.from, by: whoName(device.rcDisable.from) });
  }
  if (on !== was) log.info(`${device.name} ${on ? 'allows remote control now' : 'no longer allows remote control'}`);
}

// PUT /api/devices/me/status with remoteControl or locked: only the PC's own app may change them once remote
// control is tied to it, and its first "on" ties it.
async function rcStatusFrom(device, req, url, changes) {
  if (changes.remoteControl === undefined && changes.locked === undefined && changes.commands === undefined) return; // (1.32: commands too)
  if (device.rcMachine && !(await rcFromPc(device, req, url))) throw rcNotFromPc(device, req);
}

// A PC's app connecting: it hears a pending disable, and requests it may have missed while it was away.
function rcOnConnect(c) {
  const device = devices[c.deviceId];
  if (!device) return;
  const write = (event, data) => {
    c.events++;
    writeTo(c, rcEventText(event, data));
  };
  if (device.rcDisable) write('rc-disable', { from: device.rcDisable.from, by: whoName(device.rcDisable.from) });
  if (!rcPcStream(c, device)) return;
  for (const x of rcSessions.values()) if (x.host === c.deviceId && x.state === 'requested' && !x.helper) write('rc-request', x.request);
}

// The session `id` for one of its parties (with hostOnly: for the PC): 410 once it has ended, else 404.
function rcSessionOf(id, me, { hostOnly = false } = {}) {
  const session = rcSessions.get(id);
  if (session && (session.host === me || (!hostOnly && session.viewer === me))) return session;
  const ended = !session && rcEnded.get(id);
  if (ended && (ended.host === me || (!hostOnly && ended.viewer === me))) {
    throw httpError(410, 'That remote control session has ended', { reason: ended.reason });
  }
  throw httpError(404, 'No such remote control session');
}

// Still the same session after an await? (It may have ended meanwhile.)
function rcStillOn(session) {
  if (rcSessions.get(session.id) === session) return session;
  throw httpError(410, 'That remote control session has ended', { reason: rcEnded.get(session.id)?.reason || 'stopped' });
}

function rcRefused(me, pc, reason, message, status = 409) {
  rcStats.refused++;
  logOnce(`rc-refused ${reason} ${me} ${pc.id}`, `Refused remote control of ${pc.name} for ${whoName(me)}: ${message}`,
    n => `Refused remote control of ${pc.name} for ${whoName(me)} ${n} more time${n === 1 ? '' : 's'} (${reason})`);
  return httpError(status, message, { reason });
}

function rcNotAllowed(pc) {
  if (pc.platform === 'work') { // (1.46) the work agent
    if (pc.rcDisable) return `Remote control of ${pc.name} was turned off from one of your devices`;
    return `${pc.name}’s work agent isn’t connected, or hasn’t reported from its machine yet`;
  }
  if (pc.platform === 'linux') { // (1.23)
    if (!versionAtLeast(pc.appVersion, RC_LINUX_MIN_VERSION)) return `${pc.name} needs Beam for Linux ${RC_LINUX_MIN_VERSION} or later to be controlled`;
    if (pc.status?.remoteControl === true && !pc.rcDisable && !pc.rcMachine) return `${pc.name}'s remote control isn't tied to its Beam for Linux on a Tailscale machine yet`;
    return `Remote control is off on ${pc.name} (turn it on there: beam control on)`;
  }
  if (pc.platform !== 'windows') return `${pc.name} can't be controlled (only PCs with the Beam app for Windows and computers with Beam for Linux can)`;
  if (!versionAtLeast(pc.appVersion, RC_MIN_VERSION)) return `${pc.name} needs the Beam app ${RC_MIN_VERSION} or later to be controlled`;
  if (pc.status?.remoteControl === true && !pc.rcDisable && !pc.rcMachine) return `${pc.name}'s remote control isn't tied to its Beam app on a Tailscale machine yet`;
  return `Remote control is off on ${pc.name} ("Allow remote control" is turned on at that PC)`;
}

// (1.29.4) The link between a PC and its viewer for the picture's bandwidth floor across the internet (Windows 1.22.1
// rc-host.js floorNext), from their Connections speed tests, each to this Beam: the smaller of the PC's upload and the
// viewer's download, in Mbit/s. A stand-in for the way between them (the same when one of them is this server's
// machine, whose own test is loopback: no limit of its own). Only a test from the last 30 days, taken where the device
// is now (the same direct path's address, lib/tailscale.js whereOf); otherwise, or both on this machine: null.
const RC_LINK_MAX_AGE = 30 * 86400e3;
function rcLinkMbps(viewer, pc) {
  const side = (d, dir) => {
    const t = d && tailscaleOf(d);
    const f = t?.ip && tsFacts.get(t.ip);
    if (!f) return null;
    if (f.self) return Infinity;
    const key = tsIndex.get(t.ip)?.key || t.ip;
    const s = Object.values(devices).filter(x => { const o = tailscaleOf(x); return o?.ip && (tsIndex.get(o.ip)?.key || o.ip) === key; })
      .map(x => x.speed).filter(x => isPlainObject(x) && Number.isFinite(x.at)).sort((a, b) => b.at - a.at)[0]; // (the machine's latest, as Connections shows)
    if (!s || !f.where || s.where !== f.where || now() - s.at > RC_LINK_MAX_AGE || !(s[dir] > 0)) return null;
    return s[dir];
  };
  const down = side(viewer, 'down'), up = side(pc, 'up');
  const mbps = down != null && up != null ? Math.min(down, up) : null;
  return Number.isFinite(mbps) && mbps > 0 ? mbps : null;
}

// POST /api/rc/sessions { device, kind? }: the caller (the viewer) asks to see and control that PC, or (kind kvm, 1.16)
// to work it with the viewer's own keyboard and mouse.
async function startRemoteControl(req, res, _m, url) {
  const me = rcCaller(req, url);
  const why = rcViewerIneligible(req, url, me);
  if (why) throw httpError(403, RC_INELIGIBLE[why], { reason: why });
  if (rcStarts.blocked(me)) {
    throw Object.assign(httpError(429, 'Too many remote control requests; try again in a minute'), { headers: { 'Retry-After': String(rcStarts.retryAfter(me)) } });
  }
  rcStarts.hit(me);
  const body = await readJson(req);
  if (typeof body.device !== 'string' || !body.device) throw httpError(400, 'Expected {"device": "<the PC\'s device id>"}');
  if (body.kind !== undefined && !RC_KINDS.has(body.kind)) throw httpError(400, 'kind must be view, kvm or vnc');
  const kind = RC_KINDS.has(body.kind) ? body.kind : 'view';
  const pc = devices[resolveAlias(body.device)];
  if (!pc) throw httpError(404, 'No such device');
  // (1.50, the work agent 1.4) one of a work PC's Remote Desktop sessions (its id, as its status `screens` lists it)
  let screen;
  if (body.screen !== undefined && body.screen !== null) {
    if (!Number.isInteger(body.screen) || body.screen < 0 || body.screen > 65535) throw httpError(400, 'screen must be a session number (0-65535)');
    if (kind !== 'vnc' || pc.platform !== 'work') throw httpError(400, 'screen is for a work PC’s sessions');
    const known = pc.status?.screens;
    if (Array.isArray(known) && !known.some(x => x.id === body.screen && x.state === 'active')) throw httpError(409, `That session on ${pc.name} isn’t active now (disconnected or signed out)`, { reason: 'no-session' });
    screen = body.screen;
  }
  const viewer = devices[me];
  const auth = authOf(req);
  const key = KEY;
  const check = () => {
    if (pc.id === me) throw rcRefused(me, pc, 'self', "A device can't control itself");
    // (1.57) A PC of the user's at its lock or sign-in screen whose sign-in helper is connected: the helper shows that
    // screen through VNC (the viewer moves over, as for a Linux computer), until the PC is signed in.
    const viaHelper = pc.platform === 'windows' && signinServes(pc);
    if (viaHelper && kind === 'kvm') throw rcRefused(me, pc, 'locked', `${pc.name} is locked`);
    // (1.23) A Linux computer shares its screen through VNC: the PCs' viewer (the Windows app's viewer window always
    // opens it) moves over to the VNC one when it hears this.
    if (viaHelper && kind !== 'vnc') throw httpError(409, `${pc.name} is at its sign-in screen: sign in through its sign-in helper`, { reason: 'vnc' });
    if ((pc.platform === 'linux' || pc.platform === 'work') && kind !== 'vnc') throw httpError(409, `${pc.name} shares its screen through VNC`, { reason: 'vnc' }); // (1.46: work too)
    if (kind === 'vnc' && pc.platform === 'windows' && !viaHelper && signinOnline(pc)) {
      throw httpError(409, `${pc.name} is signed in and unlocked: Control works as usual`, { reason: 'unlocked' });
    }
    if (kind === 'vnc' && pc.platform !== 'linux' && pc.platform !== 'work' && !viaHelper) throw httpError(400, 'kind vnc is for computers with Beam for Linux, work PCs, and PCs whose sign-in helper shows their sign-in screen');
    if (!rcAllowed(pc)) throw rcRefused(me, pc, 'not-allowed', rcNotAllowed(pc));
    if (kind === 'kvm' && !versionAtLeast(pc.appVersion, RC_KVM_MIN_VERSION)) {
      throw rcRefused(me, pc, 'old-app', `${pc.name} needs the Beam app ${RC_KVM_MIN_VERSION} or later to take another device's keyboard and mouse`);
    }
    if (pc.status?.locked === true && !viaHelper) throw rcRefused(me, pc, 'locked', `${pc.name} is locked: use Remote Desktop`);
    if (!appOnline(pc.id) && !viaHelper) throw rcRefused(me, pc, 'offline', `${pc.name} isn't connected to Beam right now`);
    const running = [...rcSessions.values()].find(x => x.host === pc.id);
    // What makes way: the same viewer's own session of the same kind (it reloaded, or its link came back), and a kvm
    // session for anyone viewing the PC. A kvm session never ends someone viewing it.
    if (running && !(running.viewer === me && running.kind === kind) && !(kind === 'view' && running.kind === 'kvm')) {
      throw rcRefused(me, pc, 'busy', running.kind === 'kvm' ? `${pc.name} is using ${whoName(running.viewer)}'s keyboard and mouse`
        : `${pc.name} is being controlled from ${whoName(running.viewer)}`);
    }
    return { running, viaHelper };
  };
  check();
  // Where both are on the tailnet, as this server saw them: the viewer on this very request, the PC where its app is.
  const machine = machineOf(req);
  // (1.29.4: and a fresh look at where both are, for rcLinkMbps, in the same time)
  const [you, host] = await Promise.all([tailnetIdentity(machine), tailnetIdentity(pc.rcMachine.machine), Promise.race([refreshTailnet(), sleep(1000)])]);
  // Things may have changed while whois answered: the viewer removed, merged away or signed out; the PC too.
  if (devices[me] !== viewer || (auth.via === 'token' ? !tokenStore.tokens[auth.hash] : KEY !== key)) {
    throw httpError(401, 'This device was signed out or removed meanwhile');
  }
  if (devices[pc.id] !== pc) throw httpError(404, 'No such device');
  const { running, viaHelper } = check();
  const stillWhy = rcViewerIneligible(req, url, me); // (2026-11-05: its trust may have been taken away while whois answered)
  if (stillWhy) throw httpError(403, RC_INELIGIBLE[stillWhy], { reason: stillWhy });
  if (!you) throw rcRefused(me, pc, 'no-tailscale', 'This device has no Tailscale address the server knows: connect to Beam through Tailscale');
  if (!rcOwnerOk(you.user)) throw rcRefused(me, pc, 'not-owner', `This device's Tailscale account (${you.user}) isn't one of this Beam's owners`, 403);
  if (!host) throw rcRefused(me, pc, 'no-tailscale', `${pc.name} has no Tailscale address the server knows`);
  if (!rcOwnerOk(host.user) && !pc.work) throw rcRefused(me, pc, 'not-owner', `${pc.name}'s Tailscale account (${host.user}) isn't one of this Beam's owners`); // (1.46: a work PC's is tagged)
  // The same viewer again (it reloaded) makes way; a kvm session makes way for someone viewing the PC (busy: its app
  // asks again later).
  if (running) endRcSession(running, running.kind === 'kvm' && kind === 'view' ? 'busy' : 'stopped', me);
  const id = crypto.randomBytes(8).toString('hex');
  const session = {
    id, kind, host: pc.id, viewer: me, viewerKey: rcCredKey(auth, machine, profileOf(req, url)),
    since: now(), state: 'requested', liveSince: 0, signals: 0, bytes: 0, timer: null,
    ...(viaHelper && { helper: true }), // (1.57) served by the PC's sign-in helper
  };
  // by: the name the viewer chose for itself. viewer.node, .user and .ip: what Tailscale and the request confirm.
  const ip = clientIp(req);
  session.request = {
    id, from: me, by: nameOf(me), at: session.since,
    viewer: { ip: tailscale.isTailscaleIp(ip) ? ip : you.ip4 || you.ip6, ip4: you.ip4, ip6: you.ip6, node: you.node, user: you.user, platform: viewer.platform || null },
    ...(kind !== 'view' && { kind }),
    ...(screen !== undefined && { screen }), // (1.50)
  };
  const link = kind === 'view' ? rcLinkMbps(viewer, pc) : null;
  if (link) session.request.link = link;
  rcSessions.set(id, session);
  armRcLease(session);
  rcStats.started++;
  if (viaHelper) {
    session.request.signin = true; // (1.57)
    // the viewer's Tailscale machine as the PC's app pins its list (StableID): the helper checks it there
    if (you.stableId) session.request.viewer.stableId = you.stableId;
    signinSend(pc.id, 'rc-request', session.request);
  } else sendToPc(pc.id, 'rc-request', session.request);
  const where = `from ${you.node || 'a Tailscale machine'}, ${session.request.viewer.ip}${you.user ? `, ${you.user}` : ''}`;
  const which = screen !== undefined ? ` (${pc.status?.screens?.find(x => x.id === screen)?.user || `session ${screen}`}’s Remote Desktop)` // (1.50)
    : viaHelper ? ' (its sign-in screen, through its sign-in helper)' : ''; // (1.57)
  log.info(kind === 'kvm' ? `${whoName(me)} asked to share its keyboard and mouse with ${pc.name} (${where})` : `${whoName(me)} asked to control ${pc.name}${which} (${where})`);
  session.audit = record('control', 'start', { // (1.59)
    req, url, by: me, pc: pc.id,
    what: kind === 'kvm' ? 'asked to share its keyboard and mouse with it' : viaHelper ? 'asked to control its sign-in screen (sign in from afar)'
      : screen !== undefined ? 'asked to control one of its Remote Desktop sessions' : 'asked to control it',
    d: { kind, ...(viaHelper && { signin: true }), ...(screen !== undefined && { screen, user: pc.status?.screens?.find(x => x.id === screen)?.user || null }) },
  });
  broadcastRcSessions();
  send(res, 201, { id, host: { id: pc.id, name: pc.name, ip4: host.ip4, ip6: host.ip6 }, you: { ip4: you.ip4, ip6: you.ip6 } });
}

function rcCandidate(c, i) {
  const bad = () => httpError(400, `candidates[${i}] must be {"candidate" (at most ${RC_CANDIDATE_MAX} characters), "sdpMid", "sdpMLineIndex", "usernameFragment"?}`);
  if (!isPlainObject(c) || typeof c.candidate !== 'string' || c.candidate.length > RC_CANDIDATE_MAX) throw bad();
  if (c.sdpMid != null && (typeof c.sdpMid !== 'string' || c.sdpMid.length > 64)) throw bad();
  if (c.sdpMLineIndex != null && !(Number.isInteger(c.sdpMLineIndex) && c.sdpMLineIndex >= 0 && c.sdpMLineIndex < 100)) throw bad();
  if (c.usernameFragment != null && (typeof c.usernameFragment !== 'string' || c.usernameFragment.length > 256)) throw bad();
  return {
    candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null,
    ...(c.usernameFragment != null && { usernameFragment: c.usernameFragment }),
  };
}

// POST /api/rc/sessions/{id}/signal { kind, sdp?, candidates? }: relayed to the other party only (rc-signal). The
// PC offers first; the viewer answers; both trickle candidates and may ask for an ICE restart.
async function signalRemoteControl(req, res, [id], url) {
  const me = rcCaller(req, url);
  const body = await readJson(req, { limit: RC_SDP_MAX + 32 * 1024 });
  const session = rcSessionOf(id, me);
  const fromPc = me === session.host;
  if (fromPc) {
    if (!(await rcFromPc(devices[session.host], req, url))) throw rcNotFromPc(devices[session.host], req);
    session.hostKey = rcCredKey(authOf(req), machineOf(req), profileOf(req, url));
  } else if (rcCredKey(authOf(req), machineOf(req), profileOf(req, url)) !== session.viewerKey) {
    throw httpError(404, 'No such remote control session'); // the device, but not the sign-in that started it
  }
  rcStillOn(session);
  if (!RC_SIGNAL_KINDS.has(body.kind)) throw httpError(400, 'kind must be offer, answer, candidates or restart');
  if (body.kind === 'offer' && !fromPc) throw httpError(400, 'Only the PC sends offers');
  if (body.kind === 'answer' && fromPc) throw httpError(400, 'Only the viewer answers');
  if (!fromPc && session.state === 'requested') throw httpError(409, `${nameOf(session.host)} hasn't accepted yet`, { reason: 'waiting' });
  const out = { id, from: me, kind: body.kind };
  if (body.kind === 'offer' || body.kind === 'answer') {
    if (typeof body.sdp !== 'string' || !body.sdp) throw httpError(400, 'sdp is required');
    if (Buffer.byteLength(body.sdp) > RC_SDP_MAX) throw httpError(413, 'The SDP is over 64 KB');
    out.sdp = body.sdp;
  } else if (body.kind === 'candidates') {
    if (!Array.isArray(body.candidates) || !body.candidates.length || body.candidates.length > RC_CANDIDATES_MAX) {
      throw httpError(400, `candidates must be a list of 1 to ${RC_CANDIDATES_MAX}`);
    }
    out.candidates = body.candidates.map(rcCandidate);
  }
  const bytes = Buffer.byteLength(out.sdp || '') + (out.candidates ? Buffer.byteLength(JSON.stringify(out.candidates)) : 0);
  if (session.signals >= RC_SIGNALS_MAX || session.bytes + bytes > RC_SIGNAL_BYTES_MAX) {
    throw httpError(429, `At most ${RC_SIGNALS_MAX} signals and ${RC_SIGNAL_BYTES_MAX / 1024} KB a session`, { reason: 'signals' });
  }
  session.signals++;
  session.bytes += bytes;
  if (fromPc) {
    rcLive(session);
    sendToViewer(session, 'rc-signal', out);
  } else {
    sendToPc(session.host, 'rc-signal', out);
  }
  send(res, 204);
}

// POST /api/rc/sessions/{id}/lease: the PC's own app, as soon as it has accepted (its banner is up) and every 30 s
// while the session lasts. Anything but 200 means it is over.
async function leaseRemoteControl(req, res, [id], url) {
  const me = rcCaller(req, url);
  await readJson(req, { optional: true });
  const session = rcSessionOf(id, me, { hostOnly: true });
  if (!(await rcFromPc(devices[session.host], req, url))) throw rcNotFromPc(devices[session.host], req);
  rcStillOn(session);
  session.hostKey = rcCredKey(authOf(req), machineOf(req), profileOf(req, url));
  armRcLease(session);
  rcLive(session);
  send(res, 200, { ok: true });
}

// POST /api/rc/sessions/{id}/end { reason? }: either party, or any other signed-in device (Settings: End). Only
// the PC's own app may say not-listed; only the parties (as themselves) give reasons at all.
async function endRemoteControl(req, res, [id], url) {
  const me = rcCaller(req, url);
  const body = await readJson(req, { optional: true });
  if (body.reason !== undefined && !RC_PC_END_REASONS.has(body.reason)) throw httpError(400, `reason must be one of: ${[...RC_PC_END_REASONS].join(', ')}`);
  const session = rcSessions.get(id);
  if (!session) {
    if (rcEnded.has(id)) return send(res, 204); // over already
    throw httpError(404, 'No such remote control session');
  }
  let reason = 'stopped';
  let party = false;
  if (body.reason && me === session.host && (await rcFromPc(devices[session.host], req, url))) { reason = body.reason; party = true; }
  else if (body.reason && me === session.viewer && RC_END_REASONS.has(body.reason)
    && rcCredKey(authOf(req), machineOf(req), profileOf(req, url)) === session.viewerKey) { reason = body.reason; party = true; }
  // (1.7.3) Why its own check hung up, from the session's viewer or PC: for the log, as kinds only. The log never holds
  // an address a session used, so anything shaped like one is left out.
  const detail = party && typeof body.detail === 'string'
    ? statusText(body.detail).replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<address>').replace(/\b[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b/gi, '<address>').slice(0, 160)
    : '';
  endRcSession(session, reason, me, detail); // a no-op if it ended meanwhile
  send(res, 204);
}

// GET /api/rc/sessions: the sessions going on, for every device's UI.
function listRemoteControl(req, res, _m, url) {
  rcCaller(req, url);
  send(res, 200, { sessions: rcSessionList() });
}

// POST /api/rc/disable { device }: any signed-in device turns a PC's "Allow remote control" off (never on: only the
// PC itself can). Its sessions end at once. The PC hears rc-disable now, and again whenever it connects or reports
// the switch on, until its own app reports it off.
async function disableRemoteControl(req, res, _m, url) {
  const me = rcCaller(req, url);
  if (rcDisables.blocked(me)) {
    throw Object.assign(httpError(429, 'Too many requests; try again in a minute'), { headers: { 'Retry-After': String(rcDisables.retryAfter(me)) } });
  }
  rcDisables.hit(me);
  const body = await readJson(req);
  if (typeof body.device !== 'string' || !body.device) throw httpError(400, 'Expected {"device": "<the PC\'s device id>"}');
  const pc = devices[resolveAlias(body.device)];
  if (!pc) throw httpError(404, 'No such device');
  for (const x of [...rcSessions.values()]) if (x.host === pc.id) endRcSession(x, 'revoked', me);
  if (pc.status?.remoteControl === true && !pc.rcDisable) {
    pc.rcDisable = { at: now(), from: me };
    persistDevices();
    broadcastDevices();
  }
  sendTo(new Set([pc.id]), 'rc-disable', { from: me, by: nameOf(me) });
  log.info(`${whoName(me)} turned off remote control on ${pc.name}`);
  record('switch', 'off', { req, url, by: me, pc: pc.id, what: 'turned off remote control on it', d: { switch: 'remoteControl' } }); // (1.59)
  send(res, 202, {});
}

// ---------------------------------------------------------------- sign in from afar (1.57)
// The user, 2026-12-15: "i dont want the work agent itself, just the abilitiy to sign on to my computers when they are
// locked" (and, asked, after a restart too). A PC of his own may run Beam's sign-in helper (BeamSignIn.exe, a Windows
// service next to its Beam app). It shows the screen only while the PC is at its lock or sign-in screen, through the
// VNC relay below, as part of that same device: never a device of its own, nothing hidden. Its sign-in (scope `signin`)
// is made by the PC's own app (POST /api/devices/me/signin) and is good only for the helper's routes (signinRoute),
// from the PC's own Tailscale machine. Plan: Beam-dev\plan\signin-1215.md.

const SIGNIN_APP_MIN = '1.45.0'; // the Windows app that can turn it on
const SIGNIN_EXE = 'BeamSignIn.exe';
const SIGNIN_PING_MS = FAST_TIMEOUTS ? 1000 : 25_000;
const SIGNIN_DESKTOPS = new Set(['winlogon', 'default', 'other', 'none']);
const signinTurnedOn = new Limiter(10, 60_000);

const signinTokenOf = id => Object.entries(tokenStore.tokens).find(([, t]) => t.scope === 'signin' && t.device && resolveAlias(t.device) === id) || null;
const signinOn = d => d?.platform === 'windows' && Boolean(signinTokenOf(d.id));
const signinOnline = d => signinOn(d) && signinStreams.has(d.id);
// The helper serves the PC now: its stream is up and the PC is at its lock or sign-in screen: as the helper sees it
// (`desktop` winlogon), or, before it has said, as the PC's app said last (locked) or by the app being away (after a
// restart nobody has signed in yet). Never while the helper sees someone's desktop. Allow remote control must still be
// on (rcAllowed).
// (1.59.1) Helpers before 1.0.2 said winlogon whenever anyone was signed in (they read the session's state as its lock
// flag), so every signed-in PC with one went through it (four of the user's PCs, 2026-12-17: Control there froze):
// their winlogon counts only with the PC's app away or saying it's locked.
const SIGNIN_READS_LOCK = '1.0.2';
const signinServes = d => {
  if (!signinOnline(d)) return false;
  const s = signinStreams.get(d.id);
  const appSaysLocked = d.status?.locked === true || !appOnline(d.id);
  if (s.desktop === 'winlogon') return versionAtLeast(s.version || '0.0.0', SIGNIN_READS_LOCK) || appSaysLocked;
  return s.desktop !== 'default' && appSaysLocked;
};

function signinView(d) {
  if (!signinOn(d)) return null;
  const s = signinStreams.get(d.id);
  return { on: true, online: Boolean(s), ...(s?.version && { version: s.version }), ...(s?.desktop && { desktop: s.desktop }), ...(typeof s?.unattended === 'boolean' && { unattended: s.unattended }) };
}

function signinDrop(id, why) {
  const s = signinStreams.get(id);
  if (!s) return;
  signinStreams.delete(id);
  clearInterval(s.ping);
  try { s.res.end(); } catch {}
  for (const x of [...rcSessions.values()]) if (x.host === id && x.helper) endRcSession(x, 'stopped', null, why);
  log.info(`${nameOf(id)}'s sign-in helper disconnected (${why})`);
  broadcastDevices();
}

function signinSend(id, event, data) {
  const s = signinStreams.get(id);
  if (!s) return false;
  try { s.res.write(rcEventText(event, data)); } catch { return false; }
  return true;
}

// POST /api/devices/me/signin: the PC's own Beam app (its machine and Windows account, a trusted sign-in, Allow remote
// control on) turns its sign-in helper on and gets the helper's sign-in, once; an older one is revoked.
async function signinTurnOn(req, res, _m, url) {
  await readJson(req, { optional: true }); // (first: a refusal before the body is read drops the app's connection)
  const me = rcCaller(req, url);
  const pc = devices[me];
  if (!isTrusted(authOf(req))) throw notTrusted('let Beam sign in to it from afar');
  if (pc.platform !== 'windows') throw httpError(400, 'Only a Windows PC with the Beam app can be signed in to from afar');
  if (!versionAtLeast(pc.appVersion, SIGNIN_APP_MIN)) throw httpError(409, `${pc.name} needs the Beam app ${SIGNIN_APP_MIN} or later`, { reason: 'old-app' });
  if (!rcAllowed(pc)) throw httpError(409, `Turn on “Allow remote control” on ${pc.name} first`, { reason: 'not-allowed' });
  if (!(await rcFromPc(pc, req, url))) throw rcNotFromPc(pc, req);
  if (signinTurnedOn.blocked(me)) {
    throw Object.assign(httpError(429, 'Too many requests; try again in a minute'), { headers: { 'Retry-After': String(signinTurnedOn.retryAfter(me)) } });
  }
  signinTurnedOn.hit(me);
  revokeTokens((h, t) => t.scope === 'signin' && t.device && resolveAlias(t.device) === me, 'its sign-in helper was set up again');
  const token = issueToken({ device: me, via: 'signin', scope: 'signin', platform: 'signin' });
  log.info(`${pc.name} turned on signing in from afar (its sign-in helper)`);
  record('switch', 'on', { req, url, by: me, pc: me, what: 'turned on signing in from afar (at the PC)', d: { switch: 'signIn' } }); // (1.59)
  broadcastDevices();
  send(res, 201, { token });
}

// DELETE /api/devices/{id}/signin: off. The PC's own app as it uninstalls the helper, or any trusted device for any
// of the PCs (as remote control can be turned off from anywhere, never on). Its sessions end.
async function signinTurnOff(req, res, [id], url) {
  const me = rcCaller(req, url);
  const pc = id === 'me' ? devices[me] : devices[resolveAlias(id)];
  if (!pc) throw httpError(404, 'No such device');
  if (!isTrusted(authOf(req))) throw notTrusted('turn off signing in from afar');
  const n = revokeTokens((h, t) => t.scope === 'signin' && t.device && resolveAlias(t.device) === pc.id, `signing in from afar was turned off by ${whoName(me)}`);
  signinDrop(pc.id, 'turned off');
  if (n) log.info(`${whoName(me)} turned off signing in from afar on ${pc.name}`);
  if (n) record('switch', 'off', { req, url, by: me, pc: pc.id, what: 'turned off signing in from afar', d: { switch: 'signIn' } }); // (1.59)
  broadcastDevices();
  send(res, 204);
}

// The helper's own requests, as the router hands them over (auth.scope === 'signin'): only these, only from the PC's
// own Tailscale machine (the one its app's remote control is tied to; the same node at a new address follows).
async function signinRoute(req, res, pathname, url, auth) {
  req.routeName = 'signin';
  const pc = devices[auth.deviceId];
  if (!pc || pc.platform !== 'windows') return send(res, 403, { error: 'This sign-in helper’s PC is gone', reason: 'signin' });
  if (!(await signinFromPc(pc, req))) {
    logOnce(`signin-machine ${pc.id} ${clientIp(req)}`, `Refused ${pc.name}'s sign-in helper from another machine (${clientIp(req)})`,
      n => `Refused ${pc.name}'s sign-in helper from another machine ${n} more time${n === 1 ? '' : 's'}`);
    return send(res, 403, { error: `Only ${pc.name} itself may use its sign-in helper’s sign-in`, reason: 'machine' });
  }
  touchToken(auth);
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  let m;
  if (method === 'GET' && pathname === '/api/signin/events') return signinEvents(req, res, pc, auth);
  if (method === 'PUT' && pathname === '/api/signin/status') return signinStatus(req, res, pc);
  if (method === 'GET' && pathname === '/api/signin/update') return send(res, 200, signinOffer() || {});
  if (method === 'GET' && pathname === '/api/signin/download') {
    const file = path.join(DIST_DIR, SIGNIN_EXE);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'No sign-in helper in dist' });
    return serveFile(req, res, file, SIGNIN_EXE, MIME.exe, false, { cache: 'no-cache' });
  }
  if (method === 'POST' && (m = /^\/api\/rc\/sessions\/([a-f0-9]{16})\/(lease|end)$/.exec(pathname))) {
    const body = await readJson(req, { optional: true });
    const session = rcSessions.get(m[1]);
    if (!session || session.host !== pc.id || !session.helper) {
      const ended = rcEnded.get(m[1]);
      if (ended && ended.host === pc.id) return m[2] === 'end' ? send(res, 204) : send(res, 410, { error: 'That remote control session has ended', reason: ended.reason });
      return send(res, 404, { error: 'No such remote control session' });
    }
    if (m[2] === 'lease') {
      session.hostKey = `t:${auth.hash}`;
      armRcLease(session);
      rcLive(session);
      return send(res, 200, { ok: true });
    }
    const reason = SIGNIN_END_REASONS.has(body.reason) ? body.reason : 'stopped';
    const detail = typeof body.detail === 'string' ? statusText(body.detail).slice(0, 160) : '';
    endRcSession(session, reason, pc.id, detail);
    return send(res, 204);
  }
  send(res, 403, { error: 'A sign-in helper’s sign-in can’t do that', reason: 'signin' });
}

// GET /api/devices/me/signin/helper: dist's helper build for the PC's own app to install (it checks the signature, in
// X-Beam-Sig with the version and SHA-256, as for its own updates).
async function signinHelperFile(req, res, _m, url) {
  const me = rcCaller(req, url);
  const pc = devices[me];
  if (pc.platform !== 'windows') throw httpError(400, 'Only a Windows PC with the Beam app can install the sign-in helper');
  if (!(await rcFromPc(pc, req, url))) throw rcNotFromPc(pc, req);
  const offer = signinOffer();
  if (!offer) throw httpError(404, 'The sign-in helper hasn’t been built on this Beam yet (signin\\build.cmd)');
  res.setHeader('X-Beam-Version', offer.version);
  res.setHeader('X-Beam-Sha256', offer.sha256);
  res.setHeader('X-Beam-Sig', offer.sig);
  log.info(`${pc.name} is downloading the sign-in helper ${offer.version} to install it`);
  return serveFile(req, res, path.join(DIST_DIR, SIGNIN_EXE), SIGNIN_EXE, MIME.exe, false, { cache: 'no-cache' });
}

// The helper says why it stopped: signed-in (the PC was signed in or unlocked: Control goes on through its app), the
// viewer isn't on the PC's list, or a failure.
const SIGNIN_END_REASONS = new Set(['stopped', 'failed', 'signed-in', 'not-listed']);

async function signinFromPc(pc, req) {
  const m = pc.rcMachine;
  const machine = machineOf(req);
  if (!m || !machine) return false;
  if (machine === m.machine) return true;
  if (machine === 'host' || m.machine === 'host' || !m.node || !tailscale.isTailscaleIp(machine)) return false;
  const who = await Promise.race([ts.whois(machine), sleep(3000).then(() => null)]);
  return Boolean(who?.stableId) && who.stableId === m.node;
}

// GET /api/signin/events: the helper's stream. It hears rc-request (a session of kind vnc that it serves), rc-end and
// signin-update; one stream per PC (a newer one replaces the older).
function signinEvents(req, res, pc, auth) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  req.socket.setNoDelay(true);
  req.socket.setTimeout(0);
  const old = signinStreams.get(pc.id);
  if (old) { signinStreams.delete(pc.id); clearInterval(old.ping); try { old.res.end(); } catch {} }
  const s = { res, hash: auth.hash, since: now(), version: null, desktop: null, user: null, ping: null };
  signinStreams.set(pc.id, s);
  s.ping = setInterval(() => {
    // revoked (turned off, the device removed, every other device signed out): the stream ends
    if (!tokenStore.tokens[s.hash]) return signinDrop(pc.id, 'its sign-in was revoked');
    try { res.write(': ping\n\n'); } catch {}
  }, SIGNIN_PING_MS);
  s.ping.unref();
  res.write(rcEventText('hello', { device: pc.id, name: pc.name, allowed: rcAllowed(pc), ...(signinOffer() && { update: signinOffer() }) }));
  for (const x of rcSessions.values()) if (x.host === pc.id && x.helper && x.state === 'requested') res.write(rcEventText('rc-request', x.request));
  res.on('close', () => {
    if (signinStreams.get(pc.id) !== s) return;
    signinStreams.delete(pc.id);
    clearInterval(s.ping);
    for (const x of [...rcSessions.values()]) if (x.host === pc.id && x.helper) endRcSession(x, 'stopped', null, 'the sign-in helper disconnected');
    broadcastDevices();
  });
  log.info(`${pc.name}'s sign-in helper connected`);
  broadcastDevices();
}

// PUT /api/signin/status { version, desktop, user? }: what the helper sees at the PC's own screen. desktop: winlogon
// (the lock screen, or the sign-in screen with nobody signed in), default (someone signed in, unlocked), other (neither
// it can tell: a UAC prompt), none (no screen session). user: who is signed in there, if anyone.
async function signinStatus(req, res, pc) {
  const body = await readJson(req);
  const s = signinStreams.get(pc.id);
  if (!s) return send(res, 409, { error: 'Open the sign-in helper’s stream first', reason: 'stream' });
  if (typeof body.version !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(body.version)) throw httpError(400, 'version must be like 1.0.0');
  if (!SIGNIN_DESKTOPS.has(body.desktop)) throw httpError(400, `desktop must be one of: ${[...SIGNIN_DESKTOPS].join(', ')}`);
  const user = typeof body.user === 'string' ? statusText(body.user).slice(0, 100) : null;
  const unattended = typeof body.unattended === 'boolean' ? body.unattended : null; // Tailscale there runs before anyone signs in
  const changed = s.version !== body.version || s.desktop !== body.desktop || s.user !== user || s.unattended !== unattended;
  if (s.version && s.version !== body.version) log.info(`${pc.name}'s sign-in helper now runs ${body.version} (was ${s.version})`);
  Object.assign(s, { version: body.version, desktop: body.desktop, user, unattended });
  if (changed) broadcastDevices();
  const offer = signinOffer();
  send(res, 200, { ...(offer && versionAtLeast(offer.version, body.version) && offer.version !== body.version && { update: offer }) });
}

// dist's helper build: { version, sha256, size, sig } from its sidecar, as the agent's.
function signinOffer() {
  const meta = readJsonQuiet(path.join(DIST_DIR, `${SIGNIN_EXE}.json`));
  if (!meta || typeof meta.version !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256 || '') || typeof meta.sig !== 'string') return null;
  if (!fs.existsSync(path.join(DIST_DIR, SIGNIN_EXE))) return null;
  return { version: meta.version, sha256: meta.sha256, size: meta.size, sig: meta.sig };
}

// ---------------------------------------------------------------- control of a Linux computer (1.23)
// A session of kind vnc: the computer's own VNC server (wayvnc, which its Beam for Linux runs on a private socket)
// relayed here between the viewer's page (noVNC) and that computer's Beam for Linux. Both open a WebSocket to
// GET /api/rc/sessions/{id}/vnc: the viewer with the sign-in that started the session (its page's cookie, from Beam's
// own pages only), the computer as itself (rcFromPc, as for leases). Bytes only, nothing kept or logged. Either side
// leaving ends the session, and the session ending closes both.

const VNC_WAIT_MS = FAST_TIMEOUTS ? 4000 : 30_000; // for the other side to join
const VNC_PING_MS = FAST_TIMEOUTS ? 1000 : 30_000; // each side is pinged; no pong in time: gone
const VNC_PENDING_MAX = 1 << 20; // what one side may send before the other is there
const VNC_FRAME_MAX = 4 << 20;
const vncStats = { relayed: 0 };

function onUpgrade(req, socket, head) {
  socket.on('error', () => {});
  vncUpgrade(req, socket, head).catch(err => {
    if (!err.status) log.error('VNC relay:', err);
    refuseUpgrade(socket, err.status || 500, err.status ? err.message : 'Server error', err.extra);
  });
}

function refuseUpgrade(socket, status, message, extra = {}) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message, ...extra });
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`);
}

async function vncUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://beam');
  const m = /^\/api\/rc\/sessions\/([a-f0-9]{16})\/vnc$/.exec(url.pathname);
  if (!m || req.method !== 'GET' || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) {
    throw httpError(400, 'Only a VNC relay (GET /api/rc/sessions/{id}/vnc) takes a WebSocket');
  }
  if (setting('movedTo')) throw httpError(410, 'Beam moved', { movedTo: setting('movedTo') });
  const ip = clientIp(req);
  const host = machineOf(req) === 'host' && !viaTrustedProxy(req);
  if (!host && badSecrets.blocked(ip)) throw httpError(429, 'Too many failed sign-ins from this address. Try again in a few minutes.');
  const auth = authOf(req);
  if (!auth) {
    if (req._authPresented && !host) badSecrets.hit(ip);
    throw httpError(401, 'Not signed in', { serverId: SERVER_ID });
  }
  // (a page of another machine of the tailnet is the same site, and WebSockets aren't held to the same origin)
  if (auth.source === 'cookie' && !originMatches(req)) throw httpError(403, 'Blocked a cross-site request', { reason: 'csrf' });
  if (auth.scope && auth.scope !== 'signin') throw httpError(403, 'This sign-in can only be used to move Beam');
  touchToken(auth);
  const me = deviceIdOf(req, url);
  const session = rcSessionOf(m[1], me);
  if (session.kind !== 'vnc') throw httpError(404, 'No such VNC session');
  let side;
  if (auth.scope === 'signin' || session.helper) {
    // (1.57) a session at a PC's sign-in screen: its sign-in helper is the PC's side, from the PC's own machine; the
    // viewer as below
    if (auth.scope === 'signin') {
      if (!session.helper || me !== session.host || !(await signinFromPc(devices[session.host], req))) throw httpError(404, 'No such remote control session');
      side = 'host';
    } else if (me !== session.host && rcCredKey(auth, machineOf(req), profileOf(req, url)) === session.viewerKey) {
      side = 'viewer';
    } else {
      throw httpError(404, 'No such remote control session');
    }
  } else if (me === session.host) {
    if (!(await rcFromPc(devices[session.host], req, url))) throw rcNotFromPc(devices[session.host], req);
    side = 'host';
  } else if (rcCredKey(auth, machineOf(req), profileOf(req, url)) === session.viewerKey) {
    side = 'viewer';
  } else {
    throw httpError(404, 'No such remote control session'); // the device, but not the sign-in that started it
  }
  rcStillOn(session);
  if (socket.destroyed) return;
  // noVNC asks for the "binary" subprotocol (a browser that asked for one fails a handshake that names none); nothing
  // else is spoken here, so nothing else is named
  const asked = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim());
  const protocol = asked.includes('binary') ? 'binary' : null;
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${ws.acceptKey(req.headers['sec-websocket-key'])}\r\n${protocol ? `Sec-WebSocket-Protocol: ${protocol}\r\n` : ''}\r\n`);
  vncJoin(session, side, socket, head);
}

function vncJoin(session, side, socket, head) {
  socket.setTimeout(0);
  socket.setNoDelay(true);
  const relay = (session.relay ||= { viewer: null, host: null, waiting: null, ping: null });
  const other = side === 'host' ? 'viewer' : 'host';
  const old = relay[side];
  const end = { side, socket, reader: new ws.FrameReader({ masked: true, max: VNC_FRAME_MAX }), alive: true, pending: [], pendingBytes: 0 };
  relay[side] = end;
  if (old) { old.replaced = true; vncCloseEnd(old, 4001, 'replaced'); } // (the same party again: the newest wins)
  const forward = payload => {
    const to = relay[other];
    if (!to) {
      end.pendingBytes += payload.length;
      if (end.pendingBytes > VNC_PENDING_MAX) return endRcSession(session, 'failed', null, `the ${other === 'host' ? 'computer' : 'viewer'} didn't join`);
      return end.pending.push(payload);
    }
    vncStats.relayed += payload.length;
    if (!to.socket.write(ws.frame(ws.OP.binary, payload)) && !end.held) {
      end.held = true; // (the other side's connection is behind: this side waits for it)
      socket.pause();
      to.socket.once('drain', () => { end.held = false; socket.resume(); });
    }
  };
  const onData = chunk => {
    let frames;
    try { frames = end.reader.push(chunk); } catch (err) {
      vncCloseEnd(end, 1002, 'protocol error');
      return endRcSession(session, 'failed', null, `the ${side === 'host' ? 'computer' : 'viewer'}'s connection broke the protocol (${err.message})`);
    }
    for (const f of frames) {
      if (rcSessions.get(session.id) !== session) return;
      if (f.opcode === ws.OP.ping) socket.write(ws.frame(ws.OP.pong, f.payload));
      else if (f.opcode === ws.OP.pong) end.alive = true;
      else if (f.opcode === ws.OP.close) {
        vncCloseEnd(end, 1000, '');
        return endRcSession(session, 'stopped', side === 'host' ? session.host : session.viewer);
      } else if (f.payload.length) forward(f.payload);
    }
  };
  socket.on('data', onData);
  socket.on('close', () => {
    if (relay[side] !== end || end.replaced) return;
    relay[side] = null;
    endRcSession(session, 'stopped', side === 'host' ? session.host : session.viewer);
  });
  if (head?.length) onData(head);
  // The other side's bytes that came first
  const there = relay[other];
  if (there?.pending.length) {
    const queued = there.pending;
    there.pending = [];
    there.pendingBytes = 0;
    for (const p of queued) socket.write(ws.frame(ws.OP.binary, p));
  }
  if (relay.viewer && relay.host) {
    clearTimeout(relay.waiting);
    relay.waiting = null;
    rcLive(session);
  } else {
    clearTimeout(relay.waiting);
    relay.waiting = setTimeout(() => endRcSession(session, 'failed', null, `the ${other === 'host' ? 'computer' : 'viewer'} didn't join`), VNC_WAIT_MS);
    relay.waiting.unref();
  }
  relay.ping ||= setInterval(() => {
    for (const e of [relay.viewer, relay.host]) {
      if (!e) continue;
      if (!e.alive) {
        vncCloseEnd(e, 1001, 'no answer');
        endRcSession(session, 'failed', null, `the ${e.side === 'host' ? 'computer' : 'viewer'} stopped answering`);
        return;
      }
      e.alive = false;
      e.socket.write(ws.frame(ws.OP.ping));
    }
  }, VNC_PING_MS);
  relay.ping.unref();
}

function vncCloseEnd(end, code, reason) {
  if (end.closing || end.socket.destroyed) return;
  end.closing = true;
  try { end.socket.end(ws.closeFrame(code, reason)); } catch {}
  setTimeout(() => end.socket.destroy(), 1000).unref();
}

// The session is over: both sides hear why (a close frame) and are let go.
function vncShut(session, reason) {
  const relay = session.relay;
  clearTimeout(relay.waiting);
  clearInterval(relay.ping);
  for (const side of ['viewer', 'host']) {
    const end = relay[side];
    relay[side] = null;
    if (end) vncCloseEnd(end, reason === 'stopped' ? 1000 : 4000, reason);
  }
}

// ---------------------------------------------------------------- live updates
// Event streams come in two modes. foreground (the default): every event goes out at once, and a ping after 25 s
// without data. background (an app that isn't on screen): only urgent events go out at once; the rest wait for
// the heartbeat (180 s) and go out together instead of its ping, so an idle phone's radio wakes about 20 times an
// hour instead of 144. Any data counts as the heartbeat. POST /api/events/poke switches a live stream's mode.

const clients = new Set(); // see events()
const PING_UNIT_MS = FAST_TIMEOUTS ? 40 : 1000; // test/server.test.js runs heartbeats 25 times faster
const STREAM_PING = { foreground: 25, background: 180 }; // seconds
const HELD_MAX = 100; // a background stream gets its held events early past this many
const PING_EVENT = 'event: ping\ndata: {}\n\n';
// Heartbeats fall on a 5 s grid, so the server wakes once for all the streams that are due together rather than
// once per stream (a heartbeat comes at most 5 s late).
const BEAT_GRID_MS = 5 * PING_UNIT_MS;

const clampPing = v => Math.min(300, Math.max(15, Math.round(v)));
const streamPing = (mode, raw) => (raw !== null && raw !== '' && Number.isFinite(Number(raw)) ? clampPing(Number(raw)) : STREAM_PING[mode]);

// What a background stream gets at once: things for its device, and things that want an answer soon. (The first
// `upload` event of an upload is urgent for its recipients too; createUpload says so when it broadcasts it.)
function urgentFor(c, event, data) {
  switch (event) {
    case 'item': return isFor(data, c.deviceId);
    case 'ring': return data.device === c.deviceId;
    case 'alert': return !data.device || data.device !== c.deviceId;
    case 'login-request': case 'login-request-done': case 'moved': return true;
    default: return false;
  }
}

// Held events that only describe the latest state replace their older copy (keeping their place at the end).
const coalesceKey = (event, data) => (event === 'devices' || event === 'rc-sessions' ? event : event === 'upload' || event === 'update' ? `${event}:${data.id}` : null);

function hold(c, event, data, msg) {
  const key = coalesceKey(event, data);
  if (key) {
    const i = c.held.findIndex(h => h.key === key);
    if (i >= 0) c.held.splice(i, 1);
  }
  c.held.push({ key, msg });
  c.heldTotal++;
  if (c.held.length > HELD_MAX) writeTo(c, '');
}

// Writes to one stream, its held events first so everything keeps its order. Every write restarts the heartbeat.
function writeTo(c, msg) {
  if (c.res.writableEnded || c.res.destroyed) return;
  // A client that stopped reading (a phone in a tunnel) would otherwise make the server buffer every event.
  if (c.res.writableLength > SSE_MAX_QUEUED) {
    log.warn(`Dropped a stalled event stream (${nameOf(c.deviceId)}): over 1 MB unread`);
    c.res.destroy();
    return;
  }
  const text = c.held.length ? c.held.map(h => h.msg).join('') + msg : msg;
  c.held = [];
  if (!text) return;
  c.res.write(text);
  c.writes++;
  c.bytes += Buffer.byteLength(text);
  c.lastWrite = now();
}

// urgent(c), when given, decides instead of urgentFor which background streams get this event at once; only(c), when
// given, which streams get it at all.
function broadcast(event, data, urgent = null, only = null) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) {
    if (c.res.writableEnded || c.res.destroyed || (only && !only(c))) continue;
    let m = msg;
    if (c.work) { // (1.46)
      const v = workView(c, event, data, false);
      if (v === null) continue;
      if (v !== data) m = `event: ${event}\ndata: ${JSON.stringify(v)}\n\n`;
    }
    c.events++;
    if (c.mode === 'background' && !(urgent ? urgent(c) : urgentFor(c, event, data))) hold(c, event, data, m);
    else writeTo(c, m);
  }
}

// Due `ping` seconds after the stream's last write: the held events if there are any, else a ping. A write since
// the timer was set moves the heartbeat on instead.
function heartbeat(c) {
  if (c.res.writableEnded || c.res.destroyed) return;
  if (now() - c.lastWrite >= c.ping * PING_UNIT_MS - BEAT_GRID_MS) writeTo(c, c.held.length ? '' : PING_EVENT);
  scheduleBeat(c);
}

function scheduleBeat(c) {
  const due = Math.ceil((c.lastWrite + c.ping * PING_UNIT_MS) / BEAT_GRID_MS) * BEAT_GRID_MS;
  clearTimeout(c.beat);
  c.beat = setTimeout(() => heartbeat(c), Math.max(0, due - now()));
  c.beat.unref();
}

// The socket gives up after 2 × ping + 30 s without any traffic (a client that vanished). TCP keepalive probes
// would only wake the far end between heartbeats, so they start after a heartbeat is due.
function setStreamTimers(c) {
  c.socket.setTimeout((2 * c.ping + 30) * PING_UNIT_MS);
  c.socket.setKeepAlive(true, Math.max(1000, (c.ping + 15) * PING_UNIT_MS));
  scheduleBeat(c);
}

// A stream belongs to the sign-in that opened it (or, for the master key, to its device).
const ownsStream = (c, auth, deviceId) => (c.tokenHash ? c.tokenHash === auth?.hash : Boolean(c.deviceId && c.deviceId === deviceId));

// POST /api/events/poke: is my stream still there? Held events and a ping {poke: true} go out on it at once, and it
// can switch mode or heartbeat without reconnecting. { alive: false } means: reconnect now.
async function pokeStream(req, res, _m, url) {
  const body = await readJson(req, { optional: true });
  const unknown = Object.keys(body).filter(k => !['stream', 'mode', 'ping'].includes(k));
  if (unknown.length) throw httpError(400, `Can't use ${unknown.join(', ')} here`);
  if (typeof body.stream !== 'string' || !body.stream) throw httpError(400, 'stream must be the id from the hello event');
  if (body.mode !== undefined && body.mode !== 'foreground' && body.mode !== 'background') throw httpError(400, 'mode must be "foreground" or "background"');
  if (body.ping !== undefined && !Number.isFinite(body.ping)) throw httpError(400, 'ping must be a number of seconds (15 to 300)');
  let c = null;
  for (const x of clients) if (x.id === body.stream) c = x;
  if (!c || c.res.writableEnded || c.res.destroyed || !ownsStream(c, authOf(req), deviceIdOf(req, url))) return send(res, 200, { alive: false });
  c.pokes++;
  if (body.mode && body.mode !== c.mode) {
    c.mode = body.mode;
    c.ping = STREAM_PING[c.mode];
  }
  if (body.ping !== undefined) c.ping = clampPing(body.ping);
  setStreamTimers(c);
  writeTo(c, 'event: ping\ndata: {"poke":true}\n\n');
  send(res, 200, { alive: true, mode: c.mode, ping: c.ping });
}

// A short hash of the web app's files, so open pages can reload themselves after a deploy.
let webHash = { at: 0, value: '' };
function webVersion() {
  if (webHash.value && now() - webHash.at < 60_000) return webHash.value;
  const hash = crypto.createHash('sha256');
  try {
    for (const name of fs.readdirSync(PUBLIC_DIR, { recursive: true }).map(String).sort()) {
      const st = fs.statSync(path.join(PUBLIC_DIR, name));
      if (st.isFile()) hash.update(`${name}:${st.size}:${st.mtimeMs}\n`);
    }
  } catch {}
  webHash = { at: now(), value: hash.digest('hex').slice(0, 12) };
  return webHash.value;
}

// Every item change is sent with its full state: clients replace `delivered` wholesale on `update`.
function broadcastUpdate(item) {
  const out = { id: item.id, delivered: item.delivered || {}, pinned: Boolean(item.pinned), thumb: Boolean(item.thumb) };
  // (1.14.0) reactions (all of them: {} when none are left), and an edited text with its new words (cut as in lists)
  out.reactions = item.reactions || {};
  if (isNote(item)) out.done = Boolean(item.done); // (1.34.0)
  if (item.edited) {
    out.edited = item.edited;
    if (item.kind === 'text') {
      const s = summary(item);
      Object.assign(out, { text: s.text, truncated: Boolean(s.truncated) }, s.truncated ? { textLength: s.textLength } : {});
    }
  }
  broadcast('update', out);
}

async function pushNtfy(item) {
  if (!NTFY_URL || NTFY_SKIP.has(item.device.toLowerCase()) || isNote(item)) return; // (1.34.0: a note goes nowhere)
  const isText = item.kind === 'text';
  const message = isText
    ? (NTFY_PREVIEW ? item.text.slice(0, 300) : 'Tap to open Beam')
    : (NTFY_PREVIEW ? `${item.name} · ${formatSize(item.size)}` : formatSize(item.size));
  await ntfyPost({ title: `${isText ? 'Text' : 'File'} from ${item.device}`, message, tags: [isText ? 'clipboard' : 'package'] });
}

async function ntfyPost(fields) {
  if (!NTFY_URL) return;
  try {
    const url = new URL(NTFY_URL);
    const payload = { topic: url.pathname.replace(/^\/+|\/+$/g, ''), ...fields };
    const base = await publicBase();
    if (base) payload.click = base;
    const res = await fetch(url.origin + '/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(NTFY_TOKEN && { Authorization: `Bearer ${NTFY_TOKEN}` }) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) log.warn(`ntfy push failed: HTTP ${res.status}`);
  } catch (err) {
    log.warn('ntfy push failed:', err.message);
  }
}

// ---------------------------------------------------------------- items & storage

const filePath = id => path.join(DIR.files, id);
const textPath = id => path.join(DIR.texts, `${id}.txt`);
const thumbPath = id => path.join(DIR.thumbs, id);
// (Beam 1.30.2, the user's review of 2026-11-05, speed item 2) An id → item index: findItem was a scan of up to 100,000
// items, and an ack of 1,000 ids or a clean-up's deletes did one each. Made again after a removal (the list is a new
// array then); addItem keeps it up to date (the only way the list grows).
let itemIndex = new Map();
let indexedList = null;
function findItem(id) {
  if (indexedList !== items || itemIndex.size !== items.length) {
    itemIndex = new Map(items.map(i => [i.id, i]));
    indexedList = items;
  }
  return itemIndex.get(id);
}

function newId() {
  let id;
  do id = crypto.randomBytes(8).toString('hex'); while (findItem(id) || uploads.has(id));
  return id;
}

async function dropContent(item) {
  if (item.kind === 'file') await rmQuiet(filePath(item.id));
  if (item.textFile) await rmQuiet(textPath(item.id));
  if (item.thumb) await rmQuiet(thumbPath(item.id));
}

// (1.34.0, the user: "a way to message the devicee you are on … like notes, if you just need to paste or write somethign
// for later") A note is a message to the device it was sent from, and only to it. Sending to yourself was always
// allowed, so older apps send notes too (the Windows app's files and clipboard, through its page) and ignore them
// (an item is shown only when it's for a device or from it, and no app lists a conversation with itself).
const isNote = item => Boolean(item.from) && item.to?.length === 1 && item.to[0] === item.from;
// What the clean-ups never remove: pinned items and notes (a note counts as delivered at once: it would go first).
const isKept = item => Boolean(item.pinned) || isNote(item);

// An item counts as delivered once every target has acknowledged it (targets that were forgotten can't);
// a broadcast once any other device has.
function isDelivered(item) {
  const others = Object.keys(item.delivered || {}).filter(d => d !== item.from);
  if (!item.to?.length) return others.length > 0;
  return item.to.every(t => t === item.from || item.delivered?.[t] || !devices[t]);
}

// Delta sync (GET /api/items?since=<cursor>). Every change to an item goes through itemChanged(), which gives it
// the next revision; a removal leaves a tombstone. A cursor is "<epoch>.<revision>". The epoch is new for every
// server process, so after a restart or an import every old cursor gets the full list; so do cursors from before a
// device merge (it rewrites items wholesale) or older than the oldest tombstone kept.
const SYNC_EPOCH = crypto.randomBytes(6).toString('hex');
const itemRevs = new Map(); // item id -> revision of its last change (absent: unchanged since the server started)
let tombstones = []; // { id, rev }, oldest first
const MAX_TOMBSTONES = 10_000;
let syncRev = 0;
let syncFloor = 0; // cursors below this revision can't be answered exactly

const syncCursor = () => `${SYNC_EPOCH}.${syncRev}`;

// The one place an item's change is recorded: its revision for delta sync, and the save.
function itemChanged(item) {
  itemRevs.set(item.id, ++syncRev);
  persist();
}

function itemsRemoved(gone) {
  for (const item of gone) {
    removedItems.add(item);
    itemRevs.delete(item.id);
    savedJson.delete(item.id);
    listedJson.delete(item.id);
    tombstones.push({ id: item.id, rev: ++syncRev });
  }
  if (tombstones.length > MAX_TOMBSTONES) {
    const dropped = tombstones.slice(0, tombstones.length - MAX_TOMBSTONES);
    tombstones = tombstones.slice(dropped.length);
    syncFloor = Math.max(syncFloor, dropped.at(-1).rev);
  }
}

// Changes a delta can't describe item by item (a device merge rewrites senders and targets everywhere).
function itemsRewritten() {
  syncFloor = ++syncRev;
  savedJson.clear();
  listedJson.clear();
  persist();
}

// Each item's JSON (as saved, and as listed) is kept until the item changes (a new revision), so saving items.json
// or answering GET /api/items joins strings instead of serializing thousands of unchanged items again. The one rule
// that keeps this right: every change to an item goes through itemChanged() (or itemsRewritten()).
const savedJson = new Map(); // id -> { rev, json } as in items.json
const removedItems = new WeakSet(); // removed while a save of the old list may still be writing them: not cached again
const listedJson = new Map(); // id -> { rev, json } of summary(item)

function jsonOf(cache, item, shape) {
  const rev = itemRevs.get(item.id) || 0;
  let c = cache.get(item.id);
  if (!c || c.rev !== rev) cache.set(item.id, (c = { rev, json: JSON.stringify(shape(item)) }));
  return c.json;
}

// items.json in pieces of about 256 KB, made while the file is written: the whole list as one string blocked the
// server for tens of milliseconds at 5000 items. It saves the list as it was when the save started; any change
// meanwhile has already asked for the next save.
async function* itemsFileParts() {
  const list = items.slice();
  yield '[';
  let batch = [];
  let size = 0;
  for (let i = 0; i < list.length; i++) {
    const json = removedItems.has(list[i]) ? JSON.stringify(list[i]) : jsonOf(savedJson, list[i], x => x);
    batch.push(json);
    size += json.length;
    if (size >= 256 * 1024 || i === list.length - 1) {
      yield (i + 1 > batch.length ? ',' : '') + batch.join(',');
      batch = [];
      size = 0;
    }
  }
  yield ']';
}

// The full list for the current revision, kept (with its gzipped copy) until anything changes.
let listMemo = null;
function listJson() {
  const cursor = syncCursor();
  if (listMemo?.cursor !== cursor) listMemo = { cursor, text: `{"items":[${items.map(i => jsonOf(listedJson, i, summary)).join(',')}],"cursor":"${cursor}"` };
  return listMemo;
}

// The revision a cursor stands for, or -1 when it can't be answered exactly (foreign, unknown, too old).
function cursorRev(cursor) {
  const m = /^([a-f0-9]{12})\.(\d{1,15})$/.exec(String(cursor));
  if (!m || m[1] !== SYNC_EPOCH) return -1;
  const rev = Number(m[2]);
  return rev <= syncRev && rev >= syncFloor ? rev : -1;
}

function addItem(item) {
  log.info(isNote(item) // (1.34.0)
    ? `Noted ${describeItem(item)} on ${whoName(item.from, item.device)} [${shortId(item.id)}]`
    : `${item.forwardedFrom ? 'Forwarded' : 'Sent'} ${describeItem(item)} from ${whoName(item.from, item.device)} to ${targetsText(item.to)} [${shortId(item.id)}]`);
  items.unshift(item);
  if (indexedList === items) itemIndex.set(item.id, item); // (1.30.2: the index stays right)
  enforceMaxItems(item.id);
  itemChanged(item);
  broadcast('item', summary(item));
  pushNtfy(item);
}

function removeItems(predicate) {
  const gone = items.filter(predicate);
  if (!gone.length) return 0;
  const set = new Set(gone);
  items = items.filter(i => !set.has(i));
  gone.forEach(dropContent);
  itemsRemoved(gone);
  persist();
  for (const item of gone) broadcast('delete', { id: item.id });
  return gone.length;
}

// Over the item limit, the oldest delivered, unpinned items go first; pinned items and notes (1.34) are never removed.
function enforceMaxItems(keepId) {
  const max = setting('maxItems');
  if (!(max > 0) || items.length <= max) return;
  const excess = items.length - max;
  // (audit P-1) "delivered" worked out once per item, not in the comparator (O(n log n) allocating calls at 100,000)
  const candidates = items
    .filter(i => !isKept(i) && i.id !== keepId)
    .map(i => ({ i, delivered: isDelivered(i) }))
    .sort((a, b) => (b.delivered - a.delivered) || (a.i.ts - b.i.ts))
    .slice(0, excess)
    .map(x => x.i);
  const gone = new Set(candidates.map(i => i.id));
  if (gone.size && removeItems(i => gone.has(i.id))) {
    log.info(`Removed the ${gone.size} oldest item${gone.size > 1 ? 's' : ''} to stay under the limit of ${max} items`);
  }
}

function sweep() {
  expireNotes();
  const retention = setting('retentionDays');
  if (retention > 0) {
    const day = 86400e3;
    // Undelivered items wait up to three times longer for their device to come back; pinned ones and notes stay.
    const expired = items.filter(i => !isKept(i) && (now() - i.ts > 3 * retention * day || (now() - i.ts > retention * day && isDelivered(i))));
    if (expired.length) {
      const bytes = expired.reduce((n, i) => n + (i.kind === 'file' ? i.size || 0 : 0), 0);
      const undelivered = expired.filter(i => !isDelivered(i)).length;
      const set = new Set(expired);
      removeItems(i => set.has(i));
      log.info(`Clean-up: removed ${expired.length} item${expired.length > 1 ? 's' : ''} (${formatSize(bytes)}) older than ${retention} days${undelivered ? `, ${undelivered} of them never picked up` : ''}`);
    }
  }
  enforceMaxItems();
  for (const upload of uploads.values()) {
    if (!upload.busy && now() - upload.touched > UPLOAD_IDLE_MS) {
      log.info(`Gave up on the unfinished upload of "${upload.name}" [${shortId(upload.id)}] from ${whoName(upload.from, upload.device)} (${percentOf(upload.offset, upload.size)} done, idle for a day)`);
      dropUpload(upload);
      broadcast('upload-cancelled', { id: upload.id });
    }
  }
  // Every browser that opens Beam becomes a device; forget the ones nobody has used for a month.
  let forgot = false;
  for (const d of Object.values(devices)) {
    if (d.platform === 'web' && !isOnline(d.id) && now() - d.lastSeen > 30 * 86400e3) {
      forgetDeviceRecords(d.id);
      forgot = true;
    }
  }
  if (forgot) { persistDevices(); broadcastDevices(); }
  expireSessions();
  let pruned = false;
  for (const [hash, p] of Object.entries(tokenStore.pairing)) {
    if (p.expires < now()) { delete tokenStore.pairing[hash]; pruned = true; }
  }
  if (pruned) persistTokens();
  for (const [value, exp] of usedHandoffs) if (exp < now()) usedHandoffs.delete(value);
  for (const limiter of [passwordIp, passwordGlobal, badSecrets, loginRequestRate, notePuts, noteAsks, rcStarts, rcDisables, cmdStarts]) limiter.prune();
}

// Session sign-ins (borrowed computers) end after 12 h without use; their temporary devices are forgotten. (Also
// move sign-ins and long-unused browsers': expiryOf.)
function expireSessions() {
  for (const reason of new Set(Object.values(tokenStore.tokens).map(expiryOf).filter(Boolean))) revokeTokens((h, t) => expiryOf(t) === reason, reason);
  const withTokens = new Set(Object.values(tokenStore.tokens).map(t => t.device && resolveAlias(t.device)).filter(Boolean));
  for (const d of Object.values(devices)) {
    if (d.temporary && !APP_PLATFORMS.has(d.platform) && !withTokens.has(d.id) && !isOnline(d.id)) {
      log.info(`Forgot the temporary device "${d.name}" (its session ended)`);
      forgetDeviceNow(d.id, 'temporary device');
    }
  }
}

// Moves files the index doesn't know about to data/orphaned (never deletes them), and drops index entries
// whose file is gone, unless every file is gone (then the storage probably isn't mounted: keep the entries).
function reconcileFiles() {
  const known = new Set(items.filter(i => i.kind === 'file').map(i => i.id));
  const knownTexts = new Set(items.filter(i => i.textFile).map(i => `${i.id}.txt`));
  const knownThumbs = new Set(items.filter(i => i.thumb).map(i => i.id));
  let moved = 0;
  const present = new Map(); // folder -> the names in it (checked instead of one stat per item)
  const unreadable = new Set(); // (audit B-6) folders that couldn't be listed: their items stay
  for (const [dir, keep] of [[DIR.files, known], [DIR.texts, knownTexts], [DIR.thumbs, knownThumbs]]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (err) { unreadable.add(dir); log.error(`Couldn't list ${dir} (${err.code || err.message}): keeping the items whose files are in it`); }
    present.set(dir, new Set(names));
    for (const name of names) {
      if (keep.has(name) || name.endsWith('.tmp')) continue;
      const dest = path.join(DIR.orphaned, `${path.basename(dir)}-${name}`);
      try { fs.renameSync(path.join(dir, name), fs.existsSync(dest) ? `${dest}-${now()}` : dest); moved++; } catch {}
    }
  }
  if (moved) log.warn(`Moved ${moved} file${moved > 1 ? 's' : ''} that no item refers to into ${DIR.orphaned} (${dataHealth.itemsSource === 'file' ? 'probably left over from an interrupted upload' : 'items.json had to be recovered'}). Delete them once you don't need them.`);
  const fileItems = items.filter(i => i.kind === 'file');
  const missing = unreadable.has(DIR.files) ? [] : fileItems.filter(i => !present.get(DIR.files).has(i.id));
  const missingTexts = unreadable.has(DIR.texts) ? [] : items.filter(i => i.textFile && !present.get(DIR.texts).has(`${i.id}.txt`));
  // (audit B-6: also a single file item, which the guard used to miss)
  if (missing.length && missing.length === fileItems.length) {
    log.error(`None of the ${fileItems.length} stored file${fileItems.length > 1 ? 's are' : ' is'} in ${DIR.files}. Is the data volume mounted? Keeping ${fileItems.length > 1 ? 'their entries' : 'its entry'}.`);
  } else if (missing.length || missingTexts.length) {
    const gone = new Set([...missing, ...missingTexts]);
    items = items.filter(i => !gone.has(i));
    log.warn(`Removed ${gone.size} item${gone.size > 1 ? 's' : ''} whose file is missing`);
    itemsRewritten();
  }
  for (const item of items.filter(i => i.thumb && !unreadable.has(DIR.thumbs) && !present.get(DIR.thumbs).has(i.id))) {
    delete item.thumb;
    itemChanged(item);
  }
}

// Texts over 64 KB live in data/texts/<id>.txt; the item keeps a preview. Older data had them inline.
function moveBigTextsOut() {
  let moved = 0;
  for (const item of items) {
    if (item.kind !== 'text' || item.textFile || item.text.length <= INLINE_TEXT_LIMIT) continue;
    writeFileDurableSync(textPath(item.id), item.text);
    item.textLength = item.text.length;
    item.text = cutText(item.text, LIST_TEXT_LIMIT);
    item.textFile = true;
    moved++;
  }
  if (moved) {
    log.info(`Moved ${moved} long text${moved > 1 ? 's' : ''} out of items.json into ${DIR.texts}`);
    itemsRewritten();
  }
}

async function fullText(item) {
  return item.textFile ? fsp.readFile(textPath(item.id), 'utf8') : item.text;
}

// What clients see of an item. Internal fields stay server-side.
function publicItem(item) {
  const { textFile, thumb, lastEvent, ...rest } = item;
  return { from: null, to: [], delivered: {}, ...rest, ...(isNote(item) ? { note: true, done: Boolean(item.done) } : {}), pinned: Boolean(item.pinned), thumb: Boolean(thumb) };
}

// Lists and live events cut texts to 16 KB; the full text is at /api/items/{id}/text. (1.40) A file's sha256 is left
// out of them (64 bytes a file that no list needs): GET /api/items/{id} and GET /api/file's Repr-Digest have it.
function summary(item) {
  const { sha256, ...out } = publicItem(item);
  if (item.kind !== 'text') return out;
  const length = item.textFile ? item.textLength : item.text.length;
  if (length <= LIST_TEXT_LIMIT) return out;
  return { ...out, text: cutText(item.text, LIST_TEXT_LIMIT), truncated: true, textLength: length };
}

async function fullItem(item) {
  const out = publicItem(item);
  if (item.textFile) {
    out.text = await fullText(item);
    delete out.textLength;
  }
  return out;
}

function storageUsed() {
  let used = 0;
  for (const i of items) {
    // (1.30.2, the review's Low) a forward that shares its original's file (a hard link) takes no room of its own
    if (i.sharesFile && findItem(i.sharesFile)) continue;
    used += i.kind === 'file' ? i.size : i.textFile ? i.textLength : 0;
  }
  for (const u of uploads.values()) used += u.size;
  return used;
}

// (1.30.2, the review's Low) What the uploads under way still bring: the disk must hold that too.
function bytesToCome() {
  let left = 0;
  for (const u of uploads.values()) left += Math.max(0, u.size - Math.max(u.offset || 0, u.received || 0));
  return left;
}

// (1.30.2, the review's polish) What holds a full storage limit: the most that waits for one device, or what's pinned.
function storageHolder() {
  const waiting = new Map();
  let pinned = 0;
  for (const i of items) {
    const bytes = i.kind === 'file' ? i.size : i.textFile ? i.textLength : 0;
    if (!bytes || (i.sharesFile && findItem(i.sharesFile))) continue;
    if (i.pinned) { pinned += bytes; continue; }
    for (const t of i.to || []) if (t !== i.from && devices[t] && !i.delivered?.[t]) waiting.set(t, (waiting.get(t) || 0) + bytes);
  }
  const [top, bytes] = [...waiting].sort((a, b) => b[1] - a[1])[0] || [];
  if (top && bytes >= pinned) {
    const d = devices[top];
    const away = !isOnline(top) && d.lastSeen && now() - d.lastSeen >= 60e3 ? `, offline for ${durationText(now() - d.lastSeen)}` : '';
    return `${formatSize(bytes)} waits for ${d.name}${away}`;
  }
  return pinned ? `${formatSize(pinned)} is pinned` : '';
}

async function diskInfo() {
  if (FAST_TIMEOUTS && env.BEAM_TEST_DISK) {
    const [free, total] = env.BEAM_TEST_DISK.split(',').map(Number);
    return { free, total };
  }
  try {
    const s = await fsp.statfs(DATA_DIR);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

// Refuses (507) what the disk can't hold with 100 MB to spare, and keeps under BEAM_MAX_STORAGE_GB by removing
// the oldest delivered, unpinned items first.
// (1.30.2) `keep`: an item that must stay (the text being edited); the disk counts what running uploads still bring.
async function ensureSpace(bytes, { keep = null } = {}) {
  const disk = await diskInfo();
  const coming = bytesToCome();
  if (disk && bytes + coming + DISK_MARGIN > disk.free) {
    throw httpError(507, `Not enough space on the Beam server: ${formatSize(Math.max(0, disk.free - DISK_MARGIN - coming))} available, ${formatSize(bytes)} needed.`, { free: disk.free });
  }
  if (MAX_STORAGE > 0 && storageUsed() + bytes > MAX_STORAGE) {
    evictForSpace(storageUsed() + bytes - MAX_STORAGE, keep);
    if (storageUsed() + bytes > MAX_STORAGE) {
      const holder = storageHolder();
      throw httpError(507, `Beam's storage limit (${formatSize(MAX_STORAGE)}) is full${holder ? `: ${holder}` : ''}. Delete or unpin some items.`);
    }
  }
}

// (1.30.2) The most a body of unknown length may be: the room there is now (a chunked one-shot upload wasn't counted).
async function roomLeft() {
  const disk = await diskInfo();
  let room = MAX_UPLOAD;
  if (disk) room = Math.min(room, disk.free - DISK_MARGIN - bytesToCome());
  if (MAX_STORAGE > 0) room = Math.min(room, MAX_STORAGE - storageUsed());
  return Math.max(0, room);
}

function evictForSpace(needed, keep = null) {
  const candidates = items.filter(i => !isKept(i) && i.id !== keep && isDelivered(i) && (i.kind === 'file' || i.textFile)).sort((a, b) => a.ts - b.ts);
  const gone = new Set();
  let freed = 0;
  for (const i of candidates) {
    if (freed >= needed) break;
    gone.add(i.id);
    freed += i.kind === 'file' ? i.size : i.textLength;
  }
  if (gone.size) {
    removeItems(i => gone.has(i.id));
    log.info(`Removed ${gone.size} delivered item${gone.size > 1 ? 's' : ''} (${formatSize(freed)}) to stay under BEAM_MAX_STORAGE_GB`);
  }
}

const diskFull = offset => httpError(507, "The Beam server's disk is full.", offset === undefined ? undefined : { offset });

// Copies the request body to a file. Fails when it grows beyond `limit` bytes or stops arriving for 60 s
// (a phone that walked out of Wi-Fi mid-upload leaves a connection that would otherwise hang forever); what arrived
// until then is still written. Network reads come in 64 KB pieces; they are written about 1 MB at a time (one
// write per piece cost a sixth of an upload's CPU), one write in flight while the next batch fills.
// onData(bytes received), onWritten(bytes written), onStored(buffers, bytes) (1.40: each batch once written, before
// its fsync: a running SHA-256 of what is on disk).
// durable: { want(written, end, failed), done(written) }: after each write, and once at the end (end is true, and
// failed when the body broke off), want() decides whether to fsync now; done() then learns how many bytes are
// surely on disk.
const WRITE_BATCH = MB;

async function receiveBody(req, dest, limit, { flags = 'w', onData, onWritten, onStored, durable } = {}) {
  let size = 0;
  let stored = 0;
  let synced = 0;
  const fh = await fsp.open(dest, flags, 0o600); // (only this account, like every state file; 1.7.3)
  // (1.35.2) after the open: one that failed left this timer running
  const idle = setTimeout(() => req.destroy(Object.assign(new Error('No data for 60 s'), { code: 'EIDLE' })), BODY_IDLE_MS);
  const sync = async (end, failed = false) => {
    if (stored > synced && durable?.want(stored, end, failed)) {
      await fh.sync();
      synced = stored;
      await durable.done(stored);
    }
  };
  let batch = [];
  let batched = 0;
  let writing = null;
  const write = async () => {
    const bufs = batch;
    const bytes = batched;
    batch = [];
    batched = 0;
    await writeAll(fh, bufs);
    onStored?.(bufs, bytes);
    stored += bytes;
    onWritten?.(stored);
    await sync(false);
  };
  let ok = false;
  let writeFailed = null;
  try {
    for await (const chunk of req) {
      if (writeFailed) throw writeFailed;
      size += chunk.length;
      if (size > limit) throw httpError(413, 'More data than expected');
      idle.refresh();
      onData?.(size);
      batch.push(chunk);
      batched += chunk.length;
      if (batched >= WRITE_BATCH) {
        await writing;
        writing = write();
        // (1.23.5, audit) a write that fails while the next batch fills stops the reading at the next piece, and is
        // never an unhandled rejection meanwhile (it was, until the next batch awaited it)
        writing.catch(err => { writeFailed = err; });
      }
    }
    ok = true;
  } finally {
    clearTimeout(idle);
    try {
      await writing;
      if (batched) await write();
      await sync(true, !ok);
    } finally {
      await fh.close();
    }
  }
  return size;
}

// Writes every byte of the buffers (a short write, rare for files, is finished off).
async function writeAll(fh, bufs) {
  while (bufs.length) {
    const { bytesWritten } = await fh.writev(bufs);
    if (!bytesWritten) throw Object.assign(new Error('The disk took no data'), { code: 'EIO' });
    let n = bytesWritten;
    const rest = [];
    for (const b of bufs) {
      if (n >= b.length) n -= b.length;
      else {
        rest.push(n ? b.subarray(n) : b);
        n = 0;
      }
    }
    bufs = rest;
  }
}

// ---------------------------------------------------------------- API: devices & items

function getMe(req, res, _m, url) {
  const you = deviceIdOf(req, url);
  const auth = authOf(req);
  const name = machineName(req);
  send(res, 200, {
    ok: true, you, api: API_VERSION, read: (you && readMarks[you]) || {},
    auth: { via: auth.via, user: auth.user, role: auth.role, ...(auth.session && { session: true }), trusted: isTrusted(auth) }, // (1.25)
    machine: name ? { name } : null,
    ...(auth.work && { work: true }), // (1.46) a work PC's sign-in
  });
}

function getDevices(req, res, _m, url) {
  const you = deviceIdOf(req, url);
  send(res, 200, { devices: authOf(req).work ? deviceList().filter(d => d.id === you) : deviceList(), you }); // (1.46: a work PC sees itself)
}

// (1.25, security review R-2) Another device is removed (and its machine kept from signing back in by itself) only by a
// trusted sign-in: a borrowed computer signed in with the password still can (a stolen phone), an automatic one can't.
function forgetDevice(req, res, [id]) {
  id = resolveAlias(id);
  if (!devices[id]) return send(res, 404, { error: 'Not found' });
  if (id !== resolveAlias(deviceIdOf(req, new URL(req.url, 'http://beam')) || '') && !isTrusted(authOf(req))) throw notTrusted('remove other devices');
  log.info(`Removed the device "${nameOf(id)}" (by ${nameOf(deviceIdOf(req, new URL(req.url, 'http://beam')))})`);
  record('access', 'remove', { req, pc: id, what: `removed the device ${nameOf(id)}`, d: { device: id, name: nameOf(id), ...(inAuditFeed(id) && { feedEnds: true }) } }); // (1.59)
  blockNodesOf([id], { except: callerNode(req), reason: `the device "${nameOf(id)}" was removed` });
  forgetDeviceNow(id, 'device removed');
  send(res, 204);
}

// PUT /api/devices/{id}/trust { trusted } (1.25, security review R-1): a trusted device lets another one control PCs,
// install apps and see the phone's notifications (Settings → Devices: "Can control PCs and install apps"), or takes
// that away. Approving trusts that device's own sign-ins (its app's, or a browser's own), not a browser merged into an
// app on its machine; taking away is all of them, and ends the sessions they started. A Linux computer can be trusted
// but never controls others (rcViewerIneligible).
async function putDeviceTrust(req, res, [id], url) {
  requireLasting(req, url, 'approve a device');
  const auth = authOf(req);
  if (!isTrusted(auth)) throw notTrusted('approve devices');
  const target = targetDevice(id);
  const body = await readJson(req);
  if (typeof body.trusted !== 'boolean') throw httpError(400, 'Expected {"trusted": true|false}');
  const changed = [];
  for (const [hash, t] of Object.entries(tokenStore.tokens)) {
    if (!t.device || resolveAlias(t.device) !== target.id || t.scope || (t.trusted === true) === body.trusted) continue;
    if (body.trusted && tokenPlatform(t) !== target.platform) continue;
    t.trusted = body.trusted;
    changed.push(hash);
  }
  if (body.trusted && !changed.length && !trustedDevices().has(`${target.id}|${target.platform}`)) {
    throw httpError(409, `${target.name} has no sign-in of its own to approve: sign it in again first`);
  }
  if (changed.length) {
    persistTokens();
    const set = new Set(changed);
    for (const c of clients) if (c.tokenHash && set.has(c.tokenHash)) c.trusted = body.trusted;
    if (!body.trusted) { // (the sessions they control; being controlled goes on)
      dropPairingsBy(target.id); // (2026-11-05, M21)
      const keys = new Set(changed.map(h => `t:${h}`));
      for (const x of [...rcSessions.values()]) if (keys.has(x.viewerKey)) endRcSession(x, 'revoked');
      cmdStopOf(r => keys.has(r.key), `${target.name} may no longer run commands on PCs`, 'revoked'); // (1.32)
    }
    const by = whoName(resolveAlias(deviceIdOf(req, url) || ''), 'A device');
    log.info(body.trusted ? `${by} let ${target.name} control PCs, install apps and see the phone's notifications` : `${by} took away ${target.name}'s right to control PCs, install apps and see the phone's notifications`);
    record('access', body.trusted ? 'trust' : 'untrust', { req, url, pc: target.id, what: body.trusted ? 'let it control PCs, install apps and see the phone’s notifications' : 'took away its right to control PCs, install apps and see the phone’s notifications' }); // (1.59)
    broadcastDevices();
  }
  send(res, 200, { device: target.id, trusted: trustedDevices().has(`${target.id}|${target.platform}`) });
}

// GET /api/items[?since=<cursor>]: the list (newest first, texts cut to 16 KB) with a cursor; with since, only what
// changed after that cursor (items created or changed, ids deleted) or, when that can't be told exactly, the full
// list with delta: false.
function listItems(req, res, _m, url) {
  if (authOf(req).work) { // (1.46) only what was sent to it or by it; always the whole (short) list
    const me = deviceIdOf(req, url);
    const own = items.filter(i => workConcerns(i, me)).map(i => jsonOf(listedJson, i, summary));
    return sendJson(res, 200, `{"items":[${own.join(',')}],"cursor":"${syncCursor()}"${url.searchParams.get('since') === null ? '' : ',"deleted":[],"delta":false'}}`);
  }
  const since = url.searchParams.get('since');
  const rev = since === null ? -1 : cursorRev(since);
  if (rev < 0) {
    const list = listJson();
    const full = since === null ? list.text + '}' : list.text + ',"delta":false}';
    return sendJson(res, 200, full, {}, since === null ? (list.plain ||= {}) : (list.fallback ||= {}));
  }
  const changed = items.filter(i => (itemRevs.get(i.id) || 0) > rev).map(i => jsonOf(listedJson, i, summary));
  const deleted = [];
  for (let k = tombstones.length - 1; k >= 0 && tombstones[k].rev > rev; k--) deleted.push(tombstones[k].id);
  sendJson(res, 200, `{"items":[${changed.join(',')}],"deleted":${JSON.stringify(deleted.reverse())},"cursor":"${syncCursor()}","delta":true}`);
}

async function getItem(req, res, [id]) {
  const item = findItem(id);
  item ? send(res, 200, await fullItem(item)) : send(res, 404, { error: 'Not found' });
}

async function getItemText(req, res, [id]) {
  const item = findItem(id);
  if (!item || item.kind !== 'text') return send(res, 404, { error: 'Not found' });
  const length = item.textFile ? item.textLength : item.text.length;
  const etag = `"t-${item.id}-${length}${item.edited ? `-${item.edited}` : ''}"`; // (2026-11-05: an edit of the same length)
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', ETag: etag,
    'Last-Modified': new Date(item.edited || item.ts).toUTCString(), 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'private, no-cache',
  };
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
  send(res, 200, await fullText(item), headers);
}

function ackItem(req, res, [id], url) {
  const item = findItem(id);
  if (!item) return send(res, 404, { error: 'Not found' });
  const deviceId = deviceIdOf(req, url);
  if (!deviceId) throw httpError(400, 'X-Beam-Device-Id is required');
  markDelivered(item, deviceId);
  send(res, 200, { id, delivered: item.delivered || {} });
}

// (1.23.4, audit) Many at once: what the web app has seen, in one request instead of one each. Items that are gone
// are left out of the answer.
async function ackSome(req, res, params, url) {
  const { ids } = await readJson(req);
  if (!Array.isArray(ids) || ids.length > 1000 || !ids.every(id => typeof id === 'string')) throw httpError(400, 'Expected {"ids": [...]} (up to 1000)');
  const deviceId = deviceIdOf(req, url);
  if (!deviceId) throw httpError(400, 'X-Beam-Device-Id is required');
  const delivered = {};
  let fresh = 0;
  for (const id of new Set(ids)) {
    const item = findItem(id);
    if (!item) continue;
    if (authOf(req).work && !workConcerns(item, deviceId)) continue; // (1.46)
    if (markDelivered(item, deviceId, { quiet: ids.length > 1 })) fresh++;
    delivered[id] = item.delivered || {};
  }
  // (1.30.2, the review's speed item 2) one line for them all (there was one per item, up to 1,000)
  if (fresh > 1) log.info(`Delivered ${fresh} items to ${whoName(deviceId)}`);
  else if (fresh === 1) log.info(`Delivered 1 item to ${whoName(deviceId)}`);
  send(res, 200, { delivered });
}

function markDelivered(item, deviceId, { quiet = false } = {}) {
  if (deviceId === item.from || item.delivered?.[deviceId]) return false;
  if (!quiet) log.info(`Delivered [${shortId(item.id)}] to ${whoName(deviceId)} after ${durationText(now() - item.ts)}`);
  item.delivered = { ...item.delivered, [deviceId]: now() };
  itemChanged(item);
  broadcastUpdate(item);
  return true;
}

async function deleteItem(req, res, [id]) {
  const item = findItem(id);
  if (!item || !removeItems(i => i.id === id)) return send(res, 404, { error: 'Not found' });
  log.info(`Deleted ${describeItem(item)} [${shortId(id)}] (by ${whoName(deviceIdOf(req, new URL(req.url, 'http://beam')))})`);
  await saved();
  send(res, 204);
}

async function clearItems(req, res, _m, url) {
  // (1.30.1, the user's review M2) everything, pinned and undelivered too: an approved, lasting sign-in only
  if (!isTrusted(authOf(req))) throw notTrusted('delete every item');
  requireLasting(req, url, 'delete every item');
  const deleted = removeItems(() => true);
  log.info(`Deleted every item (${deleted}) (by ${whoName(deviceIdOf(req, new URL(req.url, 'http://beam')))})`);
  await saved();
  send(res, 200, { deleted });
}

async function deleteSome(req, res) {
  const { ids } = await readJson(req);
  if (!Array.isArray(ids) || ids.length > 1000 || !ids.every(id => typeof id === 'string')) throw httpError(400, 'Expected {"ids": [...]} (up to 1000)');
  const set = new Set(ids);
  const deleted = removeItems(i => set.has(i.id));
  if (deleted) log.info(`Deleted ${deleted} item${deleted > 1 ? 's' : ''} (by ${whoName(deviceIdOf(req, new URL(req.url, 'http://beam')))})`);
  await saved();
  send(res, 200, { deleted });
}

async function patchItem(req, res, [id], url) {
  const item = findItem(id);
  if (!item) return send(res, 404, { error: 'Not found' });
  // (1.14.0: a text's words too, so as much as a text may hold)
  const body = await readJson(req, { limit: MAX_TEXT + 64 * 1024 });
  const unknown = Object.keys(body).filter(k => k !== 'pinned' && k !== 'text' && k !== 'done');
  if (unknown.length) throw httpError(400, `Can't change ${unknown.join(', ')}`);
  if (!('pinned' in body) && !('text' in body) && !('done' in body)) throw httpError(400, 'Expected {"pinned": true|false}, {"done": true|false} or {"text": "…"}');
  if ('pinned' in body && typeof body.pinned !== 'boolean') throw httpError(400, 'Expected {"pinned": true|false}');
  // (1.34.0) a note ticked off (or not): only notes
  if ('done' in body && typeof body.done !== 'boolean') throw httpError(400, 'Expected {"done": true|false}');
  if ('done' in body && !isNote(item)) throw httpError(400, 'Only a note can be ticked off');
  // (1.30.1, the user's review M2) a text's words: only its sender's device, or an approved sign-in (a link the phone
  // sent could be swapped for another of the same length)
  if ('text' in body && resolveAlias(item.from) !== deviceIdOf(req, url) && !isTrusted(authOf(req))) throw notTrusted('change another device’s message');
  if ('text' in body) await editText(item, body.text);
  if (body.pinned === true) item.pinned = true;
  else if (body.pinned === false) delete item.pinned;
  if (body.done === true) item.done = true;
  else if (body.done === false) delete item.done;
  itemChanged(item);
  broadcastUpdate(item);
  send(res, 200, summary(item));
}

// A new item from the caller with the same content. Files are hard-linked (copied if that's impossible).
async function forwardItem(req, res, [id], url) {
  const source = findItem(id);
  if (!source) return send(res, 404, { error: 'Not found' });
  const body = await readJson(req);
  const to = checkWorkTargets(req, url, resolveTargets(body.to, deviceIdOf(req, url))); // (1.46)
  const copy = { id: newId(), kind: source.kind, forwardedFrom: source.id };
  // (1.30.2, the review's Low) the same file under a second name counts once (storageUsed): the original's own root
  const shares = linked => { if (linked) copy.sharesFile = source.sharesFile && findItem(source.sharesFile) ? source.sharesFile : source.id; };
  if (source.kind === 'text') {
    copy.text = source.text;
    if (source.textFile) {
      shares(await linkOrCopy(textPath(source.id), textPath(copy.id), source.textLength));
      Object.assign(copy, { textFile: true, textLength: source.textLength });
    }
  } else {
    shares(await linkOrCopy(filePath(source.id), filePath(copy.id), source.size));
    Object.assign(copy, { name: source.name, size: source.size, mime: source.mime });
    if (source.w) Object.assign(copy, { w: source.w, h: source.h });
    if (source.sha256) copy.sha256 = source.sha256; // (1.40)
  }
  if (source.thumb) {
    try {
      await linkOrCopy(thumbPath(source.id), thumbPath(copy.id), 0);
      copy.thumb = source.thumb;
    } catch {}
  }
  const item = newItem(req, url, copy, to);
  addItem(item);
  await saved();
  send(res, 201, summary(item));
}

// (1.13.0) "Fast link" on a file in Beam's chat (the user: "Make a fast link" from Beam's own apps): Beam Family, on this
// machine, makes it, since Beam isn't reachable from the internet and Family's public link is. Family takes the file as
// a second name for it (a hard link: no copy on the same drive) and answers with a link anyone can use without signing
// in until it runs out; its page says it's from Family's owner. POST /api/items/:id/fastlink { hours, maxDownloads?,
// removeLocation? } → 201 { link } (1.15.0: at most so many downloads; a copy without location data, Family's choices).
async function fastLinkItem(req, res, [id], url) {
  if (!FAMILY_URL) throw httpError(404, 'Fast links need Beam Family on this server (BEAM_FAMILY_URL)');
  requireLasting(req, url, 'make a fast link (it outlasts this session)'); // (1.25, security review L-1)
  const item = findItem(id);
  if (!item) return send(res, 404, { error: 'Not found' });
  if (item.kind !== 'file') throw httpError(400, 'Only files get fast links');
  const file = filePath(item.id);
  const st = await fsp.stat(file).catch(() => null);
  // (not 410 or 502/504 below: the apps take those for "Beam moved" and "offline")
  if (!st || st.size !== item.size) throw httpError(404, 'That file isn’t on the server any more');
  const body = await readJson(req, { optional: true });
  const hours = body?.hours === undefined ? 24 : Math.round(Number(body.hours));
  let control = '';
  try { control = (await fsp.readFile(path.join(FAMILY_DATA, 'control.key'), 'utf8')).trim(); } catch {}
  if (!control) throw httpError(503, 'Beam Family isn’t set up on this server');
  let r;
  try {
    r = await fetch(`${FAMILY_LOCAL}/api/admin/fastlink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Family-Control': control },
      body: JSON.stringify({ path: file, name: item.name, size: item.size, mime: item.mime, hours,
        ...(body?.maxDownloads != null && { maxDownloads: body.maxDownloads }), ...(body?.removeLocation === true && { removeLocation: true }) }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw httpError(503, 'Beam Family isn’t answering on this machine');
  }
  const answer = await r.json().catch(() => ({}));
  if (!r.ok || !answer.link?.url) {
    // (404: a Beam Family before 1.13 or another key; its own errors pass on: no owner yet, the 50 links, storage)
    throw httpError(r.ok || r.status === 404 || r.status >= 500 ? 503 : r.status, r.status === 404 ? 'Beam Family on this machine needs version 1.13 or later' : answer.error || `Beam Family answered ${r.status}`);
  }
  const extras = [answer.link.maxDownloads ? `at most ${answer.link.maxDownloads} download${answer.link.maxDownloads > 1 ? 's' : ''}` : '', answer.link.removeLocation ? 'without location data' : ''].filter(Boolean);
  log.info(`${whoName(deviceIdOf(req, url))} made a fast link to ${item.name} (through Beam Family, ${hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`}${extras.length ? `, ${extras.join(', ')}` : ''})`);
  send(res, 201, { link: answer.link });
}

// True when it's a second name for the same file (a hard link), false for a copy.
async function linkOrCopy(from, to, size) {
  try {
    await fsp.link(from, to);
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') throw httpError(404, 'The original is missing on the server');
    if (size) await ensureSpace(size);
    try {
      await fsp.copyFile(from, to);
    } catch (copyErr) {
      await fsp.rm(to, { force: true }).catch(() => {}); // (no half copy left behind; 1.7.2)
      throw copyErr;
    }
    return false;
  }
}

// (1.14.0) What a reply answers: that item's id with a short preview of it as it is now (so the reply still reads right
// after that item is edited or deleted). Null for no reply; an id that isn't here any more keeps just the id.
function replyRef(id) {
  if (id == null || id === '') return null;
  if (typeof id !== 'string' || !ITEM_ID.test(id)) throw httpError(400, 'reply must be a message id');
  const src = findItem(id);
  if (!src) return { id };
  const ref = { id, kind: src.kind, from: src.from || null, device: src.device || null };
  if (src.kind === 'text') ref.text = cutText(src.text, 140);
  else ref.name = src.name;
  return ref;
}

// (1.14.0) A text edited: the new words in place (a long one in data/texts, as when it was sent), marked `edited`. Any of
// the owner's devices may edit (they're all the owner's). Nothing is delivered again, and nobody auto-copies it again.
async function editText(item, text) {
  if (item.kind !== 'text') throw httpError(400, 'Only texts can be edited');
  if (typeof text !== 'string') throw httpError(400, 'Expected {"text": "..."}');
  text = text.replace(/^\uFEFF/, '').toWellFormed();
  if (!text.trim()) throw httpError(400, 'Nothing would be left: delete it instead');
  if (Buffer.byteLength(text) > MAX_TEXT) throw httpError(413, 'Too large');
  const before = item.textFile ? item.textLength : item.text.length;
  if (text.length > before) await ensureSpace(Buffer.byteLength(text) - before, { keep: item.id }); // (1.30.2: never itself)
  if (text.length > INLINE_TEXT_LIMIT) {
    await writeFileDurable(textPath(item.id), text);
    Object.assign(item, { text: cutText(text, LIST_TEXT_LIMIT), textLength: text.length, textFile: true });
  } else {
    if (item.textFile) await fsp.rm(textPath(item.id), { force: true }).catch(() => {});
    item.text = text;
    delete item.textFile;
    delete item.textLength;
  }
  item.edited = now();
}

// (1.14.0) Reactions: each device's own, any emoji (one short string), at most 20 kinds on a message.
// PUT /api/items/{id}/reactions/{emoji} → this device's on; DELETE → off. 200 + the message; an `update` event.
const MAX_REACTION_KINDS = 20;
async function setReaction(req, res, [id, raw], url) {
  const item = findItem(id);
  if (!item) return send(res, 404, { error: 'Not found' });
  let emoji = '';
  try { emoji = decodeURIComponent(raw).normalize('NFC'); } catch {}
  if (!emoji || emoji.length > 16 || /[\s<>\u0000-\u001f\u007f-\u009f]/.test(emoji)) throw httpError(400, 'A reaction is one emoji');
  if (['__proto__', 'constructor', 'prototype'].includes(emoji)) throw httpError(400, 'A reaction is one emoji'); // (audit B-10: keys of every object)
  const who = deviceIdOf(req, url);
  if (!who || !devices[who]) throw httpError(400, 'X-Beam-Device-Id is required');
  const reactions = { ...(item.reactions || {}) };
  const by = new Set(reactions[emoji] || []);
  if (req.method === 'PUT') {
    if (!reactions[emoji] && Object.keys(reactions).length >= MAX_REACTION_KINDS) throw httpError(409, 'That message has as many kinds of reactions as it can');
    by.add(who);
  } else by.delete(who);
  if (by.size) reactions[emoji] = [...by]; else delete reactions[emoji];
  if (Object.keys(reactions).length) item.reactions = reactions; else delete item.reactions;
  itemChanged(item);
  broadcastUpdate(item);
  send(res, 200, summary(item));
}

function newItem(req, url, fields, to) {
  return { id: fields.id || newId(), ...fields, from: deviceIdOf(req, url), device: deviceNameOf(req, url) || nameOf(deviceIdOf(req, url)) || 'Unknown device', to, delivered: {}, ts: now() };
}

async function postText(req, res, _m, url) {
  const type = String(req.headers['content-type'] || '');
  if (authOf(req).source === 'cookie' && !isJsonType(req)) throw httpError(415, 'Send JSON (Content-Type: application/json)');
  let text = (await readTextBody(req)).toString('utf8');
  let bodyTo, bodyReply, nonce = null;
  if (type.includes('application/json')) {
    let body;
    try { body = JSON.parse(text); } catch { throw httpError(400, 'Invalid JSON'); }
    if (!isPlainObject(body)) throw httpError(400, 'Expected {"text": "..."}');
    text = body.text;
    bodyTo = body.to;
    bodyReply = body.reply; // (1.14.0)
    if (typeof body.nonce === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(body.nonce)) nonce = body.nonce; // (1.30.2)
    if (typeof text !== 'string') throw httpError(400, 'Expected {"text": "..."}');
  } else if (type.includes('application/x-www-form-urlencoded')) {
    // `curl -d "hello"` sends raw text with this type; only unwrap a real `text=` field.
    const field = new URLSearchParams(text).get('text');
    if (field !== null) text = field;
  }
  text = text.replace(/^\uFEFF/, '').toWellFormed();
  if (!text.trim()) throw httpError(400, 'Nothing to send');
  // (1.30.2, the review's Low) The same text again from the same device with the same nonce within 15 minutes: its
  // answer was lost and the app sent it again. It's the first one (it went twice).
  const repeatKey = nonce && `${deviceIdOf(req, url)}:${nonce}`;
  const first = repeatKey && recentTexts.get(repeatKey);
  if (first && now() - first.at < REPEAT_MS && findItem(first.id)) return send(res, 200, summary(findItem(first.id)));
  const to = targetsFromRequest(req, url, bodyTo);
  await ensureSpace(Buffer.byteLength(text));
  const fields = { kind: 'text', text };
  const reply = replyRef(bodyReply); // (1.14.0)
  if (reply) fields.reply = reply;
  if (text.length > INLINE_TEXT_LIMIT) {
    fields.id = newId();
    await writeFileDurable(textPath(fields.id), text);
    Object.assign(fields, { text: cutText(text, LIST_TEXT_LIMIT), textLength: text.length, textFile: true });
  }
  const item = newItem(req, url, fields, to);
  addItem(item);
  if (repeatKey) {
    recentTexts.set(repeatKey, { id: item.id, at: now() });
    if (recentTexts.size > 2000) for (const [k, v] of recentTexts) { if (now() - v.at < REPEAT_MS && recentTexts.size <= 1500) break; recentTexts.delete(k); }
  }
  await saved();
  send(res, 201, summary(item));
}

// (1.30.2) texts sent with a nonce lately: "<device>:<nonce>" -> { id, at }
const recentTexts = new Map();
const REPEAT_MS = 15 * 60e3;

// Optional image size from the sender, for laying out previews before they load.
function imageSize(w, h) {
  const ok = v => Number.isInteger(v) && v > 0 && v <= 100_000;
  w = Number(w);
  h = Number(h);
  return ok(w) && ok(h) ? { w, h } : {};
}

// Simple one-shot upload: the whole file is the request body.
async function postFile(req, res, _m, url) {
  if (String(req.headers['content-type'] || '').startsWith('multipart/')) {
    throw httpError(400, 'Send the file as the raw request body (e.g. curl -T file), not as a multipart form');
  }
  const declared = Number(req.headers['content-length']);
  if (declared > MAX_UPLOAD) throw httpError(413, `File is larger than the ${formatSize(MAX_UPLOAD)} limit`);
  const to = targetsFromRequest(req, url);
  const known = Number.isFinite(declared);
  await ensureSpace(known ? declared : 0);
  // (1.30.2, the review's Low) one of unknown length (chunked) stops at the room there is
  const limit = known ? MAX_UPLOAD : await roomLeft();
  const name = fileNameFrom(req, url);
  const expect = senderSha(url.searchParams.get('sha256')); // (1.40)
  const id = newId();
  const dest = filePath(id);
  const hash = crypto.createHash('sha256');
  let size;
  try {
    size = await receiveBody(req, dest, limit, {
      onStored: bufs => { for (const b of bufs) hash.update(b); },
      durable: { want: (_n, end) => end, done: () => syncDir(DIR.files) },
    });
  } catch (err) {
    await rmQuiet(dest);
    if (err.status === 413 && limit < MAX_UPLOAD) throw httpError(507, `Not enough space on the Beam server for ${name} (${formatSize(limit)} available)`);
    if (err.status === 413) throw httpError(413, `File is larger than the ${formatSize(MAX_UPLOAD)} limit`);
    if (err.code === 'ENOSPC') throw diskFull();
    if (!res.headersSent && !res.socket?.destroyed) throw httpError(400, 'Upload interrupted');
    return;
  }
  const sha256 = hash.digest('hex');
  if (expect && sha256 !== expect) {
    await rmQuiet(dest);
    throw damaged(name, id, deviceIdOf(req, url), deviceNameOf(req, url));
  }
  const ticket = ticketFor(url.searchParams.get('ticket'), resolveAlias(deviceIdOf(req, url) || ''), to); // (1.52) PC to PC
  const put = Boolean(ticket) || (url.searchParams.get('put') === '1' && to.length === 1 && canWriteFiles(devices[to[0]])); // (1.52) to be put in a folder there
  const item = newItem(req, url, { id, kind: 'file', name, size, mime: mimeFor(name, req.headers['content-type']), ...imageSize(url.searchParams.get('w'), url.searchParams.get('h')), sha256,
    ...(put && { put: true }), ...(ticket && { ticket: url.searchParams.get('ticket'), ...(url.searchParams.get('folder') === '1' && { folder: true }) }) }, to);
  addItem(item);
  await saved();
  send(res, 201, publicItem(item));
  if (item.ticket) putTicketed(item).catch(() => {});
}

function fileNameFrom(req, url) {
  let raw = url.searchParams.get('name');
  if (!raw) {
    // Header values arrive as latin1; clients send either %-encoded or raw UTF-8 names.
    raw = String(req.headers['x-filename'] || '');
    if (/[^\x00-\x7f]/.test(raw)) raw = Buffer.from(raw, 'latin1').toString('utf8');
    else try { raw = decodeURIComponent(raw); } catch {}
  }
  return sanitizeName(raw);
}

// ---------------------------------------------------------------- API: resumable uploads

function uploadPaths(id) {
  return { meta: path.join(DIR.uploads, `${id}.json`), part: path.join(DIR.uploads, `${id}.part`) };
}

function saveUploadMeta(upload) {
  const { busy, activeReq, settled, cancelled, lastByte, lastEvent, watchers, syncedAt, metaSaving, hash, hashed, ...meta } = upload;
  const json = JSON.stringify(meta);
  const write = () => writeFileDurable(uploadPaths(upload.id).meta, json);
  // One save at a time per upload: two at once would trip over the same temporary file.
  const saving = (upload.metaSaving || Promise.resolve()).then(write, write);
  upload.metaSaving = saving.catch(() => {});
  return saving;
}

// An upload's resume point survives a power cut only once its bytes are fsynced: after one, the partial file may be
// longer than what reached the disk (a zero-filled tail). So the partial file is fsynced every 64 MB or 4 s of a
// transfer, when a PUT fails, and before the upload finishes; only then is `synced` (in its metadata) moved on,
// and a restart resumes from `synced`, cutting the file back to it. A PUT's reply gives the offset to go on from;
// after a crash, the next PUT's 409 names the last durable one.
const SYNC_BYTES = FAST_TIMEOUTS ? 256 * 1024 : 64 * MB;
const SYNC_MS = FAST_TIMEOUTS ? 1000 : 4000;

// On a clean stop: every upload's bytes so far are made durable, so a restart doesn't cut anything off.
async function checkpointUploads() {
  const all = [...uploads.values()];
  for (const u of all) if (u.busy) u.activeReq?.destroy(); // an interrupted PUT checkpoints what arrived
  await Promise.race([Promise.all(all.map(u => u.settled)), sleep(3000)]);
  for (const u of all) {
    if (u.cancelled || !uploads.has(u.id) || u.offset <= u.synced) continue;
    try {
      const fh = await fsp.open(uploadPaths(u.id).part, 'r+');
      try { await fh.sync(); } finally { await fh.close(); }
      u.synced = u.offset;
      await saveUploadMeta(u);
    } catch {}
  }
}

async function removeUploadFiles(id) {
  const p = uploadPaths(id);
  await Promise.all([rmQuiet(p.meta), rmQuiet(p.part), rmQuiet(`${p.meta}.tmp`)]);
}

function dropUpload(upload) {
  uploads.delete(upload.id);
  upload.cancelled = true;
  upload.activeReq?.destroy();
  notifyUpload(upload);
  removeUploadFiles(upload.id);
}

// Wakes the downloads that are reading this upload while it arrives (see serveLive).
function notifyUpload(upload) {
  if (upload.watchers?.size) for (const wake of [...upload.watchers]) wake();
}

function loadUploads() {
  for (const name of fs.readdirSync(DIR.uploads)) {
    if (!name.endsWith('.json')) continue;
    try {
      const upload = JSON.parse(fs.readFileSync(path.join(DIR.uploads, name), 'utf8'));
      if (!ITEM_ID.test(upload.id)) continue;
      const part = uploadPaths(upload.id).part;
      // (1.30.2, the review's Low) Finished (renamed into files/) when Beam stopped, before its item was kept: the item
      // now, not the upload again from 0.
      const done = filePath(upload.id);
      if (!fs.existsSync(part) && fs.existsSync(done) && fs.statSync(done).size === upload.size) {
        if (!findItem(upload.id)) {
          const { id, name, size, mime, w, h, from, device, to } = upload;
          items.unshift({ id, kind: 'file', name, size, mime, ...(w && { w, h }), from, device, to: Array.isArray(to) ? to : [], delivered: {}, ts: Math.round(fs.statSync(done).mtimeMs) });
          items.sort((a, b) => b.ts - a.ts);
          persist();
          log.info(`Upload of "${upload.name}" [${shortId(upload.id)}] had finished just before Beam stopped: it's an item now`);
        }
        fs.rmSync(path.join(DIR.uploads, name), { force: true });
        continue;
      }
      const size = fs.existsSync(part) ? fs.statSync(part).size : 0;
      // Resume from the last fsynced point: after a power cut the rest may not be real data. (Uploads saved by 1.3
      // have no checkpoint and keep their size.)
      const durable = Number.isSafeInteger(upload.synced) && upload.synced >= 0 ? Math.min(upload.synced, size) : size;
      if (size > durable) {
        fs.truncateSync(part, durable);
        log.info(`Upload of "${upload.name}" [${shortId(upload.id)}] goes on from its last saved point, ${formatSize(durable)} (dropped ${formatSize(size - durable)} that might not have reached the disk)`);
      }
      upload.offset = upload.synced = durable;
      upload.to = Array.isArray(upload.to) ? upload.to : [];
      delete upload.ip;
      Object.assign(upload, { busy: false, lastByte: 0, syncedAt: now() });
      uploads.set(upload.id, upload);
    } catch {}
  }
  // Remove .part files without metadata.
  for (const name of fs.readdirSync(DIR.uploads)) {
    if (name.endsWith('.part') && !uploads.has(name.slice(0, -5))) fs.rmSync(path.join(DIR.uploads, name), { force: true });
  }
}

// `offset` is where the next chunk goes (it moves when a chunk ends); `received` (1.15.1) is what has reached the
// server, the chunk still arriving included: a download trailing the upload goes on from it after a blip instead of
// waiting for the sender.
function uploadInfo(u) {
  return { id: u.id, name: u.name, size: u.size, offset: u.offset, received: Math.max(u.offset, u.received || 0), chunkSize: CHUNK_SIZE, maxChunkSize: MAX_CHUNK };
}

const uploadEvent = (u, offset = u.offset) => ({ id: u.id, name: u.name, size: u.size, offset, mime: u.mime, from: u.from, device: u.device, to: u.to, ...(u.put && { put: true }) });

// (1.40, the 2026-11-21 audit's F1) Every upload's SHA-256, kept while its bytes are written (no second read of the
// file): `hash` holds its first `hashed` bytes (a chunk that breaks off still writes, and hashes, all it got). When
// that isn't the partial file's size (a restart keeps no hash; a write that failed; the file cut under the server), it
// is rebuilt by reading the partial file from the start: never from a copy of an earlier state, whose bytes may no
// longer be the file's. A sender may give its own (`sha256` at the start, or on a PUT's `?sha256=`, usually the
// last): a file whose bytes here don't match it never becomes an item (422, code checksum).
const SHA256_HEX = /^[a-f0-9]{64}$/;

function senderSha(value) {
  if (value === undefined || value === null || value === '') return null;
  const sha = String(value).toLowerCase();
  if (!SHA256_HEX.test(sha)) throw httpError(400, 'sha256 must be the file’s SHA-256 in hex (64 characters)');
  return sha;
}

async function uploadHash(upload) {
  if (upload.hash && upload.hashed === upload.offset) return;
  const hash = crypto.createHash('sha256');
  let at = 0;
  upload.hash = null;
  try {
    if (upload.offset > 0) {
      for await (const piece of fs.createReadStream(uploadPaths(upload.id).part, { start: 0, end: upload.offset - 1, highWaterMark: MB })) {
        hash.update(piece);
        at += piece.length;
        upload.lastByte = now(); // (busy reading: not a stalled chunk for a takeover)
      }
    }
    if (at !== upload.offset) throw new Error(`it has ${formatSize(at)}, not ${formatSize(upload.offset)}`);
  } catch (err) {
    log.warn(`Upload of "${cutText(upload.name, 80)}" [${shortId(upload.id)}]: couldn't read what it has so far for its SHA-256 (${err.message}); it goes on without one`);
    return;
  }
  if (at >= BIG_TRANSFER) log.info(`Upload of "${cutText(upload.name, 80)}" [${shortId(upload.id)}]: read its ${formatSize(at)} again for its SHA-256 (it goes on at ${percentOf(at, upload.size)})`);
  upload.hash = hash;
  upload.hashed = at;
}

function damaged(name, id, from, device) {
  log.warn(`Upload of "${cutText(name, 80)}" [${shortId(id)}] from ${whoName(from, device)} arrived damaged: its SHA-256 isn't the one the sender gave, so it wasn't kept`);
  return httpError(422, 'It arrived damaged (its SHA-256 isn’t the one that was sent): send it again', { code: 'checksum' });
}

async function createUpload(req, res, _m, url) {
  const body = await readJson(req);
  const size = Number(body.size);
  if (!Number.isSafeInteger(size) || size < 0) throw httpError(400, 'size must be a whole number of bytes');
  if (size > MAX_UPLOAD) throw httpError(413, `File is larger than the ${formatSize(MAX_UPLOAD)} limit`);
  const to = targetsFromRequest(req, url, body.to);
  const expect = senderSha(body.sha256); // (1.40)
  await ensureSpace(size);
  const name = sanitizeName(body.name);
  const ticket = ticketFor(body.ticket, resolveAlias(deviceIdOf(req, url) || ''), to) ? body.ticket : null; // (1.52) PC to PC
  const put = Boolean(ticket) || (body.put === true && to.length === 1 && canWriteFiles(devices[to[0]]));
  const upload = {
    id: newId(),
    name,
    size,
    mime: mimeFor(name, body.mime),
    ...imageSize(body.w, body.h),
    ...(expect && { expect }),
    ...(put && { put: true }), ...(ticket && { ticket, ...(body.folder === true && { folder: true }) }),
    to,
    from: deviceIdOf(req, url),
    device: deviceNameOf(req, url) || nameOf(deviceIdOf(req, url)) || 'Unknown device',
    offset: 0,
    synced: 0,
    touched: now(),
    busy: false,
    lastByte: 0,
  };
  upload.started = now();
  upload.syncedAt = now();
  if (size >= BIG_TRANSFER) log.info(`Upload started: "${cutText(name, 80)}" (${formatSize(size)}) from ${whoName(upload.from, upload.device)} to ${targetsText(to)} [${shortId(upload.id)}]`);
  uploads.set(upload.id, upload);
  await fsp.writeFile(uploadPaths(upload.id).part, '');
  await saveUploadMeta(upload);
  // Its first event wakes the devices it is for, even in background mode: they may start downloading at once.
  broadcast('upload', uploadEvent(upload), c => isFor(upload, c.deviceId));
  send(res, 201, uploadInfo(upload));
}

function getUpload(req, res, [id]) {
  const upload = uploads.get(id);
  upload ? send(res, 200, uploadInfo(upload)) : send(res, 404, { error: 'Upload not found (it may have finished or expired)' });
}

async function cancelUpload(req, res, [id]) {
  const upload = uploads.get(id);
  if (!upload) return send(res, 404, { error: 'Not found' });
  uploads.delete(id);
  upload.cancelled = true;
  notifyUpload(upload);
  log.info(`Upload of "${upload.name}" [${shortId(id)}] cancelled at ${percentOf(upload.offset, upload.size)} (by ${whoName(deviceIdOf(req, new URL(req.url, 'http://beam')))})`);
  if (upload.busy) {
    upload.activeReq?.destroy();
    await upload.settled;
  }
  // (1.35.2, the audit's finding 7) its last chunk finished meanwhile: the item stands (no upload-cancelled for it)
  if (findItem(id)) return send(res, 409, { error: 'It had finished already', id });
  await removeUploadFiles(id);
  broadcast('upload-cancelled', { id });
  send(res, 204);
}

async function partSize(id) {
  try { return (await fsp.stat(uploadPaths(id).part)).size; } catch { return 0; }
}

async function putChunk(req, res, [id], url) {
  const upload = uploads.get(id);
  if (!upload) throw httpError(404, 'Upload not found (it may have finished or expired)');
  if (upload.busy) {
    // A chunk whose connection went quiet (a phone that switched networks) would block the upload until the
    // server restarts; a new PUT takes over once it has been idle for 30 s.
    if (now() - upload.lastByte < TAKEOVER_IDLE_MS) throw httpError(409, 'Another chunk is still being written', { offset: upload.offset });
    log.warn(`Upload of "${upload.name}" [${shortId(id)}]: its connection stalled, taking over with a new one (the device probably changed networks)`);
    upload.activeReq?.destroy();
    await upload.settled;
    if (upload.cancelled || !uploads.has(id)) throw httpError(404, 'Upload not found (it may have finished or expired)');
    if (upload.busy) throw httpError(409, 'Another chunk is still being written', { offset: upload.offset });
  }
  const rawOffset = url.searchParams.get('offset');
  const offset = rawOffset === null || rawOffset === '' ? 0 : Number(rawOffset);
  if (offset !== upload.offset) throw httpError(409, 'Wrong offset', { offset: upload.offset });
  const expect = senderSha(url.searchParams.get('sha256')); // (1.40)
  if (expect) upload.expect = expect;

  if (offset > 0 && now() - upload.touched > 60_000) {
    log.info(`Upload of "${upload.name}" [${shortId(id)}] resumed at ${percentOf(offset, upload.size)} after ${durationText(now() - upload.touched)}`);
  }
  let settle;
  upload.settled = new Promise(resolve => { settle = resolve; });
  Object.assign(upload, { busy: true, activeReq: req, lastByte: now(), touched: now() });
  let failure = null;
  const start = upload.offset;
  const durable = {
    // During the PUT: every 64 MB or 4 s. At its end: also when it broke off or finished the upload.
    want: (written, end, failed) => !upload.cancelled && (start + written - upload.synced >= SYNC_BYTES
      || now() - upload.syncedAt >= SYNC_MS || (end && (failed || start + written === upload.size))),
    done: written => {
      upload.synced = start + written;
      upload.syncedAt = now();
      return upload.cancelled ? undefined : saveUploadMeta(upload);
    },
  };
  await uploadHash(upload).catch(() => {}); // (1.40)
  try {
    await receiveBody(req, uploadPaths(id).part, upload.size - upload.offset, {
      flags: 'a',
      durable,
      onWritten: () => notifyUpload(upload),
      onStored: (bufs, bytes) => {
        if (!upload.hash) return;
        for (const b of bufs) upload.hash.update(b);
        upload.hashed += bytes;
      },
      onData: received => {
        upload.received = start + received;
        upload.lastByte = upload.touched = now();
        if (now() - (upload.lastEvent || 0) >= 1000) {
          upload.lastEvent = now();
          broadcast('upload', uploadEvent(upload, upload.offset + received));
        }
      },
    });
  } catch (err) {
    failure = err;
  }
  notifyUpload(upload); // the chunk's last bytes are on disk now
  try {
    if (upload.cancelled) {
      if (!res.headersSent && !res.socket?.destroyed) send(res, 404, { error: 'The upload was cancelled' });
      return;
    }
    // Keep whatever arrived intact; the client resumes from the real size.
    upload.offset = await partSize(id);
    if (upload.offset > upload.size) {
      dropUpload(upload);
      broadcast('upload-cancelled', { id });
      throw httpError(413, 'More data than the declared size');
    }
    if (failure) {
      if (failure.status === 413) throw httpError(413, 'More data than the declared size', { offset: upload.offset });
      if (failure.code === 'ENOSPC') throw diskFull(upload.offset);
      if (!res.headersSent && !res.socket?.destroyed) throw httpError(400, 'Chunk interrupted', { offset: upload.offset });
      return;
    }
    if (upload.offset < upload.size) return send(res, 200, { offset: upload.offset, done: false });
    // (1.40) Its SHA-256, and the sender's checked against it before it becomes an item: a damaged file is dropped
    // (the sender starts over; a download that followed it learns it from upload-cancelled, `damaged`).
    const sha256 = upload.hash && upload.hashed === upload.size ? upload.hash.digest('hex') : null;
    upload.hash = null;
    if (sha256 && upload.expect && sha256 !== upload.expect) {
      uploads.delete(id);
      upload.cancelled = true;
      notifyUpload(upload);
      await removeUploadFiles(id);
      broadcast('upload-cancelled', { id, damaged: true });
      throw damaged(upload.name, id, upload.from, upload.device);
    }
    // The item appears in the same turn as the rename completes, so a download never finds neither the partial
    // file nor the item; the folder is fsynced before the answer.
    await fsp.rename(uploadPaths(id).part, filePath(id));
    uploads.delete(id);
    const { name, size, mime, w, h, from, device, to } = upload;
    const item = { id, kind: 'file', name, size, mime, ...(w && { w, h }), ...(sha256 && { sha256 }), from, device, to, delivered: {}, ts: now(),
      ...(upload.put && { put: true }), ...(upload.ticket && { ticket: upload.ticket, ...(upload.folder && { folder: true }) }) }; // (1.52)
    if (size >= BIG_TRANSFER && upload.started) {
      log.info(`Upload finished: "${cutText(name, 80)}" [${shortId(id)}] in ${durationText(now() - upload.started)} (average ${speedText(size, now() - upload.started)})`);
    }
    broadcast('upload-done', { id });
    addItem(item);
    notifyUpload(upload);
    await syncDir(DIR.files);
    // (1.35.2, the audit's finding 4) the item saved first: a stop between the two used to leave a file with neither
    // its item nor its upload record (moved aside at the next start; the sender's retry got 404 and sent it all again)
    await saved();
    await rmQuiet(uploadPaths(id).meta);
    send(res, 201, { done: true, item: publicItem(item) });
    if (item.ticket) putTicketed(item).catch(() => {}); // (1.52) PC to PC
  } finally {
    upload.busy = false;
    upload.activeReq = null;
    settle();
  }
}

// ---------------------------------------------------------------- API: files, thumbnails, events, misc

async function getFile(req, res, [id], url) {
  const item = findItem(id);
  const upload = !item && uploads.get(id);
  if (upload && !upload.cancelled) return serveLive(req, res, upload, url);
  if (!item || item.kind !== 'file') return send(res, 404, { error: 'Not found' });
  const inline = url.searchParams.has('inline');
  const logged = !inline && req.method !== 'HEAD' && noteDownload(req, url, item);
  await serveFile(req, res, filePath(id), item.name, item.mime, inline, {
    etag: `"f-${item.id}-${item.size}"`, lastModified: item.ts, sha256: item.sha256,
    onFinish: ({ bytes, ms }) => {
      if (logged && bytes >= BIG_TRANSFER) log.info(`Download finished: [${shortId(id)}] to ${whoName(deviceIdOf(req, url), 'a browser')}, ${formatSize(bytes)} in ${durationText(ms)} (${speedText(bytes, ms)})`);
    },
  });
}

// A file that is still being uploaded (GET /api/file/<upload id>). The response announces the final size and sends
// bytes as they reach the disk, read from the partial file, so a slow reader never slows the upload; a range beyond
// what has arrived waits. It is cut off when no new bytes arrive for 60 s or the upload is cancelled; the client
// then resumes with Range and If-Range, and the ETag is the finished file's, so that works across the finish.
const LIVE_IDLE_MS = FAST_TIMEOUTS ? 1500 : 60_000;
const LIVE_READ = 1024 * 1024;

async function serveLive(req, res, upload, url) {
  const { id, size, mime, name } = upload;
  const etag = `"f-${id}-${size}"`;
  const inline = url.searchParams.has('inline') && /^(image|video|audio)\//.test(mime) && mime !== 'image/svg+xml';
  const headers = {
    'Content-Type': mime,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
    ETag: etag,
  };
  // No Last-Modified yet (the item's time is when it finishes), so only an ETag If-Range resumes.
  const range = rangeOf(req, size, { etag, lastModified: Infinity });
  if (range === 'unsatisfiable') return send(res, 416, '', { 'Content-Range': `bytes */${size}` });
  let start = 0;
  let end = size - 1;
  let status = 200;
  if (range) {
    ({ start, end } = range);
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size ? end - start + 1 : 0;
  let fh;
  try {
    fh = await fsp.open(uploadPaths(id).part, 'r');
  } catch {
    // It finished in the meantime: the partial file is the item's file now.
    try {
      fh = await fsp.open(filePath(id), 'r');
    } catch {
      return findItem(id) ? getFile(req, res, [id], url) : send(res, 404, { error: 'Not found' });
    }
  }
  const watchers = (upload.watchers ||= new Set());
  let wake = null;
  const onWake = () => wake?.();
  watchers.add(onWake);
  res.once('close', onWake);
  let pos = start;
  try {
    res.writeHead(status, headers);
    if (req.method === 'HEAD' || !size) return res.end();
    res.flushHeaders(); // the client learns the size (and that it's coming) before the first byte has arrived
    if (!url.searchParams.has('inline') && !/^bytes=[1-9]/.test(req.headers.range || '')) noteDownload(req, url, { id, kind: 'file', name, size });
    let grew = now();
    let known = 0; // (audit P-2) the size last seen on disk: looked at again only once it has been read up to
    // The client can leave during any await below: check after each one, or the loop would wait for a 'drain' or
    // 'close' that already happened and keep the file open for good.
    while (pos <= end && !res.destroyed) {
      if (pos >= known) known = (await fh.stat()).size;
      const available = Math.min(known, end + 1);
      if (res.destroyed) break;
      if (available > pos) {
        const chunk = Buffer.allocUnsafe(Math.min(LIVE_READ, available - pos));
        const { bytesRead } = await fh.read(chunk, 0, chunk.length, pos);
        if (res.destroyed) break;
        if (bytesRead > 0) {
          pos += bytesRead;
          grew = now();
          if (!res.write(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead))) await drained(res);
          continue;
        }
      }
      // Nothing new on disk. Finished just now: the handle still reads the renamed file, so read the rest.
      // Cancelled, or nothing new for 60 s: cut off.
      if (uploads.get(id) !== upload || upload.cancelled) {
        if (findItem(id) && (await fh.stat()).size > pos && !res.destroyed) continue;
        break;
      }
      if (now() - grew > LIVE_IDLE_MS) break;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 1000);
        wake = () => { clearTimeout(timer); resolve(); };
      });
      wake = null;
    }
  } finally {
    watchers.delete(onWake);
    await fh.close().catch(() => {});
  }
  if (res.destroyed || res.writableEnded) return;
  if (pos > end) res.end();
  else res.destroy(); // cut off: the client resumes (or gives up on upload-cancelled)
}

// Resolves once the client has taken what was sent ('drain') or is gone ('close', or already destroyed). Only those
// end the wait: new upload data must not, or a slow reader would have the upload piled up in memory for it.
function drained(res) {
  return new Promise(resolve => {
    if (res.destroyed || !res.writableNeedDrain) return resolve();
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

function rangeOf(req, size, { etag, lastModified }) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (!match || (!match[1] && !match[2]) || !size) return null; // absent, invalid or multi-range, or empty file
  // If-Range: only resume when the client's copy is this very file.
  const ifRange = req.headers['if-range'];
  if (ifRange) {
    const ok = /^(W\/)?"/.test(ifRange) ? ifRange === etag : Date.parse(ifRange) >= Math.floor(lastModified / 1000) * 1000;
    if (!ok) return null;
  }
  let start;
  let end = size - 1;
  if (match[1] === '') {
    start = Math.max(0, size - Number(match[2]));
    if (Number(match[2]) === 0) return 'unsatisfiable';
  } else {
    start = Number(match[1]);
    if (match[2] !== '') {
      const last = Number(match[2]);
      if (last < start) return null; // "5-2" is invalid: ignore the header
      end = Math.min(end, last);
    }
  }
  return start >= size ? 'unsatisfiable' : { start, end };
}

async function serveFile(req, res, file, name, mime, inline, { cache = 'private, max-age=31536000, immutable', etag, lastModified, onFinish, sha256 } = {}) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return send(res, 404, { error: 'File is missing' }); }
  inline = inline && /^(image|video|audio)\//.test(mime) && mime !== 'image/svg+xml';
  lastModified ??= stat.mtimeMs;
  etag ??= `"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
  const headers = {
    'Content-Type': mime,
    'Content-Disposition': contentDisposition(inline ? 'inline' : 'attachment', name),
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cache,
    'Accept-Ranges': 'bytes',
    ETag: etag,
    'Last-Modified': new Date(lastModified).toUTCString(),
    // (1.40) the whole file's SHA-256 (RFC 9530), also on a 206: a receiver checks what it saved against it
    ...(sha256 && { 'Repr-Digest': `sha-256=:${Buffer.from(sha256, 'hex').toString('base64')}:` }),
  };
  if (req.headers['if-none-match'] === etag) return send(res, 304, '', headers);
  const range = rangeOf(req, stat.size, { etag, lastModified });
  if (range === 'unsatisfiable') return send(res, 416, '', { 'Content-Range': `bytes */${stat.size}` });
  let start = 0;
  let end = stat.size - 1;
  let status = 200;
  if (range) {
    ({ start, end } = range);
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  headers['Content-Length'] = stat.size ? end - start + 1 : 0;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || !stat.size) return res.end();
  const began = now();
  const complete = await pipeline(fs.createReadStream(file, { start, end, highWaterMark: MB }), res).then(() => true, () => false);
  if (complete) onFinish?.({ bytes: end - start + 1, ms: now() - began });
}

const THUMB_TYPES = { 'image/jpeg': 'jpeg', 'image/webp': 'webp' };

// Sender-made thumbnails for image and video items (the server has no image libraries).
async function putThumb(req, res, [id]) {
  const item = findItem(id);
  if (!item || item.kind !== 'file') return send(res, 404, { error: 'Not found' });
  if (!/^(image|video)\//.test(item.mime)) throw httpError(400, 'Thumbnails are only for images and videos');
  const format = THUMB_TYPES[String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()];
  if (!format) throw httpError(415, 'Send the thumbnail as image/jpeg or image/webp');
  const data = await readBody(req, MAX_THUMB).catch(err => { throw err.status === 413 ? httpError(413, 'Thumbnails can be at most 256 KB') : err; });
  const looksRight = format === 'jpeg'
    ? data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
    : data.length > 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP';
  if (!looksRight) throw httpError(400, `That isn't a ${format.toUpperCase()} image`);
  // (2026-11-05, the user's review M8) its size from its header: a small file that says 8000×8000 decodes to hundreds
  // of MB on a phone (and crashed it every time its picture was shown)
  const dims = thumbDims(data, format);
  if (!dims || dims.w > 2048 || dims.h > 2048) throw httpError(400, 'A thumbnail can be at most 2048 pixels a side');
  await writeFileDurable(thumbPath(id), data);
  if (!findItem(id)) { await rmQuiet(thumbPath(id)); return send(res, 404, { error: 'Not found' }); }
  item.thumb = format;
  itemChanged(item);
  broadcastUpdate(item);
  send(res, 204);
}

// (thumbDims: lib/imagesize.js since 1.34.1)

async function getThumb(req, res, [id]) {
  const item = findItem(id);
  if (!item?.thumb) return send(res, 404, { error: 'No thumbnail' });
  await serveFile(req, res, thumbPath(id), `${item.id}.${item.thumb === 'webp' ? 'webp' : 'jpg'}`, `image/${item.thumb}`, true, { cache: 'private, max-age=86400' });
}

const APP_LABEL = { windows: 'Windows', android: 'Android', linux: 'Linux', work: 'work agent' }; // (1.47: work)

async function downloadApp(req, res, [platform]) {
  const file = path.join(DIST_DIR, APPS[platform]);
  const mime = platform === 'android' ? MIME.apk : platform === 'linux' ? MIME.js : MIME.exe;
  if (!fs.existsSync(file)) return send(res, 404, { error: `The ${platform} app hasn't been built yet` });
  if (req.method !== 'HEAD' && !/^bytes=[1-9]/.test(req.headers.range || '')) {
    const url = new URL(req.url, 'http://beam');
    if (platform === 'work' && deviceIdOf(req, url)) workDownloadAt.set(resolveAlias(deviceIdOf(req, url)), now()); // (1.50.1)
    const version = readJsonQuiet(`${file}.json`)?.version || '?';
    log.info(`${whoName(deviceIdOf(req, url), `A device at ${describeWhereSync(req)}`)} is downloading the ${APP_LABEL[platform]} app ${version}`);
  }
  // The file changes whenever the app is rebuilt, so it must not be cached for long.
  await serveFile(req, res, file, APPS[platform], mime, false, { cache: 'no-cache' });
}

// ---------------------------------------------------------------- Beam for Linux's installer (1.22)
// `curl -fsSL <Beam>/install/linux | bash` on a Linux computer that's on the tailnet: GET /install/linux is the script
// (linux/install.sh) with this Beam's address in it, GET /install/linux/beam.js the app it installs (dist's
// beam-linux.js). Both without a sign-in: that's how a new computer gets the app, which then signs in as it installs
// (Tailscale, else a code to approve). Neither holds anything that isn't in the app's source.

const LINUX_INSTALLER = path.join(__dirname, 'linux', 'install.sh');
const HOST_HEADER = /^([a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*|\[[0-9a-f:.]{2,45}\])(:\d{1,5})?$/;

// The address the request came to (through tailscale serve: the name it was asked for): the computer reached Beam
// there, so its app will too. Only a plain host name or address, as it goes into a shell script.
function requestBase(req) {
  const host = requestHost(req).trim().toLowerCase();
  if (HOST_HEADER.test(host)) return `${isHttps(req) ? 'https' : 'http'}://${host}`;
  const known = publicBaseSync();
  return known && /^https?:\/\/[a-z0-9.:[\]-]+$/i.test(known) ? known : null;
}

// (audit 2026-10-11 S-9) What it installs runs on that computer: never over plain http on a LAN, where anyone on the
// network could change it on the way. https (tailscale serve), or a Tailscale address (WireGuard underneath), or this
// machine itself.
function installAddressOk(base) {
  let u;
  try { u = new URL(base); } catch { return false; }
  if (u.protocol === 'https:') return true;
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) || /^fd7a:115c:a1e0:/.test(host)
    || host === 'localhost' || /^127\./.test(host) || host === '::1';
}
const INSTALL_HTTPS_ONLY = 'Beam for Linux installs only through Beam\'s https address (tailscale serve) or its Tailscale address, never plain http on a local network.\n';

async function linuxInstall(req, res, pathname) {
  req.routeName = 'linuxInstall';
  if (!installAddressOk(originOf(req))) return send(res, 403, INSTALL_HTTPS_ONLY, { 'Content-Type': 'text/plain; charset=utf-8' });
  if (pathname === '/install/linux/beam.js') {
    const file = path.join(DIST_DIR, APPS.linux);
    if (!fs.existsSync(file)) return send(res, 404, 'Beam for Linux hasn\'t been built on this Beam yet (node linux/build.mjs).\n', { 'Content-Type': 'text/plain; charset=utf-8' });
    if (req.method !== 'HEAD') log.info(`A computer at ${describeWhereSync(req)} is installing Beam for Linux ${readJsonQuiet(`${file}.json`)?.version || '?'}`);
    return serveFile(req, res, file, 'beam.js', MIME.js, true, { cache: 'no-cache' });
  }
  const base = requestBase(req);
  let script;
  try { script = await fsp.readFile(LINUX_INSTALLER, 'utf8'); } catch { return send(res, 404, 'No installer here.\n', { 'Content-Type': 'text/plain; charset=utf-8' }); }
  if (!base) return send(res, 400, 'Open this through Beam\'s own address.\n', { 'Content-Type': 'text/plain; charset=utf-8' });
  // (text/plain: a browser shows it, to read before running it)
  send(res, 200, script.replace(/\r\n/g, '\n').replace('__BEAM_URL__', base), { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
}

// (1.46.1, the user: "i want this to be as easy as it can to add") The work agent for a new work PC, without a sign-in,
// as Beam for Linux's app is: GET /install/work/BeamWork.exe (dist's signed build). Nothing in it that isn't in its
// source (the update key's public half); it signs in with an enrollment key as it installs. Only through https or a
// Tailscale address (installAddressOk), so nothing on a local network can swap it on the way.
async function workInstall(req, res) {
  req.routeName = 'workInstall';
  const text = { 'Content-Type': 'text/plain; charset=utf-8' };
  if (!installAddressOk(originOf(req))) return send(res, 403, 'Beam’s work agent installs only through Beam’s https address or its Tailscale address.\n', text);
  const file = path.join(DIST_DIR, APPS.work);
  if (!fs.existsSync(file)) return send(res, 404, 'The work agent hasn’t been built on this Beam yet (work-agent\\build.cmd).\n', text);
  if (req.method !== 'HEAD' && !/^bytes=[1-9]/.test(req.headers.range || '')) {
    log.info(`A computer at ${describeWhereSync(req)} is downloading the work agent ${readJsonQuiet(`${file}.json`)?.version || '?'} to install it`);
  }
  return serveFile(req, res, file, 'BeamWork.exe', MIME.exe, false, { cache: 'no-cache' });
}

// ---------------------------------------------------------------- app updates
// Each build drops a sidecar next to the app in dist/ (beam.apk.json, Beam.exe.json) with its version; apps
// compare it with their own and update themselves, verifying the SHA-256.

const sha256Cache = new Map(); // file -> { mtimeMs, size, hash }
async function fileSha256(file) {
  const stat = await fsp.stat(file);
  const cached = sha256Cache.get(file);
  if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return { hash: cached.hash, size: stat.size };
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  const hex = hash.digest('hex');
  sha256Cache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, hash: hex });
  return { hash: hex, size: stat.size };
}

// Reads a sidecar without touching it: a build may still be writing it.
function readJsonQuiet(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPlainObject(v) ? v : null;
  } catch {
    return null;
  }
}

async function appUpdates() {
  const out = {};
  for (const [platform, name] of Object.entries(APPS)) {
    const file = path.join(DIST_DIR, name);
    const meta = readJsonQuiet(`${file}.json`);
    if (!fs.existsSync(file) || !meta?.version) continue;
    // (1.55.1) one build that can't be read (an antivirus holding it: ESET did with the work agent on 2026-12-11) is
    // left out of the offers; it used to fail the whole answer, so no app of any kind heard of its own update
    let sum;
    try { sum = await fileSha256(file); } catch (err) {
      logOnce(`dist-unreadable ${name}`, `Couldn't read dist\\${name} for the update offers (${err.code || err.message}): left out until it reads again`, n => `...and ${n} more times`);
      continue;
    }
    out[platform] = { ...meta, url: `/download/${platform}`, size: sum.size, sha256: sum.hash };
  }
  return out;
}

// (1.19) While a Windows build goes to one PC first, the other Windows apps aren't offered it yet.
async function getUpdates(req, res, _m, url) {
  const updates = await appUpdates();
  noticeWindowsBuild(updates);
  send(res, 200, offersFor(deviceIdOf(req, url), updates));
}

// A Windows app that connects while running an older version than the one in dist is told at once (1.7.2). It checks
// only when it starts, every 6 hours and when told: three PCs that reconnected 2 s after a restart's "app-update"
// broadcast missed it (1.7.1's deploy). Android checks by itself; not repeated there.
async function offerUpdateOnConnect(client, req, url) {
  const app = platformOf(req, url) === 'work' ? 'work' : 'windows'; // (1.46: the work agent too)
  if (platformOf(req, url) !== app) return;
  const version = appVersionOf(req, url);
  if (!version) return;
  try {
    const updates = await appUpdates();
    noticeWindowsBuild(updates);
    const mine = offersFor(client.deviceId, updates); // (1.19)
    const offered = mine[app]?.version;
    if (!offered || offered === version || !versionAtLeast(offered, version) || client.res.writableEnded) return;
    writeTo(client, `event: app-update\ndata: ${JSON.stringify(mine)}\n\n`);
  } catch {}
}

// Tell connected apps as soon as a new build lands in dist/: fs.watch for speed (re-armed when dist/ is
// recreated), plus a check every minute for file systems where watching doesn't work (network shares).
let distWatcher = null;
let distWatchedIno = null;
let distTimer;
let lastUpdatesSent = null;

function distSignature() {
  return Object.values(APPS).flatMap(name => [name, `${name}.json`]).map(name => {
    try { const s = fs.statSync(path.join(DIST_DIR, name)); return `${name}:${s.size}:${s.mtimeMs}`; } catch { return `${name}:-`; }
  }).join('|');
}

function watchDist() {
  let ino;
  try {
    fs.mkdirSync(DIST_DIR, { recursive: true });
    ino = fs.statSync(DIST_DIR).ino;
  } catch {
    return;
  }
  if (distWatcher && ino === distWatchedIno) return;
  try { distWatcher?.close(); } catch {}
  try {
    distWatcher = fs.watch(DIST_DIR, () => {
      clearTimeout(distTimer);
      distTimer = setTimeout(checkDist, 3000); // builds write several files; wait for them to settle
    });
    distWatcher.on('error', () => { try { distWatcher.close(); } catch {} distWatcher = null; });
    distWatchedIno = ino;
  } catch {
    distWatcher = null;
  }
}

let distSeen = null;
async function checkDist() {
  const signature = distSignature();
  if (signature === distSeen) return;
  distSeen = signature;
  try {
    const updates = await appUpdates();
    const json = JSON.stringify(updates);
    if (lastUpdatesSent !== null && json !== lastUpdatesSent) {
      const before = JSON.parse(lastUpdatesSent);
      const changed = Object.entries(updates).filter(([p, u]) => before[p]?.sha256 !== u.sha256)
        .map(([p, u]) => `${APP_LABEL[p] || p} ${u.version}`);
      if (changed.length) log.info(`New app build${changed.length > 1 ? 's' : ''} published: ${changed.join(', ')}; telling connected apps to update`);
      noticeWindowsBuild(updates);
      broadcast('app-update', updates, null, c => offersFor(c.deviceId, updates) === updates); // (1.19: not the held-back PCs)
    }
    lastUpdatesSent = json;
  } catch {}
}

// ---------------------------------------------------------------- updates one PC at a time (1.19)
// A new Windows build goes to one PC first (the pilot: this server's own PC when its Beam app is online, else the
// Windows app seen last), and to the others once the pilot has run it for 10 minutes and is still connected (the user:
// "lets keep going", on updates one PC at a time: on 2026-10-07 all 7 PCs installed 1.13.0 within 3 minutes). A pilot
// that tries it and goes back (Beam for Windows rolls back a build that fails its health check, and reports why) stops
// it there, with an alert. A pilot that hasn't installed it within 30 minutes (asleep, updates turned off, being
// controlled) hands over to another online PC. Settings → Server shows where it is, can offer it to every PC at once,
// and turns this off (`stagedUpdates`). Windows only: Android is one phone. State: settings.rollout.

const PILOT_MS = FAST_TIMEOUTS ? 1500 : 10 * 60e3;
const PILOT_SWITCH_MS = FAST_TIMEOUTS ? 3000 : 30 * 60e3;
const PILOT_GONE_MS = FAST_TIMEOUTS ? 600 : 5 * 60e3; // (1.35.2) a first PC offline this long before its minutes: another one
let knownWindowsBuild = null; // the Windows build in dist when last looked at (its sha256; '' for none)

const stagedOn = () => settings.stagedUpdates !== false && env.BEAM_STAGED_UPDATES !== '0';
const windowsApps = () => Object.values(devices).filter(d => d.platform === 'windows' && d.appVersion && !d.temporary);
const activeRollout = () => { const r = settings.rollout; return r && !r.released && !r.halted ? r : null; };

function rolloutChanged() {
  persistSettings();
  broadcast('settings', publicSettings());
}

// (1.35.2) Never a PC in a remote control session, on either side, while another can go first: its app waits for the
// session's end (2026-11-20: Windows 1.27.1 went back and forth between Desktop and Robin Laptop, controlling each
// other, for 2 h 40 min).
function inRcSession(id) {
  for (const x of rcSessions.values()) if (x.host === id || x.viewer === id) return true;
  return false;
}

function choosePilot(skip = new Set()) {
  const ok = d => d && d.appVersion && isOnline(d.id) && !skip.has(d.id);
  const own = ownPc();
  const free = d => ok(d) && !inRcSession(d.id);
  if (free(own)) return own;
  const byLastSeen = windowsApps().sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  return byLastSeen.find(free) || (ok(own) ? own : null) || byLastSeen.find(ok) || null;
}

// Looks at the Windows build in dist: the first look at it (a server start) only notes it (a rollout already under way
// for it goes on); a new one starts a rollout when there's more than one PC to update.
function noticeWindowsBuild(updates) {
  const w = updates.windows;
  const sha = w?.sha256 || '';
  // (the file and its sidecar together: a look between a build's two writes sees a new file with the old version)
  const key = `${sha}|${w?.version || ''}`;
  if (knownWindowsBuild === null) {
    knownWindowsBuild = key;
    if (settings.rollout && (settings.rollout.sha256 !== sha || settings.rollout.version !== w?.version)) { delete settings.rollout; persistSettings(); }
    return;
  }
  if (key === knownWindowsBuild) return;
  knownWindowsBuild = key;
  if (!w || !stagedOn() || windowsApps().length < 2) {
    if (settings.rollout) { delete settings.rollout; rolloutChanged(); }
    return;
  }
  const pilot = choosePilot();
  settings.rollout = { version: w.version, sha256: sha, pilot: pilot?.id || null, since: now() };
  log.info(`Windows ${w.version}: ${pilot ? `offered to ${pilot.name} first` : 'held until a PC connects to try it first'}; the other PCs get it once it has run there for ${durationText(PILOT_MS)}`);
  if (pilot && versionAtLeast(pilot.appVersion, w.version)) pilotRuns(pilot);
  rolloutChanged();
}

// What a device is offered: the build being rolled out only to the pilot among the Windows apps (a rollout without a
// pilot takes the first Windows app that connects). (1.25.4, the user's audit of 2026-10-14) A build stopped at its pilot
// stays held back too: until then any PC that asked or connected after the stop was offered it.
function offersFor(deviceId, updates) {
  const r = settings.rollout?.released ? null : settings.rollout; // (waiting on its pilot, or stopped there)
  const d = devices[resolveAlias(deviceId || '')];
  if (!r || !updates.windows || updates.windows.sha256 !== r.sha256 || d?.platform !== 'windows' || d.id === r.pilot) return updates;
  if (!r.halted && !r.pilot && d.appVersion && isOnline(d.id)) {
    r.pilot = d.id;
    r.since = now();
    log.info(`Windows ${r.version}: offered to ${d.name} first (the first PC to connect)`);
    rolloutChanged();
    return updates;
  }
  const { windows, ...rest } = updates;
  return rest;
}

function pilotRuns(device) {
  const r = activeRollout();
  if (!r || r.installedAt || !versionAtLeast(device.appVersion, r.version)) return;
  // (1.35.2) another PC that took it meanwhile (its update check, a session's end) is as good a first one
  if (device.id !== r.pilot) {
    if (device.platform !== 'windows') return;
    r.pilot = device.id;
  }
  r.installedAt = now();
  log.info(`${device.name} runs Windows ${r.version}: the other PCs get it at ${clockText(r.installedAt + PILOT_MS)} if it keeps running`);
  rolloutChanged();
}

// The pilot reported that the build didn't install (or rolled back): it goes no further.
function pilotProblem(device, update) {
  const r = activeRollout();
  if (!r || device.id !== r.pilot || update.version !== r.version || !update.problem) return;
  r.halted = { at: now(), problem: String(update.problem).slice(0, 200) };
  raiseAlert('update', null, 'warn', `Beam for Windows ${r.version} didn’t work on ${device.name} (${r.halted.problem}), so the other PCs keep the version they have. Settings → Server can offer it to them anyway.`);
  rolloutChanged();
}

async function releaseRollout(why) {
  const r = activeRollout();
  if (!r) return false;
  r.released = now();
  log.info(`Windows ${r.version}: ${why}; offering it to every PC now`);
  rolloutChanged();
  try { broadcast('app-update', await appUpdates()); } catch {}
  return true;
}

function rolloutTick() {
  const r = activeRollout();
  if (!r) return;
  if (r.installedAt && now() - r.installedAt >= PILOT_MS && isOnline(r.pilot)) {
    releaseRollout(`${nameOf(r.pilot)} has run it for ${durationText(PILOT_MS)}`);
    return;
  }
  // (1.35.2, the audit's finding 6) a first PC that took it and went away before its minutes (a laptop asleep) used to
  // hold every other PC until it was back: another online one tries it first; a day is the backstop
  let why;
  if (r.installedAt && !isOnline(r.pilot)) {
    if (now() - r.installedAt >= 86400e3) { releaseRollout(`${nameOf(r.pilot)} took it a day ago and is offline`); return; }
    if (now() - Math.max(devices[r.pilot]?.lastSeen || 0, r.installedAt) < PILOT_GONE_MS) return;
    why = `${nameOf(r.pilot)} went offline before it had run it for ${durationText(PILOT_MS)}`;
  } else {
    if (r.installedAt || now() - r.since < PILOT_SWITCH_MS) return;
    why = r.pilot ? `${nameOf(r.pilot)} hasn't installed it in ${durationText(PILOT_SWITCH_MS)}` : 'no PC has taken it';
  }
  const next = choosePilot(new Set([r.pilot].filter(Boolean)));
  if (!next) return;
  log.info(`Windows ${r.version}: ${why}; offering it to ${next.name} first instead`);
  delete r.installedAt;
  r.pilot = next.id;
  r.since = now();
  rolloutChanged();
  appUpdates().then(u => sendTo(new Set([next.id]), 'app-update', u)).catch(() => {});
  if (versionAtLeast(next.appVersion, r.version)) pilotRuns(next);
}

// For Settings → Server: where the latest Windows build is (null when none went out one PC first).
function rolloutInfo() {
  const r = settings.rollout;
  if (!r) return null;
  const apps = windowsApps();
  return {
    version: r.version, pilot: r.pilot || null, pilotName: r.pilot ? nameOf(r.pilot) : null, since: r.since,
    installedAt: r.installedAt || null, releaseAt: r.installedAt && !r.released && !r.halted ? r.installedAt + PILOT_MS : null,
    released: r.released || null, halted: r.halted || null,
    running: apps.filter(d => versionAtLeast(d.appVersion, r.version)).length, pcs: apps.length,
  };
}

// POST /api/updates/release: the build waiting on its pilot (or stopped there) goes to every PC now.
async function releaseUpdate(req, res, _m, url) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t do that');
  // (1.25.4, the user's audit M1) also a build that failed on its pilot: a trusted sign-in only
  if (!isTrusted(authOf(req))) throw notTrusted('offer a Windows build to every PC');
  await readJson(req, { optional: true });
  const r = settings.rollout;
  if (!r || r.released) throw httpError(409, 'No Windows build is waiting to go to every PC');
  delete r.halted;
  await releaseRollout(`${whoName(deviceIdOf(req, url), 'A browser')} offered it to every PC`);
  record('beam', 'release', { req, url, what: `offered the Windows app ${r.version || ''} to every PC`.replace('  ', ' '), d: { version: r.version || null } }); // (1.59)
  send(res, 200, { rollout: rolloutInfo() });
}

// ---------------------------------------------------------------- API: misc

async function latestText(req, res, _m, url) {
  const me = deviceIdOf(req, url);
  const item = items.find(i => i.kind === 'text' && (!me || isFor(i, me)));
  item ? send(res, 200, await fullText(item), { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' }) : send(res, 404, '', { 'Content-Type': 'text/plain' });
}

async function latest(req, res, _m, url) {
  const kind = url.searchParams.get('kind');
  const me = deviceIdOf(req, url);
  const item = items.find(i => (!kind || i.kind === kind) && (!me || isFor(i, me)));
  item ? send(res, 200, await fullItem(item)) : send(res, 404, { error: 'Nothing yet' });
}

// (1.46) "Every device" (no `to`) never includes a work PC: it gets only what is sent to it.
const isFor = (item, deviceId) => (!item.to || item.to.length === 0 ? !isWorkDevice(deviceId) : item.to.includes(deviceId)) && item.from !== deviceId;

// GET /api/events[?mode=background|foreground][&ping=<seconds>]: the event stream (see "live updates").
function events(req, res, _m, url) {
  if (req.method === 'HEAD') return send(res, 405, { error: 'Open the event stream with GET' });
  const auth = authOf(req);
  const mode = url.searchParams.get('mode') === 'background' ? 'background' : 'foreground';
  const ping = streamPing(mode, url.searchParams.get('ping'));
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  req.socket.setNoDelay(true);
  const deviceId = deviceIdOf(req, url);
  const kind = platformOf(req, url) === 'web' ? 'web' : 'app';
  const machine = machineOf(req);
  const profile = profileOf(req, url);
  const client = {
    id: crypto.randomBytes(9).toString('base64url'), res, socket: req.socket, deviceId, kind, tokenHash: auth.hash, master: auth.via === 'master',
    mode, ping, held: [], beat: null, since: now(), lastWrite: now(), writes: 0, bytes: 0, events: 0, heldTotal: 0, pokes: 0,
    // For remote control: a session-only sign-in, the machine and Windows account, the sign-in, and whether it may
    // take part at all (see rcPcStream, sendToViewer).
    temporary: Boolean(auth.session) || Boolean(devices[deviceId]?.temporary), machine, profile,
    credKey: rcCredKey(auth, machine, profile), rcOk: !rcIneligible(req, url), rcPc: rcPcSignIn(auth), rcKey: windowsKeyShown(auth, req),
    trusted: isTrusted(auth), // (1.25: the phone's notifications go only to these; PUT …/trust changes it while open)
    work: Boolean(auth.work), // (1.46: a work PC's: workView decides what it hears)
  };
  setStreamTimers(client);
  clients.add(client);
  writeTo(client, `retry: 3000\n\nevent: hello\ndata: ${JSON.stringify({ serverId: SERVER_ID, instance: INSTANCE_ID, version: VERSION, api: API_VERSION, web: webVersion(), features: FEATURES, stream: client.id, mode, ping, appearance: appearanceOf(settings.appearance) })}\n\n`);
  if (deviceId) {
    const p = presenceOf(deviceId);
    if (p.web + p.app === 0) {
      noteOnline(deviceId, req, url);
      backOnline(deviceId);
    }
    presence.set(deviceId, { ...p, [kind]: p[kind] + 1 });
    broadcastDevices();
    if (kind === 'app') rcOnConnect(client);
    if (kind === 'app') offerUpdateOnConnect(client, req, url);
    if (kind === 'app') appsOnConnect(client); // (1.21) installs or removals asked while it was away
    if (kind === 'app') uploadsOnConnect(client); // (1.42) files on their way to it that began while it was away
    if (kind === 'app' && devices[deviceId]) renameApp(devices[deviceId], client); // (1.23.2) renamed while it was away
  }
  res.on('close', () => {
    clearTimeout(client.beat);
    clients.delete(client);
    if (!client.deviceId) return;
    const id = resolveAlias(client.deviceId); // it may have been merged while connected
    const p = presenceOf(id);
    const left = { ...p, [kind]: Math.max(0, p[kind] - 1) };
    left.web + left.app > 0 ? presence.set(id, left) : presence.delete(id);
    if (!(left.web + left.app > 0)) {
      noteOffline(id);
      watchOffline(id);
    }
    if (devices[id]) devices[id].lastSeen = now();
    broadcastDevices();
  });
}

async function info(req, res) {
  if (authOf(req)?.work) return workInfo(res); // (1.46)
  const apps = Object.fromEntries(Object.entries(APPS).map(([k, f]) => [k, fs.existsSync(path.join(DIST_DIR, f))]));
  const disk = await diskInfo();
  const fileItems = items.filter(i => i.kind === 'file');
  send(res, 200, {
    version: VERSION,
    api: API_VERSION,
    serverId: SERVER_ID,
    features: FEATURES,
    uptime: Math.round(process.uptime()),
    retentionDays: setting('retentionDays'),
    maxItems: setting('maxItems'),
    maxUpload: MAX_UPLOAD,
    chunkSize: CHUNK_SIZE,
    maxChunkSize: MAX_CHUNK,
    maxStorage: MAX_STORAGE || null,
    storage: { used: storageUsed(), items: items.length, files: fileItems.length, free: disk?.free ?? null, total: disk?.total ?? null },
    publicUrl: (await publicBase()) || null,
    urls: knownUrls(),
    tailscaleSignIn: setting('tailscaleSignIn'),
    tailscaleOwners: [...owners()],
    moving: isFrozen(),
    ntfy: Boolean(NTFY_URL),
    apps,
    passwordSet: hasPassword(),
    settings: publicSettings(),
    // (1.7) Beam Family, the family's chat (its own server): where it is, for a "Family" link in the apps
    family: FAMILY_URL,
  });
}

const FEATURES = [
  'tokens', 'tailscale-sign-in', 'settings', 'move', 'handoff', 'export', 'forward', 'bulk-delete', 'pin', 'read-markers',
  'logs', 'text-files', 'thumbnails', 'sessions', 'upload-progress', 'proof',
  'device-status', 'ring', 'wake', 'remote-desktop', 'alerts',
  'stream-modes', 'items-since', 'gzip', 'live-download', 'big-chunks', 'clear-cache',
  'phone-notifications', 'remote-control', 'backups', 'appearance',
  ...(FAMILY_URL ? ['fast-links'] : []), // (1.13.0: Beam Family on this machine makes fast links of Beam's files)
  'replies', 'reactions', 'edit', // (1.14.0)
  'kvm', // (1.16.0: a remote control session of kind kvm, a PC's keyboard and mouse shared with another)
  'connections', // (1.17.0: GET /api/connections + test, devices' Tailscale state, tailscaleKey alerts)
  'history', // (1.18.0: each device's history, POST/GET /api/devices/…/history, powerLoss alerts)
  'speed-test', // (1.18.0: /api/speedtest/down|up|result, POST /api/connections/{id}/speed, the `speed-test` event)
  'staged-updates', // (1.19.0: a Windows build goes to one PC first; settings `stagedUpdates`, `rollout`; POST /api/updates/release)
  'setup-check', // (1.20.0: GET /api/setup, `setup` alerts, status startsWithWindows/startWanted)
  'device-logs', // (1.20.0: POST /api/devices/{id}/log, the `log-request` event, POST /api/devices/me/log)
  'apps', // (1.21.0: /api/apps (GitHub, files, winget), `app-install`/`app-uninstall`, /api/devices/me/apps, `can.apps`)
  'linux', // (1.22.0: Beam for Linux: /install/linux, updates `linux`, status model/bootedAt/temperature/throttled, `hardware` alerts)
  'vnc', // (1.23.0: remote control of a Linux computer: rc sessions of kind vnc, relayed at GET /api/rc/sessions/{id}/vnc)
  'wake-relay', // (1.24.0: a wake also goes to Beam for Linux 1.3+, the `wake-relay` event; the answer's `relays`)
  'trust', // (1.25.0: trusted sign-ins; devices' `trusted`, /api/me `auth.trusted`, PUT /api/devices/{id}/trust, 403 reason "trusted")
  'shared-folders', // (1.26.0: POST /api/devices/{id}/files[/copy], `files-request`/`files-copy`, POST /api/devices/me/files, `can.files`)
  'control-here', // (1.27.1: PUT /api/devices/me/control from Beam for Linux's window → `control-set`; status `controlProblem`)
  'shared-folders-2', // (1.28.0: POST /api/devices/{id}/files/icons|thumbs|preview|search, sub-paths and folders in a copy, `can.files2`)
  'shared-folders-page', // (1.28.1: index.html#files=<PC id>, a PC's shared folders alone: the Android app's Shared folders)
  'text-size', // (1.29.0: appearance.text, the web app's text size: small, normal, large, larger)
  'uac-status', // (1.30.1: status `uacOnScreen`, a PC whose UAC prompts any program there could answer; the review's M28)
  'sites', // (1.31.0: GET/POST /api/sites, PATCH/DELETE /api/sites/{id}, POST /api/sites/check, the `sites` event, status `sites`)
  'inbox', // (1.33.0: the alerts inbox: /notify (ntfy's publishing), GET /api/inbox, /api/inbox/senders, /api/inbox/alerts, PUT /api/inbox/read, the `inbox`, `inbox-changed` and `inbox-read` events)
  'notes', // (1.34.0: a message to the device it's sent from is a note (`note: true`, kept until deleted); the target name "notes"; PATCH /api/items/{id} {done})
  'hw-blackbox', // (1.35.0: status `hwBlackbox`, HW Blackbox's findings where a PC runs it)
  'hw-blackbox-ups', // (1.58.0: `hwBlackbox.ups`, the UPS it reads there; an older server drops it unread)
  'apps-found', // (1.35.0: app state `found` (on a PC already, not from Beam; `where`), PUT /api/devices/me/apps items' found/where/also)
  'weather', // (1.36.0: GET /api/weather (LocalCast's weather for the Weather row), the setting `weather`)
  'building', // (1.51.0: GET/PUT/DELETE /api/building (a building hub's status feed for the Building row), the `building` event)
  'rdp-graphics', // (1.38.0: status `rdpGraphics`, how Remote Desktop's picture is set up on a PC; the 2026-11-21 audit's RD2)
  'work-health', // (1.49.0: status `health`: a work PC's readings and findings from the work agent 1.3; a new bad finding: the `health` alert)
  'device-notifications', // (1.48.0: device setting `notifications`: all | alerts | none (PUT /api/devices/{id}/settings, a trusted sign-in); status `hostname`)
  'monitor-feed', // (1.48.0: read-only feeds for another program (a building monitor): `bm_` keys (POST/DELETE /api/work/feeds), GET /api/monitor)
  'inbox-sequence', // (1.48.0: the inbox's ntfy sequence ids (an update replaces the alert), /notify/<topic>/<seq>/clear and DELETE, http actions: POST /api/inbox/alerts/{id}/actions/{n})
  'signin', // (1.57.0: sign in from afar: POST /api/devices/me/signin (the PC's own app), GET /api/devices/me/signin/helper, DELETE /api/devices/{id}/signin, devices' `signIn`, kind vnc for a Windows PC at its sign-in screen (409 reason vnc/unlocked), the helper's /api/signin/*)
  'work-screens', // (1.50.0: a work PC's status `screens` (its console and Remote Desktop sessions), POST /api/rc/sessions { screen })
  'work-collect', // (1.50.0: collect from a work PC (the work agent 1.4, always answered))
  'work-apps', // (1.50.0: apps on a work PC (the work agent 1.4: for every user, as SYSTEM); a work sign-in sees only the apps asked of it)
  'work-files', // (1.47.0: a work PC's files: its drives through shared folders' requests, and POST /api/devices/{id}/files/put|mkdir|new|rename|delete, can.write)
  'pc-files', // (1.52.0: a Windows PC's drives and writes for the devices that may control it (Beam for Windows 1.40; `viewer` in its files requests, `write` and shares' `drive` in its answers), items and uploads with `put`)
  'files-stream', // (1.52.0: GET /api/devices/{id}/files/stream (Range), `files-range`, POST /api/devices/me/files/range, can.stream)
  'files-send', // (1.52.0: POST /api/devices/{id}/files/send (PC to PC: a ticket, `files-sent`), items' `ticket`/`folder`)
  'problems', // (1.53.0: Beam's own problems: POST /api/devices/me/problems, GET/DELETE /api/problems, alert kind `problems` (setting alerts.problems); Android 1.29's log (`log-request`))
  'work-agent', // (1.46.0: platform `work` (BeamWork.exe, /download/work, 1.46.1: /install/work/BeamWork.exe without a sign-in, updates `work`), POST /api/devices/{id}/power, can.power, commands `as`)
  'work-pcs', // (1.46.0: work PCs: devices' `work`, PUT /api/devices/{id}/work, /api/work (+ enroll), 403 reason "work")
  'phone-health', // (1.45.0: status `phone` (a phone's health, Android 1.24), GET /api/devices/{id}/phone (its samples and findings), alert kind `phone` under the `health` switch)
  'collect', // (1.41.0: POST /api/devices/{id}/collect (events, folders, files, file, processes, services, system: read only), the `collect-request` event, POST /api/devices/me/collect, status `collect`, `can.collect`; 1.42.0: pull, counters, processes' sample, file's grep/since/after/gunzip)
  'sha256', // (1.40.0: file items' sha256 (GET /api/items/{id}; GET /api/file's Repr-Digest); an upload takes the sender's (`sha256` at the start, a PUT's or POST /api/file's ?sha256=) and refuses a damaged one: 422 code checksum, upload-cancelled `damaged`)
  'audit', // (1.59.0: the audit record: GET /api/audit, /api/audit/verify, /api/audit/{seq}/output (a trusted sign-in made to last); the monitor feed's `audit` and `auditSeq`)
  'audit-feed', // (1.60.0: PUT /api/devices/{id}/audit-feed: one of your own PCs' entries in the monitor feeds' `audit` too; devices' `auditFeed`)
  'commands', // (1.32.0: POST /api/devices/{id}/commands (answered with an event stream), GET /api/commands/{run}, POST /api/commands/{run}/stop, POST /api/devices/me/commands, `command-run`/`command-stop`, status `commands`, `can.commands`)
];

// A pairing link for another device: a single-use token that becomes that device's own token (15 minutes). (1.25)
// trusted: whether the sign-in it makes is (that of the sign-in that made the link; at the server itself, yes).
// (2026-11-05) At most 20 a device (the oldest go).
function createPairing(byDevice, trusted = true, work = false) {
  const token = randomSecret('bp_', 24);
  if (byDevice) {
    const mine = Object.entries(tokenStore.pairing).filter(([, r]) => r.by === byDevice).sort((a, b) => a[1].created - b[1].created);
    for (const [h] of mine.slice(0, Math.max(0, mine.length - 19))) delete tokenStore.pairing[h];
  }
  tokenStore.pairing[sha256hex(token)] = { created: now(), expires: now() + PAIRING_TTL, by: byDevice || null, user: 'owner', role: 'owner', trusted: Boolean(trusted), ...(work && { work: true }) };
  persistTokens();
  return token;
}

// (2026-11-05, the user's review M21) The links a device made go when it's removed or loses its trust: someone with the
// lost phone could otherwise make one, and sign in with it after the phone was removed.
function dropPairingsBy(id) {
  let n = 0;
  for (const [h, r] of Object.entries(tokenStore.pairing)) if (r.by && resolveAlias(r.by) === id) { delete tokenStore.pairing[h]; n++; }
  if (n) { persistTokens(); log.info(`Dropped ${n} pairing link${n === 1 ? '' : 's'} made by ${nameOf(id) || 'that device'}`); }
}

// (audit 2026-10-11 S-2) What outlasts a borrowed computer's session takes a device signed in for good: a pairing
// link (a lasting sign-in), approving another sign-in, letting more sign in automatically. Remote control, logs, backups
// and apps already ask the same (rcCaller and the like).
function requireLasting(req, url, what) {
  const me = deviceIdOf(req, url);
  if (authOf(req)?.session || (me && devices[me]?.temporary)) {
    throw httpError(403, `A sign-in for this browser session only can't ${what}: sign in on this device for good first`, { reason: 'temporary' });
  }
}

async function pairInfo(req, res, _m, url) {
  requireLasting(req, url, 'add a device');
  // (1.25, security review R-1) The device it adds is as trusted as this one: a link made by an automatic sign-in
  // makes another (Beam for Linux's window, say), never a way round it.
  // (1.46) ?work=1: a link that adds a work PC (only a trusted sign-in makes one)
  const work = url.searchParams.get('work') === '1';
  if (work && !isTrusted(authOf(req))) throw notTrusted('add a work PC');
  const key = createPairing(deviceIdOf(req, url), isTrusted(authOf(req)), work);
  const lanUrl = lanBase();
  const publicUrl = (await publicBase()) || null;
  const base = publicUrl || lanUrl;
  send(res, 200, { key, lanUrl, publicUrl, expiresAt: now() + PAIRING_TTL, link: base ? `${base}/?key=${encodeURIComponent(key)}` : null });
}

async function qrSvg(req, res, _m, url) {
  const data = url.searchParams.get('data') || '';
  if (!data || data.length > 1000) throw httpError(400, 'Bad QR data');
  const svg = await QRCode.toString(data, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
  send(res, 200, svg, { 'Content-Type': 'image/svg+xml', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'", 'X-Content-Type-Options': 'nosniff' });
}

// The same QR code as a PNG, for apps that can't show SVG (the Windows app).
async function qrPng(req, res, _m, url) {
  const data = url.searchParams.get('data') || '';
  if (!data || data.length > 1000) throw httpError(400, 'Bad QR data');
  const png = await QRCode.toBuffer(data, { type: 'png', margin: 2, scale: 8, errorCorrectionLevel: 'M' });
  send(res, 200, png, { 'Content-Type': 'image/png' });
}

async function putRead(req, res, _m, url) {
  const me = deviceIdOf(req, url);
  if (!me) throw httpError(400, 'X-Beam-Device-Id is required');
  const { conversation, ts } = await readJson(req);
  if (typeof conversation !== 'string' || !(conversation === 'all' || DEVICE_ID.test(conversation))) throw httpError(400, 'conversation must be a device id or "all"');
  if (!Number.isFinite(ts) || ts < 0) throw httpError(400, 'ts must be a time in milliseconds');
  const conv = conversation === 'all' ? 'all' : resolveAlias(conversation);
  // (2026-11-05) only a conversation that exists: any device-shaped id grew read.json without end
  if (conv !== 'all' && !devices[conv]) return send(res, 200, { read: readMarks[me] || {} });
  const marks = (readMarks[me] ||= {});
  const value = Math.min(ts, now() + 60e3);
  if (!(marks[conv] >= value)) {
    marks[conv] = value;
    persistRead();
    broadcast('read', { device: me, conversation: conv, ts: value });
  }
  send(res, 200, { read: marks });
}

function getSettings(req, res) {
  send(res, 200, publicSettings());
}

const SETTING_RULES = {
  publicUrl: v => {
    if (v === null || v === '') return '';
    const url = normalizeBaseUrl(v);
    if (!url) throw httpError(400, 'publicUrl must be an http(s) address like https://beam.example.ts.net');
    return url;
  },
  tailscaleSignIn: v => { if (typeof v !== 'boolean') throw httpError(400, 'tailscaleSignIn must be true or false'); return v; },
  tailscaleOwners: v => {
    if (!Array.isArray(v) || v.length > 50 || !v.every(x => typeof x === 'string' && x.trim() && x.length <= 200)) throw httpError(400, 'tailscaleOwners must be a list of Tailscale login names');
    return [...new Set(v.map(normalizeLogin))];
  },
  retentionDays: v => { if (!Number.isInteger(v) || v < 0 || v > 3650) throw httpError(400, 'retentionDays must be 0 (keep forever) to 3650'); return v; },
  maxItems: v => { if (!Number.isInteger(v) || v < 0 || v > 100_000) throw httpError(400, 'maxItems must be 0 (no limit) to 100000'); return v; },
  stagedUpdates: v => { if (typeof v !== 'boolean') throw httpError(400, 'stagedUpdates must be true or false'); return v; }, // (1.19)
  appearance: v => cleanAppearance(v), // (1.27)
  // (1.36) where the weather comes from: { url } (LocalCast's page), false (none), null (find it among the Sites)
  weather: v => {
    if (v === null || v === false) return v;
    const url = isPlainObject(v) ? sitesLib.parseSiteUrl(v.url) : null;
    if (!url) throw httpError(400, 'weather must be {"url": "<LocalCast’s page, http(s)>"}, false (none) or null (find it)');
    return { url };
  },
  // Partial: only the given kinds change. offline is the full list of watched device ids.
  alerts: v => {
    if (!isPlainObject(v)) throw httpError(400, 'alerts must be an object like {"battery": true, "offline": ["<device id>"]}');
    const next = alertSettings();
    for (const [key, value] of Object.entries(v)) {
      if (['battery', 'storage', 'serverDisk', 'tailscaleKey', 'powerLoss', 'setup', 'hardware', 'down', 'health', 'problems'].includes(key)) {
        if (typeof value !== 'boolean') throw httpError(400, `alerts.${key} must be true or false`);
        next[key] = value;
      } else if (key === 'offline') {
        if (!Array.isArray(value) || value.length > 100 || !value.every(id => typeof id === 'string' && DEVICE_ID.test(id))) throw httpError(400, 'alerts.offline must be a list of device ids');
        next.offline = [...new Set(value.map(resolveAlias))];
      } else {
        throw httpError(400, `Unknown alert setting: ${key}`);
      }
    }
    return next;
  },
};

async function patchSettings(req, res) {
  const body = await readJson(req);
  const url = new URL(req.url, 'http://beam');
  // (1.7.3) Letting more in (another owner, automatic sign-in back on) takes a sign-in made on purpose, not one that
  // Tailscale or this machine's Beam app made by itself. Taking away needs no more than any sign-in.
  const widens = body.allowOwner !== undefined || body.tailscaleOwners !== undefined || body.tailscaleSignIn === true;
  // (1.25, security review R-1/L-1) Also letting a blocked machine back in, and Beam's address (where pairing links and
  // sign-in codes point): a trusted sign-in (rcSignInOk let an automatic one that named an app through).
  const sensitive = widens || body.unblockNode !== undefined || body.publicUrl !== undefined;
  if (sensitive) requireLasting(req, url, 'change who signs in automatically or Beam’s address'); // (audit 2026-10-11 S-2)
  if (sensitive && !isTrusted(authOf(req))) {
    throw httpError(403, 'To change who signs in automatically or Beam’s address, sign in on this device with the password, a pairing link or an approval first', { reason: 'sign-in' });
  }
  // (1.25.4, the user's audit) Turning "one PC first" off sends a build still on its pilot to every PC at once.
  if (body.stagedUpdates === false && !isTrusted(authOf(req))) throw notTrusted('send Windows builds to every PC at once');
  if (body.weather !== undefined && !isTrusted(authOf(req))) throw notTrusted('choose where the weather comes from'); // (1.36)
  if (body.weather !== undefined && env.BEAM_WEATHER_URL) throw httpError(409, 'weather is set by BEAM_WEATHER_URL on the server');
  // Everything is checked before anything changes.
  const { unblockNode, allowOwner, removeOwner, ...rest } = body;
  const nodes = unblockNode === undefined ? [] : [].concat(unblockNode);
  if (!nodes.every(n => typeof n === 'string')) throw httpError(400, 'unblockNode must be a node id (from blockedNodes)');
  const loginOf = (value, name) => {
    if (value === undefined) return null;
    const login = typeof value === 'string' ? normalizeLogin(value) : '';
    if (!login || login.length > 200) throw httpError(400, `${name} must be a Tailscale login name`);
    return login;
  };
  const allow = loginOf(allowOwner, 'allowOwner');
  const remove = loginOf(removeOwner, 'removeOwner');
  if (remove && ENV_OWNERS.includes(remove)) throw httpError(409, `${remove} is set by BEAM_TAILSCALE_OWNERS on the server`);
  const changes = {};
  for (const [key, value] of Object.entries(rest)) {
    if (!SETTING_RULES[key]) throw httpError(400, `${key} can't be changed here${key === 'movedTo' ? ' (use POST /api/move)' : ''}`);
    if (ENV_SETTINGS[key] !== undefined) throw httpError(409, `${key} is set by ${ENV_NAMES[key]} on the server`);
    changes[key] = SETTING_RULES[key](value);
  }
  const by = nameOf(deviceIdOf(req, url));
  if (nodes.length) unblockNodes(nodes);
  if (allow && !owners().has(allow)) {
    settings.tailscaleOwners = [...(settings.tailscaleOwners || []), allow];
    (settings.ownerSources ||= {})[allow] = { since: now(), how: 'set', devices: settings.tailscaleSeen?.[allow]?.devices || [] };
    log.info(`Tailscale account ${statusText(allow)} is now an owner of this Beam (allowed by ${by})`);
  }
  if (remove && (settings.tailscaleOwners || []).includes(remove)) {
    settings.tailscaleOwners = settings.tailscaleOwners.filter(l => l !== remove);
    delete settings.ownerSources?.[remove];
    log.info(`Tailscale account ${statusText(remove)} is no longer an owner (removed by ${by})`);
  }
  for (const login of [allow, remove]) if (login) delete settings.tailscaleSeen?.[login];
  for (const [key, value] of Object.entries(changes)) {
    if (key === 'tailscaleOwners') {
      settings.tailscaleOwners = value;
      settings.ownerSources = Object.fromEntries(value.map(login => [login, { ...(settings.ownerSources?.[login] || { since: now(), devices: [] }), how: settings.ownerSources?.[login]?.how === 'learned' ? 'learned' : 'set' }]));
    } else if (key === 'publicUrl') {
      settings.publicUrl = value;
      settings.publicUrlLearned = false;
    } else if (key === 'alerts') {
      const watched = new Set(value.offline);
      for (const id of alertSettings().offline) if (!watched.has(id)) stopOfflineWatch(id);
      settings.alerts = value;
    } else {
      settings[key] = value;
    }
  }
  persistSettings();
  if (Object.keys(changes).length) log.info(`Settings changed by ${by}: ${Object.keys(changes).join(', ')}`);
  if (Object.keys(changes).length) record('settings', 'beam', { req, what: `changed Beam’s settings: ${Object.keys(changes).join(', ')}`, d: { changed: Object.keys(changes) } }); // (1.59)
  if ('retentionDays' in changes || 'maxItems' in changes) setImmediate(sweep);
  if (changes.stagedUpdates === false && activeRollout()) await releaseRollout('one PC first was turned off'); // (1.19)
  // (1.27) A new look goes out at once, background streams too: every PC's own windows and tray follow it.
  broadcast('settings', publicSettings(), 'appearance' in changes ? () => true : null);
  send(res, 200, publicSettings());
}

function unblockNodes(nodes) {
  const before = (settings.blockedNodes || []).length;
  settings.blockedNodes = (settings.blockedNodes || []).filter(b => !nodes.includes(b.node));
  if (settings.blockedNodes.length !== before) {
    log.info(`Tailscale machine${nodes.length > 1 ? 's' : ''} ${nodes.join(', ')} may sign in automatically again`);
    persistSettings();
  }
}

function deleteBlockedNode(req, res, [node], url) {
  requireLasting(req, url, 'let a blocked device sign itself in again');
  if (!isTrusted(authOf(req))) throw notTrusted('let a blocked device sign itself in again'); // (1.25)
  let id = node;
  try { id = decodeURIComponent(node); } catch {}
  if (!(settings.blockedNodes || []).some(b => b.node === id)) return send(res, 404, { error: 'Not found' });
  unblockNodes([id]);
  broadcast('settings', publicSettings());
  send(res, 200, publicSettings());
}

// (audit B-3/S-3) The activity log names devices, accounts, addresses and file names: a lasting sign-in only, as backups;
// (1.25.4, the user's audit M1) and a trusted one.
async function getLogs(req, res, _m, url) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read the activity log');
  if (!isTrusted(authOf(req))) throw notTrusted('read the server’s log');
  const lines = Math.min(5000, Math.max(1, Number(url.searchParams.get('lines')) || 200));
  send(res, 200, { lines: await log.tail(lines) });
}

// ---------------------------------------------------------------- the audit record (1.59)
// The user, 2026-12-17, after asking whether Beam keeps the commands it runs and what they print: "there should be some
// sort of log or way to audit what is being done". Picks: a command's text and its output are kept; everything done
// from afar is recorded (commands, remote control, files, apps, power, wake and ring, what's collected, the phone's
// notifications, sign-ins approved, trust, keys, settings, a PC's own switches); the hub's feed gets who/what/when only.
// lib/audit.js keeps it (data/audit: a month a file, each entry chained to the one before by its SHA-256). Each thing
// is recorded where it's done: record(kind, act, …). Read like the activity log, by a trusted sign-in made to last: GET
// /api/audit, /api/audit/{seq}/output, /api/audit/verify (Settings → Audit). RULE: `what` never holds a command's text,
// its output, a path or a file's name (the hub's feed gets it); those go in `d`. The activity log stays as it was.

const AUDIT_KINDS = ['command', 'control', 'files', 'apps', 'power', 'collect', 'phone', 'access', 'settings', 'switch', 'beam'];
const AUDIT_FEED_MS = 86400e3; // the hub's feed: the last day's entries for work PCs

function auditDevice(id) {
  const d = typeof id === 'string' && id ? devices[resolveAlias(id)] : null;
  return d ? { id: d.id, name: d.name, ...(d.platform && { platform: d.platform }) } : null;
}

// Where a request came from: its address, and the Tailscale machine and account behind it (as this server knows them).
function auditFrom(req) {
  if (!req) return null;
  const ip = clientIp(req);
  const node = machineName(req);
  const user = tsIndex.get(ip)?.user || (machineOf(req) === 'host' ? [...tsIndex.values()].find(e => e.self)?.user : null) || null;
  return { ...(ip && { ip }), ...(node && { node }), ...(user && { user }) };
}

// One thing done, recorded: by the request's device (or `by`: a device id, or { name } for Beam itself), from where,
// to which device (`pc`), in words (`what`: see the RULE above) with its details (`d`). Never throws.
function record(kind, act, { req = null, url = null, by, pc = null, what, d = null, ref = null } = {}) {
  try {
    let who = null;
    if (by && typeof by === 'object') who = by;
    else if (by) who = auditDevice(by) || { id: by, name: nameOf(by) };
    else if (req) {
      let id = null;
      try { id = deviceIdOf(req, url || new URL(req.url, 'http://beam')); } catch {}
      who = auditDevice(id) || (authOf(req)?.via === 'master' ? { name: 'the master key' } : { name: 'a sign-in without a device' });
    }
    const target = pc ? auditDevice(pc) || { id: pc, name: nameOf(pc) } : null;
    return audit.add({ kind, act, ...(who && { by: who }), from: auditFrom(req), ...(target && { pc: target }), what, ...(d && { d }), ...(ref && { ref }) });
  } catch (err) {
    log.error(`Audit: couldn't record ${kind} ${act}: ${err.message}`);
    return null;
  }
}

// Who may read it: as the activity log (it names devices, accounts, addresses, files, and holds commands' text).
function requireAuditReader(req, url) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read the audit record');
  if (!isTrusted(authOf(req))) throw notTrusted('read the audit record');
  if (authOf(req).work) throw httpError(403, 'A work PC doesn’t read the audit record');
}

// GET /api/audit?pc=&by=&kind=&q=&before=<seq>&since=<ms>&limit= → { entries (newest first; a command's or a session's
// end in its start's `end`), more, kinds, seq (the newest) }
async function getAudit(req, res, _m, url) {
  requireAuditReader(req, url);
  const p = url.searchParams;
  const idOf = v => (v && DEVICE_ID.test(v) ? resolveAlias(v) : null);
  const kind = AUDIT_KINDS.includes(p.get('kind')) ? p.get('kind') : null;
  const num = v => (Number.isSafeInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const got = await audit.list({ pc: idOf(p.get('pc')), by: idOf(p.get('by')), kind, q: (p.get('q') || '').trim() || null, before: num(p.get('before')), since: num(p.get('since')), limit: num(p.get('limit')) || 100 });
  send(res, 200, { ...got, kinds: AUDIT_KINDS, seq: audit.stats().seq }, { 'Cache-Control': 'no-store' });
}

// GET /api/audit/{seq}/output: a command's output as it was kept (text/plain), or 404 (none, or no longer kept).
async function getAuditOutput(req, res, [seq], url) {
  requireAuditReader(req, url);
  const entry = await audit.get(Number(seq));
  if (!entry || entry.kind !== 'command' || entry.act !== 'run') throw httpError(404, 'No such command in the audit record');
  const out = await audit.readOutput(entry.seq);
  if (!out) throw httpError(404, 'That command’s output isn’t kept (it printed nothing, or it was taken away as older)', { reason: 'no-output' });
  send(res, 200, out.text, { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
}

// GET /api/audit/verify: the whole chain checked (and each kept output). → { ok, checked, first?, last?, outputs, broken? }
async function verifyAudit(req, res, _m, url) {
  requireAuditReader(req, url);
  const result = await audit.verify();
  if (!result.ok) log.warn(`The audit record doesn’t check: ${result.broken?.why}${result.broken?.month ? ` (${result.broken.month}, line ${result.broken.line})` : ''}`);
  send(res, 200, result, { 'Cache-Control': 'no-store' });
}

// The hub's feed: the last day's entries for work PCs, who/what/when only (never `d`: no command text, output or path).
// (1.59.2) It also says what that list covers and how many entries it left out on purpose (`auditScope`,
// `auditLeftOut`): the hub read a counter (`auditSeq`, every device's) going up beside an empty list as entries lost
// (2026-12-23; all 66 were on the user's own PCs).
// (1.60) And the PCs added to it (`auditFeed`: PUT /api/devices/{id}/audit-feed). A PC that left the list in that day
// (switched off, no work PC any more, removed: the entry's `d.feedEnds`) still has its entries up to that one there, so
// taking a PC out never hides what was done just before.
const inAuditFeed = id => { const d = id && devices[resolveAlias(id)]; return Boolean(d && (d.work || d.auditFeed)); };
const hubFeedPcs = () => Object.keys(devices).filter(inAuditFeed).sort(); // the ids its list covers now
async function auditForFeed() {
  const since = now() - AUDIT_FEED_MS;
  const left = new Map(); // a PC's id -> the entry it last left with (newest first)
  for (const e of (await audit.list({ since, kind: 'access', limit: 500, where: x => x.d?.feedEnds === true && Boolean(x.pc?.id) })).entries) {
    if (!left.has(e.pc.id)) left.set(e.pc.id, e.seq);
  }
  // (an `ended` entry goes with its start)
  const forHubFeed = e => Boolean(e.pc?.id && (inAuditFeed(e.pc.id) || (e.ref || e.seq) <= left.get(e.pc.id)));
  const { entries, more } = await audit.list({ since, limit: 500, where: forHubFeed });
  const leftOut = await audit.count({ since, where: e => !forHubFeed(e) });
  const brief = e => ({
    seq: e.seq, at: e.at, kind: e.kind, act: e.act, what: e.what,
    ...(e.by && { by: { ...(e.by.id && { id: e.by.id }), name: e.by.name, ...(e.by.platform && { platform: e.by.platform }) } }),
    ...(e.from && { from: { ...(e.from.node && { node: e.from.node }), ...(e.from.user && { user: e.from.user }) } }),
    pc: { id: e.pc.id, name: e.pc.name },
  });
  return {
    audit: entries.map(e => ({ ...brief(e), ...(e.end && { end: { seq: e.end.seq, at: e.end.at, what: e.end.what } }) })),
    auditScope: { pcs: hubFeedPcs(), since, ...(more && { cut: true }) },
    auditLeftOut: leftOut,
  };
}

// ---------------------------------------------------------------- sign-in: password

const hasPassword = () => Boolean(password.hash);

// One password check at a time (scrypt is deliberately slow; a burst of guesses must not stall the server).
let passwordQueue = Promise.resolve();
function passwordMatches(candidate) {
  if (!hasPassword() || typeof candidate !== 'string' || !candidate) return Promise.resolve(false);
  const { salt, hash } = password;
  const check = passwordQueue.then(async () => {
    const derived = await scrypt(candidate, Buffer.from(salt, 'base64'), 32);
    return crypto.timingSafeEqual(derived, Buffer.from(hash, 'base64'));
  });
  passwordQueue = check.catch(() => {});
  return check;
}

// Browsers sign in with the password, a pairing link/key, or a move handoff. Every attempt counts as soon as it
// starts, so parallel guesses can't slip past the limits: 5 per address per 5 minutes, 30 overall per 10.
async function login(req, res) {
  if (crossSiteBrowser(req)) return send(res, 403, { error: 'Blocked a cross-site sign-in', reason: 'csrf' });
  const ip = clientIp(req);
  const body = await readJson(req, { limit: 4096 });
  const url = new URL(req.url, 'http://beam');
  let remember = body.remember !== false;
  const client = body.client === 'app' ? 'app' : 'web';
  let via = null;
  let origin = null;
  let trusted = false; // (1.25) the password and the master key are; a link or a handoff is as trusted as what it came from
  let work = false; // (1.46) a work PC's sign-in: its link, a work link, the enrollment key
  let platform = signInPlatform(req, url, body);
  let device = typeof body.deviceId === 'string' && DEVICE_ID.test(body.deviceId) ? body.deviceId : rawDeviceIdOf(req, url);
  // A valid link, device token or master key (an app's web view signing in with its own token, say) is no password
  // guess: it never touches the password limits. Password attempts and every wrong secret count, as before.
  const secret = typeof body.handoff === 'string' ? '' : String(body.secret ?? body.key ?? body.password ?? '').trim();
  if (typeof body.handoff === 'string') {
    const handoff = verifyHandoff(body.handoff);
    if (handoff) {
      via = 'handoff';
      trusted = handoff.trusted;
      if (handoff.session) remember = false;
    }
  } else {
    let key = secret;
    try { key = new URL(secret).searchParams.get('key') || secret; } catch {}
    if (enrollWaits(key, req)) await freshTailnet(FAST_TIMEOUTS ? 4000 : 5000); // (1.48)
    const enrolled = enrollSecret(key, req); // (1.46)
    if (enrolled?.refused) return send(res, 403, { error: enrolled.refused, reason: 'work' });
    const linked = enrolled || linkSecret(key);
    if (linked) {
      via = linked.via;
      work = linked.work === true;
      origin = linked.origin || null;
      trusted = linked.trusted === true;
      if (linked.platform) platform = linked.platform;
      if (linked.device) device = linked.device; // a device's own token signs in as that device
      if (linked.session) remember = false; // (1.34.1, the 2026-11-14 audit) one for this session only stays so
    }
  }
  if (!via) {
    if (passwordIp.blocked(ip)) {
      const minutes = Math.ceil(passwordIp.retryAfter(ip) / 60);
      return send(res, 429, { error: `Too many wrong attempts. Try again in ${minutes} minute${minutes > 1 ? 's' : ''}.` }, { 'Retry-After': String(passwordIp.retryAfter(ip)) });
    }
    if (passwordGlobal.blocked('all')) return send(res, 429, { error: 'Too many sign-in attempts right now. Try again in a few minutes, or approve this device from another one.' });
    passwordIp.hit(ip);
    passwordGlobal.hit('all');
    if (secret && await passwordMatches(secret)) via = 'password';
  }
  if (!via) {
    await sleep(600);
    return send(res, 403, { error: hasPassword() ? 'That password or link isn’t right' : 'That link isn’t right. No sign-in password has been set yet.' });
  }
  if (via === 'password') {
    passwordIp.reset(ip);
    trusted = true;
  }
  const key = deviceKeyOf(req);
  device = claimableId(device ? resolveAlias(device) : null, key, via === 'password' ? 'password' : 'link or key', trusted);
  if (workMachine(req)) work = true; // (1.46) every sign-in from a work PC's machine is a work one
  const token = issueToken({ work, device: device ? resolveAlias(device) : null, via, session: !remember, origin, platform, keyHash: device && key && devices[resolveAlias(device)]?.keyHash === key ? key : null, trusted });
  log.info(`Signed in ${device ? `"${nameOf(resolveAlias(device))}"` : 'a new device'}${work ? ' as a work PC' : ''} with ${via === 'password' ? 'the password' : via === 'handoff' ? 'a move handoff' : via === 'enroll' ? 'the work enrollment key' : 'a link or key'} from ${describeWhereSync(req)}${remember ? '' : ' (this session only)'}`);
  withdrawRequestsOf(device && resolveAlias(device));
  if (client === 'app') return send(res, 200, { key: token, server: (await publicBase()) || originOf(req), ...(device && { you: resolveAlias(device) }) });
  send(res, 204, '', { 'Set-Cookie': authCookie(req, token, { session: !remember }) });
}

// What a pasted link or key signs in as: the master key, a pairing token (used up), or a device token (a new
// token for the same device, e.g. an app opening its web view). `pairingOnly`: only a pairing token (/?key=).
function linkSecret(secret, { pairingOnly = false } = {}) {
  if (!secret) return null;
  if (!pairingOnly && keyMatches(secret)) return { via: 'key', trusted: true };
  const hash = sha256hex(secret);
  const pairing = tokenStore.pairing[hash];
  if (pairing && pairing.expires > now()) {
    delete tokenStore.pairing[hash];
    persistTokens();
    return { via: 'pairing', trusted: pairing.trusted === true, work: pairing.work === true }; // (1.25: as its maker; 1.46: a work PC's link)
  }
  if (pairingOnly) return null;
  const token = tokenStore.tokens[hash];
  if (token && !tokenExpired(token) && !token.scope) {
    return { via: 'link', device: token.device && resolveAlias(token.device), origin: tokenOrigin(token), platform: tokenPlatform(token), trusted: token.trusted === true, session: Boolean(token.session), work: token.work === true };
  }
  return null;
}

// Set, change or (with an empty password) remove the sign-in password.
async function setPassword(req, res) {
  const body = await readJson(req);
  const next = body.password;
  if (typeof next !== 'string') throw httpError(400, 'Expected {"password": "..."}');
  // Changing or removing a set password needs the current one (1.7.2), except from a trusted sign-in (1.25: was
  // rcSignInOk): a device that is only signed in because of Tailscale can't take the password over, nor (1.25,
  // security review R-1) set the first one and sign in with it as a trusted device.
  const trusted = isTrusted(authOf(req));
  if (!hasPassword() && !trusted) throw notTrusted('set the sign-in password');
  if (hasPassword() && !trusted) {
    const ip = clientIp(req);
    if (passwordIp.blocked(ip)) throw httpError(429, 'Too many wrong attempts. Try again in a few minutes.');
    if (typeof body.current !== 'string' || !body.current) throw httpError(403, 'Type your current password to change it', { reason: 'current-password' });
    passwordIp.hit(ip);
    if (!(await passwordMatches(body.current))) {
      log.warn(`A password change with a wrong current password from ${describeWhereSync(req)}`);
      throw httpError(403, 'Your current password isn’t right', { reason: 'current-password' });
    }
    passwordIp.reset(ip);
  }
  if (next === '') {
    password = {};
    persistPassword();
    log.info('The sign-in password was removed');
    record('access', 'password', { req, what: 'removed the sign-in password' }); // (1.59)
    return send(res, 200, { passwordSet: false });
  }
  if (next.length < 8) throw httpError(400, 'Use at least 8 characters');
  const salt = crypto.randomBytes(16);
  password = { salt: salt.toString('base64'), hash: (await scrypt(next, salt, 32)).toString('base64') };
  persistPassword();
  log.info('The sign-in password was changed');
  record('access', 'password', { req, what: 'changed the sign-in password' }); // (1.59)
  send(res, 200, { passwordSet: true });
}

// ---------------------------------------------------------------- sign in with another device
// A new browser or app asks to sign in and shows a QR code / short code; an already signed-in device approves
// it (Steam-style). The new device then gets its own device token (apps) or a cookie with it (browsers).

const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const loginRequests = new Map(); // id -> request

const formatCode = c => `${c.slice(0, 4)}-${c.slice(4)}`;
const normalizeCode = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function newCode() {
  let code;
  // (1.38.1, code scanning alert #17) randomInt, not a byte % 31: 256 isn't a multiple of 31, so 8 characters came a
  // little more often
  do code = Array.from({ length: 8 }, () => CODE_CHARS[crypto.randomInt(CODE_CHARS.length)]).join('');
  while ([...loginRequests.values()].some(r => r.code === code));
  return code;
}

const publicLoginRequest = r => ({
  id: r.id, code: formatCode(r.code), name: r.name, platform: r.platform, where: r.where, createdAt: r.created, expiresAt: r.expires,
  deviceId: r.deviceId || null, tailscale: r.tailscale || null, purpose: r.purpose, remember: r.remember, ...(r.work && { work: true }),
});

function settleLoginRequest(r, status, by) {
  r.status = status;
  r.by = by;
  r.settledAt = now();
  for (const wake of r.waiters) wake();
  r.waiters.clear();
  broadcast('login-request-done', { id: r.id, status });
}

function pruneLoginRequests() {
  for (const r of loginRequests.values()) {
    if (r.status === 'pending' && now() > r.expires) settleLoginRequest(r, 'expired');
    if (r.status !== 'pending' && now() - r.settledAt > 60e3) loginRequests.delete(r.id);
  }
}
setInterval(pruneLoginRequests, 30e3).unref();

const pendingRequests = () => [...loginRequests.values()].filter(r => r.status === 'pending' && now() <= r.expires);

// A device that got in some other way (password, Tailscale, pairing link) no longer needs its pending requests.
function withdrawRequestsOf(deviceId) {
  if (!deviceId) return;
  for (const r of pendingRequests()) if (r.deviceId && resolveAlias(r.deviceId) === deviceId) settleLoginRequest(r, 'withdrawn');
}

// POST /api/login-requests (no key needed): { name, platform, deviceId?, remember?, purpose? }
async function createLoginRequest(req, res) {
  pruneLoginRequests();
  const ip = clientIp(req);
  const pending = pendingRequests();
  if (loginRequestRate.blocked(ip) || pending.filter(r => r.ip === ip).length >= 3 || pending.length >= 30) {
    throw httpError(429, 'Too many sign-in requests. Wait a minute and try again.');
  }
  loginRequestRate.hit(ip);
  const body = await readJson(req, { limit: 4096 });
  const purpose = body.purpose === 'move' ? 'move' : 'sign-in';
  const secret = crypto.randomBytes(24).toString('base64url');
  const who = await describeRequester(req);
  const r = {
    id: newId(),
    code: newCode(),
    secretHash: sha256raw(secret),
    name: cleanName(body.name) || (purpose === 'move' ? 'New Beam server' : 'New device'),
    platform: validPlatform(body.platform) || 'web',
    deviceId: typeof body.deviceId === 'string' && DEVICE_ID.test(body.deviceId) ? body.deviceId : null,
    keyHash: deviceKeyOf(req), // the device key the requester showed, if any
    work: purpose !== 'move' && workMachine(req), // (1.46) from a work PC's machine: approved only as one
    remember: body.remember !== false,
    purpose,
    ip,
    where: who.where,
    tailscale: who.tailscale,
    created: now(),
    expires: now() + LOGIN_TTL,
    status: 'pending',
    waiters: new Set(),
  };
  loginRequests.set(r.id, r);
  log.info(`${purpose === 'move' ? 'Move' : 'Sign-in'} request from "${r.name}" (${r.where}), code ${formatCode(r.code)}`);
  // The phone scanning this must be able to open it, so never put a localhost address in the QR code.
  const origin = originOf(req);
  const local = /^https?:\/\/(localhost|127\.|\[::1\])/i.test(origin);
  const approveUrl = `${(await publicBase()) || (local && lanBase()) || origin}/?approve=${r.code}`;
  const qrSvg = await QRCode.toString(approveUrl, { type: 'svg', margin: 2, errorCorrectionLevel: 'M' });
  // (audit 2026-10-11 S-3) A move (a full copy of Beam, asked for by anyone who can reach this server) pops up
  // nowhere and isn't listed: it's approved only with its code, which only the new server's screen shows.
  if (purpose !== 'move') broadcast('login-request', publicLoginRequest(r));
  send(res, 201, { id: r.id, code: formatCode(r.code), secret, approveUrl, qrSvg, expiresAt: r.expires });
}

// GET /api/login-requests/{id}?wait (no key needed; X-Beam-Login-Secret proves it's the requester).
// With ?wait it holds the connection up to 20 s until something changes.
async function pollLoginRequest(req, res, [id], url) {
  const r = loginRequests.get(id);
  const secret = String(req.headers['x-beam-login-secret'] || url.searchParams.get('secret') || '');
  if (!r || !crypto.timingSafeEqual(sha256raw(secret), r.secretHash)) return send(res, 404, { error: 'This sign-in request was not found or has expired' });
  if (r.status === 'pending' && now() > r.expires) settleLoginRequest(r, 'expired');
  if (r.status === 'pending' && url.searchParams.has('wait')) {
    await new Promise(resolve => {
      const timer = setTimeout(done, 20_000);
      function done() { clearTimeout(timer); r.waiters.delete(done); resolve(); }
      r.waiters.add(done);
      req.on('close', done);
    });
    if (res.destroyed) return;
  }
  if (r.status === 'approved' && r.token) {
    const token = r.token;
    delete r.token; // the token is handed out once
    loginRequests.delete(id);
    const server = (await publicBase()) || originOf(req);
    // Only Beam's own pages may receive the sign-in cookie; the key in the body is readable only by the requester.
    const cookie = csrfOk(req) && r.purpose !== 'move' ? { 'Set-Cookie': authCookie(req, token, { session: !r.remember }) } : {};
    return send(res, 200, { status: 'approved', key: token, server, approvedBy: r.by }, cookie);
  }
  send(res, 200, { status: r.status === 'approved' ? 'expired' : r.status, expiresAt: r.expires });
}

// DELETE /api/login-requests/{id} (no key; X-Beam-Login-Secret): the new device gave up (window closed).
function withdrawLoginRequest(req, res, [id], url) {
  const r = loginRequests.get(id);
  const secret = String(req.headers['x-beam-login-secret'] || url.searchParams.get('secret') || '');
  if (!r || !crypto.timingSafeEqual(sha256raw(secret), r.secretHash)) return send(res, 404, { error: 'Not found' });
  if (r.status === 'pending') settleLoginRequest(r, 'withdrawn');
  loginRequests.delete(id);
  send(res, 204);
}

function findLoginRequest(code) {
  pruneLoginRequests();
  const wanted = normalizeCode(code);
  const r = [...loginRequests.values()].find(x => x.code === wanted);
  if (!r) throw httpError(404, 'No sign-in request with that code. It may have expired.');
  if (r.status !== 'pending') throw httpError(409, `That sign-in request was already ${r.status}`);
  return r;
}

// Signed-in devices: list pending requests, look one up by code, approve or deny.
function listLoginRequests(req, res, _m, url) {
  if (url.searchParams.get('code')) return send(res, 200, publicLoginRequest(findLoginRequest(url.searchParams.get('code'))));
  pruneLoginRequests();
  send(res, 200, { requests: pendingRequests().filter(r => r.purpose !== 'move').map(publicLoginRequest) });
}

async function answerLoginRequest(req, res, [action], url) {
  requireLasting(req, url, action === 'approve' ? 'approve a sign-in' : 'turn down a sign-in'); // (2026-11-05: deny too)
  const body = await readJson(req);
  const { code } = body;
  const r = findLoginRequest(code);
  if (body.work !== undefined && typeof body.work !== 'boolean') throw httpError(400, 'work must be true or false');
  const work = r.purpose !== 'move' && (r.work || body.work === true); // (1.46) approved as a work PC
  const by = nameOf(deviceIdOf(req, url)) || deviceNameOf(req, url) || 'a signed-in device';
  // (1.25, security review R-1) The sign-in it makes is as trusted as the approver, and a move (a full copy of Beam, its
  // key included) only a trusted device approves: anything that reaches Beam can ask for one and knows its code.
  const trusted = isTrusted(authOf(req));
  if (action === 'approve' && r.purpose === 'move' && !trusted) throw notTrusted('approve a move (a full copy of Beam)');
  if (action === 'approve') {
    const device = claimableId(r.deviceId ? resolveAlias(r.deviceId) : null, r.keyHash, 'approved request', trusted);
    r.token = issueToken({
      device: device ? resolveAlias(device) : null,
      keyHash: device && r.keyHash && devices[resolveAlias(device)]?.keyHash === r.keyHash ? r.keyHash : null,
      via: r.purpose === 'move' ? 'move' : 'login-request',
      session: !r.remember,
      scope: r.purpose === 'move' ? 'move' : null,
      platform: r.platform || 'web',
      trusted,
      work,
    });
  }
  settleLoginRequest(r, action === 'approve' ? 'approved' : 'denied', by);
  log.info(`Sign-in request from "${r.name}" (${r.where}) ${r.status} by ${by}${r.purpose === 'move' ? ' [move: full copy]' : ''}${action === 'approve' && work ? ' as a work PC' : ''}`);
  record('access', action === 'approve' ? 'approve' : 'deny', { req, url, what: `${action === 'approve' ? 'approved' : 'denied'} a sign-in from ${r.name}${r.purpose === 'move' ? ' (a move: a full copy)' : ''}${action === 'approve' && work ? ' as a work PC' : ''}`, d: { name: r.name, where: r.where, ...(r.purpose && { purpose: r.purpose }) } }); // (1.59)
  send(res, 200, { status: r.status, name: r.name });
}

// ---------------------------------------------------------------- sign-in: automatic

// Signs in a browser or app without any key when Tailscale vouches for one of the owner's accounts. (audit S-1: until
// 1.14.3 also a browser while a Beam app was connected from the same machine; with Beam on 127.0.0.1 that was every
// local process and account. Such a browser asks for approval now, which the app on that PC can give.)
async function autoPair(req, res) {
  if (crossSiteBrowser(req)) return send(res, 403, { error: 'Blocked a cross-site sign-in', reason: 'csrf' });
  const body = await readJson(req, { limit: 4096, optional: true });
  if (!(await ownHost(req))) {
    log.warn(`Refused an automatic sign-in at an address that isn't this Beam's (${statusText(requestHost(req)).slice(0, 80)}) from ${describeWhereSync(req)}`);
    return send(res, 403, { error: 'Automatic sign-in only works at this Beam’s own address', reason: 'host' });
  }
  if (workMachine(req)) return send(res, 403, { error: WORK_SIGN_IN, reason: 'work' }); // (1.46)
  const url = new URL(req.url, 'http://beam');
  const client = body.client === 'app' ? 'app' : 'web';
  let via = null;
  let reason = 'no-identity';
  // (1.25) An automatic sign-in is never trusted, except the very first device of a brand-new Beam (someone has to
  // approve the rest; as the first Tailscale account becomes the owner).
  const firstDevice = !settings.initialized && !Object.keys(devices).length && !Object.keys(tokenStore.tokens).length;
  const identity = await verifiedIdentity(req);
  if (identity?.mismatch) reason = identity.unconfirmed ? 'whois-unavailable' : 'whois-mismatch';
  else if (identity && !setting('tailscaleSignIn')) reason = 'disabled';
  else if (identity && nodeBlocked(identity.tsNode, identity.ip)) reason = 'blocked';
  else if (identity) {
    if (owners().has(identity.login)) via = 'tailscale';
    else if (!owners().size && !settings.initialized && !Object.keys(devices).length) {
      // A brand-new Beam: the first Tailscale account to sign in becomes its owner.
      addOwner(identity.login, null, 'first sign-in on a new Beam');
      via = 'tailscale';
    } else reason = 'not-owner';
  }
  const machineKey = identity?.tsNode?.node || identity?.ip || clientIp(req);
  if (via && autopairRate.blocked(machineKey)) {
    logOnce(`autopair-rate ${machineKey}`, `Too many automatic sign-ins from ${describeWhereSync(req)}: refused for a while`,
      n => `Refused ${n} more automatic sign-in${n === 1 ? '' : 's'} from ${describeWhereSync(req)}`);
    return send(res, 429, { error: 'Too many automatic sign-ins from this device; try again in a few minutes', reason: 'rate' }, { 'Retry-After': String(autopairRate.retryAfter(machineKey)) });
  }
  if (via) autopairRate.hit(machineKey);
  if (!via) {
    const messages = {
      'no-identity': 'Tailscale didn’t say who this is', 'not-owner': 'This Tailscale account isn’t one of this Beam’s owners',
      disabled: 'Signing in with Tailscale is turned off', 'whois-mismatch': 'Tailscale gave conflicting answers about this device',
      'whois-unavailable': 'Tailscale couldn’t confirm who this is right now',
      blocked: 'This device was removed from Beam, so it can’t sign in automatically. Use the password or approve it from another device.',
    };
    return send(res, 403, { error: messages[reason], reason });
  }
  let deviceId = typeof body.deviceId === 'string' && DEVICE_ID.test(body.deviceId) ? body.deviceId : rawDeviceIdOf(req, url);
  if (!deviceId && client === 'app') deviceId = crypto.randomBytes(12).toString('hex');
  const key = deviceKeyOf(req);
  let claimed = false;
  const trusted = firstDevice && !Object.keys(tokenStore.tokens).length; // (still none while whois answered)
  if (deviceId) {
    deviceId = resolveAlias(claimableId(resolveAlias(deviceId), key, 'automatic', trusted));
    // A Tailscale sign-in for an app device that exists but has no device key yet can't set its key (deviceKeySeen):
    // another Windows account on that machine could otherwise take the device over first.
    claimed = via === 'tailscale' && client === 'app' && Boolean(devices[deviceId]) && !devices[deviceId].keyHash;
    const name = cleanName(body.name) || deviceNameOf(req, url);
    const platform = validPlatform(body.platform) || (client === 'web' ? 'web' : 'other');
    if (!devices[deviceId]) {
      devices[deviceId] = { id: deviceId, name: name || identity?.node || 'New device', platform, firstSeen: now(), lastSeen: now(), user: 'owner', machine: machineOf(req) };
      markInitialized();
      persistDevices();
      broadcastDevices();
    }
    if (via === 'tailscale' && !ENV_OWNERS.includes(identity.login)) addOwner(identity.login, deviceId, 'learned');
    if (via === 'tailscale') rememberNode(deviceId, identity.tsNode);
  }
  const token = issueToken({
    device: deviceId || null, via: via === 'tailscale' ? 'tailscale' : 'autopair', platform: signInPlatform(req, url, body), claimed,
    keyHash: deviceId && key && devices[deviceId]?.keyHash === key ? key : null, trusted,
  });
  if (trusted) log.info('The first device of this new Beam is trusted: it can approve the others (Settings → Devices)');
  log.info(`Signed in ${deviceId ? `"${nameOf(deviceId)}"` : 'a browser'} automatically (Tailscale account ${identity.login}) from ${describeWhereSync(req)}`);
  withdrawRequestsOf(deviceId);
  if (client === 'app') return send(res, 200, { key: token, server: (await publicBase()) || originOf(req), via, you: deviceId });
  send(res, 200, { device: nameOf(deviceId) || null, via }, { 'Set-Cookie': authCookie(req, token) });
}

// POST /api/clear-cache: the page asks for this after a 401 it has confirmed came from its own Beam (same serverId)
// and after wiping its own data; the answer makes the browser drop its HTTP cache for this site (thumbnails, files
// viewed inline, which are cached for a year). No sign-in and no server state; only from Beam's own pages.
function clearCache(req, res) {
  const site = req.headers['sec-fetch-site'];
  if ((site !== undefined && site !== 'same-origin') || (req.headers.origin && !originMatches(req))) {
    return send(res, 403, { error: 'Blocked a cross-site request', reason: 'csrf' });
  }
  send(res, 204, '', { 'Clear-Site-Data': '"cache"', 'Cache-Control': 'no-store' });
}

async function logout(req, res) {
  if (crossSiteBrowser(req)) return send(res, 403, { error: 'Blocked a cross-site request', reason: 'csrf' });
  const auth = authOf(req);
  if (auth?.via === 'token') revokeTokens(h => h === auth.hash, 'signed out');
  // (over https both cookie names go: see authCookie)
  send(res, 204, '', { 'Set-Cookie': authCookie(req, '', { clear: true }), 'Clear-Site-Data': '"cache", "storage"' });
}

// Signs out every other device: the master key changes (old clients holding it must sign in again), every
// token is revoked, and the caller gets a fresh token. (1.25, security review R-2) Only from a trusted sign-in (a
// borrowed computer signed in with the password, for a stolen phone, still can), and a session-only one stays that.
async function signOutOthers(req, res, _m, url) {
  if (env.BEAM_KEY) throw httpError(409, 'The master key is set by BEAM_KEY on the server; change it there instead');
  const auth = authOf(req);
  if (!isTrusted(auth)) throw notTrusted('sign out the other devices');
  const body = await readJson(req, { optional: true });
  const me = deviceIdOf(req, url);
  const identity = identityFromHeaders(req);
  blockNodesOf(Object.keys(devices).filter(id => id !== me), { except: devices[me]?.tsNode || callerNode(req), reason: 'every other device was signed out' });
  if (body.disableTailscaleSignIn === true && ENV_SETTINGS.tailscaleSignIn === undefined) {
    settings.tailscaleSignIn = false;
    log.info('Signing in with Tailscale was turned off');
  }
  KEY = crypto.randomBytes(24).toString('base64url');
  await writeFileDurable(FILE.key, KEY + '\n');
  const revoked = Object.keys(tokenStore.tokens).length;
  tokenStore = { tokens: {}, pairing: {} };
  for (const r of pendingRequests()) settleLoginRequest(r, 'denied', 'sign-out of all devices');
  // Owners learned from other devices are dropped; people named in settings or the environment stay.
  for (const [login, entry] of Object.entries(settings.ownerSources || {})) {
    if (entry.how === 'learned' && login !== identity?.login) {
      settings.tailscaleOwners = settings.tailscaleOwners.filter(l => l !== login);
      delete settings.ownerSources[login];
    }
  }
  settings.tailscaleSeen = {};
  persistSettings();
  const shownKey = deviceKeyOf(req);
  const token = issueToken({
    device: me, via: 'sign-out-others', origin: auth.via === 'token' ? tokenOrigin(auth.token) : 'key',
    platform: auth.via === 'token' ? tokenPlatform(auth.token) : auth.source === 'cookie' ? 'web' : explicitPlatform(req, url) || 'other',
    keyHash: (auth.via === 'token' && keyBound(auth.token) && auth.token.keyHash) || (shownKey && devices[me]?.keyHash === shownKey ? shownKey : null),
    session: Boolean(auth.session), trusted: true,
  });
  log.info(`${nameOf(me)} signed out every other device: new master key, ${revoked} sign-in${revoked === 1 ? '' : 's'} revoked`);
  record('access', 'sign-out-all', { req, url, by: me, what: `signed out every other device (${revoked} sign-in${revoked === 1 ? '' : 's'}; a new master key)`, d: { revoked } }); // (1.59)
  endAllRcSessions('revoked', me);
  for (const c of clients) c.res.end();
  const headers = auth.source === 'cookie' ? { 'Set-Cookie': authCookie(req, token, { session: Boolean(auth.session) }) } : { 'X-Beam-Token': token };
  broadcast('settings', publicSettings());
  send(res, 200, { key: token, revoked, tailscaleSignIn: setting('tailscaleSignIn') }, headers);
}

// ---------------------------------------------------------------- moving to another server

let moving = null; // { until, by } while a move is being prepared: changes are refused so nothing gets lost
let moveWatch = null;

const isFrozen = () => Boolean(moving && moving.until > now());

function normalizeBaseUrl(value) {
  try {
    const u = new URL(String(value).trim());
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash) return '';
    return trimUrl(u.origin + u.pathname);
  } catch {
    return '';
  }
}

// The Beam at `to` must answer /api/hello with this Beam's server id and prove it holds this Beam's master key
// (an HMAC over a fresh nonce), so a stranger can't catch the clients. This server never answers its own nonces
// (helloProof): a stranger at `to` could otherwise pass them on to it and hand back its proof.
const ownNonces = new Set();
async function verifyMoveTarget(to) {
  const nonce = crypto.randomBytes(16).toString('base64url');
  let hello;
  ownNonces.add(nonce);
  try {
    const res = await outbound.request(`${to}/api/hello?nonce=${nonce}&tid=${masterTid}`, { timeout: 10_000 });
    hello = await res.json();
  } catch (err) {
    return { ok: false, retry: true, error: `${to} isn't answering (${err.cause?.code || err.message})` };
  } finally {
    setTimeout(() => ownNonces.delete(nonce), 60_000).unref?.(); // (a late relay still finds it)
  }
  if (!hello?.beam) return { ok: false, retry: true, error: `${to} isn't a Beam server` };
  if (hello.instance === INSTANCE_ID) return { ok: false, retry: false, error: `${to} is this server` };
  if (hello.serverId !== SERVER_ID) return { ok: false, retry: false, error: `${to} is a different Beam (its server id differs)` };
  const expected = crypto.createHmac('sha256', sha256raw(KEY)).update(`${SERVER_ID}:${nonce}`).digest('hex');
  // (a proof is 64 hex digits; anything else isn't compared: a 64-character string with é in it is 65 bytes, and
  // timingSafeEqual threw on it, every 5 s while a move waited; 1.7.2)
  if (typeof hello.proof !== 'string' || !/^[0-9a-f]{64}$/.test(hello.proof) || !crypto.timingSafeEqual(Buffer.from(hello.proof), Buffer.from(expected))) {
    return { ok: false, retry: false, error: `${to} doesn't hold this Beam's key (did you copy the data folder?)` };
  }
  return { ok: true };
}

function completeMove(to, by) {
  settings.movedTo = to;
  moving = null;
  if (moveWatch) { clearInterval(moveWatch.timer); moveWatch = null; }
  persistSettings();
  log.info(`Beam has moved to ${to} (by ${by}). Every client is being sent there.`);
  revokeMoveTokens('the move is done'); // (1.7.3: they could export everything until then)
  endAllRcSessions('server');
  broadcast('moved', { movedTo: to });
  setTimeout(() => { for (const c of clients) c.res.end(); }, 1000);
}

// Waits for the new server to come up (it is usually started right after the export), then moves.
function watchForTarget(to, by) {
  if (moveWatch) clearInterval(moveWatch.timer);
  moving = { until: now() + MOVE_FREEZE_MS, by };
  moveWatch = { to, timer: setInterval(async () => {
    if (!moveWatch || moveWatch.to !== to) return;
    if (!isFrozen()) {
      clearInterval(moveWatch.timer);
      moveWatch = null;
      log.warn(`Gave up waiting for ${to}; Beam stays here`);
      return;
    }
    const check = await verifyMoveTarget(to);
    if (check.ok) completeMove(to, by);
  }, 5000) };
  moveWatch.timer.unref?.();
}

async function postMove(req, res, _m, url) {
  const auth = authOf(req);
  if (!isTrusted(auth)) throw notTrusted('move Beam'); // (1.25: also pausing every change for 30 minutes while it waits)
  const body = await readJson(req);
  const to = normalizeBaseUrl(body.to);
  if (!to) throw httpError(400, 'Expected {"to": "https://new-address"}');
  const by = nameOf(deviceIdOf(req, url)) || 'the server console';
  if (body.force === true) {
    if (auth.via !== 'master') throw httpError(403, 'Only the master key can skip the check');
  } else {
    const check = await verifyMoveTarget(to);
    if (!check.ok) {
      if (body.wait === true && check.retry) {
        watchForTarget(to, by);
        log.info(`Waiting for ${to} to come up before moving (up to 30 minutes); changes are paused meanwhile`);
        return send(res, 202, { status: 'waiting', movedTo: to });
      }
      // (1.7.3) One answer for "nothing there" and "something that isn't Beam" (which would tell open ports from
      // closed ones); the details go to the log.
      if (check.retry) {
        log.warn(`Not moving to ${to}: ${check.error}`);
        return send(res, 409, { error: `No Beam server answered at ${to}` });
      }
      return send(res, 409, { error: check.error });
    }
  }
  completeMove(to, by);
  send(res, 200, { movedTo: to });
}

// Undo: stop a pending move, or (with the master key, even after the move) clear the new address.
function deleteMove(req, res) {
  const auth = authOf(req);
  if (setting('movedTo') && auth?.via !== 'master') throw httpError(403, 'Only the master key can undo a move');
  if (!isTrusted(auth)) throw notTrusted('call off a move'); // (1.25)
  if (ENV_SETTINGS.movedTo) throw httpError(409, 'The new address is set by BEAM_MOVED_TO on the server');
  const was = setting('movedTo');
  settings.movedTo = '';
  moving = null;
  if (moveWatch) { clearInterval(moveWatch.timer); moveWatch = null; }
  persistSettings();
  log.info(was ? `Move to ${was} undone; Beam is served here again` : 'Pending move cancelled');
  revokeMoveTokens(was ? 'the move was undone' : 'the move was called off'); // (also the end of import-from --no-redirect)
  send(res, 204);
}

// A signed-in browser leaving the old server gets a handoff: HMAC(master key, expiry). The new server has the
// same key, so it can check it and sign the browser in (POST /api/login { handoff }). (1.25) The HMAC also covers
// how the sign-in it was made for counts: trusted or not ('t'/'u'), lasting or this session only ('l'/'s'), so the
// browser's sign-in at the new address is the same kind (and keeps its device id where a trusted one may). A handoff
// from a server before 1.25 has neither: not trusted, lasting.
const usedHandoffs = new Map(); // handoff -> expiry

function makeHandoff(auth) {
  const exp = now() + HANDOFF_TTL;
  const kind = `${isTrusted(auth) ? 't' : 'u'}${auth.session ? 's' : 'l'}`;
  return `${exp}.${kind}.${crypto.createHmac('sha256', KEY).update(`handoff:${exp}:${kind}`).digest('base64url')}`;
}

// The handoff's kind ({trusted, session}), or null.
function verifyHandoff(value) {
  const m = /^(\d{10,16})\.(?:([tu][ls])\.)?([A-Za-z0-9_-]{43})$/.exec(value || '');
  if (!m) return null;
  const exp = Number(m[1]);
  if (exp < now() || exp > now() + HANDOFF_TTL + 60e3 || usedHandoffs.has(value)) return null;
  const expected = crypto.createHmac('sha256', KEY).update(m[2] ? `handoff:${exp}:${m[2]}` : `handoff:${exp}`).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(m[3]), Buffer.from(expected))) return null;
  usedHandoffs.set(value, exp);
  return { trusted: m[2]?.[0] === 't', session: m[2]?.[1] === 's' };
}

const escapeHtml = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const MOVED_CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function movedPage(movedTo, handoff) {
  const to = escapeHtml(movedTo);
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="beam-moved-to" content="${to}">${handoff ? `<meta name="beam-handoff" content="${escapeHtml(handoff)}">` : ''}
<title>Beam has moved</title><style>body{font:16px system-ui,sans-serif;background:#0e1014;color:#e8eaee;display:grid;place-items:center;min-height:90vh;margin:0;text-align:center}a{color:#8d80ff;font-weight:600}</style>
<div><h1>Beam has moved</h1><p>It now lives at <a id="to" href="${to}/">${to}</a></p><p>Taking you there… Bookmark the new address. The Beam apps switch over by themselves.</p></div>
<script src="moved.js"></script>`;
}

// Carries the browser's Beam identity (kept in this origin's localStorage) and the handoff to the new address.
const MOVED_JS = `'use strict';
(function () {
  var meta = function (name) { var m = document.querySelector('meta[name="' + name + '"]'); return m ? m.getAttribute('content') : ''; };
  var to = meta('beam-moved-to');
  if (!/^https?:\\/\\//.test(to)) return;
  var parts = [];
  var handoff = meta('beam-handoff');
  if (handoff) parts.push('handoff=' + encodeURIComponent(handoff));
  try {
    var id = localStorage.getItem('beam.deviceId');
    var name = localStorage.getItem('beam.device');
    if (id) parts.push('device=' + encodeURIComponent(id));
    if (name) parts.push('name=' + encodeURIComponent(name));
  } catch (e) {}
  location.replace(to + '/' + (parts.length ? '#' + parts.join('&') : ''));
})();
`;

// Served in place of the old service worker so installed web apps drop it.
const RETIRED_SW = `self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.registration.unregister().then(() => self.clients.matchAll()).then(cs => cs.forEach(c => c.navigate(c.url)))));
`;

// After a move, the old server only points everyone to the new address.
function handleMoved(req, res, url) {
  const movedTo = setting('movedTo');
  const { pathname } = url;
  if (pathname === '/api/hello') return hello(req, res, url);
  // The master key can still undo the move or point it somewhere else (node server.js moved-to).
  if (pathname === '/api/move' && authOf(req)?.via === 'master') {
    if (req.method === 'DELETE') return deleteMove(req, res);
    if (req.method === 'POST') return postMove(req, res, [], url);
  }
  if (pathname.startsWith('/api/') || pathname.startsWith('/download/')) return send(res, 410, { error: `Beam has moved to ${movedTo}`, movedTo });
  if (pathname === '/sw.js') return send(res, 200, RETIRED_SW, { 'Content-Type': 'text/javascript; charset=utf-8' });
  if (pathname.endsWith('/moved.js')) return send(res, 200, MOVED_JS, { 'Content-Type': 'text/javascript; charset=utf-8' });
  // Only pages get the moved page; old cached scripts and styles must not be replaced by HTML.
  if (/\.(?!html?$)[a-z0-9]+$/i.test(pathname)) return send(res, 410, 'Beam has moved', { 'Content-Type': 'text/plain; charset=utf-8' });
  const auth = authOf(req);
  const handoff = auth ? makeHandoff(auth) : '';
  send(res, 200, movedPage(movedTo, handoff), {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': MOVED_CSP, 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
  });
}

// ---------------------------------------------------------------- discovery & addresses

function lanAddresses() {
  const skip = /vethernet|virtual|vmware|vbox|docker|wsl|hyper-v|loopback|bluetooth/i;
  const found = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || a.address.startsWith('169.254.')) continue;
      let score = skip.test(name) ? 3 : 0;
      if (a.address.startsWith('100.')) score += 2; // Tailscale / CGNAT
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) score -= 1;
      found.push({ address: a.address, score });
    }
  }
  return found.sort((a, b) => a.score - b.score).map(a => a.address);
}

// In a container the "LAN" address is the container's own; it's useless to other devices.
const IN_CONTAINER = fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');

function lanBase() {
  const ip = LAN_REACHABLE && !IN_CONTAINER && lanAddresses()[0];
  return ip ? `http://${ip}:${PORT}` : null;
}

// If `tailscale serve` forwards to this server, its https://<machine>.<tailnet>.ts.net address.
let serveUrlCache = null;
async function tailscaleUrl() {
  let url = null;
  try {
    const config = await ts.serveConfig();
    const target = new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost|\\[::1\\]):${PORT}/?$`);
    const visit = node => {
      if (!node || typeof node !== 'object' || url) return;
      for (const [key, value] of Object.entries(node)) {
        const proxy = value?.Handlers?.['/']?.Proxy;
        if (/^[\w.-]+:\d+$/.test(key) && proxy && target.test(proxy)) {
          const [host, port] = key.split(':');
          url = `https://${host}${port === '443' ? '' : ':' + port}`;
          return;
        }
        visit(value);
      }
    };
    visit(config);
  } catch {}
  serveUrlCache = url;
  return url;
}

async function publicBase() {
  return setting('publicUrl') || (await tailscaleUrl());
}

function publicBaseSync() {
  return setting('publicUrl') || serveUrlCache || null;
}

// Every address this Beam is known by, for apps to remember (they can look here after a move).
function knownUrls() {
  const urls = [publicBaseSync(), ...(settings.knownHosts || []).map(h => `https://${h}`), lanBase()].filter(Boolean);
  return [...new Set(urls)];
}

// The first https address seen through tailscale serve (or another trusted proxy) on a signed-in request becomes
// the public address, unless one is configured; others are remembered for knownUrls().
function learnAddress(req) {
  if (!viaTrustedProxy(req) || !isHttps(req)) return;
  // (2026-11-05, M19) not from a request whose own Host header is some other name (a rebound page's)
  const own = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  if (!(net.isIP(own) || own === 'localhost' || (tsSelfDns && own === tsSelfDns) || own === String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, ''))) return;
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const m = /^([a-z0-9-]+(\.[a-z0-9-]+)+)(:\d+)?$/.exec(host);
  if (!m || net.isIP(m[1]) || /^localhost/.test(host)) return;
  const known = settings.knownHosts || [];
  if (!known.includes(host)) {
    settings.knownHosts = [host, ...known].slice(0, 5);
    if (!settings.publicUrl && ENV_SETTINGS.publicUrl === undefined) {
      settings.publicUrl = `https://${host}`;
      settings.publicUrlLearned = true;
      log.info(`Learned this Beam's address: https://${host}`);
    }
    persistSettings();
  }
}

// (1.7.7, audit S-33) Without `urls`: the apps read this Beam's addresses from the signed-in /api/info.
function hello(req, res, url) {
  const body = { beam: true, version: VERSION, serverId: SERVER_ID, api: API_VERSION, instance: INSTANCE_ID };
  if (setting('movedTo')) body.movedTo = setting('movedTo');
  const proof = helloProof(url);
  if (proof) body.proof = proof;
  send(res, 200, body);
}

// Proves this server holds the caller's secret without seeing it: the caller sends tid (a hash of a hash of its
// key or token) and a nonce, and checks HMAC(sha256(secret), serverId + ':' + nonce). Not for a nonce this server
// made itself (a move target being checked could relay it here), and not once Beam has moved: clients then look for
// the new server, and a stranger's address must not borrow this one's proofs.
function helloProof(url) {
  const nonce = url.searchParams.get('nonce') || '';
  const tid = url.searchParams.get('tid') || '';
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce) || !/^[a-f0-9]{16}$/.test(tid)) return null;
  if (ownNonces.has(nonce) || setting('movedTo')) return null;
  const h1 = tid === masterTid ? sha256raw(KEY) : tidIndex.get(tid);
  return h1 ? crypto.createHmac('sha256', h1).update(`${SERVER_ID}:${nonce}`).digest('hex') : null;
}

// ---------------------------------------------------------------- export / import

const EXPORT_NAME = /^(beam-export\.json|key|server-id|settings\.json|password\.json|devices\.json|aliases\.json|tokens\.json|read\.json|alerts\.json|history\.json|apps\.json|sites\.json|inbox\.json|items\.json|audit\/\d{4}-\d{2}\.jsonl|audit\/output\/\d{1,15}\.txt|files\/[a-f0-9]{16}|texts\/[a-f0-9]{16}\.txt|thumbs\/[a-f0-9]{16}|app-files\/[a-f0-9]{8}\/[A-Za-z0-9_()+-][A-Za-z0-9._ ()+-]{0,99}|apps\/(Beam\.exe|beam\.apk|beam-linux\.js)(\.json)?)$/;

// Everything a Beam is, as a .tar.gz: the key, server id, settings, sign-ins, devices, items and their files.
// Leaves out unfinished uploads, logs and temporary files. items.json comes last and lists only the items whose
// content made it into the archive, so the snapshot is consistent even while the server keeps running.
async function writeExport(out, state, extra = {}) {
  const writer = tar.createWriter(out);
  try {
    const manifest = {
      format: 1, beam: VERSION, api: API_VERSION, serverId: state.serverId, created: new Date().toISOString(),
      items: state.items.length, devices: Object.keys(state.devices).length, ...extra,
    };
    await writer.addBuffer('beam-export.json', JSON.stringify(manifest, null, 2));
    await writer.addBuffer('key', state.key + '\n');
    await writer.addBuffer('server-id', state.serverId + '\n');
    await writer.addBuffer('settings.json', JSON.stringify(state.settings));
    if (state.password.hash) await writer.addBuffer('password.json', JSON.stringify(state.password));
    await writer.addBuffer('devices.json', JSON.stringify(state.devices));
    await writer.addBuffer('aliases.json', JSON.stringify(state.aliases));
    await writer.addBuffer('tokens.json', JSON.stringify(state.tokens));
    await writer.addBuffer('read.json', JSON.stringify(state.read));
    await writer.addBuffer('alerts.json', JSON.stringify(state.alerts || []));
    await writer.addBuffer('history.json', JSON.stringify(state.history || {})); // (1.18)
    await writer.addBuffer('sites.json', JSON.stringify(state.sites || { added: [], found: {} })); // (1.31)
    await writer.addBuffer('inbox.json', JSON.stringify(state.inbox || { senders: [], alerts: [], read: {} })); // (1.33)
    // (1.59) the audit record: every month's file, and the newest commands' outputs while they add up to 100 MB
    await audit.flush();
    for (const name of (await fsp.readdir(audit.dir).catch(() => [])).sort()) if (/^\d{4}-\d{2}\.jsonl$/.test(name)) await addStored(writer, `audit/${name}`, path.join(audit.dir, name));
    let outBytes = 0;
    for (const name of (await fsp.readdir(audit.outDir).catch(() => [])).filter(n => /^\d{1,15}\.txt$/.test(n)).sort((a, b) => parseInt(b, 10) - parseInt(a, 10))) {
      const file = path.join(audit.outDir, name);
      const size = (await fsp.stat(file).catch(() => null))?.size;
      if (size === undefined || outBytes + size > 100 * MB) continue;
      if (await addStored(writer, `audit/output/${name}`, file)) outBytes += size;
    }
    const kept = [];
    for (const item of state.items) {
      let ok = true;
      if (item.kind === 'file') ok = await addStored(writer, `files/${item.id}`, filePath(item.id));
      if (ok && item.textFile) ok = await addStored(writer, `texts/${item.id}.txt`, textPath(item.id));
      if (ok && item.thumb && !(await addStored(writer, `thumbs/${item.id}`, thumbPath(item.id)))) delete item.thumb;
      if (ok) kept.push(item);
    }
    for (const name of Object.values(APPS)) {
      for (const f of [name, `${name}.json`]) await addStored(writer, `apps/${f}`, path.join(DIST_DIR, f));
    }
    // (1.21) The user's apps with their files (one whose file didn't make it in has none: a file app is left out, a
    // GitHub one fetches it again)
    const keptApps = [];
    for (const a of state.apps || []) {
      if (a.file && !(await addStored(writer, `app-files/${a.id}/${a.file.name}`, path.join(DIR.appFiles, a.id, a.file.name)))) a.file = null;
      keptApps.push(a);
    }
    await writer.addBuffer('apps.json', JSON.stringify(keptApps));
    await writer.addBuffer('items.json', JSON.stringify(kept));
    await writer.finish();
    return { items: kept.length, bytes: writer.bytes };
  } catch (err) {
    writer.abort(err);
    throw err;
  }
}

async function addStored(writer, name, file) {
  let stat;
  try { stat = await fsp.stat(file); } catch { return false; }
  if (!stat.isFile()) return false;
  return writer.addFile(name, file, stat.size, stat.mtimeMs);
}

function snapshotState() {
  return structuredClone({ key: KEY, serverId: SERVER_ID, settings, password, devices, aliases, tokens: tokenStore, read: readMarks, alerts, history, apps, sites, inbox, items });
}

async function exportApi(req, res, _m, url) {
  const auth = authOf(req);
  if (auth.via !== 'master' && auth.scope !== 'move') throw httpError(403, 'Only the master key or an approved move can export this Beam');
  // (1.25, security review R-1) a move approved by a trusted device (before 1.25 anything signed in could approve one)
  if (!isTrusted(auth)) throw httpError(403, 'This move wasn’t approved on a trusted device: approve it again on one', { reason: 'trusted' });
  const freeze = url.searchParams.has('freeze');
  let holding = null;
  if (freeze) {
    moving = { until: now() + MOVE_FREEZE_MS, by: 'export for a move' };
    log.info('Exporting for a move: changes are paused until the move completes (at most 30 minutes after the copy)');
    // (2026-11-05, the user's review M16) kept paused while the copy still streams (a big one over a relayed link
    // took longer than 30 minutes, and what came after the snapshot stayed on the old server)
    holding = setInterval(() => { if (moving?.by === 'export for a move') moving.until = now() + MOVE_FREEZE_MS; }, 60e3);
  }
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': contentDisposition('attachment', `beam-export-${stamp}.tar.gz`),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  try {
    const result = await writeExport(res, snapshotState());
    log.info(`Exported this Beam (${result.items} items, ${formatSize(result.bytes)}) to ${describeWhereSync(req)}`);
    record('beam', 'export', { req, url, what: freeze ? 'exported all of Beam for a move' : 'exported all of Beam', d: { items: result.items, bytes: result.bytes } }); // (1.59)
  } catch (err) {
    if (freeze) moving = null;
    log.warn(`Export stopped: ${err.message}`);
    res.destroy();
  } finally {
    clearInterval(holding);
    if (freeze && moving?.by === 'export for a move') moving.until = now() + MOVE_FREEZE_MS;
  }
}

// ---------------------------------------------------------------- backups of this server (1.8.1)

// An export every BACKUP_HOURS into BACKUP_DIR as beam-backup-<UTC time>.tar.gz; the newest BACKUP_KEEP of that name
// are kept (nothing else in the folder is touched). Item files go in while they add up to at most BACKUP_FILES, the
// smallest first (audit B-1: it used to be all or none, so with a big storage cap usually none): items expire anyway,
// and the key, sign-ins, devices, their apps' settings and the server's own are what a backup is for. A file left out
// isn't in the backup's item list (Beam has no "file gone" state: the same as a file cleared for space). To restore one: stop Beam, then
// `node server.js import <backup> --force` (the data folder's contents are moved aside, not deleted).
const BACKUP_NAME = /^beam-backup-\d{8}-\d{6}\.tar\.gz$/;
let backupTimer = null;
let backupRun = null;  // the backup being written
let lastBackup = null; // { at, name, bytes, files, filesLeftOut, why } or { at, error, why }
let backupDirPrivate = false; // (audit B-2) made private once per run, like the data folder

async function listBackups() {
  let names = [];
  try { names = (await fsp.readdir(BACKUP_DIR)).filter(n => BACKUP_NAME.test(n)); } catch { return []; }
  const list = [];
  for (const name of names) {
    try { const st = await fsp.stat(path.join(BACKUP_DIR, name)); list.push({ name, at: Math.round(st.mtimeMs), bytes: st.size }); } catch {}
  }
  return list.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
}

// One at a time: a second asks while one is written get that one.
function backupNow(why) {
  return (backupRun ||= (async () => {
    const stamp = new Date(now()).toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    const name = `beam-backup-${stamp}.tar.gz`;
    const file = path.join(BACKUP_DIR, name);
    const partial = `${file}.partial`;
    try {
      await fsp.mkdir(BACKUP_DIR, { recursive: true });
      if (!backupDirPrivate) { backupDirPrivate = true; makePrivate(BACKUP_DIR, { log, env, label: 'backups folder' }); }
      const state = snapshotState();
      const fileItems = state.items.filter(i => i.kind === 'file');
      let room = BACKUP_FILES;
      const fit = new Set(fileItems.slice().sort((a, b) => (a.size || 0) - (b.size || 0))
        .filter(i => (i.size || 0) <= room && ((room -= i.size || 0), true)).map(i => i.id));
      const leftOut = fileItems.filter(i => !fit.has(i.id));
      if (leftOut.length) state.items = state.items.filter(i => i.kind !== 'file' || fit.has(i.id));
      await writeExport(fs.createWriteStream(partial, { mode: 0o600 }), state, { filesLeftOut: leftOut.length });
      await fsp.rename(partial, file);
      const bytes = (await fsp.stat(file)).size;
      const files = !leftOut.length; // (every file in it: what 1.8.1's `files` meant)
      lastBackup = { at: now(), name, bytes, files, filesLeftOut: leftOut.length, why };
      const outBytes = leftOut.reduce((n, i) => n + (i.size || 0), 0);
      const without = leftOut.length ? `, without ${leftOut.length} of its ${fileItems.length} files (${formatSize(outBytes)}: backups hold ${formatSize(BACKUP_FILES)} of files, the smallest first; BEAM_BACKUP_FILES_MB)` : '';
      log.info(`Backed up this Beam (${why}): ${name}, ${formatSize(bytes)}${without}, in ${BACKUP_DIR}`);
      const old = (await listBackups()).slice(BACKUP_KEEP);
      for (const b of old) await rmQuiet(path.join(BACKUP_DIR, b.name));
      if (old.length) log.info(`Removed ${old.length} old backup${old.length > 1 ? 's' : ''} (the newest ${BACKUP_KEEP} are kept)`);
      return lastBackup;
    } catch (err) {
      await rmQuiet(partial);
      lastBackup = { at: now(), error: err.message, why };
      log.warn(`The backup (${why}) failed: ${err.message}`);
      throw err;
    } finally {
      backupRun = null;
    }
  })());
}

// The next backup BACKUP_HOURS after the newest one, and 10 minutes after the start at the earliest (a start stays light).
async function scheduleBackups() {
  if (!BACKUP_HOURS) return log.info('Backups are off (BEAM_BACKUP_HOURS=0)');
  for (const n of await fsp.readdir(BACKUP_DIR).catch(() => [])) if (/^beam-backup-.*\.partial$/.test(n)) await rmQuiet(path.join(BACKUP_DIR, n));
  const newest = (await listBackups())[0];
  if (newest) lastBackup = { at: newest.at, name: newest.name, bytes: newest.bytes };
  const every = BACKUP_HOURS * 3600e3;
  const plan = ms => {
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => backupNow(`every ${BACKUP_HOURS} h`).catch(() => {}).finally(() => plan(every)), Math.min(ms, 2 ** 31 - 1));
    backupTimer.unref();
  };
  plan(Math.max(10 * 60e3, newest ? newest.at + every - now() : 0));
}

function backupsInfo(list) {
  return { dir: BACKUP_DIR, hours: BACKUP_HOURS, keep: BACKUP_KEEP, filesMB: Math.round(BACKUP_FILES / MB), running: Boolean(backupRun), last: lastBackup, backups: list };
}

// GET /api/backups: where they go, how often, the last one and the ones there (names, times, sizes).
async function getBackups(req, res) {
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t see backups');
  if (!isTrusted(authOf(req))) throw notTrusted('see the backups'); // (1.25.4, the user's audit M1)
  send(res, 200, backupsInfo(await listBackups()));
}

// POST /api/backups: one now (`node server.js backup`, Settings → Server). 201 with the backups after it.
async function postBackup(req, res) {
  const auth = authOf(req);
  if (auth.session) throw httpError(403, 'A sign-in for this browser session only can’t make backups');
  // (1.25.4, the user's audit) each one prunes to the newest BACKUP_KEEP: fourteen in a row would replace them all
  if (!isTrusted(auth)) throw notTrusted('make backups');
  const who = auth.via === 'master' && machineOf(req) === 'host' && !viaTrustedProxy(req) ? 'asked on this PC' : `asked by ${whoName(deviceIdOf(req, new URL(req.url, 'http://beam')), 'a device')}`;
  try { await backupNow(who); } catch (err) { throw httpError(500, `The backup failed: ${err.message}`); }
  send(res, 201, backupsInfo(await listBackups()));
}

// Writes an archive into DATA_DIR (and app builds into DIST_DIR when they aren't there yet).
async function importArchive(input) {
  let manifest = null;
  let count = 0;
  let bytes = 0;
  for await (const entry of tar.entries(input)) {
    if (!manifest && entry.name !== 'beam-export.json') throw new Error("This isn't a Beam export (it doesn't start with beam-export.json)");
    if (entry.type !== '0') continue;
    if (!EXPORT_NAME.test(entry.name)) {
      log.warn(`Skipping unexpected ${entry.name} in the archive`);
      continue;
    }
    if (entry.name === 'beam-export.json') {
      const chunks = [];
      for await (const c of entry.content()) chunks.push(c);
      manifest = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!manifest.serverId || manifest.format !== 1) throw new Error('This export was made by an incompatible version of Beam');
      continue;
    }
    const dest = entry.name.startsWith('apps/') ? path.join(DIST_DIR, entry.name.slice(5)) : path.join(DATA_DIR, entry.name);
    if (entry.name.startsWith('apps/') && fs.existsSync(dest)) continue; // keep builds that are already here
    await fsp.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = `${dest}.importing`;
    await pipeline(Readable.from(entry.content()), fs.createWriteStream(tmp, { mode: 0o600 }));
    await fsp.rename(tmp, dest);
    count++;
    bytes += entry.size;
  }
  if (!manifest) throw new Error("This isn't a Beam export");
  return { manifest, files: count, bytes };
}

// After an import: the old server's address, moves and move sign-ins don't belong to this server.
function tidyImportedSettings({ keepPublicUrl }) {
  const s = readJsonQuiet(FILE.settings) || {};
  delete s.movedTo;
  delete s.pendingMove;
  if (!keepPublicUrl) {
    delete s.publicUrl;
    delete s.publicUrlLearned;
    delete s.knownHosts;
  }
  writeFileDurableSync(FILE.settings, JSON.stringify(s));
  const t = readJsonQuiet(FILE.tokens);
  if (t?.tokens) {
    for (const [hash, record] of Object.entries(t.tokens)) if (record?.scope === 'move') delete t.tokens[hash];
    writeFileDurableSync(FILE.tokens, JSON.stringify(t));
  }
}

function dataDirHasBeam() {
  return fs.existsSync(FILE.key) || fs.existsSync(FILE.items) || fs.existsSync(FILE.devices) || fs.existsSync(FILE.serverId);
}

// Moves an existing data folder's contents aside (never deletes) before --force imports over it.
function setAsideData() {
  const aside = path.join(DATA_DIR, `replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(aside, { recursive: true });
  for (const name of fs.readdirSync(DATA_DIR)) {
    // Logs stay, and so does Tailscale's state (docker-compose keeps the machine's identity in data/tailscale), and the
    // backups when they're kept in here (1.8.1).
    if (name.startsWith('replaced-') || name === 'logs' || name === 'tailscale' || name === 'backups') continue;
    fs.renameSync(path.join(DATA_DIR, name), path.join(aside, name));
  }
  return aside;
}

// ---------------------------------------------------------------- pending move (a server made with import-from)

// When import-from couldn't tell the old server where this one lives, this server does it itself once it
// knows its own address (configured, or learned from the first request through tailscale serve).
let pendingMoveBusy = false;
let pendingMoveWarned = 0;
const warnPendingMove = message => {
  if (now() - pendingMoveWarned < 10 * 60e3) return;
  pendingMoveWarned = now();
  log.warn(message);
};

async function tryPendingMove() {
  const pending = settings.pendingMove;
  if (!pending || pendingMoveBusy) return;
  if (now() - pending.since > 24 * 3600e3) {
    log.warn(`Gave up telling ${pending.from} to send everyone here (24 hours passed). Run "node server.js moved-to ${publicBaseSync() || '<this address>'}" on the old server.`);
    delete settings.pendingMove;
    persistSettings();
    return;
  }
  const to = publicBaseSync();
  if (!to) return;
  pendingMoveBusy = true;
  try {
    const res = await postJson(`${pending.from}/api/move`, { to }, { Authorization: `Bearer ${pending.token}` }, 20_000);
    const body = await res.json().catch(() => ({}));
    if (res.ok || res.status === 410) {
      log.info(`${pending.from} now sends everyone to ${to}`);
      delete settings.pendingMove;
      persistSettings();
    } else {
      warnPendingMove(`${pending.from} didn't accept the move yet: ${body.error || res.status}`);
    }
  } catch (err) {
    warnPendingMove(`Couldn't reach ${pending.from} to finish the move: ${err.cause?.code || err.message}`);
  } finally {
    pendingMoveBusy = false;
  }
}

// ---------------------------------------------------------------- metrics (GET /api/metrics)
// Counters and fixed-size histograms, cheap enough to keep all the time. Event-loop delay needs a timer every
// 20 ms, so it is only sampled for an hour after each GET /api/metrics (an unwatched server pays nothing for it).

const BUCKETS = 80; // request times: bucket i ends at 0.1 ms × 1.25^i (the last one, at about 9 minutes, takes the rest)
const routeStats = new Map(); // route name -> { count, bytes, bytesIn, hist }

// Bytes are counted on the connection, from where its previous request ended (headers included). The socket is the
// one the request came on: by now req.socket may be gone (a refused body detaches it).
function requestDone(req, socket, started) {
  const written = socket.bytesWritten - (socket.beamWritten || 0);
  const read = socket.bytesRead - (socket.beamRead || 0);
  socket.beamWritten = socket.bytesWritten;
  socket.beamRead = socket.bytesRead;
  const name = req.routeName || 'other';
  if (name === 'events' || name === 'runCommand' || name === 'watchCommand') return; // streams have their own numbers
  const ms = performance.now() - started;
  let r = routeStats.get(name);
  if (!r) routeStats.set(name, (r = { count: 0, bytes: 0, bytesIn: 0, hist: new Uint32Array(BUCKETS) }));
  r.count++;
  r.bytes += Math.max(0, written);
  r.bytesIn += Math.max(0, read);
  r.hist[Math.min(BUCKETS - 1, Math.max(0, Math.ceil(Math.log(Math.max(ms, 0.1) / 0.1) / Math.log(1.25))))]++;
}

// A percentile from the histogram, interpolated within its bucket (good to a few per cent).
function histPercentile(hist, count, p) {
  const target = count * p;
  let seen = 0;
  for (let i = 0; i < hist.length; i++) {
    if (!hist[i]) continue;
    if (seen + hist[i] >= target) {
      const upper = 0.1 * 1.25 ** i;
      return Math.round((i ? upper / 1.25 : 0) + (upper - (i ? upper / 1.25 : 0)) * ((target - seen) / hist[i]) * 100) / 100;
    }
    seen += hist[i];
  }
  return null;
}

let loopHist = null;
let loopSince = 0;
let loopStop = null;
function watchLoop() {
  loopHist ||= monitorEventLoopDelay({ resolution: 20 });
  if (!loopSince) {
    loopHist.reset();
    loopHist.enable();
    loopSince = now();
  }
  clearTimeout(loopStop);
  loopStop = setTimeout(() => { loopHist.disable(); loopSince = 0; }, 3600e3);
  loopStop.unref();
}

function getMetrics(req, res) {
  // (audit B-3) a lasting sign-in, as backups and the activity log (every sign-in is an owner today: `role` can't tell)
  if (authOf(req).session) throw httpError(403, 'A sign-in for this browser session only can’t read the metrics');
  if (!isTrusted(authOf(req))) throw notTrusted('read the metrics'); // (1.25.4, the user's audit M1)
  const ms = ns => (Number.isFinite(ns) && loopHist?.count ? Math.round(ns / 1e4) / 100 : null);
  const loop = { utilization: Math.round(performance.eventLoopUtilization().utilization * 1e4) / 1e4, since: loopSince || null, p50: ms(loopHist?.percentile(50)), p99: ms(loopHist?.percentile(99)), max: ms(loopHist?.max) };
  watchLoop();
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  send(res, 200, {
    at: now(),
    version: VERSION,
    uptime: Math.round(process.uptime()),
    process: { rss: mem.rss, heapUsed: mem.heapUsed, heapTotal: mem.heapTotal, external: mem.external, cpu: { user: cpu.user / 1e6, system: cpu.system / 1e6 }, loop },
    requests: Object.fromEntries([...routeStats].sort(([a], [b]) => a.localeCompare(b)).map(([name, r]) => [name, {
      count: r.count, p50: histPercentile(r.hist, r.count, 0.5), p95: histPercentile(r.hist, r.count, 0.95), bytes: r.bytes, bytesIn: r.bytesIn,
    }])),
    streams: [...clients].map(c => ({
      device: c.deviceId, name: c.deviceId ? nameOf(c.deviceId) : null, kind: c.kind, mode: c.mode, ping: c.ping, since: c.since,
      writes: c.writes, bytes: c.bytes, events: c.events, held: c.held.length, heldTotal: c.heldTotal, pokes: c.pokes,
    })),
    store: storeStats(),
    phone: {
      notifications: [...phoneNotes.values()].reduce((n, list) => n + list.size, 0), phones: phoneNotes.size, icons: phoneIcons.size,
      pending: phoneRequests.size, posted: noteStats.posted, updated: noteStats.updated, removed: noteStats.removed,
      requests: { ...noteStats.requests }, answers: { ...noteStats.answers },
    },
    rc: {
      sessions: rcSessions.size, live: [...rcSessions.values()].filter(x => x.state === 'live').length,
      started: rcStats.started, refused: rcStats.refused, ended: { ...rcStats.ended },
    },
    commands: { running: [...cmdRuns.values()].filter(cmdOpen).length, ...cmdStats }, // (1.32)
    inbox: { senders: inbox.senders.length, alerts: inbox.alerts.length }, // (1.33)
  });
}

// ---------------------------------------------------------------- routing

const ID = '([a-f0-9]{16})';
const DEV = '([A-Za-z0-9_-]{8,64})';
const routes = [
  ['GET', '/api/me', getMe],
  ['GET', '/api/info', info],
  ['GET', '/api/devices', getDevices],
  ['PUT', '/api/devices/me/status', putStatus],
  ['PUT', '/api/devices/me/name', putDeviceName], // (1.23.2) Beam for Linux's window
  ['PUT', '/api/devices/me/control', putDeviceControl], // (1.27.1) Beam for Linux's window: its remote control switch
  ['PUT', '/api/devices/me/settings', putDeviceSettings],
  ['PUT', '/api/devices/me/backup', putDeviceBackup],
  ['GET', '/api/devices/me/backups', getDeviceBackups],
  ['GET', '/api/devices/me/history/since', getHistorySince],
  ['POST', '/api/devices/me/history', postHistory],
  ['GET', `/api/devices/${DEV}/history`, getHistory],
  ['GET', `/api/devices/${DEV}/phone`, getPhone], // (1.45)
  ['POST', '/api/devices/me/log', postDeviceLog],
  ['POST', `/api/devices/${DEV}/log`, askDeviceLog],
  ['POST', '/api/devices/me/collect', postCollect], // (1.41) collecting from a PC, read only
  ['POST', `/api/devices/${DEV}/collect`, askCollect],
  ['POST', '/api/devices/me/problems', postProblems], // (1.53) Beam's own problems
  ['GET', '/api/problems', getProblems],
  ['DELETE', '/api/problems', clearProblems],
  ['GET', '/api/inbox', getInbox], // (1.33) the alerts inbox
  ['PUT', '/api/inbox/read', putInboxRead],
  ['POST', '/api/inbox/senders', addInboxSender],
  ['PATCH', '/api/inbox/senders/([a-f0-9]{8})', patchInboxSender],
  ['DELETE', '/api/inbox/senders/([a-f0-9]{8})', deleteInboxSender],
  ['POST', '/api/inbox/senders/([a-f0-9]{8})/key', newInboxSenderKey],
  ['DELETE', `/api/inbox/alerts/${ID}`, deleteInboxAlerts],
  ['DELETE', '/api/inbox/alerts', deleteInboxAlerts],
  ['POST', `/api/inbox/alerts/${ID}/actions/([0-2])`, pressInboxAction], // (1.48)
  ['POST', '/api/devices/me/commands', postCommandOutput], // (1.32) commands on a PC
  ['POST', `/api/devices/${DEV}/commands`, runCommand],
  ['GET', `/api/commands/${ID}`, watchCommand],
  ['POST', `/api/commands/${ID}/stop`, stopCommand],
  ['POST', '/api/devices/me/files', postDeviceFiles], // (1.26) shared folders
  ['POST', '/api/devices/me/files/range', postDeviceFileRange], // (1.52) a PC's piece of a file
  ['POST', `/api/devices/${DEV}/files`, askDeviceFiles],
  ['POST', `/api/devices/${DEV}/files/copy`, askDeviceFilesCopy],
  ['POST', `/api/devices/${DEV}/files/icons`, askDeviceFileIcons], // (1.28)
  ['POST', `/api/devices/${DEV}/files/thumbs`, askDeviceFileThumbs],
  ['POST', `/api/devices/${DEV}/files/preview`, askDeviceFilePreview],
  ['POST', `/api/devices/${DEV}/files/search`, askDeviceFileSearch],
  ['POST', `/api/devices/${DEV}/files/put`, askDeviceFilesPut], // (1.47) a work PC's files
  ['GET', `/api/devices/${DEV}/files/stream`, streamDeviceFile], // (1.52) a PC's file in pieces (Range)
  ['POST', `/api/devices/${DEV}/files/send`, askDeviceFilesSend], // (1.52) PC to PC
  ['POST', `/api/devices/${DEV}/files/(mkdir|new)`, askDeviceFilesMake],
  ['POST', `/api/devices/${DEV}/files/rename`, askDeviceFilesRename],
  ['POST', `/api/devices/${DEV}/files/delete`, askDeviceFilesDelete],
  ['POST', '/api/devices/me/apps', reportApps], // (1.21) apps on every PC
  ['PUT', '/api/devices/me/apps', reportApps],
  ['GET', '/api/apps', listApps],
  ['POST', '/api/apps', addApp],
  ['PUT', '/api/apps/file', putAppFile],
  ['PATCH', '/api/apps/([a-f0-9]{8})', editApp],
  ['DELETE', '/api/apps/([a-f0-9]{8})', deleteApp],
  ['POST', '/api/apps/([a-f0-9]{8})/check', checkApp],
  ['GET', '/api/apps/([a-f0-9]{8})/file', getAppFile],
  ['POST', '/api/apps/([a-f0-9]{8})/install', installApp],
  ['POST', '/api/apps/([a-f0-9]{8})/uninstall', uninstallApp],
  ['GET', '/api/setup', getSetup],
  ['GET', '/api/sites', getSites], // (1.31)
  ['GET', '/api/weather', getWeather], // (1.36) LocalCast's weather for the Weather row
  ['GET', '/api/building', getBuilding], // (1.51) the hub's status for the Building row
  ['PUT', '/api/building', putBuilding],
  ['DELETE', '/api/building', deleteBuilding],
  ['POST', '/api/sites', addSite],
  ['POST', '/api/sites/check', checkSitesNow],
  ['PATCH', '/api/sites/([A-Za-z0-9_-]{8,64}(?:\\.\\d{1,5})?)', editSite],
  ['DELETE', '/api/sites/([A-Za-z0-9_-]{8,64}(?:\\.\\d{1,5})?)', deleteSite],
  ['GET', `/api/devices/${DEV}/backups`, getDeviceBackups],
  ['GET', '/api/backups', getBackups],
  ['POST', '/api/backups', postBackup],
  ['PUT', `/api/devices/${DEV}/settings`, putDeviceSettings],
  ['GET', '/api/phone/notifications', listPhoneNotifications],
  ['DELETE', '/api/phone/notifications', clearPhoneNotifications],
  ['POST', '/api/phone/notifications/dismiss', dismissPhoneNotifications],
  ['PUT', '/api/phone/notifications/([^/]+)', putPhoneNotification],
  ['DELETE', '/api/phone/notifications/([^/]+)', deletePhoneNotification],
  ['POST', `/api/phone/notifications/${DEV}(?:/|%2[Ff])([^/]+)/reply`, replyPhoneNotification],
  ['POST', `/api/phone/notifications/${DEV}(?:/|%2[Ff])([^/]+)/action`, actPhoneNotification],
  ['POST', `/api/phone/notifications/${DEV}(?:/|%2[Ff])([^/]+)/dismiss`, dismissPhoneNotification],
  ['POST', '/api/phone/requests/([a-f0-9]{16})', answerPhoneRequest],
  ['PUT', '/api/phone/icons/([a-f0-9]{64})', putPhoneIcon],
  ['GET', '/api/phone/icons/([a-f0-9]{64})', getPhoneIcon],
  ['POST', '/api/devices/me/signin', signinTurnOn], // (1.57) sign in from afar
  ['GET', '/api/devices/me/signin/helper', signinHelperFile],
  ['DELETE', '/api/devices/([^/]+)/signin', signinTurnOff],
  ['POST', '/api/rc/sessions', startRemoteControl],
  ['GET', '/api/rc/sessions', listRemoteControl],
  ['POST', '/api/rc/sessions/([a-f0-9]{16})/signal', signalRemoteControl],
  ['POST', '/api/rc/sessions/([a-f0-9]{16})/lease', leaseRemoteControl],
  ['POST', '/api/rc/sessions/([a-f0-9]{16})/end', endRemoteControl],
  ['POST', '/api/rc/disable', disableRemoteControl],
  ['DELETE', `/api/devices/${DEV}`, forgetDevice],
  ['PUT', `/api/devices/${DEV}/trust`, putDeviceTrust], // (1.25)
  ['PUT', `/api/devices/${DEV}/work`, putDeviceWork], // (1.46) work PCs
  ['PUT', `/api/devices/${DEV}/audit-feed`, putAuditFeed], // (1.60)
  ['POST', `/api/devices/${DEV}/power`, powerDevice], // (1.46) the work agent
  ['GET', '/api/work', getWork],
  ['POST', '/api/work/enroll', postWorkEnroll],
  ['DELETE', '/api/work/enroll/([a-f0-9]{8})', deleteWorkEnroll],
  ['POST', '/api/work/feeds', postMonitorFeed], // (1.48)
  ['DELETE', '/api/work/feeds/([a-f0-9]{8})', deleteMonitorFeed],
  ['POST', `/api/devices/${DEV}/ring`, ringDevice],
  ['POST', `/api/devices/${DEV}/wake`, wakeDevice],
  ['GET', `/api/devices/${DEV}/remote-desktop\\.rdp`, remoteDesktopFile],
  ['GET', '/api/alerts', getAlerts],
  ['GET', '/api/connections', getConnections],
  ['POST', `/api/connections/${DEV}/test`, testConnection],
  ['POST', `/api/connections/${DEV}/speed`, askSpeedTest],
  ['GET', '/api/speedtest/down', speedDown],
  ['POST', '/api/speedtest/up', speedUp],
  ['POST', '/api/speedtest/result', speedResult],
  ['GET', '/api/metrics', getMetrics],
  ['GET', '/api/items', listItems],
  ['DELETE', '/api/items', clearItems],
  ['POST', '/api/items/delete', deleteSome],
  ['POST', '/api/items/ack', ackSome],
  ['GET', `/api/items/${ID}`, getItem],
  ['PATCH', `/api/items/${ID}`, patchItem],
  ['GET', `/api/items/${ID}/text`, getItemText],
  ['POST', `/api/items/${ID}/ack`, ackItem],
  ['POST', `/api/items/${ID}/forward`, forwardItem],
  ['POST', `/api/items/${ID}/fastlink`, fastLinkItem],
  ['PUT', `/api/items/${ID}/reactions/([^/]+)`, setReaction],
  ['DELETE', `/api/items/${ID}/reactions/([^/]+)`, setReaction],
  ['PUT', `/api/items/${ID}/thumb`, putThumb],
  ['GET', `/api/items/${ID}/thumb`, getThumb],
  ['DELETE', `/api/items/${ID}`, deleteItem],
  ['POST', '/api/text', postText],
  ['PUT', '/api/file', postFile],
  ['POST', '/api/file', postFile],
  ['GET', `/api/file/${ID}`, getFile],
  ['POST', '/api/uploads', createUpload],
  ['GET', `/api/uploads/${ID}`, getUpload],
  ['PUT', `/api/uploads/${ID}`, putChunk],
  ['DELETE', `/api/uploads/${ID}`, cancelUpload],
  ['GET', '/api/latest', latest],
  ['GET', '/api/latest/text', latestText],
  ['GET', '/api/events', events],
  ['POST', '/api/events/poke', pokeStream],
  ['GET', '/api/pair', pairInfo],
  ['POST', '/api/password', setPassword],
  ['GET', '/api/updates', getUpdates],
  ['POST', '/api/updates/release', releaseUpdate],
  ['GET', '/api/login-requests', listLoginRequests],
  ['POST', '/api/login-requests/(approve|deny)', answerLoginRequest],
  ['GET', '/api/qr\\.svg', qrSvg],
  ['GET', '/api/qr\\.png', qrPng],
  ['PUT', '/api/read', putRead],
  ['GET', '/api/settings', getSettings],
  ['PATCH', '/api/settings', patchSettings],
  ['DELETE', '/api/settings/blocked-nodes/([^/]+)', deleteBlockedNode],
  ['GET', '/api/logs', getLogs],
  ['GET', '/api/audit', getAudit], // (1.59) the audit record
  ['GET', '/api/audit/verify', verifyAudit],
  ['GET', '/api/audit/(\\d{1,15})/output', getAuditOutput],
  ['POST', '/api/security/sign-out-others', signOutOthers],
  ['POST', '/api/move', postMove],
  ['DELETE', '/api/move', deleteMove],
  ['GET', '/api/admin/export', exportApi],
  ['POST', '/api/admin/shutdown', adminShutdown],
  ['GET', '/download/(windows|android|linux|work)', downloadApp],
].map(([method, pattern, handler]) => ({ method, re: new RegExp(`^${pattern}$`), handler, name: handler.name }));

// A token from an approved move may only export and move.
const MOVE_SCOPE_PATHS = new Set(['/api/admin/export', '/api/move']);
// While a move is being prepared, these still work (everything else that changes data waits).
const FROZEN_OK = /^\/api\/(move|login|logout|autopair|login-requests|events\/poke|rc\/sessions)(\/|$)/;
const UPLOAD_ROUTE = /^\/api\/(uploads\/[a-f0-9]{16}|file|apps\/file)$/;

// ---------------------------------------------------------------- static app

const APP_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self'",
  "script-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-src 'self'",
  "worker-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

// The web app's files are kept in memory with gzip and brotli copies (brotli at its best level is slow, so it is
// made on the thread pool at start and after a deploy; gzip serves until it is ready). index.html refers to its
// scripts, styles and icons as name?v=<first 10 hex digits of the file's SHA-256>, and those URLs are served as
// immutable: a warm open asks only for index.html (no-cache) instead of revalidating every file.
const COMPRESSIBLE = /^(text\/|application\/(json|manifest\+json|javascript)|image\/svg)/;
const staticCache = new Map(); // file -> { mtimeMs, size, data, gz, br, etag, version }
const staticLoading = new Map(); // file -> promise of its entry
const gzipAsync = promisify(zlib.gzip);
const brotliAsync = promisify(zlib.brotliCompress);

async function compressEntry(entry, type) {
  if (!COMPRESSIBLE.test(type) || entry.data.length <= 1024) return entry;
  entry.gz = await gzipAsync(entry.data, { level: 9 });
  brotliAsync(entry.data, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: entry.data.length } })
    .then(br => { entry.br = br; }, () => {});
  return entry;
}

// (2026-11-05, the user's review M18) Only a file's own name, as it is on disk: on NTFS /REMOTE.JS, remote.js::$DATA
// and 8.3 names are the same file, and each spelling was a new cache entry (its data, gzip and brotli), no sign-in
// needed. The list is read again on a miss, at most every 10 s.
let publicNames = null, publicNamesAt = 0;
async function onDiskName(file) {
  const rel = path.relative(PUBLIC_DIR, file).split(path.sep).join('/');
  const look = async () => {
    publicNames = new Set((await fsp.readdir(PUBLIC_DIR, { recursive: true })).map(n => String(n).split(path.sep).join('/')));
    publicNamesAt = now();
  };
  if (!publicNames) await look();
  if (publicNames.has(rel)) return true;
  if (now() - publicNamesAt < 10_000) return false;
  await look();
  return publicNames.has(rel);
}

async function staticEntry(file) {
  if (!(await onDiskName(file))) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
  const stat = await fsp.stat(file);
  if (!stat.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOENT' });
  const cached = staticCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
  const key = `${file}|${stat.mtimeMs}|${stat.size}`;
  if (!staticLoading.has(key)) {
    staticLoading.set(key, (async () => {
      const data = await fsp.readFile(file);
      const hash = sha256hex(data);
      const entry = { mtimeMs: stat.mtimeMs, size: stat.size, data, etag: `"${hash.slice(0, 20)}"`, version: hash.slice(0, 10), gz: null, br: null };
      await compressEntry(entry, staticType(file));
      staticCache.set(file, entry);
      return entry;
    })().finally(() => staticLoading.delete(key)));
  }
  return staticLoading.get(key);
}

const staticType = file => MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';

// An HTML page with ?v=<version> added to every reference to a file of the app (not links to routes like
// download/, anchors or other sites). Cached until the page or one of those files changes.
const htmlCache = new Map(); // file -> { signature, entry }
async function versionedHtml(file, entry) {
  const html = entry.data.toString('utf8');
  const refs = new Map();
  for (const m of html.matchAll(/\s(?:src|href)="([^"#?:]+)"/g)) {
    const target = path.normalize(path.join(path.dirname(file), m[1]));
    if (!refs.has(m[1]) && target.startsWith(PUBLIC_DIR + path.sep)) {
      try { refs.set(m[1], (await staticEntry(target)).version); } catch {}
    }
  }
  const signature = `${entry.etag}|${[...refs].join(',')}`;
  const cached = htmlCache.get(file);
  if (cached?.signature === signature) return cached.entry;
  const data = Buffer.from(html.replace(/(\s(?:src|href)=")([^"#?:]+)(")/g, (all, a, ref, b) => (refs.has(ref) ? `${a}${ref}?v=${refs.get(ref)}${b}` : all)));
  const out = await compressEntry({ data, etag: `"${sha256hex(data).slice(0, 20)}"`, gz: null, br: null }, 'text/html');
  htmlCache.set(file, { signature, entry: out });
  return out;
}

// Loads (and compresses) every file of the app, so the first visitor after a start doesn't wait for it.
async function warmStatic() {
  try {
    for (const name of await fsp.readdir(PUBLIC_DIR, { recursive: true })) {
      const file = path.join(PUBLIC_DIR, String(name));
      await staticEntry(file).then(e => (/\.html$/.test(file) ? versionedHtml(file, e) : e)).catch(() => {});
    }
  } catch {}
}

async function serveStatic(req, res, pathname, version) {
  if (pathname === '/') pathname = '/index.html';
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return send(res, 400, 'Bad path', { 'Content-Type': 'text/plain' }); }
  const file = path.normalize(path.join(PUBLIC_DIR, decoded));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
  let entry;
  try { entry = await staticEntry(file); } catch { return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' }); }
  const ext = path.extname(file).slice(1).toLowerCase();
  if (ext === 'html') entry = await versionedHtml(file, entry);
  const type = staticType(file);
  // Only the exact current version is immutable: an old page asking for an old version gets today's file, fresh.
  const immutable = ext !== 'html' && version === entry.version;
  const headers = {
    'Content-Type': /^(text\/|application\/(json|manifest\+json)|image\/svg)/.test(type) ? `${type}; charset=utf-8` : type,
    'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ETag: entry.etag,
    Vary: 'Accept-Encoding',
  };
  if (ext === 'html') Object.assign(headers, { 'Content-Security-Policy': APP_CSP, 'X-Frame-Options': 'DENY', 'Cross-Origin-Opener-Policy': 'same-origin' });
  if (req.headers['if-none-match'] === entry.etag) return send(res, 304, '', headers);
  if (entry.br && accepts(req, 'br')) return send(res, 200, entry.br, { ...headers, 'Content-Encoding': 'br' });
  if (entry.gz && accepts(req, 'gzip')) return send(res, 200, entry.gz, { ...headers, 'Content-Encoding': 'gzip' });
  send(res, 200, entry.data, headers);
}

// ---------------------------------------------------------------- server

// Unauthenticated requests in flight per address: enough for a browser loading the page, too few to tie up
// the server with slow or idle connections.
const unauthOpen = new Map();

function countUnauthenticated(req, res) {
  const ip = clientIp(req);
  const n = (unauthOpen.get(ip) || 0) + 1;
  if (n > UNAUTH_PER_IP) {
    send(res, 429, { error: 'Too many connections' }, { Connection: 'close' });
    return false;
  }
  unauthOpen.set(ip, n);
  res.once('close', () => {
    const left = (unauthOpen.get(ip) || 1) - 1;
    left > 0 ? unauthOpen.set(ip, left) : unauthOpen.delete(ip);
  });
  return true;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://beam');
  const { pathname } = url;
  if (setting('movedTo')) return handleMoved(req, res, url);
  // (1.33) an app posting to the alerts inbox, the ntfy way: its key is its sign-in
  if (pathname === '/notify' || pathname.startsWith('/notify/')) return handleNotify(req, res, url);
  if (pathname === '/api/monitor') return handleMonitor(req, res); // (1.48) a monitor feed: its key is its sign-in
  const isApi = pathname.startsWith('/api/') || pathname.startsWith('/download/');

  if (!isApi) {
    req.routeName = 'static';
    if (!countUnauthenticated(req, res)) return;
    // Opening a pairing link (/?key=...) signs the browser in with its own token, then drops the key from the
    // address bar. (1.7.3, audit S-19) Only a pairing key, which works once and expires: the master key or a
    // device's sign-in in a link would stay in the browser's history and in a proxy's logs. Those sign in on the
    // sign-in page (POST /api/login) instead; the page says the link didn't work (and drops it from the address bar).
    if (pathname === '/' && url.searchParams.has('key')) {
      const secret = url.searchParams.get('key');
      const linked = linkSecret(secret, { pairingOnly: true });
      if (linked) {
        const device = claimableId(linked.device || rawDeviceIdOf(req, url), deviceKeyOf(req), 'link', linked.trusted === true, Boolean(linked.device));
        const token = issueToken({ device: device ? resolveAlias(device) : null, via: linked.via, origin: linked.origin, platform: linked.platform || 'web', trusted: linked.trusted === true });
        log.info(`Signed in ${device ? `"${nameOf(resolveAlias(device))}"` : 'a browser'} with a pairing link from ${describeWhereSync(req)}`);
        return send(res, 302, '', { Location: './', 'Set-Cookie': authCookie(req, token), 'Referrer-Policy': 'no-referrer' });
      }
      if (keyMatches(secret) || tokenStore.tokens[sha256hex(secret || '')]) {
        logOnce('key link', `A link with a lasting sign-in (not a pairing key) was opened from ${describeWhereSync(req)}: links sign in only with a pairing key now (Add a device makes one)`,
          n => `${n} more links with a lasting sign-in were opened`);
      }
    }
    // Share-target posts are normally caught by the service worker; if it isn't running yet, just open the app.
    if (pathname === '/share' && req.method === 'POST') return send(res, 303, '', { Location: './' });
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed', { 'Content-Type': 'text/plain' });
    if (pathname === '/install/linux' || pathname === '/install/linux/beam.js') return linuxInstall(req, res, pathname); // (1.22)
    if (pathname === '/install/work/BeamWork.exe') return workInstall(req, res); // (1.46.1)
    return serveStatic(req, res, pathname, url.searchParams.get('v'));
  }

  // Unauthenticated: discovery, signing in, and a new device asking to be let in.
  const polled = /^\/api\/login-requests\/([a-f0-9]{16})$/.exec(pathname);
  const open = pathname === '/api/hello' || (pathname === '/api/login-requests' && req.method === 'POST') || polled
    || (['/api/login', '/api/logout', '/api/autopair', '/api/clear-cache'].includes(pathname) && req.method === 'POST');
  if (open) {
    req.routeName = pathname === '/api/clear-cache' ? 'clearCache' : 'signIn';
    if (!countUnauthenticated(req, res)) return;
    if (pathname === '/api/hello') return hello(req, res, url);
    if (pathname === '/api/clear-cache') return clearCache(req, res);
    if (pathname === '/api/login') return login(req, res);
    if (pathname === '/api/logout') return logout(req, res);
    if (pathname === '/api/autopair') return autoPair(req, res);
    if (pathname === '/api/login-requests') return createLoginRequest(req, res);
    if (req.method === 'GET') return pollLoginRequest(req, res, [polled[1]], url);
    if (req.method === 'DELETE') return withdrawLoginRequest(req, res, [polled[1]], url);
    return send(res, 405, { error: 'Method not allowed' });
  }

  const ip = clientIp(req);
  const host = machineOf(req) === 'host' && !viaTrustedProxy(req);
  const cookies = parseCookies(req);
  if (!host && badSecrets.blocked(ip) && (req.headers.authorization || cookies.beam_key || cookies[HOST_COOKIE])) {
    return send(res, 429, { error: 'Too many failed sign-ins from this address. Try again in a few minutes.' }, { 'Retry-After': String(badSecrets.retryAfter(ip)) });
  }
  const auth = authOf(req);
  if (!auth) {
    req.routeName = 'unauthorized';
    if (req._authPresented) {
      if (!host) badSecrets.hit(ip); // this machine itself is never locked out, but still logged
      noteBadKey(req);
    }
    if (!countUnauthenticated(req, res)) return;
    // serverId (public anyway through /api/hello) lets a client tell "this Beam signed me out" from a different,
    // fresh Beam at the same address (a botched move), which must not make it throw away its sign-in and data. A 401
    // clears nothing by itself: the page asks POST /api/clear-cache once it has made sure.
    return send(res, 401, { error: 'Not paired — open a pairing link first', serverId: SERVER_ID });
  }
  if (auth.source === 'cookie' && req.method !== 'GET' && req.method !== 'HEAD' && !csrfOk(req)) {
    return send(res, 403, { error: 'Blocked a cross-site request', reason: 'csrf' });
  }
  if (auth.scope === 'move' && !MOVE_SCOPE_PATHS.has(pathname)) return send(res, 403, { error: 'This sign-in can only be used to move Beam' });
  if (auth.scope === 'signin') return signinRoute(req, res, pathname, url, auth); // (1.57) a PC's sign-in helper: its own routes only
  if (isFrozen() && req.method !== 'GET' && req.method !== 'HEAD' && !FROZEN_OK.test(pathname)) {
    return send(res, 503, { error: 'Beam is moving to a new server. Try again in a minute.', retryAfter: 30 }, { 'Retry-After': '30' });
  }

  touchToken(auth);
  if (auth.via === 'token' && !auth.token.platform && auth.source === 'bearer') {
    const p = explicitPlatform(req, url);
    if (RC_APP_PLATFORMS.has(p) && devices[auth.deviceId]?.platform === p) {
      auth.token.platform = p;
      persistTokens();
    }
  }
  // (1.46) A work PC's request: never trusted, never the master key, only WORK_ROUTES (checked below).
  if (workOf(req, auth, deviceIdOf(req, url))) {
    if (auth.via === 'master') {
      req.routeName = 'work';
      return send(res, 403, { error: WORK_REFUSED, reason: 'work' });
    }
    auth.work = true;
    holdWorkSignIn(auth);
  }
  const deviceKey = deviceKeyOf(req);
  if (auth.via === 'token' && !auth.token.device) {
    const raw = claimableId(rawDeviceIdOf(req, url), deviceKey, 'first use', auth.token.trusted === true);
    if (raw) {
      auth.token.device = auth.deviceId = resolveAlias(raw);
      persistTokens();
    }
  }
  // A device with a device key: requests with a bearer credential acting as it must carry that key.
  const keyed = auth.source === 'bearer' && devices[deviceIdOf(req, url)];
  if (keyed?.keyHash && deviceKey !== keyed.keyHash) {
    req.routeName = 'deviceKey';
    return send(res, 403, { error: `This isn't ${keyed.name}'s Beam app (its device key is missing or different). Sign in again.`, reason: 'device-key' });
  }
  const raw = rawDeviceIdOf(req, url);
  const device = touchDevice(req, url);
  if (auth.source === 'bearer' && deviceKey && device) deviceKeySeen(auth, device, deviceKey, req, url);
  const you = device?.id || deviceIdOf(req, url);
  if (you && raw && you !== raw) res.setHeader('X-Beam-You', you);
  if (auth.work) flagWorkDevice(auth, you); // (1.46)
  if (auth.via === 'master' && you) offerDeviceToken(req, res, auth, you);
  withdrawRequestsOf(you);
  learnOwner(req, you, auth);
  learnAddress(req);

  const method = req.method === 'HEAD' ? 'GET' : req.method;
  let pathMatched = false;
  for (const route of routes) {
    const m = route.re.exec(pathname);
    if (!m) continue;
    pathMatched = true;
    if (route.method === method) {
      req.routeName = route.name;
      if (auth.work) { // (1.46)
        if (!WORK_ROUTES.has(route.name)) return send(res, 403, { error: WORK_REFUSED, reason: 'work' });
        if (WORK_ITEM_ROUTES.has(route.name) && !workConcerns(findItem(m[1]), you)) return send(res, 404, { error: 'Not found' });
        if (WORK_UPLOAD_ROUTES.has(route.name) && uploads.get(m[1])?.from !== you) return send(res, 404, { error: 'Not found' });
      }
      return route.handler(req, res, m.slice(1), url);
    }
  }
  req.routeName = 'notFound';
  send(res, pathMatched ? 405 : 404, { error: pathMatched ? 'Method not allowed' : 'Not found' });
}

// Old clients hold the master key. Each device is offered its own token: a cookie for browsers, the
// X-Beam-Token response header for apps (clients that understand it replace their stored key with it).
function offerDeviceToken(req, res, auth, deviceId) {
  const keyHash = devices[deviceId]?.keyHash;
  if (keyHash && deviceKeyOf(req) !== keyHash) return;
  const token = migrationToken(deviceId);
  const hash = sha256hex(token);
  if (!tokenStore.tokens[hash]) {
    tokenStore.tokens[hash] = newTokenRecord({ device: deviceId, via: 'migration', platform: auth.source === 'cookie' ? 'web' : explicitPlatform(req, new URL(req.url, 'http://beam')) || 'other', keyHash: keyHash || null, trusted: true }); // (1.25: made for a master-key holder)
    tokenStore.tokens[hash].mid = deviceId; // (the device id its value is made from: `device` may follow a merge)
    indexTokens();
    persistTokens();
  }
  if (auth.source === 'cookie') res.setHeader('Set-Cookie', authCookie(req, token));
  else res.setHeader('X-Beam-Token', token);
}

// `node server.js stop` asks the running server to shut down cleanly (from this machine, with the master key).
function adminShutdown(req, res) {
  if (authOf(req).via !== 'master' || machineOf(req) !== 'host' || viaTrustedProxy(req)) throw httpError(403, 'Only the master key, from the server itself');
  send(res, 202, { stopping: true });
  log.info('Stopping (requested with "node server.js stop")');
  record('beam', 'stop', { req, what: 'stopped Beam (node server.js stop)' }); // (1.59)
  setTimeout(() => shutdown(0), 100);
}

// Ordinary requests must arrive within 30 s (texts, up to 5 MB, within 5 minutes); uploads instead fail after
// 60 s without data (see receiveBody).
function applyRequestTimeout(req, res) {
  const hasBody = Number(req.headers['content-length']) > 0 || req.headers['transfer-encoding'];
  const route = req.url.split('?')[0];
  if (!hasBody || UPLOAD_ROUTE.test(route)) return;
  // Not cleared when the response is sent: a body that is never finished must not hold the connection open.
  const timer = setTimeout(() => req.destroy(), /^\/api\/(text|items\/[a-f0-9]{16}\/thumb)$/.test(route) ? 5 * 60e3 : REQUEST_TIMEOUT_MS);
  const clear = () => clearTimeout(timer);
  req.once('end', clear);
  req.once('close', clear);
}

let server = null;
let shuttingDown = false;

async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  endAllRcSessions('server');
  for (const c of clients) c.res.end();
  server?.close();
  await Promise.race([checkpointUploads(), sleep(5000)]).catch(() => {});
  persistDevices(); // (1.23.4) the last-seen times since the last save (DEVICE_SEEN_SAVE_MS)
  await flushAll();
  writeAlive(true); // (1.27.2) stopped on purpose: no `down` alert at the next start
  try { if (Number(fs.readFileSync(FILE.pid, 'utf8')) === process.pid) fs.rmSync(FILE.pid, { force: true }); } catch {}
  process.exit(code);
}

// (1.35.2, the 2026-11-21 audit's finding 2) One Beam per data folder. A second `node server.js` on the same data (typed
// in the project folder, whose .env points at the live data; a deploy's fallback; a task overlapping) used to cut every
// running upload back to its last saved point and move a one-shot upload's file aside before it found the port taken:
// silently wrong files. A local socket named after the folder is held for the process's life (Windows: a named pipe,
// gone with its process; elsewhere a socket file in the folder, a stale one replaced); taken before anything is read.
function dataLockName() {
  const folder = path.resolve(DATA_DIR);
  const id = crypto.createHash('sha256').update(process.platform === 'win32' ? folder.toLowerCase() : folder).digest('hex').slice(0, 24);
  if (process.platform === 'win32') return `\\\\.\\pipe\\beam-data-${id}`;
  // (1.35.2, Light Beam's CI) never a file in the data folder: copying the folder (a move, cp -r, the tests) failed on
  // the socket (ENXIO), and one left by a killed Beam stayed there. Linux: an abstract socket (no file at all, gone
  // with its process); elsewhere (macOS) a socket in the temp folder.
  if (process.platform === 'linux') return `\0beam-data-${id}`;
  return path.join(os.tmpdir(), `beam-data-${id}.lock`);
}

// Another process holds this data folder's lock (a running Beam).
function dataLockHeld() {
  return new Promise(resolve => {
    const sock = net.connect(dataLockName());
    const done = held => { sock.destroy(); resolve(held); };
    sock.setTimeout(2000, () => done(true)); // (connected but slow: held)
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

let _dataLock = null; // (held for the life of this process; never closed)
// 'held' (another Beam has it), or null (taken, or there's no way to take one here: Beam goes on without it).
async function takeDataLock() {
  const name = dataLockName();
  for (let attempt = 0; attempt < 2; attempt++) {
    const err = await new Promise(resolve => {
      const srv = net.createServer(sock => sock.destroy());
      srv.once('error', resolve);
      srv.listen(name, () => { srv.unref(); _dataLock = srv; resolve(null); });
    });
    if (!err) return null;
    if (err.code !== 'EADDRINUSE') {
      log.warn(`Couldn't take ${DATA_DIR}'s lock (${err.code || err.message}): going on without it`);
      return null;
    }
    if (await dataLockHeld()) return 'held';
    if (process.platform === 'win32' || process.platform === 'linux') return 'held'; // (a pipe's or an abstract socket's name in use belongs to a live process)
    try { fs.rmSync(name, { force: true }); } catch {} // (a socket file left by a Beam that was killed)
  }
  return 'held';
}

async function serve() {
  log.setFile(path.join(DIR.logs, 'server.log'));
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); } catch {}
  if ((await takeDataLock()) === 'held') fatal(`Another Beam is already running on ${DATA_DIR}: this one stops without touching it (node server.js stop stops that one).`);
  const importing = importRunning();
  if (importing === 'failed') {
    log.error(`An import into ${DATA_DIR} failed part-way: Beam doesn't start on it. Run the import again with --force, or remove ${FILE.importing} to start on what's there.`);
    process.exit(1);
  }
  if (importing) {
    log.warn(`An import is writing ${DATA_DIR}: Beam starts once it's done.`);
    process.exit(0);
  }
  openData();
  if (FAST_TIMEOUTS && env.BEAM_TEST_LOG_ERROR) log.error('Test error:', new TypeError(env.BEAM_TEST_LOG_ERROR)); // (1.53) test/server.test.js
  const down = lastRunDown(); // (1.27.2) before the first heartbeat of this run
  writeAlive();
  setInterval(() => writeAlive(), ALIVE_MS).unref();
  moveBigTextsOut();
  loadUploads();
  reconcileFiles();
  sweep();
  refreshTailnet(true);
  tailscaleUrl();
  distSeen = distSignature();
  appUpdates().then(u => { lastUpdatesSent = JSON.stringify(u); noticeWindowsBuild(u); }).catch(() => {});
  watchDist();

  server = http.createServer((req, res) => {
    const started = performance.now();
    const socket = req.socket;
    res.once('close', () => requestDone(req, socket, started));
    applyRequestTimeout(req, res);
    handle(req, res).catch(err => {
      if (err.code === 'ENOSPC') err = diskFull();
      // (the audit of 2026-10-29) A client that went away mid-request (its body cut off: "aborted") isn't the server's
      // error: no stack in the log for it (nobody is there to answer either)
      if (!err.status && (err.code === 'ECONNRESET' || err.message === 'aborted') && (req.aborted || req.destroyed || res.destroyed)) return;
      if (!err.status) log.error('Request failed:', req.method, req.url.split('?')[0], err);
      if (res.headersSent || res.beamSent) return res.headersSent ? res.destroy() : undefined;
      send(res, err.status || 500, { error: err.status ? err.message : 'Server error', ...err.extra }, { ...(err.status === 413 && { Connection: 'close' }), ...err.headers });
    });
  });
  server.on('upgrade', onUpgrade); // (1.23) only the VNC relay takes a WebSocket
  server.requestTimeout = 0; // per-request limits are applied above (uploads can take hours on slow links)
  // Idle connections stay open 100 s (Node's default is 5 s): a client that asks again soon skips a new connection
  // (and its round trip), and tailscaled's proxy, which drops idle connections after 90 s, always closes first;
  // otherwise it could send a request on a connection Node is closing and turn a POST into a 502. (Since Node 18
  // headersTimeout only runs while a request's headers arrive, not on idle connections, so it stays at 30 s.)
  server.keepAliveTimeout = 100_000;
  server.headersTimeout = REQUEST_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  // A backstop for connections where nothing moves at all (event streams send a ping every 25 s).
  server.setTimeout(FAST_TIMEOUTS ? 25_000 : 120_000);

  setInterval(sweep, 30 * 60e3).unref();
  // The tailnet's machines and the serve address change rarely: look every 5 minutes (an unknown Tailscale address
  // triggers a look at once). Without a LocalAPI socket (Windows) every look starts the tailscale command.
  setInterval(() => refreshTailnet(), 5 * 60e3).unref();
  setInterval(() => tailscaleUrl(), 5 * 60e3).unref();
  setInterval(() => { if (settings.pendingMove) tailscaleUrl().then(tryPendingMove); }, 30_000).unref();
  setInterval(() => { watchDist(); checkDist(); }, FAST_TIMEOUTS ? 2000 : 60_000).unref();
  setInterval(rolloutTick, FAST_TIMEOUTS ? 300 : 30_000).unref(); // (1.19)
  setInterval(() => checkServerDisk().catch(() => {}), FAST_TIMEOUTS ? 1000 : 10 * 60e3).unref();
  // (1.59) the audit record: months older than a year, and command outputs over 500 MB (the oldest), go
  const pruneAudit = () => audit.prune().catch(err => log.error(`Audit: couldn't take away old entries: ${err.message}`));
  setTimeout(pruneAudit, FAST_TIMEOUTS ? 500 : 5 * 60e3).unref();
  setInterval(pruneAudit, 86400e3).unref();
  setTimeout(() => checkServerDisk().catch(() => {}), FAST_TIMEOUTS ? 200 : 60_000).unref();
  for (const id of alertSettings().offline) if (devices[id]) watchOffline(id);

  server.on('error', err => {
    if (err.code === 'EADDRINUSE') fatal(`Port ${PORT} is already in use (is Beam already running?). Set BEAM_PORT to use a different one.`);
    log.error(err);
    process.exit(1);
  });

  server.listen(PORT, HOST, async () => {
    try { fs.writeFileSync(FILE.pid, String(process.pid)); } catch {}
    warmStatic();
    const lan = lanBase();
    const remote = await publicBase();
    log.info(`Beam ${VERSION} (API ${API_VERSION}) is running on port ${PORT}; data in ${DATA_DIR}`);
    log.info(`Settings: listening on ${HOST}:${PORT}; items kept ${setting('retentionDays') || 'forever'}${setting('retentionDays') ? ' days' : ''}, at most ${setting('maxItems') || 'unlimited'} items; ` +
      `files up to ${formatSize(MAX_UPLOAD)}; Tailscale sign-in ${setting('tailscaleSignIn') ? 'on' : 'off'}; address ${remote || lan || 'local only'}`);
    // Behind tailscale serve (HTTPS), every other way in is plain HTTP: sign-ins would cross the local network in the
    // clear if a firewall rule let it in.
    if (LAN_REACHABLE && /^https:\/\/[^/]+\.ts\.net\b/i.test(remote || '') && !isSet(env.BEAM_HOST)) {
      // (only advice: devices that still use an http:// address would be cut off by it)
      log.warn(`Beam also listens for plain HTTP on every network (0.0.0.0:${PORT}). Once every device uses ${remote}, set BEAM_HOST=127.0.0.1 in .env so nothing else can reach it directly (a device still on an http:// address would lose its connection).`);
    }
    appUpdates().then(u => {
      const offered = Object.entries(u).map(([p, x]) => `${({ android: 'Android', linux: 'Beam for Linux', work: 'the work agent' })[p] || 'Windows'} ${x.version}`); // (1.50: work)
      if (offered.length) log.info(`Apps offered for updates: ${offered.join(', ')}`);
    }).catch(() => {});
    setTimeout(() => logStatus().catch(() => {}), 60_000).unref();
    setInterval(() => logStatus().catch(() => {}), 3600e3).unref();
    if (down) setTimeout(() => noteDown(down), FAST_TIMEOUTS ? 300 : 45_000).unref(); // (1.27.2: once the devices are back)
    scheduleBackups().catch(err => log.warn(`Backups couldn't be planned: ${err.message}`));
    // (1.18) This server's own PC's history from Windows: a power loss here is known before anyone signs in.
    if (OWN_HISTORY) setTimeout(() => readOwnHistory().catch(err => log.warn(`This server's PC's history couldn't be read from Windows: ${err.message}`)), FAST_TIMEOUTS ? 300 : 15_000).unref();
    // (1.42.1) ...and again every 2 minutes while its Beam app is away: a sign-in there shows (devices list `pcOn`)
    if (OWN_HISTORY) {
      setInterval(() => {
        const pc = ownPc();
        if (pc && !isOnline(pc.id)) readOwnHistory().then(added => { if (added) broadcastDevices(); }).catch(() => {});
      }, FAST_TIMEOUTS ? 1000 : 120_000).unref();
    }
    // (1.20) The setup check: 2 minutes in (devices have come back), then every 6 hours.
    if (SETUP_AUTO) {
      setTimeout(() => runSetupCheck(), FAST_TIMEOUTS ? 500 : 120_000).unref();
      setInterval(() => runSetupCheck(), SETUP_EVERY_MS).unref();
    }
    // (1.21) The apps from GitHub: a new release, 3 minutes in and then every 6 hours (tests ask with Check).
    if (!FAST_TIMEOUTS) {
      setTimeout(checkGithubApps, 180_000).unref();
      setInterval(checkGithubApps, APPS_CHECK_MS).unref();
    }
    console.log(`\n  This computer:  http://localhost:${PORT}`);
    if (lan) console.log(`  Local network:  ${lan}`);
    if (remote) console.log(`  Address:        ${remote}`);
    if (process.stdout.isTTY && !setting('movedTo')) {
      const link = `${remote || lan || `http://localhost:${PORT}`}/?key=${encodeURIComponent(createPairing(null))}`;
      console.log(`\nAdd a device by opening this link on it (works once, for 15 minutes):\n  ${link}\n`);
      try { console.log(await QRCode.toString(link, { type: 'terminal', small: true })); } catch {}
    } else {
      console.log(`\nTo add a device, use "Add device" on a signed-in device, or run:  node "${__filename}" pair\n`);
    }
    if (setting('movedTo')) log.info(`This Beam has moved to ${setting('movedTo')}; it only redirects clients there.`);
    tryPendingMove();
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try { process.on(signal, () => shutdown(0)); } catch {}
  }
  process.on('message', m => { if (m?.cmd === 'shutdown') shutdown(0); });
  process.on('uncaughtException', err => {
    log.error('Crashed:', err);
    flushAll(2000).finally(() => process.exit(1));
  });
  process.on('unhandledRejection', err => log.error('Unhandled promise rejection:', err));
}

// ---------------------------------------------------------------- commands

const LOCAL_HOST = /^(0\.0\.0\.0|::|)$/.test(HOST) ? '127.0.0.1' : HOST;
const LOCAL_URL = `http://${LOCAL_HOST.includes(':') ? `[${LOCAL_HOST}]` : LOCAL_HOST}:${PORT}`;

function readKeyFile() {
  if (env.BEAM_KEY) return env.BEAM_KEY;
  try { return fs.readFileSync(FILE.key, 'utf8').trim() || null; } catch { return null; }
}

// The server running on this data folder, if any (answers on the configured port with this folder's id).
// patient: (1.35.1) for `stop`: a Beam that takes longer than 2 s to answer while something listens on its port gets
// 8 s, then 20 s (2026-11-15: on a PC paging hard `stop` said "not running" and did nothing; the deploy went on).
async function runningServer({ patient = false } = {}) {
  // (1.35.2) a Beam holding this data folder's lock is running, whatever its port answers
  if (patient && (await dataLockHeld())) {
    for (const ms of [2000, 8000, 20000]) {
      try { if ((await (await fetch(`${LOCAL_URL}/api/hello`, { signal: AbortSignal.timeout(ms) })).json()).beam) return true; } catch {}
    }
    throw new Error(`A Beam is running on ${DATA_DIR} but doesn't answer at ${LOCAL_URL}: stop it first (node server.js stop)`);
  }
  let id;
  try { id = fs.readFileSync(FILE.serverId, 'utf8').trim(); } catch { return false; }
  for (const ms of patient ? [2000, 8000, 20000] : [2000]) {
    try {
      const hello = await (await fetch(`${LOCAL_URL}/api/hello`, { signal: AbortSignal.timeout(ms) })).json();
      return hello.beam && hello.serverId === id;
    } catch {
      if (!patient || !(await portListening())) return false;
    }
  }
  return false;
}

// Something accepts connections on Beam's port (1 s to connect).
function portListening() {
  return new Promise(resolve => {
    const sock = net.connect({ host: LOCAL_HOST, port: PORT });
    const done = ok => { sock.destroy(); resolve(ok); };
    sock.setTimeout(1000, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

async function localApi(route, options = {}) {
  const key = readKeyFile();
  if (!key) throw new Error(`No Beam key in ${DATA_DIR}`);
  return fetch(`${LOCAL_URL}${route}`, { ...options, headers: { Authorization: `Bearer ${key}`, ...options.headers } });
}

async function commandPair() {
  let link;
  if (await runningServer({ patient: true })) {
    const res = await localApi('/api/pair');
    const info = await res.json();
    if (!res.ok) throw new Error(info.error || `HTTP ${res.status}`);
    link = info.link || `http://localhost:${PORT}/?key=${encodeURIComponent(info.key)}`;
  } else {
    openData();
    const token = createPairing(null);
    await flushAll();
    const base = setting('publicUrl') || (await tailscaleUrl()) || lanBase() || `http://localhost:${PORT}`;
    link = `${base}/?key=${encodeURIComponent(token)}`;
  }
  console.log(`Open this link on the device you want to add (it works once, for 15 minutes):\n\n  ${link}\n`);
  try { console.log(await QRCode.toString(link, { type: 'terminal', small: true })); } catch {}
}

async function commandExport(file) {
  const target = file || `beam-export-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.tar.gz`;
  const out = target === '-' ? process.stdout : fs.createWriteStream(target, { mode: 0o600 });
  if (await runningServer({ patient: true })) {
    const res = await localApi('/api/admin/export');
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    await pipeline(Readable.fromWeb(res.body), out);
  } else {
    openData();
    await writeExport(out, snapshotState());
  }
  if (target !== '-') console.error(`Saved ${path.resolve(target)} (${formatSize(fs.statSync(target).size)}). It contains the Beam key: keep it private.`);
}

// (1.8.1) A backup now, into BEAM_BACKUP_DIR: by the running server, else here.
async function commandBackup() {
  let dir = BACKUP_DIR, last;
  if (await runningServer({ patient: true })) {
    const res = await localApi('/api/backups', { method: 'POST' });
    const info = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(info.error || `HTTP ${res.status}`);
    ({ dir, last } = info);
  } else {
    openData();
    last = await backupNow('node server.js backup, with Beam stopped');
  }
  console.error(`Saved ${path.join(dir, last.name)} (${formatSize(last.bytes)}). It contains the Beam key: keep it private.`);
}

async function assertDataFolderFree(force) {
  if (await runningServer({ patient: true }).catch(() => true)) throw new Error(`Beam is running on ${DATA_DIR}. Stop it first (node server.js stop).`);
  if (dataDirHasBeam()) {
    if (!force) throw new Error(`${DATA_DIR} already holds a Beam. Use --force to replace it (the current contents are moved to a "replaced-…" folder, not deleted).`);
    console.error(`Moved the current contents of ${DATA_DIR} to ${setAsideData()}`);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

// (1.27.2) An import writes data/importing while it runs: Beam doesn't start meanwhile. (2026-11-05, M17) import-from too,
// and a failed one leaves it marked failed (importRunning).
async function withImportGuard(fn) {
  fs.writeFileSync(FILE.importing, JSON.stringify({ pid: process.pid, at: now() }));
  let ok = false;
  try {
    const result = await fn();
    ok = true;
    return result;
  } finally {
    if (ok) fs.rmSync(FILE.importing, { force: true });
    else try { fs.writeFileSync(FILE.importing, JSON.stringify({ pid: process.pid, at: now(), failed: true })); } catch {}
  }
}

async function commandImport(file, flags) {
  if (!file) throw new Error('Usage: node server.js import <beam-export.tar.gz> [--force]');
  await assertDataFolderFree(flags.has('--force'));
  await withImportGuard(async () => {
    const result = await importArchive(fs.createReadStream(file));
    tidyImportedSettings({ keepPublicUrl: flags.has('--keep-public-url') });
    console.error(`Imported ${result.files} files (${formatSize(result.bytes)}) into ${DATA_DIR}: Beam ${result.manifest.serverId}, exported ${result.manifest.created}.`);
  });
}

async function postJsonTo(url, body, headers = {}) {
  const res = await postJson(url, body, headers);
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

// Copies a running Beam to this machine: approve it once on a signed-in device, and the old server sends every
// client here as soon as this one is up.
async function commandImportFrom(oldUrl, flags, options) {
  const base = normalizeBaseUrl(oldUrl || '');
  if (!base) throw new Error('Usage: node server.js import-from <old address> [--public-url <new address>] [--no-redirect] [--force]');
  await assertDataFolderFree(flags.has('--force'));
  return withImportGuard(() => importFrom(base, flags, options)); // (2026-11-05, M17)
}

async function importFrom(base, flags, options) {
  const hello = await outbound.request(`${base}/api/hello`, { timeout: 15_000 }).then(r => r.json()).catch(err => {
    throw new Error(`Can't reach ${base} (${err.message})${outbound.proxied ? '' : '. In a container with userspace Tailscale, set BEAM_TAILNET_PROXY (see docker-compose.yml)'}`);
  });
  if (!hello?.beam) throw new Error(`${base} doesn't answer like a Beam server`);
  if (!(hello.api >= 3)) throw new Error(`${base} runs an older Beam (API ${hello.api || 2}). Update it first, or copy it with "node server.js export" there.`);
  let token = null;
  while (!token) {
    const { res, data: request } = await postJsonTo(`${base}/api/login-requests`, { name: `Move Beam to ${os.hostname()}`, platform: 'server', purpose: 'move' });
    if (!res.ok) throw new Error(request.error || `HTTP ${res.status}`);
    console.log(`\nApprove this on a device that's signed in to ${base}. It copies EVERYTHING (items, files, devices, keys).\n\n  Code: ${request.code}\n`);
    try { console.log(await QRCode.toString(request.approveUrl, { type: 'terminal', small: true })); } catch {}
    for (;;) {
      const poll = await outbound.request(`${base}/api/login-requests/${request.id}?wait`, { headers: { 'X-Beam-Login-Secret': request.secret }, timeout: 45_000 }).then(r => r.json()).catch(() => ({ status: 'pending' }));
      if (poll.status === 'approved') { token = poll.key; break; }
      if (poll.status === 'denied') throw new Error('The move was denied');
      if (poll.status !== 'pending') { console.log('The code expired; here is a new one.'); break; }
    }
  }
  console.log('Approved. Copying…');
  const res = await outbound.request(`${base}/api/admin/export?freeze=1`, { headers: { Authorization: `Bearer ${token}` }, timeout: 120_000 });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Export failed: HTTP ${res.status}`);
  const result = await importArchive(res.stream);
  tidyImportedSettings({ keepPublicUrl: false });
  console.log(`Copied ${result.files} files (${formatSize(result.bytes)}).`);
  if (flags.has('--no-redirect')) {
    await outbound.request(`${base}/api/move`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    console.log(`${base} keeps serving everyone. Point them here later with "node server.js moved-to <new address>" on the old server.`);
    return;
  }
  const to = normalizeBaseUrl(options['--public-url'] || env.BEAM_PUBLIC_URL || '');
  if (to) {
    const { res: moved, data } = await postJsonTo(`${base}/api/move`, { to, wait: true }, { Authorization: `Bearer ${token}` });
    if (!moved.ok) throw new Error(`The old server didn't accept ${to}: ${data.error || moved.status}`);
    console.log(`\nStart Beam here now. ${base} sends every device to ${to} as soon as it answers (it waits up to 30 minutes; changes are paused meanwhile).`);
  } else {
    const s = readJsonQuiet(FILE.settings) || {};
    s.pendingMove = { from: base, token, since: now() };
    writeFileDurableSync(FILE.settings, JSON.stringify(s));
    console.log(`\nStart Beam here now. Once it knows its own address (open it once through tailscale serve, or set BEAM_PUBLIC_URL), it tells ${base} to send every device here.`);
  }
}

async function commandMovedTo(target, flags) {
  const clear = flags.has('--clear');
  const to = clear ? '' : normalizeBaseUrl(target || '');
  if (!clear && !to) throw new Error('Usage: node server.js moved-to <new address> [--force] | --clear');
  if (await runningServer({ patient: true })) {
    const res = clear
      ? await localApi('/api/move', { method: 'DELETE' })
      : await localApi('/api/move', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ to, force: flags.has('--force') }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}${res.status === 409 ? ' (use --force to skip the check)' : ''}`);
    console.log(clear ? 'Beam is served here again.' : `Beam now sends every device to ${to}.`);
    return;
  }
  const s = readJsonQuiet(FILE.settings) || {};
  s.movedTo = to;
  writeFileDurableSync(FILE.settings, JSON.stringify(s));
  console.log(clear ? 'Cleared. Beam will be served here when it starts.' : `Saved. When Beam starts here it sends every device to ${to}.`);
}

async function commandStop() {
  // Written first, even when no server answers: a supervisor waiting to restart a crashed server sees it and stays
  // stopped. The supervisor clears it when it starts. (Audit B-5 suggested removing it when nothing runs: that would
  // let such a supervisor start Beam again.)
  try { fs.writeFileSync(FILE.stop, String(now())); } catch {}
  if (!(await runningServer({ patient: true }))) {
    console.log('Beam is not running (the supervisor, if any, will not restart it).');
    return;
  }
  const res = await localApi('/api/admin/shutdown', { method: 'POST' });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
  for (let i = 0; i < 50 && (await runningServer()); i++) await sleep(200);
  console.log('Beam stopped.');
}

// Runs the server as a child process and restarts it when it crashes (1 s, 2 s, 4 s … up to a minute).
function supervise(args) {
  log.setFile(path.join(DIR.logs, 'supervisor.log'));
  try { fs.mkdirSync(DIR.logs, { recursive: true }); fs.rmSync(FILE.stop, { force: true }); } catch {}
  let child = null;
  let stopping = false;
  let failures = 0;
  const stopRequested = () => fs.existsSync(FILE.stop);
  const start = () => {
    if (stopping || stopRequested()) return finish(0);
    const started = now();
    child = spawn(process.execPath, [__filename, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true, env: { ...process.env, BEAM_SUPERVISED: '1' } });
    child.on('exit', (code, signal) => {
      child = null;
      if (stopping || code === 0 || stopRequested()) return finish(code ?? 0);
      if (code === EXIT_FATAL) {
        log.error('Beam stopped because of a setup problem (see server.log); not restarting.');
        return finish(code);
      }
      failures = now() - started > 60_000 ? 1 : failures + 1;
      const delay = Math.min(60_000, 1000 * 2 ** (failures - 1));
      log.warn(`Beam stopped unexpectedly (${signal || `exit ${code}`}); restarting in ${Math.round(delay / 1000)} s`);
      const wait = setInterval(() => { if (stopRequested()) { clearInterval(wait); clearTimeout(timer); finish(0); } }, 1000);
      const timer = setTimeout(() => { clearInterval(wait); start(); }, delay);
    });
  };
  const finish = code => {
    try { fs.rmSync(FILE.stop, { force: true }); } catch {}
    process.exit(code);
  };
  const stop = () => {
    stopping = true;
    if (!child) return finish(0);
    try { child.send({ cmd: 'shutdown' }); } catch { child.kill(); }
    setTimeout(() => child?.kill(), 10_000).unref();
  };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try { process.on(signal, stop); } catch {}
  }
  log.info(`Supervising Beam ${VERSION} (restarts it if it crashes)`);
  start();
}

const HELP = `Beam server ${VERSION}

  node server.js                     run the server
  node server.js --supervise         run it and restart it if it crashes (used by the installers)
  node server.js stop                stop a running server cleanly (and its supervisor; install-windows.ps1
                                     -AtBoot's scheduled task starts it again within 5 minutes)
  node server.js pair                print a one-time link + QR code to add a device
  node server.js export [file]       save everything to a .tar.gz (default beam-export-<date>.tar.gz; - = stdout)
  node server.js backup              a backup now, into ${BACKUP_DIR} (Beam makes one every ${BACKUP_HOURS || '(off)'} h itself)
  node server.js import <file> [--force] [--keep-public-url]
                                     load an export or a backup into an empty data folder (--force moves the old
                                     one aside)
  node server.js import-from <old address> [--public-url <new address>] [--no-redirect] [--force]
                                     copy a running Beam here after you approve it on a signed-in device; the old
                                     server then sends every device here
  node server.js moved-to <address> [--force] | --clear
                                     send every device to a new address (or stop doing that)

Settings come from environment variables or .env (see .env.example); the data folder is ${DATA_DIR}.`;

async function main() {
  const argv = process.argv.slice(2);
  const flags = new Set(argv.filter(a => a.startsWith('--')));
  const options = {};
  for (let i = 0; i < argv.length; i++) if (argv[i] === '--public-url') options['--public-url'] = argv[i + 1];
  const positional = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--public-url');
  const [command, arg] = positional;
  if (flags.has('--help') || command === 'help') return console.log(HELP);
  if (flags.has('--supervise')) return supervise(argv.filter(a => a !== '--supervise'));
  if (!command) return serve();
  const commands = {
    pair: () => commandPair(),
    export: () => commandExport(arg),
    backup: () => commandBackup(),
    import: () => commandImport(arg, flags),
    'import-from': () => commandImportFrom(arg, flags, options),
    'moved-to': () => commandMovedTo(arg, flags),
    stop: () => commandStop(),
  };
  if (!Object.hasOwn(commands, command)) {
    console.error(`Unknown command "${command}".\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  try {
    await commands[command]();
    await flushAll();
  } catch (err) {
    console.error(`beam: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
