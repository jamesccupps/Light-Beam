#!/usr/bin/env node
// Beam for Windows 1.45 (server 1.57): Settings → This PC → Sign in from afar, as a click does it (plan
// Beam-dev\plan\signin-1215.md). Exits 1 if a check fails.
//
//   node test/perf/windows-signin.mjs [--exe <Beam.exe>] [--helper <BeamSignIn.exe>] [--keep]
//
// Isolated like the other windows-* checks: a scratch server (this checkout's server.js) on 127.0.0.1:8849 with a fake
// Tailscale LocalAPI (this machine is the owner's), a copy of Beam.exe with --config in a temp folder, and the sign-in
// helper in its test mode (BEAMWORK_TEST=1 in the app's environment: no Windows prompt, no service, its settings in a
// temp folder, a pipe of its own, the PC's screen state from a file). Checks:
// - the switch through the bridge: the helper's sign-in made, the helper downloaded from Beam and checked (signature
//   "beam-signin-update"), its setup run with the sign-in and the list of devices (the hand-over files gone);
// - the helper connects as part of the PC's device; the list of devices reaches it over its pipe as it changes;
// - a request at the sign-in screen reaches it; off: the helper removed, its sign-in revoked.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PORT = 8849;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const argOf = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const EXE = argOf('--exe') || path.join(ROOT, 'windows', 'bin', 'Beam.exe');
const HELPER = argOf('--helper') || path.join(ROOT, 'signin', 'bin', 'BeamSignIn.exe');
const KEEP = args.includes('--keep');
const TMP = path.join(os.tmpdir(), `beam-signin-win-${Date.now()}`);
const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return ok; };
const dir = p => path.join(TMP, p);
for (const d of ['data', 'dist', 'cfg', 'app']) fs.mkdirSync(dir(d), { recursive: true });
const cfgPath = dir('cfg/config.json'), logPath = dir('cfg/beam.log'), appExe = dir('app/Beam.exe');
const helperData = dir('signin-data'), desk = dir('desktop.txt'), pipe = `BeamSignInWinTest-${process.pid}`;
const helperLog = () => { try { return fs.readFileSync(path.join(helperData, 'logs', 'signin.log'), 'utf8'); } catch { return ''; } };
const base = `http://127.0.0.1:${PORT}`;
const pcId = 'signinpc' + crypto.randomBytes(8).toString('hex');
const viewerId = 'signinvw' + crypto.randomBytes(8).toString('hex');
let server, app, appExit, helper, tsApi;

const logLines = () => { try { return fs.readFileSync(logPath, 'utf8').split(/\r?\n/); } catch { return []; } };
async function waitLog(re, from = 0, ms = 15000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const lines = logLines();
    for (let i = from; i < lines.length; i++) if (re.test(lines[i])) return lines[i];
    await sleep(100);
  }
  return null;
}
async function waitFor(fn, ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) { try { if (await fn()) return true; } catch {} await sleep(200); }
  return false;
}
const appEnv = () => ({ ...process.env, BEAM_LOCAL_URLS: base, BEAM_TEST_PEERS: base, BEAMWORK_TEST: '1', BEAMWORK_DATA: helperData, BEAMSIGNIN_TEST_PIPE: pipe, BEAMSIGNIN_TEST_DESKTOP: desk });
const forward = a => spawnSync(appExe, ['--config', cfgPath, ...a], { env: appEnv(), windowsHide: true, timeout: 20000 });
async function bridge(msg, ms = 60000) {
  const from = logLines().length;
  forward(['--test-bridge', JSON.stringify(msg)]);
  const line = await waitLog(new RegExp(`Bridge test reply: .*"id":"${msg.id}"`), from, ms);
  return line ? JSON.parse(line.replace(/^.*Bridge test reply: /, '')) : null;
}
async function api(method, route, token, deviceId, body) {
  const r = await fetch(base + route, { method, headers: { Authorization: `Bearer ${token}`, 'X-Beam-Device-Id': deviceId, 'X-Beam-Platform': 'android', 'X-Beam-App-Version': '1.29.0', 'X-Beam-Profile': 'c3c3c3c3c3c3c3c3', ...(body && { 'Content-Type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

// The scratch server's Tailscale: this machine (every request here comes from it) is the owner's.
function fakeLocalApi() {
  const where = `\\\\.\\pipe\\beam-signin-test-ts-${process.pid}`;
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://local-tailscaled.sock');
    const reply = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/localapi/v0/status') return reply(200, { Self: { ID: 'nSELF', HostName: 'signin-test', DNSName: 'signin-test.tail0000.ts.net.', TailscaleIPs: ['100.64.95.1'], UserID: 4242 }, Peer: {}, User: { 4242: { LoginName: 'owner@example.com' } } });
    if (u.pathname === '/localapi/v0/serve-config') return reply(200, {});
    reply(404, {});
  });
  return new Promise(r => srv.listen(where, () => r({ socket: where, close: () => new Promise(c => srv.close(c)) })));
}

try {
  if (!fs.existsSync(EXE) || !fs.existsSync(HELPER)) throw new Error(`build Beam.exe (windows\\build.cmd) and BeamSignIn.exe (signin\\build.cmd) first`);
  fs.copyFileSync(EXE, appExe);
  // dist: the helper, signed as its build signs it
  fs.copyFileSync(HELPER, dir('dist/BeamSignIn.exe'));
  const signed = spawnSync(process.execPath, [path.join(ROOT, 'windows', 'update-key.mjs'), 'sign', dir('dist/BeamSignIn.exe'), '1.0.0', dir('dist/BeamSignIn.exe.json'), 'signin'], { encoding: 'utf8' });
  if (signed.status !== 0) throw new Error(`couldn't sign the helper for the scratch dist: ${signed.stderr}`);
  fs.writeFileSync(desk, 'default');
  tsApi = await fakeLocalApi();
  const out = fs.openSync(dir('server.out.log'), 'a');
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, windowsHide: true, stdio: ['ignore', out, out],
    env: { ...process.env, BEAM_TAILSCALE: '', BEAM_TAILSCALE_SOCKET: tsApi.socket, BEAM_TAILSCALE_OWNERS: 'owner@example.com', BEAM_HOST: '127.0.0.1', BEAM_PORT: String(PORT), BEAM_DATA: dir('data'), BEAM_DIST: dir('dist') } });
  for (let i = 0; i < 150; i++) { try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch {} await sleep(200); }
  const key = fs.readFileSync(dir('data/key'), 'utf8').trim();
  const login = async (deviceId, platform) => (await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Beam-Platform': platform },
    body: JSON.stringify({ secret: key, client: 'app', platform, deviceId }) })).json()).key;
  const pcKey = await login(pcId, 'windows');
  const viewerKey = await login(viewerId, 'android');
  if (!pcKey || !viewerKey) throw new Error('no sign-ins for the test devices');
  await api('GET', '/api/me', viewerKey, viewerId);
  fs.writeFileSync(cfgPath, JSON.stringify({ server: base, key: pcKey, deviceId: pcId, deviceName: 'Sign-in Test PC', quiet: true, testOffscreen: true,
    autoUpdate: false, autostartInitialized: true, sendToMenu: false, outbox: false, autoCopy: false, autoSave: false, restoreChecked: true }, null, 2));
  app = spawn(appExe, ['--config', cfgPath, '--background'], { env: appEnv(), windowsHide: true, stdio: 'ignore' });
  app.on('exit', code => { appExit = code; });
  check(!!(await waitLog(/Events: connected/, 0, 30000)), 'the app connects');
  await waitLog(/Catch-up: the whole list/, 0, 15000);

  // Remote control on, for the viewer (the PC's own question, as its test command answers it)
  let from = logLines().length;
  forward(['--test-rc', `allow:${viewerId}`]);
  check(!!(await waitLog(/Remote control: allowed on this PC \(test\)/, from, 10000)), 'remote control allowed, for the viewer');
  const dev = async () => (await api('GET', '/api/devices', viewerKey, viewerId)).json.devices.find(d => d.id === pcId);
  check(await waitFor(async () => (await dev()).status?.remoteControl === true, 40000), '...the server knows (its next status)');

  let r = await bridge({ type: 'getSettings', id: 'test-si-0' });
  check(JSON.stringify(r?.result?.settings?.signInHelper) === '{"installed":false,"busy":false}', `Settings: not on (${JSON.stringify(r?.result?.settings?.signInHelper)})`);

  // On, as the switch does it
  r = await bridge({ type: 'signIn', id: 'test-si-1', action: 'on' });
  check(r?.ok === true && r.result?.settings?.signInHelper?.installed === true, `on: ${JSON.stringify(r)}`);
  check(!!(await waitLog(/Sign in from afar: the helper 1\.0\.0 came from Beam, checked/, 0, 1000)), '...the helper came from Beam, its signature checked');
  const cfg = fs.readFileSync(path.join(helperData, 'config.json'), 'utf8');
  check(JSON.parse(cfg).deviceId === pcId && JSON.parse(cfg).token && !cfg.includes('bt_'), '...set up for this PC, its sign-in sealed');
  check(!fs.existsSync(dir('cfg/signin/token.txt')) && !fs.existsSync(dir('cfg/signin/allowed.json')), '...the hand-over files gone');
  check(/The devices that may sign in from afar: /.test(helperLog()), '...with the devices that may');
  check((await dev()).signIn?.on === true, '...Beam knows it’s on');

  // The helper (here in the foreground; a PC runs it as a service) connects as part of this PC
  helper = spawn(dir('cfg/signin/BeamSignIn.exe'), ['console'], { env: appEnv(), windowsHide: true, stdio: 'ignore' });
  check(await waitFor(async () => (await dev()).signIn?.online === true, 20000), `the helper connects (${helperLog().split(/\r?\n/).slice(-3).join(' | ')})`);
  const devices = (await api('GET', '/api/devices', viewerKey, viewerId)).json.devices;
  check(devices.filter(d => d.name === 'Sign-in Test PC').length === 1, 'still one device for the PC, nothing of its own');

  // The list changes at the PC: the helper hears it (off: none; on again: the viewer)
  from = logLines().length;
  forward(['--test-rc', 'off']);
  check(!!(await waitLog(/Sign in from afar: the helper has the devices that may control this PC/, from, 10000)), 'the list (now empty) went over the pipe');
  await waitFor(() => /The devices that may sign in from afar: none/.test(helperLog()), 5000);
  check(/The devices that may sign in from afar: none/.test(helperLog()), '...the helper has none');
  forward(['--test-rc', `allow:${viewerId}`]);
  await waitFor(async () => (await dev()).status?.remoteControl === true, 10000);
  check(await waitFor(() => (helperLog().match(/The devices that may sign in from afar: (?!none)/g) || []).length >= 2, 10000), '...and the viewer again');

  // At the sign-in screen: a request reaches the helper
  fs.writeFileSync(desk, 'winlogon');
  check(await waitFor(async () => (await dev()).can?.signIn === true, 10000), 'at the sign-in screen: Sign in… shown');
  r = await api('POST', '/api/rc/sessions', viewerKey, viewerId, { device: pcId, kind: 'vnc' });
  check(r.status === 201, `a session at the sign-in screen (${r.status} ${r.text})`);
  check(await waitFor(() => /asked to control this PC/.test(helperLog()), 10000), '...the helper heard it');
  if (r.json?.id) await api('POST', `/api/rc/sessions/${r.json.id}/end`, viewerKey, viewerId, {});
  fs.writeFileSync(desk, 'default');

  // Off, as the switch does it
  r = await bridge({ type: 'signIn', id: 'test-si-2', action: 'off' });
  check(r?.ok === true && r.result?.settings?.signInHelper?.installed === false, `off: ${JSON.stringify(r)}`);
  check(!fs.existsSync(helperData), '...the helper’s settings gone');
  check(await waitFor(async () => (await dev()).signIn === undefined, 10000), '...its sign-in revoked');
} catch (err) {
  check(false, `unexpected: ${err.stack || err.message}`);
} finally {
  try { helper?.kill(); } catch {}
  if (app && appExit === undefined) { forward(['--quit']); for (let i = 0; i < 40 && appExit === undefined; i++) await sleep(250); if (appExit === undefined) try { app.kill(); } catch {} }
  try { server?.kill(); } catch {}
  await tsApi?.close().catch(() => {});
  await sleep(500);
  if (!KEEP && !failures.length) try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
}
console.log(failures.length ? `\n${failures.length} check(s) failed${KEEP || failures.length ? ` (temp: ${TMP})` : ''}` : '\nAll sign-in checks passed.');
process.exit(failures.length ? 1 : 0);
