#!/usr/bin/env node
// Beam for Windows 1.42 (server 1.54.1): a PC's own app reports its health and the building hub's checks, as a work
// PC's agent does (the agent's readers compiled into the app, run as the signed-in user: scheduled tasks from Task
// Scheduler's list, BitLocker from the drive property Explorer shows). Sent with the status only when something in it
// changed. Exits 1 if a check fails.
//
//   node test/perf/windows-health.mjs [--exe <Beam.exe>] [--keep]
//
// Isolated like the other windows-* checks: a scratch server (this checkout's server.js) on 127.0.0.1:8846 and a copy
// of Beam.exe with --config in a temp folder (quiet, off-screen). Read only on this PC: Windows Update's last search is
// read, never started; services beyond the real ones come from a test file (BEAMWORK_TEST_SERVICES, test mode only).
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PORT = 8846;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const args = process.argv.slice(2);
const exeArg = args.indexOf('--exe');
const EXE = exeArg >= 0 ? args[exeArg + 1] : [path.join(ROOT, 'windows', 'bin', 'Beam.exe'), path.join(ROOT, 'dist', 'Beam.exe')].find(f => fs.existsSync(f));
const KEEP = args.includes('--keep');
const TMP = path.join(os.tmpdir(), `beam-health-win-${Date.now()}`);
const failures = [];
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failures.push(what); return ok; };
const dir = p => path.join(TMP, p);
for (const d of ['data', 'dist', 'app']) fs.mkdirSync(dir(d), { recursive: true });
const base = `http://127.0.0.1:${PORT}`;
const appExe = dir('app/Beam.exe');
const services = dir('services.json');
const env = { ...process.env, BEAM_LOCAL_URLS: base, BEAM_TEST_PEERS: base, BEAMWORK_TEST_SERVICES: services };
let server, key;

async function startServer() {
  const out = fs.openSync(dir('server.out.log'), 'a');
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], { cwd: ROOT, windowsHide: true, stdio: ['ignore', out, out],
    env: { ...process.env, BEAM_TAILSCALE: 'off', BEAM_HOST: '127.0.0.1', BEAM_PORT: String(PORT), BEAM_DATA: dir('data'), BEAM_DIST: dir('dist'), BEAM_TEST_TIMEOUTS: '1' } });
  for (let i = 0; i < 150; i++) { try { if ((await fetch(`${base}/api/hello`)).ok) break; } catch {} await sleep(200); }
}

const H = () => ({ Authorization: `Bearer ${key}`, 'X-Beam-Device-Id': 'healthowner1', 'X-Beam-Device': 'Owner', 'X-Beam-Platform': 'web', 'X-Forwarded-For': '100.64.31.9' });
const healthOf = async id => (await (await fetch(`${base}/api/devices`, { headers: H() })).json()).devices.find(d => d.id === id)?.status?.health;
const waitHealth = async (id, ok, ms) => {
  let h;
  for (const until = Date.now() + ms; Date.now() < until; await sleep(500)) { h = await healthOf(id); if (h && ok(h)) return h; }
  return h;
};

try {
  if (!EXE) throw new Error('No Beam.exe: build with windows\\build.cmd or pass --exe');
  fs.copyFileSync(EXE, appExe);
  console.log(`Beam: ${EXE}\ntemp: ${TMP}`);
  fs.writeFileSync(services, JSON.stringify([{ name: 'BeamHealthOld', image: '"C:\\Program Files\\Vendor\\svc.exe" --run', account: 'LocalSystem', start: 2 }]));
  await startServer();
  key = fs.readFileSync(dir('data/key'), 'utf8').trim();
  check((await (await fetch(`${base}/api/info`, { headers: H() })).json()).features?.includes('work-health'), 'the server knows work-health');

  const id = `healthpc${crypto.randomBytes(5).toString('hex')}`;
  const made = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Beam-Platform': 'windows' },
    body: JSON.stringify({ secret: key, client: 'app', platform: 'windows', deviceId: id }) })).json();
  if (!made.key || made.you !== id) throw new Error('no device token');
  const cfgDir = dir('pc');
  fs.mkdirSync(cfgDir, { recursive: true });
  const cfgPath = path.join(cfgDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ server: base, key: made.key, deviceId: id, deviceName: 'Office Desktop', quiet: true, testOffscreen: true,
    autoUpdate: false, autostartInitialized: true, sendToMenu: false, outbox: false, autoCopy: false, autoSave: false, testStatusSec: 5 }, null, 2));
  const started = Date.now();
  const app = spawn(appExe, ['--config', cfgPath, '--background'], { env, windowsHide: true, stdio: 'ignore' });
  let exited = false;
  app.on('exit', () => { exited = true; });
  const lines = () => { try { return fs.readFileSync(path.join(cfgDir, 'beam.log'), 'utf8').split(/\r?\n/); } catch { return []; } };

  // 1. The first report: health with the hub's checks, read as this user
  let h = await waitHealth(id, x => x.services && x.tasks, 60000);
  check(!!h, `its status has health (${Math.round((Date.now() - started) / 1000)} s)`);
  check(Array.isArray(h?.checks) && h?.memory?.total > 0 && h?.drives?.some(d => d.name === 'C:'), `...its readings and findings (${h?.checks?.length} findings)`);
  check(Array.isArray(h?.remoteTools), `...remote-access tools (${(h?.remoteTools || []).map(t => t.name).join(', ') || 'none'})`);
  check(h?.services?.total > 50 && h?.services?.added?.length === 0, `...services: the first look is the baseline (${h?.services?.total} services)`);
  check(h?.tasks?.total > 20 && h?.tasks?.added?.length === 0, `...scheduled tasks from Task Scheduler's list, not admin (${h?.tasks?.total} tasks)`);
  const c = (h?.bitlocker || []).find(b => b.drive === 'C:');
  check(!!c && ['on', 'off', 'suspended', 'unknown'].includes(c.protection), `...BitLocker from the drive property, not admin (${JSON.stringify(h?.bitlocker)})`);
  check(!lines().some(l => /Security: couldn't read (scheduled tasks|BitLocker)/.test(l)), 'nothing refused for not being an administrator');
  const kept = JSON.parse(fs.readFileSync(path.join(cfgDir, 'security.json'), 'utf8'));
  check(kept.since?.services > 0 && kept.since?.tasks > 0, 'the baseline beside its config (security.json)');

  // 2. Windows Update's last search, read on its own thread and sent when it's in
  h = await waitHealth(id, x => x.updates, 90000);
  const u = h?.updates;
  check(Number.isInteger(u?.pending) && u?.checkedAt > started - 5000 && typeof u?.rebootRequired === 'boolean', `Windows Update: ${JSON.stringify(u)}`);
  check(u?.pending === 0 ? u.pendingSince === undefined : u?.pendingSince > started - 5000, '...pendingSince from this first look');

  // 3. Nothing changed: not sent again (each report wakes every other device's app)
  const at = h?.at;
  await sleep(16000);
  check((await healthOf(id))?.at === at, 'checked every 5 s here, but not sent again while nothing in it changed');

  // 4. A new service: sent at once, its program and flags, never its arguments
  fs.writeFileSync(services, JSON.stringify([
    { name: 'BeamHealthOld', image: '"C:\\Program Files\\Vendor\\svc.exe" --run', account: 'LocalSystem', start: 2 },
    { name: 'BeamHealthNew', display: 'Health test new', image: 'C:\\Users\\Public\\agent.exe -w hidden --url https://example.invalid/x --token hunter2', account: '.\\svcuser', start: 2 },
  ]));
  h = await waitHealth(id, x => x.services?.added?.length > 0, 30000);
  const n = h?.services?.added?.[0];
  check(n?.name === 'BeamHealthNew' && n?.run === 'C:\\Users\\Public\\agent.exe' && JSON.stringify(n?.flags) === JSON.stringify(['download', 'hidden']) && n?.account === '.\\svcuser',
    `a new service arrives with its program, flags and account (${JSON.stringify(n)})`);
  check(!JSON.stringify(h).includes('hunter2') && !JSON.stringify(h).includes('example.invalid'), '...never its arguments');

  spawnSync(appExe, ['--config', cfgPath, '--quit'], { env, windowsHide: true, timeout: 20000 });
  for (let i = 0; i < 80 && !exited; i++) await sleep(250);
  if (!exited) { try { app.kill(); } catch {} }
} catch (err) {
  check(false, `the run: ${err.stack || err}`);
} finally {
  try { server?.kill(); } catch {}
  await sleep(500);
  if (!KEEP) { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll health checks passed.');
process.exit(failures.length ? 1 : 0);
