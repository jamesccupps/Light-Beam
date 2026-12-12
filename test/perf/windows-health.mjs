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
// (1.43) sign-ins: the Security log needs an administrator, so a test instance reads them from this file
const logons = dir('logons.json');
const env = { ...process.env, BEAM_LOCAL_URLS: base, BEAM_TEST_PEERS: base, BEAMWORK_TEST_SERVICES: services, BEAMWORK_TEST_LOGONS: logons };
const now0 = Date.now();
const ev = (id, ago, data) => ({ id, at: now0 - ago, data });
const signIns = [
  ev(4624, 7200e3, { TargetUserName: 'robin', TargetDomainName: 'OFFICE', LogonType: 2, IpAddress: '127.0.0.1', WorkstationName: 'OFFICE-PC', LogonProcessName: 'User32 ', ProcessName: 'C:\\Windows\\System32\\svchost.exe' }),
  ev(4624, 3600e3, { TargetUserName: 'robin', TargetDomainName: 'OFFICE', LogonType: 2, IpAddress: '127.0.0.1', WorkstationName: 'OFFICE-PC', LogonProcessName: 'User32 ', ProcessName: 'C:\\Windows\\System32\\svchost.exe' }),
  ev(4624, 3500e3, { TargetUserName: 'SYSTEM', TargetDomainName: 'NT AUTHORITY', LogonType: 5 }),
  ev(4624, 3400e3, { TargetUserName: 'OFFICE-PC$', TargetDomainName: 'OFFICE', LogonType: 3 }),
  ev(4624, 3300e3, { TargetUserName: 'DWM-1', TargetDomainName: 'Window Manager', LogonType: 2 }),
  ev(4624, 3200e3, { TargetUserName: 'ANONYMOUS LOGON', TargetDomainName: 'NT AUTHORITY', LogonType: 3 }),
  ev(4624, 3100e3, { TargetUserName: 'svc', TargetDomainName: 'NT SERVICE', LogonType: 2 }),
  ...Array.from({ length: 12 }, (_, i) => ev(4625, 1800e3 - i * 1000, { TargetUserName: 'admin', TargetDomainName: '', LogonType: 3, IpAddress: '10.0.0.7', LogonProcessName: 'NtLmSsp', Status: '0xc000006d', SubStatus: '0xc000006a' })),
  // (1.7.1) the same status as Windows gives it on some PCs: a number, negative as Int32 (it broke the whole read)
  ev(4625, 1700e3, { TargetUserName: 'admin', TargetDomainName: '', LogonType: 3, IpAddress: '10.0.0.7', LogonProcessName: 'NtLmSsp', Status: 3221225581, SubStatus: -1073741718 }),
  ev(4732, 900e3, { TargetUserName: 'Administrators', TargetDomainName: 'Builtin', MemberName: '-', MemberSid: 'S-1-5-21-1-2-3-1001', SubjectUserName: 'robin', SubjectDomainName: 'OFFICE' }),
  ev(1102, 600e3, { SubjectUserName: 'robin', SubjectDomainName: 'OFFICE' }),
];
fs.writeFileSync(logons, JSON.stringify(signIns));
// (1.44.1) a hosts file with Tailscale's section as Tailscale writes it (CRLF, the names with a final dot), plus two
// lines someone else put between its markers: those still count
const hostsFile = dir('hosts');
env.BEAMWORK_TEST_HOSTS = hostsFile;
const hostsKept = ['# a test hosts file', '127.0.0.1 localhost.test', '10.9.9.9 login.example.test', '100.64.0.9 portal.example.test portal'];
fs.writeFileSync(hostsFile, [hostsKept[0], hostsKept[1], '# TailscaleHostsSectionStart', '# This section contains MagicDNS entries for Tailscale.',
  '# Do not edit this section manually.', '', '100.96.1.7 office-pc.tailtest1.ts.net. office-pc', '100.81.2.8\tnas.tailtest1.ts.net. nas',
  'fd7a:115c:a1e0::12 phone.tailtest1.ts.net.', hostsKept[2], hostsKept[3], '# TailscaleHostsSectionEnd', ''].join('\r\n'));
const hostsSha = crypto.createHash('sha256').update(hostsKept.map(l => `${l}\r\n`).join('')).digest('hex');
// (1.44) sessions in through remote tools, in each tool's own format as found on the user's PCs (2026-12-11)
const remote = dir('remote');
env.BEAMWORK_TEST_REMOTE = remote;
for (const d of ['anydesk', 'teamviewer', 'ru']) fs.mkdirSync(path.join(remote, d), { recursive: true });
const utc = ms => new Date(ms).toISOString();
const anyDesk = ms => `${utc(ms).slice(0, 10)}, ${utc(ms).slice(11, 16)}`;
const tv = ms => { const s = utc(ms); return `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(0, 4)} ${s.slice(11, 19)}`; };
const ru = ms => { const s = utc(ms); return `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}---${s.slice(11, 19)}:${s.slice(20, 23)}`; };
fs.writeFileSync(path.join(remote, 'anydesk', 'connection_trace.txt'), Buffer.from([ // UTF-16 without a mark, as AnyDesk writes it
  `Incoming    ${anyDesk(now0 - 2 * 864e5)}    Passwd                         249245169    249245169   `,
  `Outgoing    ${anyDesk(now0 - 3600e3)}    Passwd                         111111111    111111111   `,
  `Incoming    ${anyDesk(now0 - 3600e3)}    Passwd                        1899687225   1899687225   `, ''].join('\r\n'), 'utf16le'));
fs.writeFileSync(path.join(remote, 'teamviewer', 'Connections_incoming.txt'),
  `123456789\tChris Test\t${tv(now0 - 7200e3)}\t${tv(now0 - 7000e3)}\trobin\tRemoteControl\t{2224d242-b8ff-40db-91a1-5698cd1a60f2}\t\r\n`
  + `123456789\tOld Session\t${tv(now0 - 5 * 864e5)}\t${tv(now0 - 5 * 864e5 + 60e3)}\trobin\tRemoteControl\t{d75bffee-841e-416f-99d8-d23b94f11d47}\t\r\n`);
const ruMonth = utc(now0).slice(0, 7);
const ruRow = (ms, code, ip, msg, more) => `<!-- {X} -->\n<tr class="record"><td style="border: none;" class="e_l_0">&nbsp;</td>\n<td>${ru(ms)}</td>\n<td>${code}</td>\n<td>${ip || '&nbsp;'}</td>\n<td>${msg}</td>\n<td>${more || '&nbsp;'}</td>\n</tr>\n`;
fs.writeFileSync(path.join(remote, 'ru', `rut_log_${ruMonth}.html`), `<html><body><table>${ruRow(now0 - 900e3, 96, '', 'Relay node: OK', 'ID: 1; Port: 5655')}${ruRow(now0 - 600e3, 36, '10.0.0.9', 'Access granted', '')}</table></body></html>`);
fs.writeFileSync(path.join(remote, 'chromoting.json'), JSON.stringify([
  { id: 1, at: now0 - 1800e3, message: 'Client connected: someone@example.com/chromoting_ftl_624b6051-7b85-4df5-a9c6-3b8d8abeb462.' },
  { id: 4, at: now0 - 1799e3, message: "Channel IP for client: someone@example.com/chromoting_ftl_624b6051-7b85-4df5-a9c6-3b8d8abeb462 ip='203.0.113.5:443' host_ip='10.0.0.2:8389' channel='' connection='relay'." },
  { id: 2, at: now0 - 1700e3, message: 'Client disconnected: someone@example.com/chromoting_ftl_624b6051-7b85-4df5-a9c6-3b8d8abeb462.' },
]));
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

  // 5. (1.43) The second list, read as this user: network, what starts by itself, accounts, programs (the whole list each
  // time from the app), firewall / SMBv1 / hosts / root certificates
  const ad = h?.network?.adapters || [];
  check(ad.length > 0 && ad.every(a => a.name && Array.isArray(a.ipv4) && Array.isArray(a.dns) && typeof a.dhcp === 'boolean'), `network: ${ad.map(a => `${a.name} ${a.ipv4.join(',')}`).join(' | ')}`);
  check(Array.isArray(h?.network?.proxy?.users), `...and the proxy (${JSON.stringify(h?.network?.proxy)})`);
  check(Number.isInteger(h?.autostart?.total) && h.autostart.added.length === 0, `what starts by itself: the baseline (${h?.autostart?.total})`);
  check(h?.accounts?.users?.length > 0 && h.accounts.admins.length > 0 && ['windows', 'legacy', 'none'].includes(h.accounts.laps) && typeof h.accounts.rdp?.nla === 'boolean',
    `accounts: ${h?.accounts?.users?.length} local, administrators ${(h?.accounts?.admins || []).map(a => a.name).join(', ')}, LAPS ${h?.accounts?.laps}`);
  check(h?.programs?.total > 10 && h.programs.items?.length === h.programs.total && /^[0-9a-f]{64}$/.test(h.programs.hash), `programs: ${h?.programs?.total}, the whole list with it`);
  const sc = h?.security;
  check(sc?.roots?.total > 20 && /^[0-9a-f]{64}$/.test(sc?.hosts?.sha256 ?? '') && typeof sc?.firewall === 'object', `security: firewall ${JSON.stringify(sc?.firewall)}, SMBv1 ${JSON.stringify(sc?.smb1)}, hosts ${sc?.hosts?.lines} lines, ${sc?.roots?.total} root certificates`);
  check(sc?.hosts?.sha256 === hostsSha && sc.hosts.lines === 3 && sc.hosts.tailscale === 3,
    `hosts: Tailscale's 3 entries and its section's comments left out, the 2 other lines between its markers kept (${JSON.stringify(sc?.hosts)})`);

  // 6. (1.43, the agent 1.7's code) Sign-ins: grouped, the hub's skips, a rolling window (14 days the first day); more
  // read from where the last read stopped
  const L = h?.logons;
  check(L?.first === true && Date.parse(L.until) - Date.parse(L.since) === 14 * 864e5, `sign-ins: the first window is 14 days (${L?.since} to ${L?.until})`);
  const ok = L?.ok || [];
  check(ok.length === 1 && ok[0].user === 'OFFICE\\robin' && ok[0].n === 2 && ok[0].type === '2' && ok[0].via === 'User32' && ok[0].process === 'svchost.exe' && ok[0].ip === '127.0.0.1',
    `...one way in, twice: ${JSON.stringify(ok)}`);
  check(!JSON.stringify(L).match(/SYSTEM|OFFICE-PC\$|DWM-1|ANONYMOUS|NT SERVICE/), '...services, machine accounts, DWM, anonymous and NT SERVICE left out');
  const bad = L?.failed?.[0];
  check(L?.failed?.length === 1 && bad.n === 13 && bad.user === 'admin' && bad.status === '0xc000006d' && bad.subStatus === '0xc000006a', `...13 failed, grouped with their status, one given as numbers (${JSON.stringify(bad)})`);
  const other = L?.other || [];
  check(other.some(o => o.id === 4732 && o.user === 'Builtin\\Administrators' && o.member_sid === 'S-1-5-21-1-2-3-1001' && o.by === 'OFFICE\\robin') && other.some(o => o.id === 1102 && o.by === 'OFFICE\\robin'),
    `...the group change and the cleared log (${JSON.stringify(other)})`);
  fs.writeFileSync(logons, JSON.stringify([...signIns, ev(4624, 0, { TargetUserName: 'robin', TargetDomainName: 'OFFICE', LogonType: 10, IpAddress: '100.64.1.9', WorkstationName: 'LAPTOP', LogonProcessName: 'User32', ProcessName: 'C:\\Windows\\System32\\svchost.exe' })]));
  h = await waitHealth(id, x => x.logons?.ok?.length === 2, 30000);
  check(h?.logons?.ok?.[0]?.type === '10' && h.logons.ok[0].n === 1 && h.logons.ok[1].n === 2, `...a new way in (Remote Desktop) read from where the last read stopped, newest first (${JSON.stringify(h?.logons?.ok?.map(g => [g.type, g.n]))})`);
  check(fs.existsSync(path.join(cfgDir, 'logons.json')), '...its place kept beside the config (logons.json)');

  // 8. (1.44) Who's at which screen (the app's own session at least), and sessions in through remote tools from each
  // tool's own record: the last 24 hours only, incoming only
  const st = (await (await fetch(`${base}/api/devices`, { headers: H() })).json()).devices.find(d => d.id === id)?.status;
  const mine = (st?.screens || []).find(x => x.console || x.rdp);
  check(Array.isArray(st?.screens) && !!mine?.user && ['active', 'disconnected'].includes(mine.state), `screens: ${JSON.stringify(st?.screens)}`);
  const R = h?.remoteSessions;
  const byTool = Object.fromEntries((R?.sessions || []).map(s => [s.tool, s]));
  check(R && Date.parse(R.until) - Date.parse(R.since) === 864e5 && R.sessions.length === 4 && Array.isArray(R.connected), `remote sessions: 4 in 24 h (${(R?.sessions || []).map(s => s.tool).join(', ')})`);
  check(byTool.AnyDesk?.from === '1899687225' && byTool.AnyDesk.via === 'Passwd' && byTool.AnyDesk.direction === 'in', `...AnyDesk from its UTF-16 trace, incoming only (${JSON.stringify(byTool.AnyDesk)})`);
  check(byTool.TeamViewer?.who === 'Chris Test' && byTool.TeamViewer.user === 'robin' && byTool.TeamViewer.from === '123456789' && byTool.TeamViewer.via === 'RemoteControl' && !!byTool.TeamViewer.end,
    `...TeamViewer with who, as whom, until when (${JSON.stringify(byTool.TeamViewer)})`);
  check(byTool['Chrome Remote Desktop']?.who === 'someone@example.com' && byTool['Chrome Remote Desktop'].from === '203.0.113.5' && !!byTool['Chrome Remote Desktop'].end,
    `...Chrome Remote Desktop's account, address and end (${JSON.stringify(byTool['Chrome Remote Desktop'])})`);
  check(byTool['Remote Utilities']?.from === '10.0.0.9' && byTool['Remote Utilities'].via === 'Access granted', `...Remote Utilities' "Access granted" with its address, not the relay line (${JSON.stringify(byTool['Remote Utilities'])})`);

  spawnSync(appExe, ['--config', cfgPath, '--quit'], { env, windowsHide: true, timeout: 20000 });
  for (let i = 0; i < 80 && !exited; i++) await sleep(250);
  if (!exited) { try { app.kill(); } catch {} }

  // 7. The work agent's real sign-in reader (EvtQuery's QueryList with its Suppress lines, the property selectors), on a
  // log a user may read: Windows takes the query (the Security log itself needs an administrator: the agent's)
  const id2 = `healthpc${crypto.randomBytes(5).toString('hex')}`;
  const made2 = await (await fetch(`${base}/api/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Beam-Platform': 'windows' },
    body: JSON.stringify({ secret: key, client: 'app', platform: 'windows', deviceId: id2 }) })).json();
  const cfgDir2 = dir('pc2');
  fs.mkdirSync(cfgDir2, { recursive: true });
  const cfgPath2 = path.join(cfgDir2, 'config.json');
  fs.writeFileSync(cfgPath2, JSON.stringify({ server: base, key: made2.key, deviceId: id2, deviceName: 'Query Check', quiet: true, testOffscreen: true,
    autoUpdate: false, autostartInitialized: true, sendToMenu: false, outbox: false, autoCopy: false, autoSave: false, testStatusSec: 5 }, null, 2));
  const env2 = { ...env, BEAMWORK_TEST_LOGONS: '', BEAMWORK_TEST_LOGONS_LOG: 'System' };
  let exited2 = false;
  const app2 = spawn(appExe, ['--config', cfgPath2, '--background'], { env: env2, windowsHide: true, stdio: 'ignore' });
  app2.on('exit', () => { exited2 = true; });
  const h2 = await waitHealth(id2, x => x.services, 60000);
  const log2 = (() => { try { return fs.readFileSync(path.join(cfgDir2, 'beam.log'), 'utf8'); } catch { return ''; } })();
  check(!!h2?.logons && Array.isArray(h2.logons.ok) && !/couldn't read sign-ins/.test(log2), `the real reader's query runs (System log: ${h2?.logons ? `${h2.logons.ok.length} groups` : 'none'}${/couldn't read sign-ins[^\r\n]*/.exec(log2)?.[0] ? `; ${/couldn't read sign-ins[^\r\n]*/.exec(log2)[0]}` : ''})`);
  spawnSync(appExe, ['--config', cfgPath2, '--quit'], { env: env2, windowsHide: true, timeout: 20000 });
  for (let i = 0; i < 80 && !exited2; i++) await sleep(250);
  if (!exited2) { try { app2.kill(); } catch {} }
} catch (err) {
  check(false, `the run: ${err.stack || err}`);
} finally {
  try { server?.kill(); } catch {}
  await sleep(500);
  if (!KEEP) { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }
}
console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nAll health checks passed.');
process.exit(failures.length ? 1 : 0);
