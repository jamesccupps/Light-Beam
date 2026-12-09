#!/usr/bin/env node
// Beam for Windows 1.40 (server 1.52): files on every PC. A device that may control the test PC sees its drives (next to
// the folders chosen for it) and changes files there: a new folder and file, a new name, the Recycle Bin (a test
// instance deletes its scratch files instead), files put into a folder (never saved to Downloads by themselves), a
// file read in pieces (Range); a device that may not control it sees only its chosen folders and changes nothing; a
// dot-folder stays out of sight; PC to PC (the test PC sends to a made-up PC, which puts it). With --office, a real
// Word document's preview as a PDF made by Word (only when Word isn't open). With --memory, only Windows 1.40's two
// fixes for a busy PC: the viewer window tries again while Windows' web view runtime is changing ("Class not
// registered", made up here), and the capture host kept warm is given back when the PC is short on memory (a made-up
// share free) and warmed again once there's room. With --problems, only Windows 1.41's: Beam's own problems counted and
// sent to the server (not the network's; a fatal error's after the next start), and no pop-up for an update's download
// that failed once for the network. Exits 1 if a check fails.
//
//   node test/perf/windows-files-pc.mjs [--exe <Beam.exe>] [--keep] [--office | --memory | --problems]
//
// Isolated like windows-commands: a scratch server on 127.0.0.1:8805 with a fake Tailscale, a copy of Beam.exe with
// --config in a temp folder (quiet, off-screen). Only the test's own scratch folder is changed. Nothing is clicked.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PORT = 8805;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const exeArg = args.indexOf('--exe');
const EXE = exeArg >= 0 ? args[exeArg + 1] : [path.join(ROOT, 'windows', 'bin', 'Beam.exe'), path.join(ROOT, 'dist', 'Beam.exe')].find(f => fs.existsSync(f));
const KEEP = args.includes('--keep');
const OFFICE = args.includes('--office');
const MEMORY = args.includes('--memory');
const PROBLEMS = args.includes('--problems'); // (1.41) Beam's own problems, and the update's pop-up
const TMP = path.join(os.tmpdir(), `beam-files-pc-win-${Date.now()}`);
const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return ok; };
const dir = p => path.join(TMP, p);
for (const d of ['data', 'dist', 'cfg', 'app', 'ts', 'work', 'saved', 'work/.secret']) fs.mkdirSync(dir(d), { recursive: true });
fs.writeFileSync(dir('work/digits.txt'), '0123456789');
fs.writeFileSync(dir('work/.secret/key.txt'), 'never');
const cfgPath = dir('cfg/config.json'), logPath = dir('cfg/beam.log'), appExe = dir('app/Beam.exe');
const base = `http://127.0.0.1:${PORT}`;
const pcId = 'filestestpc' + crypto.randomBytes(8).toString('hex');
const viewerId = 'filestestphone' + crypto.randomBytes(8).toString('hex');
const otherId = 'filestestother' + crypto.randomBytes(8).toString('hex');
const targetId = 'filestesttarget' + crypto.randomBytes(8).toString('hex');
let server, app, appExit, key, tsPipe, targetAbort;
const isTs = a => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) || /^fd7a:115c:a1e0:/i.test(a);
const selfIps = [...new Set(Object.values(os.networkInterfaces()).flat().map(a => a.address).filter(isTs))];
// Where the scratch folder is on its drive: the drive's id and the path inside it
const drive = path.parse(TMP).root.slice(0, 1).toUpperCase();
const DRIVE = drive.charCodeAt(0).toString(16).padStart(8, '0');
const WORK = path.relative(path.parse(TMP).root, dir('work')).split(path.sep).join('/');

const logLines = () => { try { return fs.readFileSync(logPath, 'utf8').split(/\r?\n/); } catch { return []; } };
async function waitLog(re, from = 0, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { const l = logLines(); for (let i = from; i < l.length; i++) if (re.test(l[i])) return l[i]; await sleep(100); }
  return null;
}
async function waitFor(fn, ms = 10000, step = 200) {
  const until = Date.now() + ms;
  while (Date.now() < until) { const v = await fn(); if (v) return v; await sleep(step); }
  return null;
}
const profiles = { [viewerId]: crypto.randomBytes(8).toString('hex'), [otherId]: crypto.randomBytes(8).toString('hex') };
const headersFor = (id, name, platform = 'android') => ({ Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': id, 'X-Beam-Device': name, 'X-Beam-Platform': platform, 'X-Beam-App-Version': '1.6.0', 'X-Beam-Profile': profiles[id] });
const VIEWER = () => headersFor(viewerId, 'Test Phone');
const OTHER = () => headersFor(otherId, 'Other Phone');
const TARGET = () => ({ Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': targetId, 'X-Beam-Device': 'Target PC', 'X-Beam-Platform': 'windows', 'X-Beam-App-Version': '1.40.0', 'X-Beam-Profile': 'f0e1d2c3b4a59687' });
async function call(h, method, p, body, raw = false) {
  const res = await fetch(base + p, { method, headers: { ...h, ...(body !== undefined && !raw ? { 'Content-Type': 'application/json' } : {}) }, body: body === undefined ? undefined : raw ? body : JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
const files = (h, route, body) => call(h, 'POST', `/api/devices/${pcId}/files${route}`, body);

// ---------------------------------------------------------------- the fake tailnet (as windows-commands')
function fakeLocalApi() {
  const where = `\\\\.\\pipe\\beam-files-pc-test-ts-${process.pid}`;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local-tailscaled.sock');
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/localapi/v0/status') return reply(200, { Self: { ID: 'nSELF', HostName: 'files-test-machine', DNSName: 'files-test-machine.tail0000.ts.net.', TailscaleIPs: selfIps, UserID: 4242 }, Peer: {}, User: { 4242: { LoginName: 'owner@example.com' } } });
    reply(404, {});
  });
  return new Promise(r => srv.listen(where, () => r({ socket: where, close: () => new Promise(c => srv.close(c)) })));
}
const tsState = { owner: 4242, nodes: {} };
for (const ip of selfIps) tsState.nodes[ip] = { id: 'nTESTNODE1', name: 'files-test-machine', owner: 4242 };
fs.writeFileSync(dir('ts/state.json'), JSON.stringify(tsState));
fs.writeFileSync(dir('ts/fake-tailscale.mjs'), `
import fs from 'node:fs';
const st = JSON.parse(fs.readFileSync(new URL('./state.json', import.meta.url), 'utf8'));
const [cmd, ...rest] = process.argv.slice(2);
const ips = Object.keys(st.nodes);
if (cmd === 'status') { console.log(JSON.stringify({ Self: { UserID: st.owner, TailscaleIPs: ips }, User: { [st.owner]: { LoginName: 'owner@example.com' } }, Peer: {} })); process.exit(0); }
if (cmd === 'whois') {
  const ip = rest[rest.length - 1];
  const n = st.nodes[ip];
  if (!n) { console.error('peer not found'); process.exit(1); }
  const addrs = ips.filter(a => st.nodes[a].id === n.id).map(a => a + (a.includes(':') ? '/128' : '/32'));
  console.log(JSON.stringify({ Node: { StableID: n.id, ComputedName: n.name, Name: n.name + '.tail0000.ts.net.', User: n.owner, Addresses: addrs }, UserProfile: { ID: n.owner, LoginName: 'owner@example.com' } }));
  process.exit(0);
}
process.exit(2);
`);

const appEnv = () => ({ ...process.env, BEAM_LOCAL_URLS: base, BEAM_TEST_PEERS: base, ...(OFFICE && { BEAM_TEST_OFFICE: '1' }) });
const forward = a => spawnSync(appExe, ['--config', cfgPath, ...a], { env: appEnv(), windowsHide: true, timeout: 20000 });
async function quitApp() {
  if (!app || appExit !== undefined) return;
  forward(['--quit']);
  for (let i = 0; i < 80 && appExit === undefined; i++) await sleep(250);
  if (appExit === undefined) { try { app.kill(); } catch {} }
  await sleep(1000);
}

// A made-up PC to copy to (PC to PC): its stream answers files-put by keeping what it fetched
const targetPuts = [];
async function startTarget() {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/events?device=${targetId}&platform=windows&version=1.40.0`, { headers: TARGET(), signal: ac.signal });
  (async () => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const lines = buf.slice(0, i).split('\n');
        buf = buf.slice(i + 2);
        if (lines.find(l => l.startsWith('event: '))?.slice(7) !== 'files-put') continue;
        const d = JSON.parse(lines.find(l => l.startsWith('data: ')).slice(6));
        const got = await call(TARGET(), 'GET', `/api/file/${d.items[0]}`);
        targetPuts.push({ ...d, body: got.data });
        await call(TARGET(), 'POST', '/api/devices/me/files', { id: d.id, ok: true, saved: 1, skipped: [] });
      }
    }
  })().catch(() => {});
  return ac;
}

// A minimal Word document (for --office)
function docx(text) {
  const crcT = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const files = {
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
  };
  const parts = [], central = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content), nameB = Buffer.from(name), c = crc(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(c, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameB.length, 26);
    parts.push(local, nameB, data);
    const cen = Buffer.alloc(46); cen.writeUInt32LE(0x02014b50, 0); cen.writeUInt16LE(20, 4); cen.writeUInt16LE(20, 6); cen.writeUInt32LE(c, 16); cen.writeUInt32LE(data.length, 20); cen.writeUInt32LE(data.length, 24); cen.writeUInt16LE(nameB.length, 28); cen.writeUInt32LE(offset, 42);
    central.push(cen, nameB);
    offset += 30 + nameB.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(files).length, 8); end.writeUInt16LE(Object.keys(files).length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

// (--memory) Windows 1.40: the two fixes for a busy PC
async function memoryChecks(from) {
  const primed = await waitLog(/capture host kept warm for the next session/, from, 30000);
  check(!!primed, 'remote control on: a capture host is kept warm');
  let at = logLines().length;
  forward(['--test-rc', 'memory:9']);
  check(!!(await waitLog(/Remote control: this PC is short on memory \(9 % free \(a test\)\): no capture host kept warm until there's room/, at, 8000)), 'short on memory (9 % free): said once');
  check(!!(await waitLog(/Remote control: the capture host kept warm is closed \(this PC is short on memory\)/, at, 8000)), '...and the warm capture host is closed');
  check(!!(await waitLog(/Remote control: capture host closed$/, at, 15000)), '...its browser process gone');
  at = logLines().length;
  forward(['--test-rc', 'memory:20']);
  forward(['--test-rc', 'warm']);
  check(!!(await waitLog(/no capture host kept warm \(test\): this PC is short on memory/, at, 8000)), 'at 20 % free it is still short (the gap up to 25 %): none warmed');
  at = logLines().length;
  forward(['--test-rc', 'memory:40']);
  check(!!(await waitLog(/Remote control: this PC has room again/, at, 8000)), 'at 40 % free: room again');
  check(!!(await waitLog(/keeping a capture host warm \(memory has room again\)/, at, 8000)) && !!(await waitLog(/capture host kept warm for the next session/, at, 30000)), '...and a capture host is warmed again');
  forward(['--test-rc', 'memory:off']);
  // The viewer window while Windows' web view runtime is changing: two starts fail, the third works, no message
  at = logLines().length;
  forward(['--test-open-remote', viewerId]);
  check(!!(await waitLog(/Remote control: opened the viewer for Test Phone/, at, 8000)), 'the viewer window opens');
  check(!!(await waitLog(/Remote view: Windows' web view isn't ready \(Class not registered \(a test\)\); trying again in 2 s \(1 of 5\)/, at, 8000)), '"Class not registered": it tries again in 2 s');
  check(!!(await waitLog(/trying again in 5 s \(2 of 5\)/, at, 8000)), '...and again in 5 s');
  check(!!(await waitLog(/Remote view: started on try 3 \(Windows' web view is ready\)/, at, 30000)), '...and starts on the third try');
  check(!logLines().slice(at).some(l => /Remote view: \w*Exception/.test(l)), '...with no error and no message');
  forward(['--test-rc', 'closeviews']);
  await sleep(1000);
}

// (--problems) Windows 1.41 (server 1.53): Beam's own problems. An error is counted by kind and sent to the server (which
// alerts on a new kind), the network's isn't; a fatal error's count from the last run goes too; an update's download
// that fails once for the network shows no pop-up, the second time does, anything else at once.
async function problemsChecks() {
  check(!!(await waitLog(/Problems: 1 kept from the last run \(it ended with a fatal error\) go to the server/, 0, 8000)), 'a fatal error\'s count from the last run is read back');
  check(!!(await waitLog(/Problems: sent 1 kind to the server \(Fatal: NullReferenceException ×1\)/, 0, 15000)), '...and sent once connected');
  let at = logLines().length;
  forward(['--test-rc', 'error:Catch-up']);
  forward(['--test-rc', 'error:Catch-up']);
  forward(['--test-rc', 'neterror:Catch-up']);
  forward(['--test-rc', 'updatefail:io@9.9.1']);
  await waitLog(/Problems: sent .*Update: IOException/, at, 15000);
  await sleep(3000); // (a report every 2 s here: the four may have gone in two)
  const sent = logLines().slice(at).filter(l => /Problems: sent/.test(l)).join(' | ');
  const times = k => [...sent.matchAll(new RegExp(`${k} ×(\\d+)`, 'g'))].reduce((n, m) => n + Number(m[1]), 0);
  check(times('Catch-up: InvalidOperationException') === 2 && times('Update: IOException') === 1 && !/ApiException/.test(sent), `sent: two errors of one kind and the update's; not the network's (${sent})`);
  const got = await waitFor(async () => { const r = await call(VIEWER(), 'GET', `/api/problems?of=${pcId}`); return r.data?.devices?.[0]?.problems?.length >= 3 ? r.data.devices[0].problems : null; });
  const catchUp = got?.find(p => p.kind === 'Catch-up: InvalidOperationException');
  check(!!catchUp && catchUp.total === 2 && catchUp.sample === 'a test error 12345' && !got.some(p => /ApiException/.test(p.kind)), `the server has them (${JSON.stringify(got?.map(p => [p.kind, p.total]))})`);
  const alerts = (await call(VIEWER(), 'GET', '/api/alerts')).data.alerts || [];
  check(alerts.some(a => a.kind === 'problems' && a.device === pcId && a.text === 'Beam on Files Test PC ran into something new: Catch-up: InvalidOperationException (“a test error 12345”)'), 'and alerted on the new kind');
  check(!!(await waitLog(/Notification: update failed/, at, 5000)), 'an update failing for something else (a file held): the pop-up at once');
  at = logLines().length;
  forward(['--test-rc', 'updatefail:502@9.9.2']);
  check(!!(await waitLog(/Update 9\.9\.2: no pop-up for a first failure of the network's/, at, 5000)), 'its download failing once for the network (502): no pop-up');
  await sleep(2500);
  check(!logLines().slice(at).some(l => /Notification: update failed/.test(l)), '...none at all');
  at = logLines().length;
  forward(['--test-rc', 'updatefail:502@9.9.2']);
  check(!!(await waitLog(/Notification: update failed/, at, 5000)), '...the second time in a row: the pop-up');
}

try {
  if (!EXE) throw new Error('No Beam.exe: build with windows\\build.cmd or pass --exe');
  if (!selfIps.length) throw new Error('This PC has no Tailscale address (the fake tailnet uses them)');
  fs.copyFileSync(EXE, appExe);
  console.log(`Beam: ${EXE}\ntemp: ${TMP}`);
  tsPipe = await fakeLocalApi();
  const out = fs.openSync(dir('server.out.log'), 'a');
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, windowsHide: true, stdio: ['ignore', out, out],
    env: { ...process.env, BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: tsPipe.socket, BEAM_HOST: '127.0.0.1', BEAM_PORT: String(PORT), BEAM_DATA: dir('data'), BEAM_DIST: dir('dist') } });
  for (let i = 0; i < 150; i++) { try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch {} await sleep(200); }
  key = fs.readFileSync(dir('data/key'), 'utf8').trim();
  for (const h of [VIEWER(), OTHER(), TARGET()]) await call(h, 'GET', '/api/me');
  const made = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Beam-Platform': 'windows' },
    body: JSON.stringify({ secret: key, client: 'app', platform: 'windows', deviceId: pcId }) })).json();
  if (!made.key || made.you !== pcId) throw new Error('no Windows sign-in for the test PC');
  fs.writeFileSync(cfgPath, JSON.stringify({ server: base, key: made.key, deviceId: pcId, deviceName: 'Files Test PC', quiet: true, testOffscreen: true, autoUpdate: false,
    autostartInitialized: true, sendToMenu: false, outbox: false, autoCopy: false, autoSave: true, saveFolder: dir('saved'), testNoWarmHost: !MEMORY,
    ...(MEMORY && { testViewFailures: 2 }),
    ...(PROBLEMS && { testProblemsSec: 2 }),
    sharedFolders: [{ id: 'abcd1234', name: 'Shared', path: dir('cfg'), devices: [otherId, viewerId] }],
    testTailscaleExe: process.execPath, testTailscaleArgs: `"${dir('ts/fake-tailscale.mjs')}"` }, null, 2));
  // (--problems) as if the last run had ended with a fatal error
  if (PROBLEMS) fs.writeFileSync(dir('cfg/problems.pending'), `Fatal: NullReferenceException\t1\t${Date.now() - 60000}\tObject reference not set to an instance of an object.\n`);
  app = spawn(appExe, ['--config', cfgPath, '--background'], { env: appEnv(), windowsHide: true, stdio: 'ignore' });
  app.on('exit', code => { appExit = code; });
  if (!(await waitLog(/Perf: connected/, 0, 30000))) throw new Error('the app never connected');
  await waitLog(/First sync/, 0, 30000);
  forward(['--test-mode', 'foreground']);
  let from = logLines().length;
  forward(['--test-rc', `allow:${viewerId}`]);
  check(!!(await waitLog(/Test Phone is pinned to the Tailscale machine files-test-machine/, from, 15000)), 'remote control on for Test Phone (pinned to its machine)');
  const pc = await waitFor(async () => { const d = (await call(VIEWER(), 'GET', '/api/devices')).data.devices.find(x => x.id === pcId); return d?.can?.write ? d : null; });
  check(!!pc && pc.can.write === true && pc.can.stream === true, `the PC: can.write and can.stream (${JSON.stringify(pc?.can)})`);
  if (MEMORY) { await memoryChecks(from); throw null; }
  if (PROBLEMS) { await problemsChecks(); throw null; }

  // 1. Its drives, for a device that may control it
  let r = await files(VIEWER(), '', {});
  const shares = r.data.shares || [];
  check(r.status === 200 && shares.some(s => s.id === 'abcd1234') && shares.some(s => s.id === DRIVE && s.drive === true && s.name.includes(`(${drive}:)`)), `the folders chosen for it and the drives (${JSON.stringify(shares)})`);
  r = await files(OTHER(), '', {});
  check(r.status === 200 && (r.data.shares || []).length === 1 && !(r.data.shares || []).some(s => s.drive), 'a device that may not control it: only its chosen folder');
  r = await files(VIEWER(), '', { share: DRIVE, path: WORK });
  const names = (r.data.entries || []).map(e => e.n);
  check(r.status === 200 && r.data.write === true && names.includes('digits.txt') && !names.includes('.secret'), `inside the drive: write, the file, never the dot-folder (${names.join(', ')})`);
  r = await files(VIEWER(), '', { share: DRIVE, path: `${WORK}/.secret` });
  check(r.status === 404, `the dot-folder by its path: 404 (${r.status})`);
  // 2. Changes
  r = await files(VIEWER(), '/mkdir', { share: DRIVE, path: WORK, name: 'New folder' });
  check(r.status === 200 && fs.existsSync(dir('work/New folder')), `a new folder (${r.status} ${JSON.stringify(r.data)})`);
  r = await files(VIEWER(), '/new', { share: DRIVE, path: WORK, name: 'note.txt' });
  check(r.status === 200 && fs.existsSync(dir('work/note.txt')), `a new file (${r.status})`);
  r = await files(VIEWER(), '/new', { share: DRIVE, path: WORK, name: 'note.txt' });
  check(r.status === 409, `never over one: 409 (${r.status})`);
  r = await files(VIEWER(), '/rename', { share: DRIVE, path: WORK, name: 'note.txt', to: 'Renamed.txt' });
  check(r.status === 200 && fs.existsSync(dir('work/Renamed.txt')) && !fs.existsSync(dir('work/note.txt')), `renamed (${r.status})`);
  r = await files(VIEWER(), '/delete', { share: DRIVE, path: WORK, names: ['Renamed.txt', 'New folder'] });
  check(r.status === 200 && r.data.deleted === 2 && !fs.existsSync(dir('work/Renamed.txt')) && !fs.existsSync(dir('work/New folder')), `deleted (${JSON.stringify(r.data)})`);
  r = await files(OTHER(), '/mkdir', { share: 'abcd1234', path: '', name: 'nope' });
  check(r.status === 403 && r.data.reason === 'not-allowed' && !fs.existsSync(dir('cfg/nope')), `a device that may not control it changes nothing (${r.status} ${r.data.reason})`);
  // 3. Put: a file sent with put=1 goes into the folder, and not into Downloads
  const up = await call(VIEWER(), 'PUT', `/api/file?name=${encodeURIComponent('hello.txt')}&to=${pcId}&put=1`, 'hello there', true);
  check(up.status === 201 && up.data.put === true, `sent to the PC to be put (${up.status})`);
  r = await files(VIEWER(), '/put', { share: DRIVE, path: WORK, items: [up.data.id] });
  check(r.status === 200 && r.data.saved === 1 && fs.readFileSync(dir('work/hello.txt'), 'utf8') === 'hello there', `put in the folder (${JSON.stringify(r.data)})`);
  await sleep(1500);
  check(fs.readdirSync(dir('saved')).length === 0, `...and not saved to its Downloads (${fs.readdirSync(dir('saved')).join(', ')})`);
  // 4. A piece of a file
  r = await call({ ...VIEWER(), Range: 'bytes=2-5' }, 'GET', `/api/devices/${pcId}/files/stream?share=${DRIVE}&path=${encodeURIComponent(WORK)}&name=digits.txt`);
  check(r.status === 206 && r.data === 2345 || r.data === '2345', `a piece: ${r.status} ${r.headers.get('content-range')} "${r.data}"`);
  check(r.headers.get('content-range') === 'bytes 2-5/10', 'its Content-Range');
  r = await call(VIEWER(), 'GET', `/api/devices/${pcId}/files/stream?share=${DRIVE}&path=${encodeURIComponent(WORK)}&name=digits.txt`);
  check(r.status === 200 && String(r.data) === '0123456789', `the whole file (${r.status} "${r.data}")`);
  // 5. PC to PC: the test PC sends hello.txt to the made-up PC, which puts it
  await call(TARGET(), 'PUT', '/api/devices/me/status', { remoteControl: true, locked: false });
  targetAbort = await startTarget();
  await sleep(500);
  const lap = new AbortController();
  const sentEvents = [];
  (async () => {
    const res = await fetch(`${base}/api/events`, { headers: VIEWER(), signal: lap.signal });
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '';
    for (;;) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true }); let i; while ((i = buf.indexOf('\n\n')) >= 0) { const lines = buf.slice(0, i).split('\n'); buf = buf.slice(i + 2); if (lines.find(l => l.startsWith('event: '))?.slice(7) === 'files-sent') sentEvents.push(JSON.parse(lines.find(l => l.startsWith('data: ')).slice(6))); } }
  })().catch(() => {});
  await sleep(300);
  r = await files(VIEWER(), '/send', { share: DRIVE, path: WORK, names: ['hello.txt'], to: { device: targetId, share: '00000043', path: 'In' } });
  check(r.status === 200 && r.data.sending === 1, `PC to PC asked (${r.status} ${JSON.stringify(r.data)})`);
  const put = await waitFor(() => targetPuts[0], 20000);
  check(!!put && put.body === 'hello there' && put.share === '00000043' && put.path === 'In' && put.by === viewerId, `...the other PC put it (${JSON.stringify(put && { ...put, viewer: undefined })})`);
  const told = await waitFor(() => sentEvents[0], 10000);
  check(!!told && told.ok === true && told.to === 'Target PC', `...the asker heard it (${JSON.stringify(told)})`);
  lap.abort();
  // 6. (--office) A Word document's preview: a PDF made by Word
  if (OFFICE) {
    const busy = spawnSync('tasklist', ['/FI', 'IMAGENAME eq WINWORD.EXE'], { encoding: 'utf8' }).stdout.includes('WINWORD.EXE');
    if (busy) console.log('skip  the Word preview: Word is open on this PC');
    else {
      fs.writeFileSync(dir('work/letter.docx'), docx('Hello from the Beam test'));
      r = await call(VIEWER(), 'POST', `/api/devices/${pcId}/files/preview`, { share: DRIVE, path: WORK, name: 'letter.docx' });
      check(r.status === 200 && r.headers.get('x-beam-preview') === 'pdf' && String(r.data).startsWith('%PDF'), `a Word document's preview: a PDF (${r.status} ${r.headers.get('x-beam-preview')})`);
      await sleep(2000);
      check(!spawnSync('tasklist', ['/FI', 'IMAGENAME eq WINWORD.EXE'], { encoding: 'utf8' }).stdout.includes('WINWORD.EXE'), '...and Word ended afterwards');
    }
  }
  // 7. The log: who did what where
  const log = logLines().join('\n');
  check(/Files: Test Phone put hello\.txt in /.test(log) && /Files: Test Phone made the folder /.test(log), 'beam.log says who changed what');
} catch (err) {
  if (err !== null) check(false, `the run: ${err.stack || err.message}`);
} finally {
  try { targetAbort?.abort(); } catch {}
  await quitApp();
  try { server?.kill(); } catch {}
  await tsPipe?.close();
  if (!KEEP) try { fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch {}
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
process.exit(failures.length ? 1 : 0);
