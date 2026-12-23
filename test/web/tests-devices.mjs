// Device status, Ring / Stop, Wake-on-LAN, Remote Desktop, alerts, the Windows app's "open links" setting, and
// device pickers that never offer a choice before the device list is known.
import fs from 'node:fs';
import path from 'node:path';
import { assert, eq } from './harness.mjs';
import { hostPage } from './tests-host.mjs';

const GB = 1024 ** 3;
// A Beam app new enough to ring (the server wants 1.3.0 or later for that).
const app = (ctx, name, platform = 'android', server = ctx.srv) => server.device(`${platform.slice(0, 3)}${ctx.uid()}${ctx.uid()}`, name, platform, ctx.nextIp(), '1.3.0');
const menuLabels = page => page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].map(b => b.textContent.trim())`);
const clickMenu = (page, label) => page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].find(b => b.textContent.trim().startsWith(${JSON.stringify(label)})).click()`);
const openThreadMenu = page => page.evaluate(`threadMenu($('#threadMenuBtn'))`);
const recordToasts = page => page.evaluate(`window.__toasts = []; { const o = toast; toast = (m, x) => { __toasts.push(m); return o(m, x); }; } true`);
const until = async (ctx, fn, ms = 5000) => { for (const end = Date.now() + ms; Date.now() < end; await ctx.sleep(100)) if (await fn()) return true; return false; };
const settingsOf = srv => fetch(`${srv.base}/api/settings`, { headers: { Authorization: `Bearer ${srv.key}` } }).then(r => r.json());

// Answers the page's requests for `pattern` itself, one canned response per request (no real Wake-on-LAN packets).
async function fakeResponses(page, pattern, responses) {
  const seen = [];
  page.on(m => {
    if (m.method !== 'Fetch.requestPaused') return;
    const { status, body } = responses[Math.min(seen.length, responses.length - 1)];
    seen.push({ method: m.params.request.method, url: m.params.request.url });
    page.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: status, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') }).catch(() => {});
  });
  await page.send('Fetch.enable', { patterns: [{ urlPattern: pattern, requestStage: 'Request' }] });
  return seen;
}

// Holds the page's requests for these URL patterns until release() (a slow server, for exactly those requests).
async function holdRequests(page, patterns) {
  const held = [];
  let released = false;
  const onPaused = m => {
    if (m.method !== 'Fetch.requestPaused') return;
    if (released) page.send('Fetch.continueRequest', { requestId: m.params.requestId }).catch(() => {});
    else held.push(m.params.requestId);
  };
  page.on(onPaused);
  await page.send('Fetch.enable', { patterns: patterns.map(urlPattern => ({ urlPattern, requestStage: 'Request' })) });
  return async () => {
    released = true;
    for (const requestId of held.splice(0)) await page.send('Fetch.continueRequest', { requestId }).catch(() => {});
    await page.send('Fetch.disable').catch(() => {});
    page.off(onPaused);
  };
}

// Lets this page's downloads land in a temp folder; resolves the finished ones: [{ url, name, file }].
async function catchDownloads(ctx, page) {
  const b = await page.browser.browserConn();
  const dir = path.join(ctx.TMP, `downloads-${ctx.uid()}`);
  fs.mkdirSync(dir, { recursive: true });
  const list = [];
  const on = m => {
    if (m.method === 'Browser.downloadWillBegin') list.push({ guid: m.params.guid, url: m.params.url, name: m.params.suggestedFilename, file: path.join(dir, m.params.guid) });
    if (m.method === 'Browser.downloadProgress' && m.params.state === 'completed') { const d = list.find(x => x.guid === m.params.guid); if (d) d.done = true; }
  };
  b.on(on);
  ctx.defer(async () => { b.off(on); await b.send('Browser.setDownloadBehavior', { behavior: 'deny', browserContextId: page.contextId }).catch(() => {}); });
  await b.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: dir, browserContextId: page.contextId, eventsEnabled: true });
  return list;
}

export default function register(test) {
  test('device status: the header shows battery, free storage, version and system; low values stand out', async ctx => {
    const phone = app(ctx, 'Pixel');
    await phone.me();
    eq((await phone.putStatus({ battery: { level: 12, charging: false }, storage: { free: 1.5 * GB, total: 128 * GB }, os: 'Android 16' })).status, 204, 'status accepted');
    const page = await ctx.signedIn();
    await page.waitFor(`deviceById('${phone.id}')?.status?.battery?.level === 12`, 8000, 'status in the device list');
    await page.evaluate(`openConv('${phone.id}')`);
    const text = await page.evaluate(`$('#threadSub').textContent`);
    assert(/12%/.test(text) && /1\.5 GB free/.test(text) && /Beam 1\.3\.0/.test(text) && /Android 16/.test(text), `info line: ${text}`);
    eq(await page.evaluate(`$$('#threadSub .fact.low').length`), 2, 'low battery and low storage stand out');
    await phone.putStatus({ battery: { level: 80, charging: true }, storage: { free: 60 * GB, total: 128 * GB } });
    await page.waitFor(`/80% charging/.test($('#threadSub').textContent) && $$('#threadSub .fact.low').length === 0`, 20000, 'updates live');
    // Device info: everything, with the actions.
    await openThreadMenu(page);
    await clickMenu(page, 'Device info');
    await page.waitFor(`$('#genDlg').open && $('#genDlg').dataset.device === '${phone.id}'`, 3000, 'device info');
    const info = await page.evaluate(`$('#genBody').textContent`);
    assert(/Battery80%, charging/.test(info) && /Storage60 GB free of 128 GB/.test(info) && /SystemAndroid 16/.test(info), `device info: ${info}`);
  }, { timeout: 60000 });

  test('ring: Ring from the conversation menu reaches the phone, and Stop ringing stops it', async ctx => {
    const phone = app(ctx, 'Pixel');
    await phone.me();
    const stream = phone.stream();
    ctx.defer(() => stream.close());
    const page = await ctx.signedIn();
    await page.waitFor(`deviceById('${phone.id}')?.online && deviceById('${phone.id}')?.can?.ring === true`, 8000, 'phone online and ringable');
    await page.evaluate(`openConv('${phone.id}')`);
    await openThreadMenu(page);
    assert((await menuLabels(page)).includes('Ring'), 'Ring in the menu');
    await clickMenu(page, 'Ring');
    assert(await until(ctx, () => stream.events.some(e => e.event === 'ring' && e.data.device === phone.id && !e.data.stop)), 'the phone was told to ring');
    await page.waitFor(`/Ringing/.test($('#threadSub').textContent)`, 5000, '"Ringing…" in the header');
    await openThreadMenu(page);
    assert((await menuLabels(page)).includes('Stop ringing'), 'Stop ringing in the menu');
    await clickMenu(page, 'Stop ringing');
    assert(await until(ctx, () => stream.events.some(e => e.event === 'ring' && e.data.device === phone.id && e.data.stop)), 'the phone was told to stop');
    await page.waitFor(`!/Ringing/.test($('#threadSub').textContent)`, 5000, 'header back to normal');
    // A browser can't ring: no Ring for it.
    const other = await ctx.signedIn();
    const otherId = await other.evaluate('me.id');
    await page.waitFor(`deviceById('${otherId}')`, 8000);
    eq(await page.evaluate(`deviceActions(deviceById('${otherId}')).map(a => a.label)`), [], 'no actions for a browser');
  });

  test('audit (1.59): what was done shows in Device info → Audit and Settings → Audit; an entry opens to its details; Check the record says it’s whole', async ctx => {
    const phone = app(ctx, 'Pixel');
    await phone.me();
    const stream = phone.stream();
    ctx.defer(() => stream.close());
    const page = await ctx.signedIn();
    await page.waitFor(`deviceById('${phone.id}')?.online && deviceById('${phone.id}')?.can?.ring === true && serverHas('audit')`, 8000, 'phone online, the server has the audit record');
    await page.evaluate(`openConv('${phone.id}')`);
    await openThreadMenu(page);
    await clickMenu(page, 'Ring');
    assert(await until(ctx, () => stream.events.some(e => e.event === 'ring' && e.data.device === phone.id && !e.data.stop)), 'rang');
    // Device info → Audit: that device's entries (audit.js loads now)
    await openThreadMenu(page);
    await clickMenu(page, 'Device info');
    await page.waitFor(`$('#genDlg').open && $('#genDlg').dataset.device === '${phone.id}'`, 3000, 'device info');
    await page.evaluate(`[...$$('#genFoot button')].find(b => b.textContent.trim() === 'Audit').click()`);
    await page.waitFor(`$('#genDlg').classList.contains('audit-dlg') && $$('#genBody .audit-row').length === 1`, 8000, 'its audit: one entry');
    const row = await page.evaluate(`$('#genBody .audit-row').textContent`);
    assert(/→ Pixel/.test(row) && /rang it/.test(row), `the entry: ${row}`);
    eq(await page.evaluate(`$('#genTitle').textContent`), 'Audit: Pixel', 'its title');
    await page.evaluate(`$('#genBody .audit-line').click()`);
    await page.waitFor(`$('#genBody .audit-details') && /Entry/.test($('#genBody .audit-details').textContent)`, 3000, 'its details');
    // Settings → Audit, and the chain checked
    await page.evaluate(`$('#genDlg').close(); openSettings('audit')`);
    await page.waitFor(`$$('#settingsDlg .audit-row').length >= 1 && /rang it/.test($('#settingsDlg .audit-list').textContent)`, 8000, 'Settings → Audit lists it');
    await page.waitFor(`getComputedStyle($('#settingsDlg .audit-filters')).display === 'flex'`, 5000, 'audit.css loaded with audit.js');
    await page.evaluate(`[...$$('#settingsDlg button')].find(b => b.textContent.includes('Check the record')).click()`);
    await page.waitFor(`[...$$('#settingsDlg .set-info')].some(x => /^Whole: \\d+ entr/.test(x.textContent))`, 8000, 'the record is whole');
  });

  test('wake: an offline PC with a known network card can be woken (faked: no packets leave the test)', async ctx => {
    const pc = app(ctx, 'Work PC', 'windows');
    await pc.me();
    await pc.putStatus({ macs: ['02:00:00:00:00:01'], os: 'Windows 11 Pro' });
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`deviceById('${pc.id}')?.can?.wake === true && !deviceById('${pc.id}').online`, 8000, 'wakeable and offline');
    const calls = await fakeResponses(page, '*/wake', [{ status: 200, body: { sent: 12, macs: 1 } }, { status: 409, body: { error: 'Work PC hasn’t told Beam its network adapters yet' } },
      { status: 200, body: { sent: 12, macs: 1, relays: ['Office Pi'] } }]);
    await page.evaluate(`openConv('${pc.id}')`);
    await openThreadMenu(page);
    await clickMenu(page, 'Wake');
    await page.waitFor(`__toasts.some(t => /wake-up signal to Work PC/.test(t))`, 5000, 'confirmation');
    eq(calls.map(c => [c.method, new URL(c.url).pathname]), [['POST', `/api/devices/${pc.id}/wake`]], 'wake request');
    await openThreadMenu(page);
    await clickMenu(page, 'Wake');
    await page.waitFor(`__toasts.some(t => /network card/.test(t))`, 5000, 'a 409 explains itself');
    // (1.24) sent through Beam for Linux too: says so
    await openThreadMenu(page);
    await clickMenu(page, 'Wake');
    await page.waitFor(`__toasts.some(t => /wake-up signal to Work PC from Beam’s server and through Office Pi\\./.test(t))`, 5000, 'names the relay');
  });

  test('remote desktop: a browser downloads the .rdp file; the Windows app gets remoteDesktop { host }', async ctx => {
    const pc = app(ctx, 'Work PC', 'windows');
    await pc.me();
    await pc.putStatus({ remoteDesktop: true, os: 'Windows 11 Pro' });
    const page = await ctx.signedIn();
    await page.waitFor(`deviceById('${pc.id}')?.can?.remoteDesktop === true`, 8000, 'Remote Desktop offered');
    const ip = await page.evaluate(`deviceById('${pc.id}').tailscale.ip`);
    const downloads = await catchDownloads(ctx, page);
    await page.evaluate(`openConv('${pc.id}')`);
    await openThreadMenu(page);
    // (1.38, the 2026-11-21 audit's RD3) a line under it says how it differs from Control
    eq(await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].find(b => b.textContent.startsWith('Remote Desktop'))?.querySelector('.menu-sub')?.textContent`),
      'Windows’ own: signs in to a session of its own, and the PC’s screen locks', 'Remote Desktop’s second line');
    await clickMenu(page, 'Remote Desktop');
    assert(await until(ctx, () => downloads[0]?.done), 'the .rdp file downloaded');
    eq([new URL(downloads[0].url).pathname, downloads[0].name], [`/api/devices/${pc.id}/remote-desktop.rdp`, 'Work PC.rdp'], 'the .rdp download');
    assert(fs.readFileSync(downloads[0].file, 'utf8').includes(`full address:s:${ip}`), 'it connects to the PC’s Tailscale address');
    // (1.38, Windows 1.30, the 2026-11-21 audit's RD2) Device info: how Remote Desktop's picture is set up there, and where
    await pc.putStatus({ rdpGraphics: { gpu: true, hwEncode: false, fps: 60 } });
    await page.waitFor(`deviceById('${pc.id}')?.status?.rdpGraphics?.fps === 60`, 8000, 'the report arrived');
    await page.evaluate(`openDeviceInfo(deviceById('${pc.id}')); true`);
    const rdpRow = `[...document.querySelectorAll('#genBody dt')].find(x => x.textContent === 'Remote Desktop')?.nextElementSibling`;
    await page.waitFor(`!!${rdpRow}`, 3000, 'a Remote Desktop row');
    const rdpLines = `[...(${rdpRow}?.querySelectorAll('.rdp-lines > span') || [])].map(x => x.textContent).join(' | ')`;
    eq(await page.evaluate(`[${rdpLines}, ${rdpRow}.querySelector('details.rdp-how summary').textContent, /Remote Session Environment: “Use hardware graphics adapters for all Remote Desktop Services sessions”.*DWMFRAMEINTERVAL = 15/.test(${rdpRow}.querySelector('details.rdp-how p').textContent)]`),
      ['Graphics card: on | H.264/AVC 444: not set | Hardware encoding: off | Frame rate: up to 60 fps', 'Where these are set', true], 'what is set (a line each), and where');
    await page.evaluate(`(() => { const row = ${rdpRow}; row.querySelector('details.rdp-how').open = true; refreshDeviceInfo(); return true; })()`);
    eq(await page.evaluate(`${rdpRow}.querySelector('details.rdp-how').open`), true, 'a refresh keeps it open');
    await pc.putStatus({ rdpGraphics: {} });
    await page.waitFor(`${rdpLines} === 'Graphics card: not set | H.264/AVC 444: not set | Hardware encoding: not set | Frame rate: up to 30 fps (Windows’ default)'`, 8000, 'nothing set: Windows decides');
    eq(await page.evaluate(`[...document.querySelectorAll('#genFoot button')].find(b => b.textContent === 'Remote Desktop')?.title`), 'Windows’ own: signs in to a session of its own, and the PC’s screen locks', 'its button says it too');
    await page.evaluate(`$('#genDlg').close(); true`);
    // The Windows app: straight to mstsc through the bridge (Beam for Windows 1.3+ only).
    const { page: host } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings', 'openPanel', 'remoteDesktop'] });
    await host.waitFor(`paired && hostState.ready && deviceById('${pc.id}')?.can?.remoteDesktop === true`, 10000, 'host ready');
    await recordToasts(host);
    await host.evaluate(`openConv('${pc.id}')`);
    await openThreadMenu(host);
    await clickMenu(host, 'Remote Desktop');
    await host.waitFor(`__host.log.some(m => m.type === 'remoteDesktop' && m.host === '${ip}' && Object.keys(m).sort().join() === 'host,id,type')`, 3000, 'bridge remoteDesktop { host }');
    // (1.7.1) How to sign in there: picking a PIN or Windows Hello ends in "A certification authority could not be contacted".
    await host.waitFor(`__toasts.some(t => /Opening Remote Desktop\\. Sign in with that PC’s Windows account: its email address \\(or user name\\) and password\\. Windows Hello or a PIN works only between PCs on the same work or school account/.test(t))`, 3000, 'how to sign in');
    await host.evaluate(`__host.reply('remoteDesktop', () => ({ ok: false, error: 'mstsc failed', code: 'failed' }))`);
    await openThreadMenu(host);
    await clickMenu(host, 'Remote Desktop');
    await host.waitFor(`__toasts.some(t => /Remote Desktop couldn’t start/.test(t))`, 3000, 'failure explained');
    // An older Windows app (no remoteDesktop feature) doesn't offer it: its downloads can't open a .rdp file.
    const { page: old } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings'] });
    await old.waitFor(`paired && hostState.ready && deviceById('${pc.id}')?.can?.remoteDesktop === true`, 10000);
    eq(await old.evaluate(`deviceActions(deviceById('${pc.id}')).map(a => a.label)`), ['Ring'], 'no Remote Desktop in an older app');
    // The page never rings for itself: the Windows app does that.
    await host.evaluate(`onRingEvent({ device: me.id, by: 'Pixel', stop: false, at: Date.now() })`);
    eq(await host.evaluate(`isRinging(me.id)`), false, 'ring for this PC ignored by the page');
  }, { timeout: 60000 });

  test('alerts: a low battery elsewhere pops up (not for this device); Settings → Alerts lists and toggles them', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    const phone = app(ctx, 'Pixel');
    await phone.me();
    await phone.putStatus({ battery: { level: 9, charging: false } });
    await page.waitFor(`__toasts.some(t => /Pixel.s battery is at 9%/.test(t))`, 8000, 'alert toast');
    eq(await page.evaluate(`$('#toast').classList.contains('warn')`), true, 'shown as a warning');
    // This device's own alerts are for this device's own app (here: none).
    const before = await page.evaluate(`__toasts.length`);
    await page.evaluate(`onAlertEvent({ id: 'self1', kind: 'battery', device: me.id, level: 'warn', text: 'Mine is low', at: Date.now() })`);
    eq(await page.evaluate(`__toasts.length`), before, 'no alert about itself');
    await page.evaluate(`onAlertEvent({ id: 'disk1', kind: 'serverDisk', device: null, level: 'warn', text: 'The Beam server’s disk is almost full', at: Date.now() })`);
    await page.waitFor(`__toasts.some(t => /disk is almost full/.test(t))`, 2000, 'server disk alerts always show');
    await page.evaluate(`openSettings('alerts')`);
    await page.waitFor(`$('#set-alerts') !== null && /Pixel.s battery is at 9%/.test($('#set-alerts').textContent)`, 8000, 'listed under Recent alerts');
    await page.evaluate(`[...$('#set-alerts').querySelectorAll('label.check')].find(l => /battery is low/.test(l.textContent)).querySelector('input').click()`);
    await page.waitFor(`serverSettings.alerts.battery === false`, 5000, 'battery alerts off');
    const s = await settingsOf(ctx.srv);
    eq([s.alerts?.battery, s.alerts?.storage, s.alerts?.serverDisk], [false, true, true], 'only that one changed on the server');
    await page.evaluate(`[...$('#set-alerts').querySelectorAll('label.check')].find(l => /battery is low/.test(l.textContent)).querySelector('input').click()`);
    await page.waitFor(`serverSettings.alerts.battery === true`, 5000, 'battery alerts back on');
  });

  test('alerts: a device’s offline alert (Settings → Alerts, "A device goes offline"), then offline and back-online alerts', async ctx => {
    const fast = await ctx.startServer(8822, { BEAM_TEST_TIMEOUTS: '1' }); // a watched device alerts after 1.5 s offline
    ctx.defer(() => fast.stop());
    const phone = app(ctx, 'Pixel', 'android', fast);
    await phone.me();
    await phone.putStatus({ battery: { level: 55, charging: false }, os: 'Android 16' });
    let offline = phone.online();
    const page = await ctx.signedIn({ server: fast });
    await recordToasts(page);
    await page.evaluate(`openSettings('alerts')`);
    const row = `[...$$('#set-alerts label.check')].find(l => l.textContent.trim() === 'Pixel')`;
    await page.waitFor(`serverSettings?.alerts && Boolean(${row})`, 8000, 'its switch under “A device goes offline”');
    await page.evaluate(`${row}.querySelector('input').click()`);
    await page.waitFor(`serverSettings.alerts.offline.includes('${phone.id}')`, 5000, 'offline alert on');
    assert((await settingsOf(fast)).alerts.offline.includes(phone.id), 'saved on the server');
    offline();
    await page.waitFor(`__toasts.some(t => /Pixel has been offline/.test(t))`, 15000, 'offline alert');
    offline = phone.online();
    ctx.defer(() => offline());
    await page.waitFor(`__toasts.some(t => /Pixel is back online/.test(t))`, 10000, 'back-online alert');
    // Still on after a re-render, and turning it off saves the whole (now empty) list.
    await page.waitFor(`${row}.querySelector('input').checked`, 3000);
    await page.evaluate(`${row}.querySelector('input').click()`);
    await page.waitFor(`serverSettings.alerts.offline.length === 0`, 5000, 'offline alert off');
  }, { timeout: 60000 });

  test('connections (1.17): Settings → Connections shows each machine’s way and key, Test asks again; an offline app says why', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`serverHas('connections')`, 8000, 'the server offers it');
    await page.waitFor(`navigator.serviceWorker.controller !== null`, 8000, 'the service worker took over (before the interception)');
    const DAY = 86400e3;
    const now = Date.now();
    const list = { tailscale: true, server: { name: 'beam-host', keyExpiry: now + 10 * DAY - 60e3 }, at: now, machines: [
      { id: 'shopdesk017', name: 'Shop Desktop', platform: 'windows', online: true, machine: { name: 'shop-desktop', ip: '100.64.17.2', online: true, keyExpiry: now + 170 * DAY }, path: { via: 'direct', lan: true, at: now - 120e3 } },
      { id: 'pixelphone1', name: 'Robin Phone', platform: 'android', online: true, machine: { name: 'pixel', ip: '100.64.17.3', online: true, keyExpiry: now + 2 * DAY - 60e3 }, path: null },
      { id: 'cameradesk1', name: 'Office Desktop', platform: 'windows', online: false, machine: { name: 'camera-desktop', ip: '100.64.17.4', online: false, lastSeen: now - 3 * 3600e3, keyExpiry: null }, path: null },
      { id: 'serverpc001', name: 'Desktop', platform: 'windows', online: true, machine: { name: 'beam-host', ip: '100.64.17.1', self: true, keyExpiry: now + 10 * DAY }, path: null },
    ] };
    const seen = [];
    page.on(m => {
      if (m.method !== 'Fetch.requestPaused') return;
      const { url, method } = m.params.request;
      seen.push([method, new URL(url).pathname]);
      const body = method === 'GET' ? list : { path: { via: 'relay', relay: 'nyc', ms: 48.6, at: Date.now(), tested: true } };
      page.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*api/connections*', requestStage: 'Request' }] });
    ctx.defer(() => page.send('Fetch.disable').catch(() => {}));
    await page.evaluate(`openSettings('connections')`);
    const sec = `$('#set-connections')`;
    await page.waitFor(`${sec}?.querySelectorAll('.conn-list .device-row').length === 3`, 8000, 'three machines (not the server’s own)');
    const text = await page.evaluate(`${sec}.textContent`);
    assert(/This server’s Tailscale sign-in: Runs out .+ \(in 10 days\)/.test(text), `the server's key: ${text}`);
    assert(/Direct, on the same network · seen 2 min ago/.test(text), 'SHOP: the way it saw');
    assert(/Not talking to the server right now/.test(text), 'the phone: idle');
    assert(/Tailscale can’t reach it now \(last seen 3 h ago\)/.test(text), 'Camera: off');
    assert(/Doesn’t run out \(key expiry is off\)/.test(text), 'Camera: no expiry');
    eq(await page.evaluate(`[...${sec}.querySelectorAll('.conn-key.low, .conn-server.low')].length`), 2, 'the phone’s key (2 days) and the server’s (10 days) stand out');
    eq(await page.evaluate(`[...${sec}.querySelectorAll('.conn-list button')].map(b => b.textContent.trim())`), ['Test', 'Test'], 'no Test for a machine Tailscale can’t reach');
    await page.evaluate(`[...${sec}.querySelectorAll('.device-row')].find(r => /Robin Phone/.test(r.textContent)).querySelector('button').click()`);
    await page.waitFor(`/Through Tailscale’s relay in New York \\(slower\\) · 49 ms · tested just now/.test(${sec}.textContent)`, 5000, 'the test’s answer');
    assert(seen.some(([m, p]) => m === 'POST' && p === '/api/connections/pixelphone1/test'), JSON.stringify(seen));
    // Why an app is offline, from Tailscale's view of its machine (not in the first minutes: Tailscale is slow to notice)
    const why = d => page.evaluate(`offlineWhy(${JSON.stringify(d)})`);
    eq((await why({ online: false, platform: 'windows', lastSeen: now - 10 * 60e3, tailscale: { online: true } }))?.short, 'PC on, Beam not running');
    eq(await why({ online: false, platform: 'windows', lastSeen: Date.now() - 60e3, tailscale: { online: true } }), null, 'too soon to say');
    eq((await why({ online: false, platform: 'android', lastSeen: 0, tailscale: { online: false, lastSeen: now - 3600e3 } }))?.short, 'Off or asleep');
    eq((await why({ online: false, platform: 'android', lastSeen: 0, tailscale: { online: true, expired: true } }))?.low, true, 'a key that ran out stands out');
    eq(await why({ online: false, platform: 'web', lastSeen: 0, tailscale: { online: false } }), null, 'not for a browser');
    eq(await why({ online: true, platform: 'windows', tailscale: { online: true } }), null, 'online');
    // (1.42.1) on while its Beam app isn't: this server's own PC (at once when nobody signed in; after a minute when
    // someone did: an app restarting), or as Tailscale sees it
    eq((await why({ online: false, platform: 'windows', host: true, lastSeen: Date.now() - 5e3, pcOn: { since: Date.now() - 120e3, signedIn: false } }))?.short, 'On, nobody signed in');
    eq(await why({ online: false, platform: 'windows', host: true, lastSeen: Date.now() - 5e3, pcOn: { signedIn: true } }), null, 'signed in, just gone: its app restarting');
    eq((await why({ online: false, platform: 'windows', host: true, lastSeen: Date.now() - 90e3, pcOn: { signedIn: true } }))?.short, 'On, Beam not running');
    eq((await why({ online: false, platform: 'windows', lastSeen: now - 10 * 60e3, tailscale: { online: true } }))?.on, true, 'Tailscale sees it: on');
    const hostPc = { id: 'hostpc00142', name: 'Desktop', platform: 'windows', online: false, host: true, lastSeen: Date.now() - 5e3, pcOn: { signedIn: false },
      tailscale: { ip: '100.64.1.1', dns: 'desktop.example.ts.net', online: true }, can: { wake: true, remoteDesktop: true } };
    const hostFacts = await page.evaluate(`deviceFacts(${JSON.stringify(hostPc)}).map(f => f.text + '|' + (f.cls || ''))`);
    eq(hostFacts[0], 'On, nobody signed in|pc-on', JSON.stringify(hostFacts));
    assert(/^Beam last saw it /.test(hostFacts[1]), JSON.stringify(hostFacts));
    const hostActs = await page.evaluate(`deviceActions(${JSON.stringify(hostPc)}).map(a => a.label + ' | ' + (a.sub || ''))`);
    eq(hostActs[0], 'Remote Desktop | Windows’ own: signs in from its sign-in screen (then Beam starts there); the PC’s own screen stays locked', JSON.stringify(hostActs));
    assert(!hostActs.some(a => a.startsWith('Wake')), `no Wake: it’s on (${JSON.stringify(hostActs)})`);
    eq(await page.evaluate(`pcOnly(${JSON.stringify(hostPc)})`), true, 'its row: the amber dot');
    await page.evaluate(`$('#settingsDlg').close()`);
    await page.evaluate(`openDeviceInfo({ id: 'someid00001', name: 'Garage PC', platform: 'windows', online: false, lastSeen: Date.now() - 600e3, tailscale: { ip: '100.64.17.9', online: false, keyExpiry: Date.now() + 5 * ${DAY} } })`);
    const facts = await page.evaluate(`[...$('#genBody').querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent, dt.nextElementSibling.classList.contains('low')])`);
    eq(facts.find(f => f[0] === 'Why')?.[1], 'Tailscale can’t reach it either: it’s off, asleep or without internet', 'device info says why');
    assert(/^Runs out .+ \(in 5 days\)$/.test(facts.find(f => f[0] === 'Tailscale sign-in')?.[1] || ''), JSON.stringify(facts));
    eq(facts.find(f => f[0] === 'Tailscale sign-in')?.[2], true, 'soon: stands out');
    await page.evaluate(`$('#genDlg').close()`);
  });

  test('history (1.18): a PC’s Device info shows what happened (a power loss, a Windows Update restart, when someone signed in) and since when it’s up', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('history')`, 8000, 'the server offers it');
    const pc = app(ctx, 'Garage PC', 'windows');
    await pc.me();
    const H = 3600e3;
    const now = Date.now();
    const rec = (provider, id, at, data = []) => ({ log: 'System', id, provider, time: new Date(at).toISOString(), rec: Math.floor(at / 1000) % 1e7 + id, data });
    const start = at => rec('Microsoft-Windows-Kernel-General', 12, at, ['10', '0', '0', '0', '0', '0', new Date(at).toISOString()]);
    const lost = now - 2 * H;
    const upd = now - 26 * H;
    const r = await pc.post('/api/devices/me/history', { events: [
      rec('User32', 1074, upd, ['C:\\Windows\\uus\\AMD64\\MoNotificationUx.exe (GARAGE)', 'GARAGE', 'Operating System: Service pack (Planned)', '0x80020010', 'restart', '', 'GARAGE\\robin']),
      rec('Microsoft-Windows-Kernel-General', 13, upd + 60e3, [new Date(upd + 60e3).toISOString()]), start(upd + 90e3),
      rec('Microsoft-Windows-Winlogon', 7001, upd + 90e3 + 28 * 60e3, ['1', 'S-1-5-21-1-1-1-1001']),
      start(lost), rec('Microsoft-Windows-Kernel-Power', 41, lost + 3000, ['0', '0', '0', '0', '0', '0', '0']),
    ] });
    eq(r.added, 6, JSON.stringify(r));
    ctx.defer(pc.online()); // ("Up since" shows only while it's online)
    await page.waitFor(`deviceById('${pc.id}')?.online === true`, 8000, 'online');
    await page.evaluate(`openDeviceInfo(deviceById('${pc.id}'))`);
    await page.waitFor(`$('#genBody .history-list li') !== null`, 8000, 'the history');
    const rows = await page.evaluate(`[...$$('#genBody .history-list li')].map(li => [li.className, li.textContent])`);
    eq(rows.length, 2, JSON.stringify(rows));
    assert(/Lost power or froze \(no warning\)/.test(rows[0][1]) && /back up/.test(rows[0][1]) && /nobody has signed in since/.test(rows[0][1]), rows[0][1]);
    eq(rows[0][0], 'warn-row', 'a power loss stands out');
    assert(/Restarted for a Windows update/.test(rows[1][1]) && /signed in .+ \(28 min later\)/.test(rows[1][1]), rows[1][1]);
    const facts = await page.evaluate(`[...$('#genBody').querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling.textContent, dt.nextElementSibling.classList.contains('low')])`);
    const up = facts.find(f => f[0] === 'Up since');
    assert(up && /, after a power loss or freeze$/.test(up[1]) && up[2] === true, JSON.stringify(facts));
    await page.evaluate(`$('#genDlg').close()`);
    await page.evaluate(`openSettings('alerts')`);
    await page.waitFor(`/A PC lost power or crashed/.test($('#settingsDlg').textContent)`, 5000, 'the alert’s switch');
    await page.evaluate(`$('#settingsDlg').close()`);
  });

  test('speed test (1.18): Connections tests this device in the page (real test data to the server) and asks a PC’s app', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`serverHas('speed-test')`, 8000, 'the server offers it');
    await page.waitFor(`navigator.serviceWorker.controller !== null`, 8000, 'the service worker took over (before the interception)');
    const meId = await page.evaluate(`me.id`);
    const now = Date.now();
    const list = { tailscale: true, server: { name: 'beam-host', keyExpiry: null }, at: now, machines: [
      { id: meId, name: 'This laptop', platform: 'web', online: true, machine: { name: 'laptop', ip: '100.64.20.5', online: true, keyExpiry: null }, path: null, speed: null, here: true },
      { id: 'shoppc00120', name: 'Shop Desktop', platform: 'windows', online: true, machine: { name: 'shop', ip: '100.64.20.2', online: true, keyExpiry: null }, path: null, speed: { down: 812.4, up: 38, at: now - 3600e3 }, speedTest: true },
      { id: 'phone000120', name: 'Robin Phone', platform: 'android', online: true, machine: { name: 'phone', ip: '100.64.20.4', online: true, keyExpiry: null }, path: null, speed: null },
    ] };
    const seen = [];
    page.on(m => {
      if (m.method !== 'Fetch.requestPaused') return;
      const { url, method } = m.params.request;
      seen.push([method, new URL(url).pathname]);
      const body = method === 'GET' ? list : { speed: { down: 95.2, up: 21.3, at: Date.now() } };
      page.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 200, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(body)).toString('base64') }).catch(() => {});
    });
    await page.send('Fetch.enable', { patterns: [{ urlPattern: '*api/connections*', requestStage: 'Request' }] });
    ctx.defer(() => page.send('Fetch.disable').catch(() => {}));
    await page.evaluate(`openSettings('connections')`);
    const sec = `$('#set-connections')`;
    await page.waitFor(`${sec}?.querySelectorAll('.conn-list .device-row').length === 3`, 8000, 'three rows');
    const buttons = await page.evaluate(`[...${sec}.querySelectorAll('.device-row')].map(r => [r.querySelector('strong').textContent, [...r.querySelectorAll('button')].map(b => b.textContent.trim())])`);
    eq(buttons, [['This laptop · this device', ['Test', 'Test speed']], ['Shop Desktop', ['Test', 'Test speed']], ['Robin Phone', ['Test']]], 'Test speed for this device and a PC’s app (not the phone)');
    assert(/Speed: 812 Mbit\/s down · 38 Mbit\/s up · tested 1 h ago/.test(await page.evaluate(`${sec}.textContent`)), 'the PC’s last result');
    // this device: real test data to the scratch server, about 3 s each way
    const t0 = Date.now();
    await page.evaluate(`[...${sec}.querySelectorAll('.device-row')][0].querySelectorAll('button')[1].click()`);
    await page.waitFor(`/Testing download speed…/.test(${sec}.textContent)`, 3000, 'it says what it does');
    await page.waitFor(`/Speed: [\\d.]+ Mbit\\/s down · [\\d.]+ Mbit\\/s up · tested just now/.test([...${sec}.querySelectorAll('.device-row')][0].textContent)`, 20000, 'this device’s result');
    const took = Date.now() - t0;
    assert(took < 15000, `about 3 s each way at most, or 64 MB each way when quicker (${took} ms)`);
    console.log(`        (this PC through loopback: ${await page.evaluate(`[...${sec}.querySelectorAll('.device-row')][0].querySelector('.conn-speed').textContent`)})`);
    const kept = await fetch(`${ctx.srv.base}/api/devices`, { headers: { Authorization: `Bearer ${ctx.srv.key}` } }).then(r => r.json());
    assert(kept.devices.some(d => d.id === meId), 'the page’s device');
    // a PC's app: asked through the server (answered here by the interception)
    await page.evaluate(`[...${sec}.querySelectorAll('.device-row')][1].querySelectorAll('button')[1].click()`);
    await page.waitFor(`/Speed: 95 Mbit\\/s down · 21 Mbit\\/s up · tested just now/.test([...${sec}.querySelectorAll('.device-row')][1].textContent)`, 8000, 'the PC’s new result');
    assert(seen.some(([m, p]) => m === 'POST' && p === '/api/connections/shoppc00120/speed'), JSON.stringify(seen));
    eq(await page.evaluate(`__toasts.filter(t => /error|couldn/i.test(t))`), [], 'no errors');
    await page.evaluate(`$('#settingsDlg').close()`);
  }, { timeout: 60000 });

  test('updates one PC first (1.19): Settings → Server says where a new Windows build is, and can offer it to every PC', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`serverHas('staged-updates')`, 8000, 'the server offers it');
    await page.evaluate(`openSettings('server')`);
    await page.waitFor(`/A new version goes to one PC first/.test($('#set-server')?.textContent || '')`, 8000, 'the switch');
    const now = Date.now();
    const show = rollout => page.evaluate(`serverSettings = { ...serverSettings, rollout: ${JSON.stringify(rollout)} }; renderSettings(); $('#set-server').textContent`);
    let text = await show({ version: '1.14.0', pilot: 'hostpc00120', pilotName: 'Desktop', since: now - 120e3, installedAt: now - 60e3, releaseAt: now + 540e3, released: null, halted: null, running: 1, pcs: 7 });
    assert(/Desktop runs Beam for Windows 1\.14\.0 since .+\. The other PCs get it at .+ if it keeps running\./.test(text), text);
    assert(/Offer it to every PC now/.test(text), 'the button');
    text = await show({ version: '1.15.0', pilot: 'hostpc00120', pilotName: 'Desktop', since: now - 120e3, installedAt: null, releaseAt: null, released: null, halted: { at: now, problem: 'it didn’t start' }, running: 0, pcs: 7 });
    assert(/Beam for Windows 1\.15\.0 didn’t work on Desktop \(it didn’t start\), so the other PCs kept the version they have\./.test(text) && /Offer it to every PC anyway/.test(text), text);
    text = await show({ version: '1.14.0', pilot: 'hostpc00120', pilotName: 'Desktop', since: now - 3600e3, installedAt: now - 3000e3, releaseAt: null, released: now - 2400e3, halted: null, running: 6, pcs: 7 });
    assert(/went to every PC 40 min ago \(6 of 7 PCs run it\)/.test(text) && !/Offer it to every PC/.test(text), text);
    // the button asks the server (here a real one, with nothing waiting: it says so)
    await show({ version: '1.15.0', pilot: 'hostpc00120', pilotName: 'Desktop', since: now - 120e3, installedAt: null, releaseAt: null, released: null, halted: null, running: 0, pcs: 7 });
    await page.evaluate(`[...$('#set-server').querySelectorAll('button')].find(b => /Offer it to every PC now/.test(b.textContent)).click()`);
    await page.waitFor(`__toasts.some(t => /No Windows build is waiting to go to every PC/.test(t))`, 5000, 'the server’s answer');
    await page.evaluate(`$('#settingsDlg').close()`);
  });

  test('setup check and a PC’s log (1.20): Settings → Server → Setup lists the checks; Device info → Beam log shows the PC’s answer', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`serverHas('setup-check') && serverHas('device-logs')`, 8000, 'the server offers them');
    await page.evaluate(`openSettings('server')`);
    await page.waitFor(`$$('#set-server .setup-list li').length >= 2`, 10000, 'the checks');
    const rows = await page.evaluate(`[...$$('#set-server .setup-list li')].map(li => li.textContent)`);
    assert(rows.some(t => /^Room on the server’s disk/.test(t.replace(/'/g, '’'))) && rows.some(t => /^Devices reach Beam over https/.test(t)), JSON.stringify(rows));
    assert(/Checked [^.]+\. Beam looks again every 6 hours/.test(await page.evaluate(`$('#set-server').textContent`)), 'when (the first ask, or an earlier one in a long run)');
    await page.evaluate(`[...$('#set-server').querySelectorAll('button')].find(b => b.textContent === 'Check again').click()`);
    await page.waitFor(`[...$('#set-server').querySelectorAll('button')].some(b => b.textContent === 'Check again' && !b.disabled)`, 8000, 'checked again');
    await page.evaluate(`$('#settingsDlg').close()`);
    // a PC with Beam for Windows 1.14: its log, asked from here, answered by it (a stand-in) through the server
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Shop PC', 'windows', ctx.nextIp(), '1.14.0');
    await pc.me();
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true && deviceById('${pc.id}')?.can?.log === true`, 8000, 'online, and can send its log');
    // (1.30.1, the user's review M28) a PC whose Windows prompts (UAC) other devices can answer: a warning row
    await pc.putStatus({ uacOnScreen: true });
    await page.waitFor(`deviceById('${pc.id}')?.status?.uacOnScreen === true`, 8000, 'the status');
    await page.evaluate(`openDeviceInfo(deviceById('${pc.id}'))`);
    await page.waitFor(`(() => { const dt = [...$$('#genBody dl.facts dt')].find(x => x.textContent === 'Windows’ prompts (UAC)'); return dt && dt.nextElementSibling.classList.contains('low') && /any program on that PC/.test(dt.nextElementSibling.textContent); })()`, 5000, 'Device info: the UAC row, as a warning');
    await page.waitFor(`[...$('#genFoot').querySelectorAll('button')].some(b => b.textContent.trim() === 'Beam log')`, 5000, 'the button');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent.trim() === 'Beam log').click()`);
    const deadline = Date.now() + 8000;
    let req;
    while (!(req = stream.events.find(e => e.event === 'log-request')) && Date.now() < deadline) await ctx.sleep(100);
    assert(req, 'the PC was asked');
    const text = '2026-10-07 21:00:00.000  Events: connected\n2026-10-07 21:00:01.000  History: nothing new\n';
    await pc.post('/api/devices/me/log', { id: req.data.id, name: 'beam.log', text });
    await page.waitFor(`$('#genTitle')?.textContent === 'Shop PC: beam.log' && /History: nothing new/.test($('#genBody pre.logs')?.textContent || '')`, 8000, 'the log shown');
    const foot = await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].map(b => b.textContent.trim())`);
    assert(foot.includes('Copy') && foot.includes('Save'), JSON.stringify(foot));
    // (1.25.3) only the lines with what's typed
    await page.evaluate(`(() => { const i = $('#genBody .line-filter input[type=search]'); i.value = 'history'; i.dispatchEvent(new Event('input')); return true; })()`);
    await page.waitFor(`$('#genBody .line-count').textContent === '1 of 3 lines' && /^[^\\n]*History: nothing new$/.test($('#genBody pre.logs').textContent)`, 3000, 'the log filtered');
    await page.evaluate(`$('#genDlg').close()`);
  });

  test('Files (1.52): Device info → Files opens the full-window browser over the app: the PC’s places (a chosen folder, a drive), into a folder and back (Back, Forward, Backspace), a filter, picking (a click, Ctrl, Shift, Ctrl+A on 2,000 quickly), Copy here 100 at a time; the Windows app’s This PC card', async ctx => {
    const page = await ctx.signedIn({ width: 1280, height: 860 });
    await recordToasts(page);
    await page.evaluate(`store.remove('beam.sharedLook'); true`);
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Files PC', 'windows', ctx.nextIp(), '1.20.0');
    await pc.me();
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true && deviceById('${pc.id}')?.can?.files2 === true`, 8000, 'online, a 1.20 PC');
    const now = Date.now();
    const big = Array.from({ length: 2000 }, (_, i) => ({ n: `IMG_${String(i).padStart(4, '0')}.jpg`, s: 1000 + i, m: now - i * 1000 }));
    const top = [{ n: 'Photos', dir: true, m: now }, { n: 'report.pdf', s: 1048576, m: now - 86400e3 }, { n: 'setup.exe', s: 5242880, m: now }, { n: 'notes.txt', s: 12, m: now }];
    const copies = [];
    let seen = 0;
    const answer = async () => {
      for (const e of stream.events.slice(seen)) {
        seen++;
        if (!/^files-/.test(e.event)) continue;
        const d = e.data;
        const body = e.event === 'files-request'
          ? (!d.share ? { ok: true, shares: [{ id: 'a1b2c3d4', name: 'Downloads' }, { id: '00000043', name: 'Local Disk (C:)', drive: true }] }
            : d.share === '00000043' ? { ok: true, share: d.share, name: 'C:', path: d.path, entries: big }
              : d.path === 'Photos' ? { ok: true, share: d.share, name: 'Downloads', path: 'Photos', entries: [{ n: 'beach.jpg', s: 2048, m: now }] }
                : { ok: true, share: d.share, name: 'Downloads', path: '', entries: top })
          : e.event === 'files-copy' ? (copies.push(d.names.length), { ok: true, sending: d.names.length, skipped: d.names.slice(0, 1).map(n => ({ n, why: 'in use' })) })
            : e.event === 'files-icons' ? { ok: true, icons: {}, types: {} } : { ok: true, thumbs: {}, none: d.names || [] };
        await pc.post('/api/devices/me/files', { id: d.id, ...body });
      }
    };
    const pump = setInterval(() => answer().catch(() => {}), 100);
    ctx.defer(() => clearInterval(pump));
    await page.evaluate(`openDeviceInfo(deviceById('${pc.id}'))`);
    await page.waitFor(`[...$('#genFoot').querySelectorAll('button')].some(b => b.textContent.trim() === 'Files')`, 5000, 'Files in Device info');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent.trim() === 'Files').click()`);
    await page.waitFor(`$('#filesDlg')?.open && $$('#filesDlg .fb-place').length === 2 && $$('#filesDlg .fb-root').length === 2`, 10000, 'its places');
    eq(await page.evaluate(`(() => { const r = $('#filesDlg').getBoundingClientRect(); return [Math.round(r.width) === innerWidth, Math.round(r.height) === innerHeight, $('#filesDlg .fb-title').textContent]; })()`), [true, true, 'Files PC'], 'the whole window');
    await page.evaluate(`$$('#filesDlg .fb-root')[0].click(); true`);
    await page.waitFor(`$$('#filesDlg .fb-row').length === 4 && /Downloads/.test($('#filesDlg .fb-crumbs').textContent)`, 8000, 'Downloads');
    eq(await page.evaluate(`[...$$('#filesDlg .fb-row .fb-name')].map(n => n.firstChild.textContent)`), ['Photos', 'notes.txt', 'report.pdf', 'setup.exe'], 'folders first, then by name');
    const bar = label => `[...$$('#filesDlg .fb-bar button')].find(b => b.getAttribute('aria-label') === '${label}')`;
    const press = async (what, expr) => assert(await page.evaluate(`(() => { const b = ${expr}; if (!b || b.disabled) return false; b.click(); return true; })()`), `no ${what} to press`);
    await page.evaluate(`$$('#filesDlg .fb-row')[0].dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); true`);
    await page.waitFor(`/beach\\.jpg/.test($('#filesDlg .fb-list').textContent) && /Photos/.test($('#filesDlg .fb-crumbs').textContent)`, 8000, 'into Photos');
    await press('Back', bar('Back'));
    await page.waitFor(`$$('#filesDlg .fb-row').length === 4`, 8000, 'Back');
    await press('Forward', bar('Forward'));
    await page.waitFor(`/beach\\.jpg/.test($('#filesDlg .fb-list').textContent)`, 8000, 'Forward');
    await page.evaluate(`$('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true })); true`);
    await page.waitFor(`$$('#filesDlg .fb-row').length === 4`, 8000, 'Backspace: up');
    await page.evaluate(`(() => { const i = $('#filesDlg .fb-filter'); i.value = 'PDF'; i.dispatchEvent(new Event('input')); return true; })()`);
    await page.waitFor(`$$('#filesDlg .fb-row').length === 1`, 3000, 'filtered');
    await page.evaluate(`(() => { const i = $('#filesDlg .fb-filter'); i.value = ''; i.dispatchEvent(new Event('input')); return true; })()`);
    const click = (i, extra = '') => `$$('#filesDlg .fb-row')[${i}].dispatchEvent(new MouseEvent('click', { bubbles: true${extra} }))`;
    await page.evaluate(`${click(1)}; ${click(3, ', ctrlKey: true')}; true`);
    eq(await page.evaluate(`[...fb.picked.keys()]`), ['notes.txt', 'setup.exe'], 'a click, then Ctrl');
    await page.evaluate(`${click(1)}; ${click(3, ', shiftKey: true')}; true`);
    eq(await page.evaluate(`[...fb.picked.keys()]`), ['notes.txt', 'report.pdf', 'setup.exe'], 'Shift: a run');
    assert(/3 selected/.test(await page.evaluate(`$('#filesDlg .fb-status').textContent`)), 'the status line');
    await press('Copy here', bar('Copy here'));
    await page.waitFor(`__toasts.some(t => /Files PC is sending 3 files/.test(t))`, 8000, 'Copy here').catch(async e => { throw new Error(`${e.message}: ${JSON.stringify(await page.evaluate('__toasts'))}`); });
    await page.evaluate(`$$('#filesDlg .fb-place')[1].click(); true`);
    await page.waitFor(`$$('#filesDlg .fb-row').length === 2000`, 10000, 'the drive');
    const ms = await page.evaluate(`(() => { const t = performance.now(); $('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true })); return performance.now() - t; })()`);
    eq(await page.evaluate(`fb.picked.size`), 2000, 'Ctrl+A');
    assert(ms < 1500, `Ctrl+A took ${Math.round(ms)} ms`);
    copies.length = 0;
    await press('Copy here', bar('Copy here'));
    await page.waitFor(`__toasts.some(t => /Files PC is sending 2,000 files/.test(t))`, 20000, '2,000 copied');
    eq(copies, Array(20).fill(100), '20 copies of 100');
    await page.evaluate(`$('#filesDlg').close(); true`);
    eq(page.errors, [], 'no page errors');
    console.log(`    (Ctrl+A of 2,000: ${Math.round(ms)} ms)`);
    const { page: host } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings', 'openPanel', 'sharedFolders'],
      settings: { sharedFolders: [{ name: 'Downloads', path: 'D:/Shared/Downloads', devices: ['Robin Laptop', 'Pixel'] }] } });
    await host.waitFor(`paired && hostState.ready`);
    await host.evaluate(`openSettings('control')`);
    await host.waitFor(`/Shared folders/.test($('#set-control')?.textContent || '') && /DownloadsD:\\/Shared\\/DownloadsSeen from Robin Laptop, Pixel/.test($('#set-control').textContent)`, 5000, 'This PC’s folders');
    await host.evaluate(`[...$('#set-control').querySelectorAll('button')].find(b => /Shared folders…/.test(b.textContent)).click()`);
    await host.waitFor(`__host.log.some(m => m.type === 'sharedFolders')`, 3000, 'the app’s own window');
    eq(host.errors, [], 'no page errors (This PC)');
  });

  test('Files previews (1.52): the PC’s icons and type names, the grid’s thumbnails; beside the list: a text with Show more (a piece from the PC), a picture zoomed (its original, from the PC in pieces), a video on the PC’s stream; Enter over the list, → steps, Esc back; a search below', async ctx => {
    const page = await ctx.signedIn({ width: 1280, height: 860 });
    await page.evaluate(`store.remove('beam.sharedLook'); true`);
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Preview PC', 'windows', ctx.nextIp(), '1.40.0');
    await pc.me();
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true && deviceById('${pc.id}')?.can?.stream === true`, 8000, 'online, a 1.40 PC');
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const pngBytes = Buffer.from(png, 'base64');
    const text = Buffer.from('first line\n' + 'x'.repeat(300) + '\nthe end\n');
    const now = Date.now();
    const entries = [{ n: 'Photos', dir: true, m: now }, { n: 'clip.mp4', s: 5000, m: now }, { n: 'notes.txt', s: text.length, m: now }, { n: 'sunset.png', s: pngBytes.length, m: now }];
    const asked = [];
    let seen = 0;
    const answer = async () => {
      for (const e of stream.events.slice(seen)) {
        seen++;
        if (!/^files-/.test(e.event)) continue;
        const d = e.data;
        asked.push({ event: e.event, ...d });
        if (e.event === 'files-range') {
          const all = d.name === 'notes.txt' ? text : d.name === 'sunset.png' ? pngBytes : Buffer.alloc(5000);
          await fetch(`${ctx.srv.base}/api/devices/me/files/range?id=${d.id}`, { method: 'POST', headers: { ...pc.headers, 'X-Beam-Size': String(all.length), 'Content-Type': 'application/octet-stream' }, body: all.subarray(d.start, d.start + d.length) });
          continue;
        }
        const body = e.event === 'files-request' ? (!d.share ? { ok: true, shares: [{ id: 'a1b2c3d4', name: 'Downloads' }] } : { ok: true, share: 'a1b2c3d4', name: 'Downloads', path: '', entries })
          : e.event === 'files-icons' ? { ok: true, icons: Object.fromEntries(d.exts.map(x => [x, png])), types: { '.txt': 'Text Document', '/': 'File folder' } }
            : e.event === 'files-thumbs' ? { ok: true, thumbs: d.names.includes('sunset.png') ? { 'sunset.png': '/9j/4AAQSkZJRg==' } : {}, none: d.names.filter(n => n !== 'sunset.png') }
              : e.event === 'files-preview' ? { ok: true, kind: 'text', type: 'text/plain', size: text.length, data: text.subarray(0, 20).toString('base64'), truncated: true }
                : e.event === 'files-search' ? { ok: true, results: [{ p: 'Photos/2026', n: 'beach.jpg', s: 5000, m: now }] } : { ok: true, sending: 1, skipped: [] };
        await pc.post('/api/devices/me/files', { id: d.id, ...body });
      }
    };
    const pump = setInterval(() => answer().catch(() => {}), 50);
    ctx.defer(() => clearInterval(pump));
    await page.evaluate(`openSharedFolders(deviceById('${pc.id}')); true`);
    await page.waitFor(`$$('#filesDlg .fb-row').length === 4`, 10000, 'its one folder, at once');
    await page.waitFor(`$$('#filesDlg img.fb-ic-img').length === 4 && /Text Document/.test($('#filesDlg .fb-list').textContent)`, 5000, 'the PC’s icons and type names');
    eq(asked.filter(a => a.event === 'files-icons').length, 1, 'icons asked once');
    const row = n => `[...$$('#filesDlg .fb-row')].find(r => r.dataset.rel === '${n}')`;
    // A text beside the list: its start, then Show more (the rest, a piece from the PC)
    await page.evaluate(`${row('notes.txt')}.click(); true`);
    await page.waitFor(`$('#filesDlg').classList.contains('with-pane') && /first line/.test($('#filesDlg .fb-pane pre')?.textContent || '')`, 8000, 'the text’s start');
    await page.evaluate(`[...$$('#filesDlg .fb-pane button')].find(b => b.textContent === 'Show more').click(); true`);
    await page.waitFor(`/the end/.test($('#filesDlg .fb-pane pre').textContent)`, 8000, 'Show more');
    // A picture: its original from the PC (a piece), zoomable
    await page.evaluate(`${row('sunset.png')}.click(); true`);
    await page.waitFor(`$('#filesDlg .fb-zoom img')?.complete && $('#filesDlg .fb-zoom img').naturalWidth === 1`, 8000, 'the picture');
    const src = await page.evaluate(`$('#filesDlg .fb-zoom img').getAttribute('src')`);
    assert(/\/files\/stream\?share=a1b2c3d4&path=&name=sunset\.png$/.test(src), src);
    await page.evaluate(`[...$$('#filesDlg .fb-zoom-tools button')].find(b => b.getAttribute('aria-label') === 'Bigger').click(); true`);
    assert(/scale\(/.test(await page.evaluate(`$('#filesDlg .fb-zoom img').style.transform`)), 'zoomed');
    // A video: played from the PC's stream
    await page.evaluate(`${row('clip.mp4')}.click(); true`);
    await page.waitFor(`$('#filesDlg .fb-pane video')`, 5000, 'the video');
    assert(/\/files\/stream\?.*name=clip\.mp4$/.test(await page.evaluate(`$('#filesDlg .fb-pane video').getAttribute('src')`)), 'on the stream');
    for (let i = 0; i < 80 && !asked.some(a => a.event === 'files-range' && a.name === 'clip.mp4'); i++) await new Promise(r => setTimeout(r, 100));
    assert(asked.some(a => a.event === 'files-range' && a.name === 'clip.mp4'), 'the video asked the PC for a piece');
    // Enter: over the list; → steps to the next file; Esc back to the folder
    await page.evaluate(`fbPick('notes.txt', 'only'); $('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); true`);
    await page.waitFor(`$('#filesDlg').classList.contains('full') && fb.focus === 'notes.txt'`, 3000, 'over the list');
    await page.evaluate(`$('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); true`);
    await page.waitFor(`fb.focus === 'sunset.png'`, 3000, '→ the next file');
    await page.evaluate(`$('#filesDlg').dispatchEvent(new Event('cancel', { cancelable: true })); true`);
    await page.waitFor(`!$('#filesDlg').classList.contains('full') && $('#filesDlg').open`, 3000, 'Esc: back to the folder');
    // The grid: the PC's thumbnail
    await page.evaluate(`[...$$('#filesDlg .fb-bar button')].find(b => b.getAttribute('aria-label') === 'Show as pictures').click(); true`);
    await page.waitFor(`$$('#filesDlg .fb-tile').length === 4 && $('#filesDlg .fb-tile[data-rel="sunset.png"] img.thumb')`, 8000, 'a thumbnail');
    // A search below
    await page.evaluate(`(() => { const i = $('#filesDlg .fb-filter'); i.value = 'beach'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return true; })()`);
    await page.waitFor(`/beach\\.jpg/.test($('#filesDlg .fb-list').textContent) && /in Photos › 2026/.test($('#filesDlg .fb-list').textContent)`, 8000, 'the search');
    await page.evaluate(`$('#filesDlg').close(); true`);
    eq(page.errors, [], 'no page errors');
  });

  test('Files changes and PC to PC (1.52): a folder the PC lets this device change (write): New folder, Rename (F2), Delete (confirmed), Upload (sent with put=1, then put, then the items gone); Send to… a folder on another PC (its places, a folder, Send here); files-sent says how it went; a work PC’s drives get the same toolbar', async ctx => {
    const page = await ctx.signedIn({ width: 1280, height: 860 });
    await recordToasts(page);
    await page.waitFor(`serverHas('pc-files') && serverHas('files-send')`, 8000, 'the server offers it');
    await page.evaluate(`(() => {
      window.__calls = [];
      const real = window.fetch;
      const reply = o => Promise.resolve(new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      window.fetch = (u, o = {}) => {
        const s = String(u).replace(location.origin, '').replace(/^\\//, '');
        const files = /^api\\/devices\\/(winfake0000[12]|work-fake000001)\\/files(?:\\/(\\w+))?$/.exec(s);
        if (!files && !/^api\\/file\\?name=/.test(s) && !/^api\\/items\\/fakeitem/.test(s)) return real(u, o);
        const body = typeof o.body === 'string' ? JSON.parse(o.body) : null;
        window.__calls.push({ s, m: o.method || 'GET', body });
        if (/^api\\/file\\?name=/.test(s)) return reply({ id: 'fakeitem00000001', put: true });
        if (/^api\\/items\\//.test(s)) return reply({ ok: true });
        const [, dev, what = ''] = files;
        if (!what) return reply(!body.share ? { shares: [{ id: 'a1b2c3d4', name: 'Downloads' }, { id: '00000043', name: 'Local Disk (C:)', drive: true }] }
          : { share: body.share, name: body.share === '00000043' ? 'C:' : 'Downloads', path: body.path || '', entries: [{ n: 'Users', dir: true, m: Date.now() }, { n: 'report.txt', s: 12, m: Date.now() }], ...(dev !== 'work-fake000001' && { write: true }) });
        if (what === 'put') return reply({ saved: 1, skipped: [] });
        if (what === 'delete') return reply({ deleted: 1, skipped: [] });
        if (what === 'send') return reply({ sending: 1, skipped: [], ticket: 'tkt' });
        return reply({ name: body.to || body.name });
      };
      const can = { files: true, files2: true, write: true, stream: true };
      window.__fakes = [{ id: 'winfake00001', name: 'Desk PC', platform: 'windows', online: true, lastSeen: Date.now(), can, status: {} },
        { id: 'winfake00002', name: 'Laptop PC', platform: 'windows', online: true, lastSeen: Date.now(), can, status: {} }];
      setDevices([...devices, ...window.__fakes]);
      openSharedFolders(deviceById('winfake00001'));
    })()`);
    await page.waitFor(`$$('#filesDlg .fb-root').length === 2`, 8000, 'its places');
    await page.evaluate(`$$('#filesDlg .fb-root')[0].click(); true`);
    const labels = `[...$$('#filesDlg .fb-bar .small-btn')].map(b => b.getAttribute('aria-label')).join('|')`;
    const press = async (what, expr) => assert(await page.evaluate(`(() => { const b = ${expr}; if (!b || b.disabled) return false; b.click(); return true; })()`), `no ${what} to press (${await page.evaluate(labels)})`);
    await page.waitFor(`${labels} === 'Copy here|Send to…|Upload|New folder|New file|Rename|Delete'`, 8000, 'the toolbar of a folder it may change');
    const fill = (value, button) => `(() => { const i = $('#genDlg input'); i.value = '${value}'; const b = [...$$('#genDlg button')].find(x => x.textContent.includes('${button}')); if (!b) return 'no ${button}: ' + [...$$('#genDlg button')].map(x => x.textContent).join('|'); b.click(); return true; })()`;
    await press('New folder', `[...$$('#filesDlg .fb-bar button')].find(b => b.getAttribute('aria-label') === 'New folder')`);
    await page.waitFor(`$('#genDlg').open && $('#genDlg input')?.value === 'New folder'`, 3000, 'its name asked');
    eq(await page.evaluate(fill('Taxes', 'Make it')), true, 'Make it');
    await page.waitFor(`__calls.some(c => /files\\/mkdir$/.test(c.s) && c.body.name === 'Taxes' && c.body.share === 'a1b2c3d4')`, 5000, 'mkdir');
    await page.waitFor(`$$('#filesDlg .fb-row').length === 2`, 5000, 'the folder again');
    await page.evaluate(`fbPick('report.txt', 'only'); $('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true })); true`);
    await page.waitFor(`$('#genDlg').open && $('#genDlg input')?.value === 'report.txt'`, 3000, 'F2: rename');
    eq(await page.evaluate(fill('final.txt', 'Rename')), true, 'Rename');
    await page.waitFor(`__calls.some(c => /files\\/rename$/.test(c.s) && c.body.name === 'report.txt' && c.body.to === 'final.txt')`, 5000, 'rename');
    await page.waitFor(`$$('#filesDlg .fb-row').length === 2 && !$('#genDlg').open`, 5000, 'the folder again');
    await page.evaluate(`fbPick('report.txt', 'only'); $('#filesDlg').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true })); true`);
    await page.waitFor(`$('#confirmDlg')?.open || [...$$('dialog[open]')].some(d => /Recycle Bin/.test(d.textContent))`, 3000, 'the delete confirmation');
    await page.evaluate(`(() => { const dlg = [...$$('dialog[open]')].find(d => /Recycle Bin/.test(d.textContent)); [...dlg.querySelectorAll('button')].find(b => b.textContent === 'Delete').click(); return true; })()`);
    await page.waitFor(`__calls.some(c => /files\\/delete$/.test(c.s) && c.body.names[0] === 'report.txt')`, 5000, 'delete');
    await page.waitFor(`__toasts.some(t => /1 item in Desk PC’s Recycle Bin/.test(t))`, 5000, 'its toast');
    await page.evaluate(`fbUpload([new File(['hello'], 'hello.txt')]); true`);
    await page.waitFor(`__calls.some(c => /files\\/put$/.test(c.s) && c.body.items[0] === 'fakeitem00000001') && __calls.some(c => /^api\\/items\\/fakeitem/.test(c.s) && c.m === 'DELETE')`, 8000, 'upload: put, then the item gone');
    assert(await page.evaluate(`__calls.some(c => /^api\\/file\\?name=hello\\.txt&to=winfake00001&put=1$/.test(c.s))`), 'sent with put=1');
    // Send to… another PC's folder
    await page.waitFor(`$$('#filesDlg .fb-row').length === 2`, 5000, 'the folder again');
    // (the server's next device list takes the made-up PCs away again: back first)
    await page.evaluate(`(() => { setDevices([...devices.filter(d => !d.id.startsWith('winfake')), ...window.__fakes]); fbPick('report.txt', 'only'); return true; })()`);
    await press('Send to…', `[...$$('#filesDlg .fb-bar button')].find(b => b.getAttribute('aria-label') === 'Send to…')`);
    await page.waitFor(`$('#genDlg').open && /Laptop PC/.test($('#genDlg .fb-dest').textContent)`, 5000, 'the PCs to send to');
    await page.evaluate(`[...$$('#genDlg .fb-dest .fb-row')].find(b => /Laptop PC/.test(b.textContent)).click(); true`);
    await page.waitFor(`[...$$('#genDlg .fb-dest .fb-row')].some(b => /Local Disk/.test(b.textContent))`, 5000, 'its places');
    await page.evaluate(`[...$$('#genDlg .fb-dest .fb-row')].find(b => /Local Disk/.test(b.textContent)).click(); true`);
    await page.waitFor(`[...$$('#genDlg .fb-dest .fb-row')].some(b => /Users/.test(b.textContent))`, 5000, 'a folder there');
    await page.evaluate(`[...$$('#genDlg .fb-dest .fb-row')].find(b => /Users/.test(b.textContent)).click(); true`);
    await page.waitFor(`!$('#genDlg .btn.primary').disabled`, 5000, 'Send here on');
    await page.evaluate(`$('#genDlg .btn.primary').click(); true`);
    await page.waitFor(`__calls.some(c => /winfake00001\\/files\\/send$/.test(c.s) && c.body.to.device === 'winfake00002' && c.body.to.share === '00000043' && c.body.to.path === 'Users' && c.body.names[0] === 'report.txt')`, 5000, 'sent');
    await page.waitFor(`__toasts.some(t => /Desk PC is sending 1 item to Laptop PC/.test(t))`, 5000, 'its toast');
    await page.evaluate(`onFilesSent({ ok: true, name: 'report.txt', to: 'Laptop PC' }); true`);
    await page.waitFor(`__toasts.some(t => /report\\.txt is on Laptop PC now/.test(t))`, 3000, 'files-sent');
    await page.evaluate(`$('#filesDlg').close(); true`);
    // A work PC: no write in its answers, its toolbar all the same (its agent changes files as SYSTEM)
    await page.evaluate(`setDevices([...devices, { id: 'work-fake000001', name: 'Front Desk', platform: 'work', work: true, online: true, lastSeen: Date.now(), can: { files: true, write: true }, status: {} }]); openSharedFolders(deviceById('work-fake000001')); true`);
    await page.waitFor(`$$('#filesDlg .fb-root').length === 2`, 8000, 'the work PC');
    await page.evaluate(`$$('#filesDlg .fb-root')[1].click(); true`);
    await page.waitFor(`/Upload\\|New folder/.test(${labels})`, 8000, 'a work PC’s toolbar');
    await page.evaluate(`$('#filesDlg').close(); true`);
    eq(page.errors, [], 'no page errors');
  });

  test('Files alone (1.52, #files=, the Android app’s screen): the browser on its own page, full screen; Back steps back inside (a file over the list, a subfolder); closing leaves the page; an offline PC says so', async ctx => {
    const page = await ctx.signedIn({ width: 412, height: 860, mobile: true });
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Page PC', 'windows', ctx.nextIp(), '1.20.0');
    const away = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Away PC', 'windows', ctx.nextIp(), '1.20.0');
    await pc.me();
    await away.me();
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true`, 8000, 'the PC online');
    const now = Date.now();
    let seen = 0;
    const answer = async () => {
      for (const e of stream.events.slice(seen)) {
        seen++;
        if (!/^files-/.test(e.event)) continue;
        const d = e.data;
        const body = e.event === 'files-request'
          ? (!d.share ? { ok: true, shares: [{ id: 'a1b2c3d4', name: 'Downloads' }] }
            : { ok: true, share: 'a1b2c3d4', name: 'Downloads', path: d.path, entries: d.path ? [{ n: 'beach.jpg', s: 9, m: now }] : [{ n: 'Photos', dir: true, m: now }, { n: 'notes.txt', s: 12, m: now }] })
          : e.event === 'files-preview' ? { ok: true, kind: 'text', type: 'text/plain', size: 12, data: Buffer.from('hello there\n').toString('base64') }
            : e.event === 'files-icons' ? { ok: true, icons: {}, types: {} } : { ok: true, thumbs: {}, none: d.names || [] };
        await pc.post('/api/devices/me/files', { id: d.id, ...body });
      }
    };
    const pump = setInterval(() => answer().catch(() => {}), 100);
    ctx.defer(() => clearInterval(pump));
    await page.goto('about:blank');
    await page.goto(`${ctx.srv.base}/#files=${pc.id}`);
    await page.waitFor(`document.documentElement.classList.contains('files-mode') && $('#filesDlg')?.open && $$('#filesDlg .fb-row').length === 2`, 10000, 'its one folder');
    const look = await page.evaluate(`(() => { const r = $('#filesDlg').getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height), iw: innerWidth, ih: innerHeight, app: getComputedStyle($('#app')).display }; })()`);
    assert(look.w === look.iw && look.h === look.ih && look.app === 'none', JSON.stringify(look));
    await page.evaluate(`[...$$('#filesDlg .fb-row')].find(r => r.dataset.rel === 'Photos').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); true`);
    await page.waitFor(`/Photos/.test($('#filesDlg .fb-crumbs').textContent) && /beach/.test($('#filesDlg .fb-list').textContent)`, 8000, 'the subfolder');
    eq(await page.evaluate(`sharedBack()`), true, 'back from the subfolder');
    await page.waitFor(`$$('#filesDlg .fb-row').length === 2 && !/Photos ›/.test($('#filesDlg .fb-crumbs').textContent)`, 8000, 'its folder');
    await page.evaluate(`[...$$('#filesDlg .fb-row')].find(r => r.dataset.rel === 'notes.txt').dispatchEvent(new MouseEvent('dblclick', { bubbles: true })); true`);
    await page.waitFor(`$('#filesDlg').classList.contains('full') && /hello there/.test($('#filesDlg .fb-pane pre')?.textContent || '')`, 8000, 'the file over the list');
    eq(await page.evaluate(`sharedBack()`), true, 'back from the file');
    await page.waitFor(`!$('#filesDlg').classList.contains('full')`, 3000, 'the folder again');
    eq(await page.evaluate(`sharedBack()`), false, 'at the top: the app closes the screen');
    eq(page.errors, [], 'no page errors');
    await page.evaluate(`$('#filesDlg .fb-close').click(); true`);
    await page.waitFor(`location.hash === '' && !document.documentElement.classList.contains('files-mode')`, 8000, 'closing leaves the page');
    await page.goto('about:blank');
    await page.goto(`${ctx.srv.base}/#files=${away.id}`);
    await page.waitFor(`/Away PC is offline/.test($('#genBody')?.textContent || '') && $('#genDlg').open`, 10000, 'offline, said');
  });

  test('Windows’ own notifications (Beam for Windows 1.21): This PC’s switch in Settings → Notifications, from the app and back to it', async ctx => {
    const { page } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings', 'openPanel'], settings: { nativeToasts: true } });
    await page.waitFor(`paired && hostState.ready`);
    await page.evaluate(`openSettings('notifications'); true`);
    const box = `[...document.querySelectorAll('#set-notifications label.check')].find(l => /Notifications with Reply and Copy/.test(l.textContent))?.querySelector('input')`;
    await page.waitFor(`${box}?.checked === true`, 5000, 'on, as the app says');
    await page.evaluate(`${box}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'setSettings' && m.settings?.nativeToasts === false)`, 3000, 'off: asked the app');
    eq(page.errors, [], 'no page errors');
    // An app before 1.21 says nothing: no switch
    const { page: older } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings', 'openPanel'], settings: {} });
    await older.waitFor(`paired && hostState.ready`);
    await older.evaluate(`openSettings('notifications'); true`);
    await ctx.sleep(300);
    eq(await older.evaluate(`/Notifications with Reply and Copy/.test($('#set-notifications').textContent)`), false, 'no switch for an older app');
  });

  test('Settings → Security: “Administrator windows”: set up with the prompts option, the switch, Remove; not offered by an older app (Windows 1.22)', async ctx => {
    // (the user, 2026-11-02: "make the connect work even if something like an admin window appears")
    const features = ['transfers', 'localFiles', 'settings', 'openPanel', 'remoteControl', 'allowRemoteControl', 'adminHelper'];
    const none = { available: true, installed: false, current: false, trusted: false, prompts: false, ready: false };
    const { page } = await hostPage(ctx, { features, settings: { allowRemoteControl: true, adminHelper: none } });
    await page.waitFor(`paired && hostState.ready`);
    await page.evaluate(`openSettings('security'); true`);
    const row = `[...$('#set-security').querySelectorAll('.set-inline')].find(r => /Administrator windows/.test(r.textContent))`;
    await page.waitFor(`Boolean(${row}) && /Set up…/.test(${row}.textContent) && /keeps remote control out/.test(${row}.textContent)`, 5000, 'not set up: the row with Set up…');
    // Set up: a question with the prompts option (off unless ticked), then the app's own setup
    // (the fake keeps what it answers, as the real app does: the page reads the settings again now and then)
    await page.evaluate(`__host.reply('adminHelper', m => { __host.hello.settings.adminHelper = { available: true, installed: true, current: true, trusted: true, ready: true, prompts: m.prompts === true }; return { ok: true, result: { settings: { ...__host.hello.settings } } }; }); true`);
    await page.evaluate(`${row}.querySelector('button').click(); true`);
    await page.waitFor(`/reach administrator windows/.test(document.querySelector('#genDlg[open]')?.textContent || '')`, 3000, 'the question');
    await page.evaluate(`document.querySelector('#genDlg[open] input[type=checkbox]').click(); [...document.querySelectorAll('#genDlg[open] button')].find(b => b.textContent === 'Set up').click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'adminHelper' && m.action === 'setup' && m.prompts === true)`, 3000, 'asked the app: setup with prompts');
    const sw = `[...$('#set-security').querySelectorAll('label.switch')].find(l => /Answer Windows’ prompts/.test(l.textContent))?.querySelector('input')`;
    await page.waitFor(`/Set up: remote control reaches windows that run as administrator, and Windows’ prompts/.test(${row}.textContent) && ${sw}?.checked === true && /Remove/.test(${row}.textContent)`, 5000, 'set up: Remove, and the prompts switch on');
    // (1.23, the user's review M28) the switch says what it costs
    assert(/any program on this PC could answer them/.test(await page.evaluate(`${sw}.closest('label').textContent`)), 'the prompts hint: any program could answer them');
    // The switch: off goes through the app's setup again (prompts false)
    await page.evaluate(`${sw}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'adminHelper' && m.action === 'setup' && m.prompts === false)`, 3000, 'the switch: setup without prompts');
    await page.waitFor(`${sw}?.checked === false && /still need someone at this PC/.test(${row}.textContent)`, 5000, 'prompts off');
    // Remove, after its question
    await page.evaluate(`__host.reply('adminHelper', () => { __host.hello.settings.adminHelper = ${JSON.stringify(none)}; return { ok: true, result: { settings: { ...__host.hello.settings } } }; }); ${row}.querySelector('button').click(); true`);
    await page.waitFor(`/Remove the input helper/.test(document.querySelector('#genDlg[open]')?.textContent || '')`, 3000, 'Remove asks');
    await page.evaluate(`[...document.querySelectorAll('#genDlg[open] button')].find(b => b.textContent === 'Remove').click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'adminHelper' && m.action === 'remove')`, 3000, 'asked the app: remove');
    await page.waitFor(`/Set up…/.test(${row}.textContent) && !${sw}`, 5000, 'back to Set up…');
    // Cancelled at Windows' prompt: the error shows, nothing changes
    await page.evaluate(`__host.reply('adminHelper', () => ({ ok: false, code: 'failed', error: 'cancelled at Windows’ prompt' })); ${row}.querySelector('button').click(); true`);
    await page.evaluate(`[...document.querySelectorAll('#genDlg[open] button')].find(b => b.textContent === 'Set up').click(); true`);
    await page.waitFor(`/cancelled at Windows’ prompt/.test(document.body.textContent) && /Set up…/.test(${row}.textContent)`, 5000, 'cancelled: said, unchanged');
    // An older helper (installed, trusted, not current): Update, which keeps the prompts choice
    await page.evaluate(`__host.hello.settings.adminHelper = { available: true, installed: true, current: false, trusted: true, ready: true, prompts: true }; __host.emit({ type: 'settings', settings: { ...hostState.settings, adminHelper: __host.hello.settings.adminHelper } }); true`);
    await page.waitFor(`/older input helper/.test(${row}.textContent) && /Update/.test(${row}.querySelector('button').textContent)`, 5000, 'an older helper: Update');
    await page.evaluate(`__host.log.length = 0; ${row}.querySelector('button').click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'adminHelper' && m.action === 'setup' && m.prompts === true)`, 3000, 'Update keeps prompts');
    eq(page.errors, [], 'no page errors');
    // An older Windows app (no adminHelper feature): no row
    const older = (await hostPage(ctx, { features: features.filter(f => f !== 'adminHelper'), settings: { allowRemoteControl: true, adminHelper: none } })).page;
    await older.waitFor(`paired && hostState.ready`);
    await older.evaluate(`openSettings('security'); true`);
    await older.waitFor(`/Allow remote control/.test($('#set-security').textContent)`, 5000, 'its This PC card');
    eq(await older.evaluate(`/Administrator windows/.test($('#set-security').textContent)`), false, 'no row for an older app');
  });

  test('Settings → Security: this device’s own switches (the Windows app’s remote control and app installs, Beam for Linux’s remote control) (2026-10-21)', async ctx => {
    // (the user: "it can be a per device setting in the app gui settings on that device, it should just be easy")
    const features = ['transfers', 'localFiles', 'settings', 'openPanel', 'remoteControl', 'allowApps', 'allowRemoteControl', 'allowCollect', 'logFolders', 'beamCommand'];
    const tool = { node: '22.1.0', nodeOk: true, installed: false, claude: true, note: false, signedIn: false };
    const { page } = await hostPage(ctx, { features, settings: { allowRemoteControl: false, appsAllowed: false, collectAllowed: false, collectFolders: [], beamCommand: tool } });
    await page.waitFor(`paired && hostState.ready`);
    await page.evaluate(`openSettings('security'); true`);
    const sw = label => `[...$('#set-security').querySelectorAll('label.switch')].find(l => l.textContent.startsWith(${JSON.stringify(label)}))?.querySelector('input')`;
    await page.waitFor(`/This PC/.test($('#set-security').textContent) && Boolean(${sw('Allow remote control')}) && Boolean(${sw('Let Beam install apps')})`, 5000, 'This PC: two switches, first on Security');
    // On: through the app's own question (allowRemoteControl, allowApps), never setSettings true from the page.
    await page.evaluate(`${sw('Allow remote control')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'allowRemoteControl')`, 3000, 'asked the app');
    await page.evaluate(`${sw('Let Beam install apps')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'allowApps')`, 3000, 'asked the app (apps)');
    assert(!(await page.evaluate(`__host.log.some(m => m.type === 'setSettings' && (m.settings.allowRemoteControl === true || m.settings.appsAllowed === true))`)), 'never turned on by the page itself');
    // The app said yes in its own window: the switch shows it; off goes straight through.
    await page.evaluate(`__host.emit({ type: 'settings', settings: { ...hostState.settings, allowRemoteControl: true } }); true`);
    await page.waitFor(`${sw('Allow remote control')}?.checked === true`, 3000, 'on');
    await page.evaluate(`${sw('Allow remote control')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'setSettings' && m.settings.allowRemoteControl === false)`, 3000, 'off');
    // (1.41, Windows 1.32) "Let approved devices collect logs": on through the app's own question, its Log folders… row
    // only while it's on (the folders chosen in the app's own window), off straight through
    await page.waitFor(`Boolean(${sw('Let approved devices collect logs')}) && !/Log folders…/.test($('#set-security').textContent)`, 3000, 'the collect switch, no folders row while off');
    await page.evaluate(`${sw('Let approved devices collect logs')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'allowCollect')`, 3000, 'asked the app (collect)');
    assert(!(await page.evaluate(`__host.log.some(m => m.type === 'setSettings' && m.settings.collectAllowed === true)`)), 'never turned on by the page itself');
    await page.evaluate(`__host.emit({ type: 'settings', settings: { ...hostState.settings, collectAllowed: true, collectFolders: [{ name: 'App logs', path: 'C:\\Shop\\logs' }] } }); true`);
    await page.waitFor(`${sw('Let approved devices collect logs')}?.checked === true && /Log folders…/.test($('#set-security').textContent) && /Windows’ event logs, Windows’ and programs’ own log folders \\(found by themselves\\), and App logs can be read/.test($('#set-security').textContent)`, 3000, 'on, with its folders row');
    assert(!(await page.evaluate(`/Whole command lines/.test($('#set-security').textContent)`)), 'command lines: not said while off');
    await page.evaluate(`__host.emit({ type: 'settings', settings: { ...hostState.settings, collectCommandLines: true } }); true`);
    await page.waitFor(`/can be read\\. Whole command lines of running programs too\\./.test($('#set-security').textContent)`, 3000, '(1.42, Windows 1.35) the row says whole command lines are on');
    await page.evaluate(`[...$('#set-security').querySelectorAll('button')].find(b => /Log folders…/.test(b.textContent)).click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'logFolders')`, 3000, 'Log folders… opens the app’s window');
    await page.evaluate(`${sw('Let approved devices collect logs')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'setSettings' && m.settings.collectAllowed === false)`, 3000, 'collect off');
    // (1.41.1, Windows 1.33) the beam command for Claude Code: Set up… asks first (the note ticked), then the app does it
    const cardText = `[...$('#set-security').querySelectorAll('.set-card')].find(c => /Logs and Claude Code/.test(c.textContent))?.textContent || ''`;
    const btn = label => `[...$('#set-security').querySelectorAll('button')].find(b => b.textContent.includes(${JSON.stringify(label)}))`;
    await page.waitFor(`/The beam command/.test(${cardText}) && /Let approved devices collect logs/.test(${cardText}) && Boolean(${btn('Set up…')})`, 3000, 'its card: the collect switch and the beam command');
    await page.evaluate(`${btn('Set up…')}.click(); true`);
    await page.waitFor(`/Set up the beam command for Claude Code/.test(document.querySelector('#genDlg[open]')?.textContent || '') && document.querySelector('#genDlg[open] input[type=checkbox]')?.checked === true`, 3000, 'asks first, the note ticked');
    await page.evaluate(`__host.reply('beamCommand', () => ({ ok: true, result: { settings: { ...hostState.settings, beamCommand: { ...hostState.settings.beamCommand, installed: true, signedIn: true, version: '1.8.0', device: 'Shop PC (beam command)', note: true } } } })); [...document.querySelectorAll('#genDlg[open] button')].find(b => b.textContent === 'Set up').click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'beamCommand' && m.action === 'setup' && m.note === true)`, 3000, 'asked the app: setup with the note');
    await page.waitFor(`/beam 1\\.8\\.0, signed in as Shop PC \\(beam command\\)/.test(${cardText}) && ${sw('Tell Claude Code how to use it')}?.checked === true && Boolean(${btn('Remove')})`, 3000, 'set up: its state, the note switch, Remove');
    await page.evaluate(`${sw('Tell Claude Code how to use it')}.click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'beamCommand' && m.action === 'note' && m.on === false)`, 3000, 'the note switch asks the app');
    await page.evaluate(`${btn('Remove')}.click(); true`);
    await page.waitFor(`/Remove the beam command/.test(document.querySelector('#genDlg[open]')?.textContent || '')`, 3000, 'Remove asks');
    await page.evaluate(`[...document.querySelectorAll('#genDlg[open] button')].find(b => b.textContent === 'Remove').click(); true`);
    await page.waitFor(`__host.log.some(m => m.type === 'beamCommand' && m.action === 'remove')`, 3000, 'asked the app: remove');
    // No Node.js: Set up waits, and says what's needed
    await page.evaluate(`__host.emit({ type: 'settings', settings: { ...hostState.settings, beamCommand: { node: null, nodeOk: false, installed: false, claude: true } } }); true`);
    await page.waitFor(`/Needs Node\\.js \\(version 20 or later\\)/.test(${cardText}) && ${btn('Set up…')}?.disabled === true`, 3000, 'no Node.js: says so, Set up waits');
    eq(page.errors, [], 'no page errors');
    // Beam for Linux's window (a page that is that computer's sign-in), played by this page's own device: why it can't
    // be on shows under a switch that waits; with nothing in the way, the switch asks the server (which refuses here: the
    // page isn't really a Linux computer, and the switch goes back).
    const pi = await ctx.signedIn();
    const piCard = problem => `(() => { const d = deviceById(me.id); d.platform = 'linux'; d.appVersion = '1.4.0'; d.status = { remoteControl: false, controlProblem: ${problem} }; renderSettings(); return true; })()`;
    await pi.evaluate(`openSettings('security'); true`);
    await pi.evaluate(piCard(JSON.stringify('x11vnc isn’t installed (this desktop runs on X11: sudo apt install x11vnc)')));
    await pi.waitFor(`/This computer/.test($('#set-security').textContent) && /Can’t be on yet: x11vnc isn’t installed/.test($('#set-security').textContent) && ${sw('Allow remote control')}?.disabled === true`, 5000, 'This computer: what to install, the switch waits');
    await pi.evaluate(piCard('undefined'));
    await pi.waitFor(`${sw('Allow remote control')}?.disabled === false`, 5000, 'nothing in the way');
    await pi.evaluate(`${sw('Allow remote control')}.click(); true`);
    await pi.waitFor(`/Only a computer with Beam for Linux/.test($('#toastText')?.textContent || '')`, 5000, 'asked the server');
    eq(await pi.evaluate(`${sw('Allow remote control')}.checked`), false, 'back off');
    eq(pi.errors.filter(e => !/400/.test(e)), [], 'no page errors');
  }, { timeout: 60000 });

  test('apps (1.21): Settings → Apps adds an app (winget, a file), installs it on all PCs (a PC asks first, then says it’s installed) and uninstalls it; This PC’s switch', async ctx => {
    const page = await ctx.signedIn();
    await recordToasts(page);
    await page.waitFor(`serverHas('apps')`, 8000, 'the server offers it');
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Shop PC', 'windows', ctx.nextIp(), '1.16.0');
    await pc.me();
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true && deviceById('${pc.id}')?.can?.apps === true`, 8000, 'online, and can install apps');
    await page.evaluate(`openSettings('apps')`);
    await page.waitFor(`/No apps yet/.test($('#set-apps')?.textContent || '') || $$('#set-apps .app-row').length > 0`, 8000, 'the section');
    // winget: typed and added
    const name = `Pkg${ctx.uid()}`;
    await page.evaluate(`(() => { const i = $('#set-apps input[aria-label="winget id"]'); i.value = 'Test.${name}'; $('#set-apps [data-act="add-winget"]').click(); })()`);
    await page.waitFor(`[...$$('#set-apps .app-row')].some(r => r.textContent.includes('${name}') && r.textContent.includes('winget Test.${name}'))`, 8000, 'the winget app listed');
    // a file, sent from the page
    await page.evaluate(`sendAppFile(new File([new Uint8Array([77, 90, 0, 1])], 'tool${name}.exe'), null)`);
    await page.waitFor(`[...$$('#set-apps .app-row')].some(r => r.textContent.includes('tool${name}') && r.textContent.includes('a file you sent · tool${name}.exe, 4 B'))`, 8000, 'the file app listed');
    const appId = await page.evaluate(`appsState.apps.find(a => a.name === 'tool${name}').id`);
    const asks = () => stream.events.filter(e => e.event === 'app-install' && e.data.id === appId).length;
    // (1.16.1) Install on…: the list of PCs opens inside Settings, on top (it opened unseen behind it), and asks that PC
    await page.evaluate(`$('#set-apps .app-row[data-app="${appId}"] [data-act="install-on"]').click()`);
    await page.waitFor(`!$('#menu').hidden && $('#menu').parentElement === $('#settingsDlg')`, 5000, 'Install on…: the list, in Settings');
    eq(await page.evaluate(`(() => { const b = [...$$('#menu .menu-item')].find(x => x.textContent.includes('Shop PC')); if (!b) return 'no Shop PC';
      const r = b.getBoundingClientRect(); return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest('.menu-item') === b || 'covered'; })()`), true, 'Shop PC in the list, on top');
    await page.evaluate(`[...$$('#menu .menu-item')].find(x => x.textContent.includes('Shop PC')).click()`);
    for (const until = Date.now() + 8000; !asks() && Date.now() < until;) await ctx.sleep(100);
    assert(asks() === 1, 'Install on… → Shop PC: the PC was asked');
    await page.waitFor(`$('#menu').hidden && $('#settingsDlg').open`, 3000, 'the list closed, Settings still open');
    // Install on all PCs: the PC is asked; it asks whoever is there; then it's installed
    await page.evaluate(`$('#set-apps .app-row[data-app="${appId}"] [data-act="install-all"]').click()`);
    for (const until = Date.now() + 8000; asks() < 2 && Date.now() < until;) await ctx.sleep(100);
    assert(asks() === 2, 'Install on all PCs: the PC was asked');
    await page.waitFor(`__toasts.some(t => /tool${name}: asked .*Shop PC/.test(t))`, 5000, 'the toast');
    await pc.post('/api/devices/me/apps', { id: appId, state: 'asked' });
    await page.waitFor(`/Shop PC: waiting for an answer at the PC \\(Beam shows the question there\\)/.test($('#set-apps .app-row[data-app="${appId}"]')?.textContent || '')`, 8000, 'asked, shown');
    await pc.post('/api/devices/me/apps', { id: appId, state: 'installed', version: '1.0' });
    await page.waitFor(`/Shop PC: installed 1\\.0Uninstall/.test($('#set-apps .app-row[data-app="${appId}"]')?.textContent || '')`, 8000, 'installed, shown, with Uninstall');
    // Uninstall (confirmed): asked of the PC; gone from the list once it says so
    await page.evaluate(`[...$('#set-apps .app-row[data-app="${appId}"]').querySelectorAll('button')].find(b => b.textContent === 'Uninstall').click()`);
    await page.waitFor(`/Uninstall tool${name} from Shop PC\\?/.test($('#genTitle')?.textContent || '')`, 5000, 'confirm');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'Uninstall').click()`);
    let un;
    for (const until = Date.now() + 8000; !(un = stream.events.find(e => e.event === 'app-uninstall' && e.data.id === appId)) && Date.now() < until;) await ctx.sleep(100);
    assert(un, 'the PC was asked to uninstall');
    await pc.post('/api/devices/me/apps', { id: appId, state: 'removed' });
    await page.waitFor(`!/Shop PC:/.test($('#set-apps .app-row[data-app="${appId}"]')?.textContent || 'Shop PC:')`, 8000, 'gone from the PC');
    // Remove the winget app from Beam
    const wgId = await page.evaluate(`appsState.apps.find(a => a.source === 'Test.${name}').id`);
    await page.evaluate(`[...$('#set-apps .app-row[data-app="${wgId}"]').querySelectorAll('button')].find(b => b.textContent === 'Remove…').click()`);
    await page.waitFor(`/Remove ${name} from Beam\\?/.test($('#genTitle')?.textContent || '')`, 5000, 'confirm');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'Remove').click()`);
    await page.waitFor(`!$('#set-apps .app-row[data-app="${wgId}"]')`, 8000, 'removed');
    await page.evaluate(`$('#settingsDlg').close()`);
    eq(page.errors, [], 'no page errors');
    // The Windows app's This PC: on → "Ask first again" turns it off; off → the app's own confirmation.
    const { page: host } = await hostPage(ctx, { state: {} });
    await host.waitFor(`paired && hostState.ready`);
    await host.evaluate(`hostState.settings.appsAllowed = true; openSettings('control')`);
    await host.waitFor(`/go onto this PC without asking/.test($('#set-control')?.textContent || '')`, 5000, 'on');
    await host.evaluate(`[...$('#set-control').querySelectorAll('button')].find(b => /Ask first again/.test(b.textContent)).click()`);
    await host.waitFor(`__host.log.some(m => m.type === 'setSettings' && m.settings.appsAllowed === false)`, 3000, 'off: setSettings');
    await host.evaluate(`hostState.settings.appsAllowed = false; renderSettings()`);
    await host.waitFor(`/Beam asks here before installing an app/.test($('#set-control')?.textContent || '')`, 5000, 'off');
    // (1.16.1) An app waiting for an answer at this PC: a bar at the top of the window (not only a notification and the
    // tray menu). Install… brings up the app's own question; Not now answers; the bar goes when the app says so.
    await host.evaluate(`$('#settingsDlg').close(); hostState.settings.appAsks = [{ id: 'old1', name: 'Slate' }]; renderBanner()`);
    assert(!(await host.evaluate(`!!$('#banner [data-app-ask]')`)), 'an app without appAsk: no bar');
    const { page: asking } = await hostPage(ctx, { features: ['transfers', 'localFiles', 'settings', 'openPanel', 'allowApps', 'appAsk'],
      settings: { appsAllowed: false, appAsks: [{ id: 'app1', name: 'Slate', version: '0.3.0', by: 'Desktop', source: 'GitHub example/slate' }] } });
    await asking.waitFor(`paired && hostState.ready`);
    await asking.waitFor(`!$('#banner').hidden && /Install Slate 0\\.3\\.0 on this PC\\? Desktop asked for it\\./.test($('#banner').textContent)`, 5000, 'the bar');
    await asking.evaluate(`$('#banner [data-act="app-ask"]').click()`);
    await asking.waitFor(`__host.log.some(m => m.type === 'appAsk' && m.app === 'app1' && !m.choice)`, 3000, 'Install…: the app’s own question');
    await asking.evaluate(`$('#banner [data-act="app-notnow"]').click()`);
    await asking.waitFor(`__host.log.some(m => m.type === 'appAsk' && m.app === 'app1' && m.choice === 'notnow')`, 3000, 'Not now');
    await asking.evaluate(`__host.emit({ type: 'settings', settings: { ...hostState.settings, appAsks: [] } })`);
    await asking.waitFor(`$('#banner').hidden`, 3000, 'answered: the bar goes');
    eq(asking.errors, [], 'no page errors (the bar)');
  });

  test('Phone health (1.45, Android 1.24): a phone’s Device info shows its battery (power, the rate, time left, screen on / off), temperature in °C and °F, heat, network, memory, Android, data, a 24-hour chart (charging and the screen marked), what’s worth a look, and today’s apps; without Usage access it says how to turn it on; the health switch covers phones', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('phone-health')`, 8000, 'the server offers it');
    const phone = ctx.srv.device(`and${ctx.uid()}${ctx.uid()}`, 'Robin Phone', 'android', ctx.nextIp(), '1.24.0');
    await phone.me();
    const M = 60e3, start = Date.now() - 3 * 3600e3;
    const report = (i, level, charging, screen, extra = {}) => phone.putStatus({ phone: {
      at: start + i * 15 * M, battery: { level, charging, plug: charging ? 'wireless' : '', tempC: 33, voltageMv: 4000, currentMa: charging ? 1500 : -500, health: 'good', cycles: 210, fullMah: 4710 },
      thermal: 'none', saver: false, idle: false, screen, memory: { avail: 5 * 2 ** 30, total: 16 * 2 ** 30 },
      android: { release: '16', sdk: 36, patch: new Date(Date.now() - 20 * 86400e3).toISOString().slice(0, 10) },
      net: { type: 'wifi', metered: false, wifi: { rssi: -62, linkMbps: 720, freqMhz: 5745, std: 'ax' } },
      data: { rx: 3 * 2 ** 30, tx: 2 ** 29, mobileRx: 0, mobileTx: 0 }, usage: 'on',
      apps: [{ name: 'Video App', fgMin: 95, rx: 900 * 2 ** 20 }, { name: 'Notes', fgMin: 0 }], ...extra } });
    // charging 40 → 70 over 45 min, then on battery: screen on 70 → 61 over an hour, screen off 61 → 59 over an hour, now warm
    const plan = [[40, true, true], [50, true, false], [60, true, false], [70, true, false], [67, false, true], [64, false, true], [62, false, true], [61, false, false], [60, false, false], [60, false, false], [59, false, false], [59, false, false]];
    for (const [i, [l, c, s]] of plan.entries()) eq((await report(i, l, c, s)).status, 204, `report ${i}`);
    eq((await report(plan.length, 58, false, true, { battery: { level: 58, charging: false, plug: '', tempC: 41, voltageMv: 4000, currentMa: -500, health: 'good', cycles: 210, fullMah: 4710 } })).status, 204, 'warm now');
    await page.waitFor(`deviceById('${phone.id}')?.status?.phone?.battery?.tempC === 41`, 8000, 'the page has it');
    await page.evaluate(`openDeviceInfo(deviceById('${phone.id}'))`);
    await page.waitFor(`$('#genBody .phone-health .phone-chart-svg') !== null`, 8000, 'its section, with the chart');
    const sec = await page.evaluate(`(() => { const s = $('#genBody .phone-health'); const facts = {}; const dts = [...s.querySelectorAll('dl.facts dt')];
      for (const dt of dts) facts[dt.textContent] = [dt.nextElementSibling.textContent, dt.nextElementSibling.classList.contains('low')];
      return { head: s.querySelector('h4').textContent, facts, rows: [...s.querySelectorAll('li')].map(li => li.textContent), text: s.textContent,
        chart: { line: s.querySelector('path.level')?.getAttribute('d') || '', charging: s.querySelectorAll('rect.charging').length, screen: s.querySelectorAll('rect.screen').length } }; })()`);
    eq(sec.head, 'Phone health');
    eq(sec.facts.Battery, ['58%, on battery · 2.0 W out', false], 'the battery, its power');
    assert(/^\d+\.\d% an hour \(about \d+ h( \d+ min)? left at this rate\)$/.test(sec.facts['Going down']?.[0] || ''), `the rate and time left: ${JSON.stringify(sec.facts['Going down'])}`);
    assert(/^8\.0% an hour on · 2\.4% an hour off \(the last 2 h on battery\)$/.test(sec.facts['Screen on / off']?.[0] || ''), `screen on / off: ${JSON.stringify(sec.facts['Screen on / off'])}`);
    eq(sec.facts['Battery temperature'], ['41 °C (106 °F)', true], '°C and °F, marked');
    eq(sec.facts['Battery health'][0], 'Good · 210 charge cycles · about 4,710 mAh when full');
    eq(sec.facts.Heat, ['Normal', false]);
    eq(sec.facts.Network, ['Wi-Fi, -62 dBm (good), 5 GHz, Wi-Fi 6, 720 Mbps link', false]);
    eq(sec.facts.Memory, ['5.0 GB free of 16 GB', false]);
    assert(/^16 · security update \d{4}-\d{2}-\d{2}$/.test(sec.facts.Android[0]), sec.facts.Android[0]);
    eq(sec.facts['Data since it started'][0], '3.0 GB down, 512 MB up');
    assert(/L/.test(sec.chart.line) && sec.chart.charging >= 3 && sec.chart.screen >= 3, `the chart: ${JSON.stringify(sec.chart)}`);
    assert(sec.rows.some(r => /^The battery is warm: 41 °C \(106 °F\).*Warning$/.test(r)), `what’s worth a look: ${JSON.stringify(sec.rows)}`);
    assert(sec.rows.some(r => /^Video App900 MB of data1 h 35 min$/.test(r)) && sec.rows.some(r => /^Notesunder a minute$/.test(r)), `today’s apps: ${JSON.stringify(sec.rows)}`);
    assert(/Which app uses the battery only Android knows/.test(sec.text), 'says where per-app battery is');
    if (process.env.BEAM_PHONE_SHOTS) { // (a look, on request)
      await page.evaluate(`$('#genBody .phone-health').scrollIntoView({ block: 'start' })`);
      await page.screenshot(`${ctx.SHOTS}/phone-health.png`);
    }
    // Without Usage access: how to turn it on
    eq((await report(plan.length + 1, 58, false, true, { usage: 'off', apps: undefined })).status, 204);
    await page.waitFor(`/turn on Usage access for Beam/.test($('#genBody .phone-health')?.textContent || '')`, 8000, 'how to turn on Usage access');
    await page.evaluate(`$('#genDlg').close()`);
    // The switch for devices' health covers phones
    await page.evaluate(`openSettings('alerts')`);
    await page.waitFor(`/A device’s health: HW Blackbox finds a problem on a PC, or a phone’s battery is hot or won’t charge/.test(document.body.textContent)`, 8000, 'the switch’s words');
    eq(page.errors, [], 'no page errors');
  });

  test('Work PCs (1.46): making a PC a work PC (Device info), it leaves the conversations and Settings → Devices for Settings → Work PCs and the Work PCs row (how many online); Add work PCs makes an enrollment key and shows the agent’s install command once; a work agent’s Device info has Restart or shut down…', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('work-pcs') && me.trusted === true`, 8000, 'the server offers it');
    const desk = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Front Desk', 'windows', ctx.nextIp(), '1.37.0');
    await desk.me();
    await page.waitFor(`conversationOrder().includes('${desk.id}')`, 8000, 'a conversation first');
    // Device info: the switch, through its confirmation
    await page.evaluate(`openDeviceInfo(deviceById('${desk.id}'))`);
    await page.waitFor(`[...document.querySelectorAll('#genBody .switch-row, #genBody label')].some(x => /^Work PC/.test(x.textContent))`, 8000, 'the Work PC switch');
    await page.evaluate(`[...document.querySelectorAll('#genBody input[type=checkbox]')].find(b => /^Work PC/.test(b.closest('label, .switch-row')?.textContent || '')).click()`);
    await page.waitFor(`[...document.querySelectorAll('dialog[open] button')].some(b => b.textContent === 'Make it a work PC')`, 8000, 'its confirmation');
    await page.evaluate(`[...document.querySelectorAll('dialog[open] button')].find(b => b.textContent === 'Make it a work PC').click()`);
    await page.waitFor(`deviceById('${desk.id}')?.work === true`, 8000, 'a work PC now');
    await page.waitFor(`!conversationOrder().includes('${desk.id}')`, 8000, 'no conversation');
    await page.waitFor(`$('.work-row') !== null`, 8000, 'the Work PCs row');
    const row = await page.evaluate(`$('.work-row').textContent`);
    assert(/Work PCs/.test(row) && /\d\/1/.test(row), `the row: ${row}`);
    // (1.46.2) The row opens them where the chat goes: a card each, with its actions on it; a conversation closes it
    await page.evaluate(`$('.work-row').click()`);
    await page.waitFor(`$('#app').classList.contains('work-open') && $('#workPanel .work-card[data-device="${desk.id}"]') !== null`, 8000, 'the panel with its card');
    eq(await page.evaluate(`$('#threadName').textContent`), 'Work PCs');
    eq(await page.evaluate(`$('.work-row').getAttribute('aria-current')`), 'true', 'its row is the current one');
    assert(await page.evaluate(`[...$$('#workPanel .work-card button')].some(b => /Details/.test(b.textContent))`), 'Details on the card');
    // As the work agent's card looks (online, its facts, power, commands, control: set here, there's no agent in this test)
    await page.evaluate(`(() => { const d = deviceById('${desk.id}'); d.platform = 'work'; d.online = true;
      d.can = { ...(d.can || {}), power: true, commands: true, remoteControl: true, remoteDesktop: true, log: true };
      d.status = { ...(d.status || {}), os: 'Windows 10 IoT Enterprise LTSC 2021 21H2 (build 19044.7663)', model: 'H410E1T', storage: { free: 124e9, total: 222e9 }, bootedAt: Date.now() - 3 * 3600e3, remoteControl: true, commands: true, remoteDesktop: true };
      renderWork(); renderWorkHeader(); })()`);
    await page.waitFor(`[...$$('#workPanel .work-card button')].some(b => /Restart or shut down/.test(b.textContent)) && [...$$('#workPanel .work-card button')].some(b => /Run a command/.test(b.textContent))`, 8000, 'the agent’s actions on its card');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/work-panel.png`);
    await page.evaluate(`openConv('all')`);
    await page.waitFor(`!$('#app').classList.contains('work-open') && $('#threadName').textContent === 'All devices'`, 8000, 'a conversation closes it');
    await page.evaluate(`(() => { const d = deviceById('${desk.id}'); d.platform = 'windows'; d.online = false; })()`);
    // Settings → Devices points to it; Settings → Work PCs lists it
    await page.evaluate(`openSettings('devices')`);
    await page.waitFor(`/1 work PC/.test($('#settingsBody').textContent)`, 8000, 'Devices says where it went');
    eq(await page.evaluate(`[...document.querySelectorAll('#settingsBody .dev-item strong')].some(s => s.textContent === 'Front Desk')`), false, 'not in Devices');
    await page.evaluate(`openSettings('work')`);
    await page.waitFor(`[...document.querySelectorAll('#settingsBody .dev-item strong')].some(s => s.textContent === 'Front Desk') && /Enrollment keys/.test($('#settingsBody').textContent)`, 8000, 'Work PCs lists it');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/work-pcs.png`);
    // Add work PCs (1.46.1): a key, shown once, in one command that also installs Tailscale when its key is given (typed
    // here, never sent to Beam): an admin PowerShell's and one line for ESET (-EncodedCommand, the same script)
    await page.evaluate(`openAddWork()`);
    await page.waitFor(`[...document.querySelectorAll('dialog[open] button')].some(b => b.textContent === 'Make the command')`, 8000, 'the dialog');
    const sent = [];
    await page.evaluate(`(() => { const f = window.fetch; window.__sent = []; window.fetch = (u, o) => { window.__sent.push(String(o?.body || '')); return f(u, o); }; })()`);
    await page.evaluate(`(() => { const i = document.querySelector('dialog[open] .work-tskey'); i.value = 'tskey-notakey-FORTESTSONLY000'; [...document.querySelectorAll('dialog[open] button')].find(b => b.textContent === 'Make the command').click(); })()`);
    await page.waitFor(`document.querySelectorAll('dialog[open] textarea.work-cmd').length === 2`, 8000, 'the two forms');
    const cmds = await page.evaluate(`[...document.querySelectorAll('dialog[open] textarea.work-cmd')].map(t => t.value)`);
    assert(/^powershell\.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/.test(cmds[0]), `the one line: ${cmds[0].slice(0, 80)}`);
    eq(Buffer.from(cmds[0].split(' ').at(-1), 'base64').toString('utf16le'), cmds[1], 'the one line is the same script');
    assert(/& [$]ts up --unattended=true --auth-key=tskey-notakey-FORTESTSONLY000/.test(cmds[1]) && /TS_UNATTENDEDMODE=always/.test(cmds[1]), 'it installs Tailscale');
    assert(/\$k = 'be_[A-Za-z0-9_-]+'/.test(cmds[1]) && /\/install\/work\/BeamWork\.exe/.test(cmds[1]) && /& \$e install --server \$b --key \$k/.test(cmds[1]), 'then the agent');
    sent.push(...await page.evaluate('window.__sent'));
    assert(!sent.some(b => b.includes('tskey')), 'Tailscale’s key never goes to Beam');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/work-key.png`);
    await page.evaluate(`$('#genDlg').close()`);
    await page.evaluate(`openSettings('work')`);
    await page.waitFor(`/For 6 PCs, 0 used/.test($('#settingsBody').textContent)`, 8000, 'the key listed (never its secret)');
    // A work agent (platform work, can.power): Device info offers Restart or shut down…
    await page.evaluate(`(() => { const d = deviceById('${desk.id}'); d.platform = 'work'; d.online = true; d.can = { ...(d.can || {}), power: true }; openDeviceInfo(d); })()`);
    await page.waitFor(`[...document.querySelectorAll('#genFoot button')].some(b => /Restart or shut down/.test(b.textContent))`, 8000, 'the power button');
    await page.evaluate(`[...document.querySelectorAll('#genFoot button')].find(b => /Restart or shut down/.test(b.textContent)).click()`);
    await page.waitFor(`[...document.querySelectorAll('dialog[open] select option')].some(o => o.textContent === 'Lock the screen')`, 8000, 'its choices');
    eq(page.errors, [], 'no page errors');
  });

  test('Work PCs alone (1.47, #work): the Android app’s Work PCs screen: a card per work PC in the page, its dialogs on top, Back closes one (false when none is open)', async ctx => {
    const page = await ctx.signedIn();
    const desk = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Front Desk', 'windows', ctx.nextIp(), '1.37.0');
    await desk.me();
    await page.waitFor(`deviceById('${desk.id}') != null && serverHas('work-files')`, 8000, 'the device');
    await page.evaluate(`apiJson('api/devices/${desk.id}/work', jsonBody({ work: true }, 'PUT'))`);
    await page.waitFor(`deviceById('${desk.id}')?.work === true`, 8000, 'a work PC');
    await page.evaluate(`location.replace(BASE.pathname + '#work'); location.reload()`);
    await page.waitFor(`document.querySelector('#workPageBody .work-card[data-device="${desk.id}"]') !== null`, 10000, 'its card in the page');
    eq(await page.evaluate(`document.documentElement.classList.contains('work-mode') && getComputedStyle($('#app')).display`), 'none', 'nothing of the chat app');
    await page.evaluate(`[...document.querySelectorAll('#workPageBody .work-card button')].find(b => /Details/.test(b.textContent)).click()`);
    await page.waitFor(`$('#genDlg').open`, 4000, 'its details');
    eq(await page.evaluate('workBack()'), true, 'Back closes it');
    eq(await page.evaluate(`$('#genDlg').open`), false);
    eq(await page.evaluate('workBack()'), false, 'nothing open: the app closes the screen');
  });

  test('Quiet PCs and the hub (1.48): #device=<id> opens a device’s Device info; a Windows PC’s notifications chosen there (all, only alerts, none: the server keeps it); Settings → Work PCs makes a read-only feed key, shown once, that reads /api/monitor; an alert’s http button asks Beam’s server to send it; a cleared alert says Done', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('device-notifications') && serverHas('monitor-feed') && serverHas('inbox-sequence') && me.trusted === true`, 8000, 'the server offers them');
    const id = `win${ctx.uid()}${ctx.uid()}`;
    const desk = ctx.srv.device(id, 'Shop Desktop', 'windows', ctx.nextIp(), '1.38.0');
    await desk.me();
    await page.waitFor(`Boolean(deviceById('${id}'))`, 8000, 'the PC listed');
    // 1. #device=<id>: its Device info (the link dropped from the address).
    await page.evaluate(`location.hash = '#device=${id}'; true`);
    await page.waitFor(`$('#genDlg').open && $('#genTitle').textContent === 'Shop Desktop'`, 8000, 'its Device info');
    eq(await page.evaluate('location.hash'), '');
    // 2. Its notifications: None, kept by the server.
    eq(await page.evaluate(`[...document.querySelectorAll('#genBody .choice-row option')].map(o => o.textContent)`), ['All notifications', 'Only alerts', 'None']);
    eq(await page.evaluate(`$('#genBody .choice-row select').value`), 'all');
    await page.evaluate(`(() => { const s = $('#genBody .choice-row select'); s.value = 'none'; s.dispatchEvent(new Event('change')); return true; })()`);
    let kept = null;
    for (let i = 0; i < 40 && kept !== 'none'; i++) { kept = (await desk.get('/api/devices')).devices.find(d => d.id === id).settings.notifications; if (kept !== 'none') await new Promise(r => setTimeout(r, 150)); }
    eq(kept, 'none', 'the server keeps it');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/notify-level.png`);
    await page.evaluate(`$('#genDlg').close(); true`);
    // 3. A read-only feed key: Settings → Work PCs, shown once; it reads the feed.
    await page.evaluate(`openSettings('work')`);
    await page.waitFor(`[...document.querySelectorAll('#settingsDlg h4')].some(h => h.textContent === 'Read-only feeds')`, 8000, 'the card');
    await page.evaluate(`[...document.querySelectorAll('#settingsDlg button')].find(b => b.textContent === 'New feed key…').click(); true`);
    await page.waitFor(`$('#genDlg').open && $('#genTitle').textContent === 'New feed key'`, 4000, 'its name asked');
    await page.evaluate(`$('#genBody input').value = 'Site Hub'; [...document.querySelectorAll('#genDlg button')].find(b => b.textContent === 'Make the key').click(); true`);
    await page.waitFor(`[...document.querySelectorAll('#genBody textarea')].some(t => /^bm_[A-Za-z0-9_-]{32}$/.test(t.value))`, 6000, 'the key, once');
    const shown = await page.evaluate(`[...document.querySelectorAll('#genBody textarea')].map(t => t.value)`);
    assert(/\/api\/monitor$/.test(shown[0]), `the address (${shown[0]})`);
    const feed = await (await fetch(`${ctx.srv.base}/api/monitor`, { headers: { Authorization: `Bearer ${shown[1]}` } })).json();
    assert(feed.devices?.some(d => d.id === id && d.name === 'Shop Desktop'), 'the key reads the feed');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/feed-key.png`);
    await page.evaluate(`$('#genDlg').close(); true`);
    await page.waitFor(`[...document.querySelectorAll('#settingsDlg .set-row strong')].some(s => s.textContent === 'Site Hub')`, 6000, 'listed, without its key');
    assert(!(await page.evaluate(`$('#settingsDlg').textContent`)).includes(shown[1]), 'the key not shown again');
    await page.evaluate(`$('#settingsDlg').close(); true`);
    // (1.60) With a feed, a PC's Device info offers to send its audit entries there; without one it doesn't
    eq(await page.evaluate(`(() => { const was = workState; workState = { feeds: [] }; const none = auditFeedToggle(deviceById('${id}')); workState = was; return none; })()`), null, 'no feed, no switch');
    const auditBox = `[...document.querySelectorAll('#genBody input[type=checkbox]')].find(b => /^Send its audit entries to the hub/.test(b.closest('label, .switch-row')?.textContent || ''))`;
    const pcsInFeed = async () => (await (await fetch(`${ctx.srv.base}/api/monitor`, { headers: { Authorization: `Bearer ${shown[1]}` } })).json()).auditScope.pcs;
    await page.evaluate(`openDeviceInfo(deviceById('${id}')); true`);
    await page.waitFor(`${auditBox}?.checked === false`, 6000, 'the switch, off');
    await page.evaluate(`${auditBox}.click(); true`);
    await page.waitFor(`deviceById('${id}').auditFeed === true && ${auditBox}?.checked === true`, 6000, 'on');
    assert((await pcsInFeed()).includes(id), 'the feed covers it');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/audit-feed.png`);
    await page.evaluate(`${auditBox}.click(); true`);
    await page.waitFor(`!deviceById('${id}').auditFeed && ${auditBox}?.checked === false`, 6000, 'off again');
    assert(!(await pcsInFeed()).includes(id), 'no longer');
    await page.evaluate(`$('#genDlg').close(); true`);
    // 4. Alerts: an http button (Beam's server asked to send it), a cleared one says Done.
    const made = await desk.post('/api/inbox/senders', { name: 'Site Hub' });
    const notify = body => fetch(`${ctx.srv.base}/notify/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: made.key, ...body }) }).then(r => r.status);
    eq(await notify({ title: 'UPS on battery', message: 'since 10:02', sequence_id: 'occhub-1', actions: [{ action: 'http', label: 'Acknowledge', url: 'http://127.0.0.1:9/ack?sig=x', clear: true }] }), 200);
    eq(await notify({ title: 'Camera 4 offline', message: 'since 9:40', sequence_id: 'occhub-2' }), 200);
    eq((await fetch(`${ctx.srv.base}/notify/${made.key}/occhub-2/clear`, { method: 'PUT' })).status, 200);
    await page.waitFor(`Boolean($('.inbox-row'))`, 8000, 'the Alerts row');
    await page.evaluate(`$('.inbox-row').click(); true`);
    await page.waitFor(`inboxOpen() && [...document.querySelectorAll('#inboxPanel .inbox-alert.cleared')].some(a => /Camera 4 offline/.test(a.textContent) && /Done/.test(a.textContent))`, 8000, 'the cleared one: Done');
    await page.evaluate(`(() => {
      window.__press = [];
      const real = window.fetch;
      window.fetch = (u, o = {}) => {
        const s = String(u).replace(location.origin, '').replace(/^\\//, '');
        if (!/^api\\/inbox\\/alerts\\/[a-f0-9]{16}\\/actions\\/\\d$/.test(s)) return real(u, o);
        window.__press.push([o.method || 'GET', s]);
        return Promise.resolve(new Response(JSON.stringify({ ok: true, status: 200, cleared: true }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      };
      return true;
    })()`);
    const ups = `[...document.querySelectorAll('#inboxPanel .inbox-alert')].find(a => /UPS on battery/.test(a.textContent))`;
    eq(await page.evaluate(`[...${ups}.querySelectorAll('.inbox-actions .btn')].map(b => b.textContent.trim())`), ['Acknowledge']);
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/alert-buttons.png`);
    await page.evaluate(`[...${ups}.querySelectorAll('.inbox-actions .btn')].find(b => b.textContent.trim() === 'Acknowledge').click(); true`);
    await page.waitFor(`window.__press.length === 1`, 4000, 'Beam’s server asked');
    const pressed = await page.evaluate('window.__press[0]');
    eq(pressed[0], 'POST');
    assert(/\/actions\/0$/.test(pressed[1]), pressed[1]);
    eq(page.errors, [], 'no page errors');
  });

  test('Work PC health (1.49): a work PC’s Device info has a Health section (its findings first, then disks, drives, memory, the last 7 days) and its card says the worst finding', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('work-pcs')`, 8000, 'the server offers work PCs');
    const PC = 'work-fake000149';
    await page.evaluate(`(() => {
      window.__healthPc = { id: '${PC}', name: 'Front Desk', platform: 'work', online: true, lastSeen: Date.now(), work: true, can: {}, status: { os: 'Windows 11 Pro', health: {
        at: Date.now(), cpu: { load: 7 }, memory: { used: 6e9, total: 8e9 },
        drives: [{ name: 'C:', free: 120e9, total: 256e9 }, { name: 'D:', free: 9e9, total: 100e9 }],
        disks: [{ model: 'WDC WD10EZEX', media: 'HDD', size: 1e12, health: 'warning', failing: true, temp: 41, hours: 40000, number: 3, letters: ['G:'], resets: 700 }],
        events: { days: 7, hardware: 0, disk: 3, badBlocks: 1, diskResets: 2, corruption: 0, unexpected: 1, serviceCrashes: 0 },
        checks: [{ id: 'disk-failing', level: 'bad', title: 'A disk is about to fail', summary: 'WDC WD10EZEX: its SMART check predicts a failure.' }, { id: 'drive-low:D:', level: 'warn', title: 'A drive is getting full' }] } } };
      setDevices([...devices, window.__healthPc]);
      openDeviceInfo(deviceById('${PC}'));
      return true;
    })()`);
    await page.waitFor(`[...document.querySelectorAll('#genBody .health h4')].some(h => h.textContent === 'Health')`, 6000, 'the Health section');
    eq(await page.evaluate(`[...document.querySelectorAll('#genBody .health .alert-list li')].map(li => li.querySelector('.history-text span').textContent)`), ['A disk is about to fail', 'A drive is getting full']);
    const facts = await page.evaluate(`[...document.querySelectorAll('#genBody .health-facts dt')].map(d => d.textContent)`);
    eq(facts, ['Processor', 'Memory', 'Drive C:', 'Drive D:', 'WDC WD10EZEX (disk 3: G:)', 'Last 7 days']);
    assert(/700 retried reads \(7 days\)/.test(await page.evaluate(`$('#genBody .health-facts').textContent`)), '(1.49.2) its retries');
    assert(/SMART predicts a failure/.test(await page.evaluate(`$('#genBody .health-facts').textContent`)), 'the disk’s line');
    if (process.env.BEAM_WORK_SHOTS) await page.screenshot(`${ctx.SHOTS}/work-health.png`);
    // (one step: the server's next device list would take the made-up PC away again)
    const line = await page.evaluate(`(() => {
      $('#genDlg').close();
      if (!deviceById('${PC}')) setDevices([...devices, window.__healthPc]);
      openWorkPcs();
      const l = [...document.querySelectorAll('.work-card[data-device="${PC}"] .work-card-line')].find(x => x.classList.contains('bad-text'));
      return l ? l.textContent : null;
    })()`);
    eq(line, 'A disk is about to fail (+1 more)', 'the card’s line');
    eq(page.errors, [], 'no page errors');
  });

  test('Work PC sessions (1.50): a work PC’s Device info says who is signed in where and offers Control for each active Remote Desktop session; its health names the services that stopped; its card lists the Remote Desktop sessions; the Apps page has work PCs', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('work-screens') && serverHas('work-apps')`, 8000, 'the server offers them');
    const PC = 'work-fake000150';
    const acts = await page.evaluate(`(() => {
      window.__sessPc = { id: '${PC}', name: 'Main Server', platform: 'work', online: true, lastSeen: Date.now(), work: true, can: { remoteControl: true, apps: true }, status: { os: 'Windows Server 2019',
        screens: [{ id: 1, user: 'admin', state: 'active', console: true }, { id: 3, user: 'CORP\\\\alice', state: 'active', rdp: true }, { id: 4, user: 'bob', state: 'disconnected', rdp: true }],
        health: { at: Date.now(), events: { days: 7, serviceCrashes: 8, services: [{ name: 'exacqVision Server', count: 5 }, { name: 'Print Spooler', count: 3 }] },
          checks: [{ id: 'service-crashes', level: 'warn', title: 'Services crashing', summary: '8 unexpected service stops in 7 days: exacqVision Server (5), Print Spooler (3).' }] } } };
      setDevices([...devices, window.__sessPc]);
      return deviceActions(deviceById('${PC}')).map(a => a.label);
    })()`);
    assert(acts.includes('Control'), JSON.stringify(acts));
    assert(acts.includes('Control CORP\\alice’s Remote Desktop'), `an active session: ${JSON.stringify(acts)}`);
    assert(!acts.some(a => /bob/.test(a)), 'never a disconnected one');
    await page.evaluate(`(() => { if (!deviceById('${PC}')) setDevices([...devices, window.__sessPc]); openDeviceInfo(deviceById('${PC}')); return true; })()`);
    await page.waitFor(`[...document.querySelectorAll('#genBody dt')].some(d => d.textContent === 'Signed in')`, 6000, 'who is signed in');
    const signedIn = await page.evaluate(`(() => { const dt = [...document.querySelectorAll('#genBody dt')].find(d => d.textContent === 'Signed in'); return dt.nextElementSibling.textContent; })()`);
    eq(signedIn, 'admin at its screen · CORP\\alice by Remote Desktop · bob by Remote Desktop (disconnected)');
    const services = await page.evaluate(`(() => { const dt = [...document.querySelectorAll('#genBody .health-facts dt')].find(d => d.textContent === 'Services that stopped'); return dt && dt.nextElementSibling.textContent; })()`);
    eq(services, 'exacqVision Server (5), Print Spooler (3)');
    const card = await page.evaluate(`(() => {
      $('#genDlg').close();
      if (!deviceById('${PC}')) setDevices([...devices, window.__sessPc]);
      openWorkPcs();
      return [...document.querySelectorAll('.work-card[data-device="${PC}"] .work-card-line')].map(x => x.textContent);
    })()`);
    assert(card.includes('Remote Desktop: CORP\\alice, bob (disconnected)'), JSON.stringify(card));
    eq(await page.evaluate(`(() => { if (!deviceById('${PC}')) setDevices([...devices, window.__sessPc]); return appPcs().some(d => d.id === '${PC}'); })()`), true, 'a work PC on the Apps page');
    eq(page.errors, [], 'no page errors');
  });

  test('The Building row (1.51): Settings → Work PCs → Building connects a hub’s status feed; the row under All devices shows its state and opens its view (the overall state, what’s waiting, the tiles); the #work page’s summary opens when something needs a look; removed, the row goes', async ctx => {
    const KEY = `hubkey_${'b'.repeat(28)}`;
    const { createServer } = await import('node:http');
    const hub = createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end(); return; }
      const base = `http://127.0.0.1:${hub.address().port}`;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ hub: 'Main Hub', site_label: 'Work', generated_at: new Date().toISOString(), link: `${base}/`,
        overall: { state: 'amber', title: 'Needs a look', summary: '7 of 8 systems OK' }, counts: { attention: 1, acknowledged_or_snoozed: 2 },
        attention: [{ title: 'AHU-2 supply fan failed', detail: 'since 08:10', level: 'critical' }],
        tiles: [{ key: 'network', label: 'Network', state: 'green', word: 'OK', detail: '56 of 56 up', link: `${base}/network` }, { key: 'cameras', label: 'Cameras', state: 'amber', word: 'Check', detail: '53 of 54 up' }] }));
    });
    await new Promise(r => hub.listen(0, '127.0.0.1', r));
    const feed = `http://127.0.0.1:${hub.address().port}/api/status`;
    let page = null;
    try {
      page = await ctx.signedIn();
      await page.waitFor(`serverHas('building') && me.trusted === true`, 8000, 'the server offers it');
      await page.evaluate(`(openSettings('work'), true)`);
      await page.waitFor(`[...document.querySelectorAll('#settingsDlg h4')].some(h => h.textContent === 'Building')`, 8000, 'Settings → Work PCs → Building');
      await page.waitFor(`typeof openBuildingSetup === 'function' && [...document.querySelectorAll('#settingsDlg button')].some(b => b.textContent === 'Connect…')`, 8000, 'building.js loaded: its card');
      await page.evaluate(`(openBuildingSetup(null), true)`);
      await page.evaluate(`(() => { const [u, k] = document.querySelectorAll('#genDlg input'); u.value = ${JSON.stringify(feed)}; k.value = ${JSON.stringify(KEY)}; [...document.querySelectorAll('#genDlg button')].find(b => b.textContent === 'Connect').click(); return true; })()`);
      await page.waitFor(`buildingState?.set === true && !!document.querySelector('[data-conv="building"]')`, 8000, 'the row');
      const row = await page.evaluate(`(() => { const b = document.querySelector('[data-conv="building"]'); return [b.querySelector('.conv-name').textContent, b.querySelector('.conv-time').textContent, b.querySelector('.conv-preview').textContent]; })()`);
      eq(row, ['Main Hub', 'Check', '1 waiting on you · 7 of 8 systems OK']);
      eq(await page.evaluate(`[...document.querySelectorAll('#settingsDlg .set-card')].some(c => /Main Hub/.test(c.textContent) && !c.textContent.includes(${JSON.stringify(KEY)}))`), true, 'Settings shows it, never the key');
      await page.evaluate(`($('#settingsDlg').close(), document.querySelector('[data-conv="building"]').click(), true)`);
      await page.waitFor(`document.querySelectorAll('#workPanel .bld-tile').length === 2`, 6000, 'its view');
      const view = await page.evaluate(`(() => ({
        name: $('#threadName').textContent,
        overall: document.querySelector('#workPanel .bld-overall').className,
        waiting: [...document.querySelectorAll('#workPanel .bld-list li')].map(li => li.textContent),
        tiles: [...document.querySelectorAll('#workPanel .bld-tile')].map(t => [t.tagName, t.querySelector('strong').textContent, t.querySelector('.bld-word').textContent]),
        active: document.querySelector('[data-conv="building"]').classList.contains('active'),
      }))()`);
      eq(view.name, 'Main Hub');
      assert(/\bbs-warn\b/.test(view.overall), view.overall);
      assert(/^AlertAHU-2 supply fan failed since 08:10/.test(view.waiting[0] || ''), JSON.stringify(view.waiting));
      eq(view.tiles, [['BUTTON', 'Network', 'OK'], ['DIV', 'Cameras', 'Check']], 'a tile with a link opens it on the hub');
      eq(view.active, true);
      const onPage = await page.evaluate(`(() => { const d = buildingOnPage()[0]; return [d.tagName, d.open, d.querySelector('summary').textContent, d.querySelectorAll('button').length]; })()`);
      eq(onPage, ['DETAILS', true, 'CheckMain Hub1 waiting on you', 0], 'the #work page: open (something to look at), no links');
      await page.evaluate(`api('api/building', { method: 'DELETE' }).then(() => true)`);
      await page.waitFor(`buildingState?.set === false && !document.querySelector('[data-conv="building"]')`, 8000, 'the row goes (the building event)');
      eq(page.errors, [], 'no page errors');
    } finally {
      hub.close();
      if (page) await page.evaluate(`api('api/building', { method: 'DELETE' }).then(() => true, () => true)`).catch(() => {});
    }
  });

  test('HW Blackbox (1.35): a PC’s Device info shows what HW Blackbox found there (most serious first) and its last power-off; Apps says when a PC has an app already, or twice', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('hw-blackbox') && serverHas('apps-found')`, 8000, 'the server offers it');
    const pc = ctx.srv.device(`win${ctx.uid()}${ctx.uid()}`, 'Shop PC', 'windows', ctx.nextIp(), '1.27.0');
    await pc.me();
    const up = Date.now() - 2 * 3600e3;
    const r = await pc.putStatus({ hwBlackbox: {
      version: '1.1.3', counts: { bad: 1, warn: 1, info: 1, ok: 15 }, port: 9070, at: Date.now() - 5 * 60e3,
      checks: [{ id: 'problems', level: 'bad', title: 'Problems right now', summary: 'Port 25565 is held by 2 programs' }, { id: 'power', level: 'warn', title: 'Power-offs', summary: '1 in the last 30 days' }, { id: 'busy', level: 'info', title: 'node.exe kept the CPU busy', summary: 'A core flat out for 20 h' }],
      powerOff: { up, down: up - 9200, why: 'It lost power, or froze', rails: { v12: 12.168, v5: 5.07, v33: 3.346 } },
    } });
    eq(r.status, 204, 'the status');
    await page.waitFor(`deviceById('${pc.id}')?.status?.hwBlackbox?.version === '1.1.3'`, 8000, 'the page has it');
    await page.evaluate(`openDeviceInfo(deviceById('${pc.id}'))`);
    await page.waitFor(`$('#genBody .hwb') !== null`, 5000, 'its section');
    const hwb = await page.evaluate(`(() => { const s = $('#genBody .hwb'); return { head: s.querySelector('h4').textContent, text: s.textContent, rows: [...s.querySelectorAll('li')].map(li => [li.className, li.textContent]), open: !!s.querySelector('a') }; })()`);
    eq(hwb.head, 'HW Blackbox');
    assert(/Version 1\.1\.3 · checked 5 min ago/.test(hwb.text), hwb.text);
    eq(hwb.rows.length, 4, JSON.stringify(hwb.rows));
    // (1.35.2, the audit's finding 11) a Problem: red (bad-row); a Warning stays yellow (warn-row alone)
    assert(hwb.rows[0][0] === 'warn-row bad-row' && /^Problems right nowPort 25565 is held by 2 programsProblem$/.test(hwb.rows[0][1]), JSON.stringify(hwb.rows[0]));
    assert(hwb.rows[1][0] === 'warn-row' && /Power-offs1 in the last 30 daysWarning/.test(hwb.rows[1][1]), JSON.stringify(hwb.rows[1]));
    assert(hwb.rows[2][0] === '' && /node\.exe kept the CPU busy.*Worth a look/.test(hwb.rows[2][1]), JSON.stringify(hwb.rows[2]));
    assert(hwb.rows[3][0] === 'warn-row' && /Last went off without shutting down/.test(hwb.rows[3][1]) && /went down .* · back up /.test(hwb.rows[3][1])
      && /It lost power, or froze/.test(hwb.rows[3][1]) && /The power supply just before: 12\u00a0V\u00a0rail\u00a012\.17\u00a0V · 5\u00a0V\u00a0rail\u00a05\.07\u00a0V · 3\.3\u00a0V\u00a0rail\u00a03\.35\u00a0V/.test(hwb.rows[3][1]), JSON.stringify(hwb.rows[3]));
    eq(hwb.open, false, 'another PC’s: no link to its dashboard (127.0.0.1 there)');
    // nothing to look at: says so
    eq((await pc.putStatus({ hwBlackbox: { version: '1.1.3', counts: { ok: 18 } } })).status, 204);
    await page.waitFor(`/All 18 of its checks are fine\\./.test($('#genBody .hwb')?.textContent || '')`, 8000, 'all fine');
    // (1.58, Windows 1.46) the UPS it reads: a row of its own; on battery, a warning with since when
    const t = Date.now();
    const ups = {
      state: 'on wall power', model: 'CPS CP1500PFCLCDa', inputV: 121, outputV: 121, batteryV: 25.5, loadPct: 18, loadW: 182, chargePct: 100, runtimeMin: 48.3,
      ratedVA: 1500, ratedW: 1000, readAt: t - 60e3, test: 'none run', flags: ['fully charged'],
      runtime: { pct: 99, nowMin: 46.4, bestMin: 46.6, bestDay: '2026-12-01', days: 11 },
      wall: { medianV: 120, usualV: [118, 122], lowestV: 114, highestV: 123, dips: 3, rises: 0, outside: 0, rangeV: [110, 127] },
    };
    eq((await pc.putStatus({ hwBlackbox: { version: '1.6.0', counts: { ok: 18 }, ups } })).status, 204);
    await page.waitFor(`/UPS: on wall power/.test($('#genBody .hwb')?.textContent || '')`, 8000, 'the UPS row');
    const upsRow = async () => page.evaluate(`(() => { const li = [...$('#genBody .hwb').querySelectorAll('li')].find(x => /^UPS: /.test(x.textContent)); return li && [li.className, [...li.querySelectorAll('.history-text > span')].map(s => s.textContent)]; })()`);
    let row = await upsRow();
    eq(row[0], '', 'on wall power: no warning');
    eq(row[1], ['UPS: on wall power', 'CPS CP1500PFCLCDa · 1500 VA / 1000 W', 'wall 121 V · out 121 V · load 18 % (182 W)', 'battery 100 % · about 48 min at this load · 25.5 V',
      'Runtime at a full charge: 99 % of its best (46 min now, 47 min on 2026-12-01; 11 days measured)',
      'Wall voltage, the last 24 hours: usually 118 V–122 V, lowest 114 V, highest 123 V, 3 dips'], 'its lines (fully charged and "none run" left out)');
    eq((await pc.putStatus({ hwBlackbox: { version: '1.6.0', counts: { ok: 18 }, ups: { ...ups, state: 'on battery', since: t - 120e3, inputV: 0, chargePct: 91, flags: ['charging', 'overload'] } } })).status, 204);
    await page.waitFor(`/UPS: on battery since/.test($('#genBody .hwb')?.textContent || '')`, 8000, 'on battery');
    row = await upsRow();
    eq(row[0], 'warn-row', 'on battery: a warning');
    assert(row[1].includes('It says: charging, overload') && row[1].includes('no wall power · out 121 V · load 18 % (182 W)'), JSON.stringify(row[1]));
    eq(page.errors, [], 'no page errors');
    eq((await pc.putStatus({ hwBlackbox: null })).status, 204);
    await page.waitFor(`$('#genBody .hwb') === null`, 8000, 'gone (uninstalled)');
    await page.evaluate(`$('#genDlg').close()`);

    // Apps: on that PC already, not from Beam; and Beam's copy with another install beside it
    const stream = pc.stream();
    ctx.defer(() => stream.close());
    await page.waitFor(`deviceById('${pc.id}')?.online === true && deviceById('${pc.id}')?.can?.apps === true`, 8000, 'online, and can install apps');
    const name = `Found${ctx.uid()}`;
    await page.evaluate(`sendAppFile(new File([new Uint8Array([77, 90, 0, 2])], '${name}.exe'), null)`);
    await page.evaluate(`sendAppFile(new File([new Uint8Array([77, 90, 0, 3])], 'Twice${name}.exe'), null)`);
    await page.evaluate(`openSettings('apps')`);
    await page.waitFor(`appsState?.apps?.some(a => a.name === '${name}') && appsState.apps.some(a => a.name === 'Twice${name}')`, 8000, 'the two apps');
    const [foundId, twiceId] = await page.evaluate(`['${name}', 'Twice${name}'].map(n => appsState.apps.find(a => a.name === n).id)`);
    await pc.post(`/api/apps/${foundId}/install`, { devices: [pc.id] });
    await pc.post('/api/devices/me/apps', { id: foundId, state: 'found', version: '2.0.1', where: 'C:\\Program Files\\Tool' });
    await page.waitFor(`/Shop PC: already on it 2\\.0\\.1, not from Beam \\(C:\\\\Program Files\\\\Tool\\): not installed again/.test($('#set-apps .app-row[data-app="${foundId}"]')?.textContent || '')`, 8000, 'found, shown');
    assert(!(await page.evaluate(`[...$('#set-apps .app-row[data-app="${foundId}"]').querySelectorAll('button')].some(b => b.textContent === 'Uninstall')`)), 'no Uninstall: not Beam’s');
    await pc.post('/api/devices/me/apps', { id: twiceId, state: 'installed', version: '1.0' });
    await fetch(`${ctx.srv.base}/api/devices/me/apps`, { method: 'PUT', headers: { ...pc.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ apps: [{ id: foundId, version: '2.0.1', found: true, where: 'C:\\Program Files\\Tool' }, { id: twiceId, version: '1.0', also: 'C:\\Users\\robin\\AppData\\Local\\Programs\\Twice' }] }) });
    await page.waitFor(`/Also installed outside Beam, in C:\\\\Users\\\\robin\\\\AppData\\\\Local\\\\Programs\\\\Twice: Uninstall removes only Beam’s copy\\./.test($('#set-apps .app-row[data-app="${twiceId}"]')?.textContent || '')`, 8000, 'twice, said so');
    assert(await page.evaluate(`[...$('#set-apps .app-row[data-app="${twiceId}"]').querySelectorAll('button')].some(b => b.textContent === 'Uninstall')`), 'Beam’s copy: Uninstall');
    await page.evaluate(`$('#settingsDlg').close()`);
    eq(page.errors, [], 'no page errors');
  });

  test('Beam for Linux (1.22): a Raspberry Pi’s page (temperature, power, speed, hardware, up since, its log); Add a device gives the command that installs it, once it’s built', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('linux')`, 8000, 'the server offers it');
    const pi = ctx.srv.device(`lin${ctx.uid()}${ctx.uid()}`, 'Garage Pi', 'linux', ctx.nextIp(), '1.0.0');
    await pi.me();
    eq((await pi.putStatus({ os: 'Raspberry Pi OS 12 (bookworm)', model: 'Raspberry Pi 5 Model B Rev 1.0', bootedAt: Date.now() - 5 * 3600e3, temperature: 82.5,
      throttled: { now: ['softLimit'], sinceBoot: ['undervoltage', 'softLimit'] }, storage: { free: 20 * GB, total: 58 * GB } })).status, 204, 'status accepted');
    ctx.defer(pi.online());
    await page.waitFor(`deviceById('${pi.id}')?.online === true && deviceById('${pi.id}')?.status?.temperature === 82.5`, 8000, 'online, with its status');
    await page.evaluate(`openConv('${pi.id}')`);
    const head = await page.evaluate(`$('#threadSub').textContent`);
    assert(/83 °C/.test(head) && /Power too weak/.test(head) && /Raspberry Pi OS 12/.test(head), `info line: ${head}`);
    await page.evaluate(`openDeviceInfo(deviceById('${pi.id}'))`);
    await page.waitFor(`$('#genDlg').open`, 3000, 'device info');
    const facts = Object.fromEntries(await page.evaluate(`[...$('#genBody').querySelectorAll('dt')].map(dt => [dt.textContent, [dt.nextElementSibling.textContent, dt.nextElementSibling.classList.contains('low')]])`));
    eq(facts.Temperature, ['82.5 °C (its processor)', true], 'too hot stands out');
    assert(/^Too weak at times since it started \(under-voltage\)/.test(facts.Power?.[0]) && facts.Power[1], JSON.stringify(facts.Power));
    assert(/^Slowing itself down right now \(too hot\)/.test(facts.Speed?.[0]), JSON.stringify(facts.Speed));
    eq(facts.Hardware?.[0], 'Raspberry Pi 5 Model B Rev 1.0');
    assert(facts['Up since'], `up since: ${JSON.stringify(facts)}`);
    assert(await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].some(b => /Beam log/.test(b.textContent))`), 'its log, from anywhere');
    await page.evaluate(`$('#genDlg').close()`);
    // Add a device: the command, only once this Beam has Beam for Linux built
    await page.evaluate(`openPairDialog()`);
    await page.waitFor(`$('#pairDlg').open`, 3000, 'Add a device');
    eq(await page.evaluate(`$('#linuxBox').hidden`), true, 'not built here: not offered');
    await page.evaluate(`$('#pairDlg').close()`);
    const built = path.join(ctx.srv.dist, 'beam-linux.js');
    fs.writeFileSync(built, '// Beam for Linux\n');
    fs.writeFileSync(`${built}.json`, JSON.stringify({ version: '1.0.0' }));
    ctx.defer(() => { fs.rmSync(built, { force: true }); fs.rmSync(`${built}.json`, { force: true }); });
    await page.evaluate(`openPairDialog()`);
    await page.waitFor(`$('#pairDlg').open && !$('#linuxBox').hidden`, 5000, 'offered once built');
    eq(await page.evaluate(`$('#linuxCmd').value`), `curl -fsSL ${ctx.srv.base}/install/linux | bash`);
    eq(await page.evaluate(`[$('#linuxCmdRow').hidden, $('#linuxHttpsOnly').hidden]`), [false, true], 'this machine’s own address: the command (audit 2026-10-11 S-9)');
    await page.evaluate(`$('#pairDlg').close()`);
    await page.evaluate(`openSettings('alerts')`);
    await page.waitFor(`/A Raspberry Pi is too hot or short of power/.test($('#settingsDlg').textContent)`, 5000, 'the alert’s switch');
    eq(await page.evaluate(`/The Beam server was down/.test($('#settingsDlg').textContent)`), true, 'and the one for Beam itself (1.27.2)');
    eq(await page.evaluate(`/HW Blackbox finds a problem on a PC/.test($('#settingsDlg').textContent)`), true, 'and HW Blackbox’s (1.39)');
    await page.evaluate(`$('#settingsDlg').close()`);
    eq(page.errors, [], 'no page errors');
  });

  test('Beam for Linux 1.1: a page Beam took for a Linux computer’s app (Beam’s window from its menu) leaves notifications to that app', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`Boolean(deviceById(me.id))`, 8000, 'its own device listed');
    // (The page's own device stands in for one Beam took for a Linux computer's app. A device list from the server can
    // replace it at any time, so each check runs in the same step as the change. The harness marks every page as
    // offered already.)
    eq(await page.evaluate(`deviceById(me.id).platform = 'linux'; store.remove('beam.notifyOffered'); offerNotifications();
      [/notification/i.test($('#toast').textContent) && $('#toast').classList.contains('show'), store.get('beam.notifyOffered')]`), [false, null], 'not offered');
    // (openSettings draws the dialog at once, then again once it has heard from the server)
    eq(await page.evaluate(`deviceById(me.id).platform = 'linux'; openSettings('notifications');
      /Beam for Linux on this computer shows a notification/.test($('#settingsDlg').textContent)`), true, 'Settings says why');
    await page.evaluate(`$('#settingsDlg').close(); deviceById(me.id).platform = 'web'`);
    if (await page.evaluate(`Notification.permission === 'default' && window.isSecureContext`)) {
      await page.evaluate(`offerNotifications()`);
      eq(await page.evaluate(`store.get('beam.notifyOffered')`), '1', 'a plain browser page is still offered them');
    }
    eq(page.errors, [], 'no page errors');
  });

  test('1.23.2: a page that’s part of a Beam app shows the app’s name; Beam for Linux’s window renames the computer through Beam, a browser next to another app can’t', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`Boolean(deviceById(me.id))`, 8000, 'its own device listed');
    // (as in the test above: the page's own device stands in for the app's, each check in the step that changes it)
    await page.evaluate(`window.__realFetch = window.fetch; window.__renamed = null;
      window.fetch = (u, o) => String(u).includes('api/devices/me/name')
        ? (window.__renamed = { method: o.method, body: JSON.parse(o.body) }, Promise.resolve(new Response('{"name":"Shop Pi"}', { status: 200, headers: { 'Content-Type': 'application/json' } })))
        : window.__realFetch(u, o)`);
    const own = await page.evaluate(`me.name`);
    eq(await page.evaluate(`(() => { const d = deviceById(me.id); d.platform = 'linux'; d.name = 'Pi'; showDeviceLabel(); openSettings('general');
      const input = $('#set-general input[type=text]');
      const shown = [$('#deviceLabel').textContent, input.value, input.disabled, /How this computer appears on your other devices/.test($('#set-general').textContent)];
      input.value = '  Shop Pi '; input.dispatchEvent(new Event('change'));
      return shown; })()`), ['Pi', 'Pi', false, true], 'the computer’s name, in the footer and Settings');
    await page.waitFor(`window.__renamed !== null`, 5000, 'sent to Beam');
    eq(await page.evaluate(`window.__renamed`), { method: 'PUT', body: { name: 'Shop Pi' } });
    eq(await page.evaluate(`me.name`), own, 'the page’s own name is left alone');
    eq(await page.evaluate(`(() => { const d = deviceById(me.id); d.platform = 'windows'; d.name = 'Desktop'; openSettings('general');
      const input = $('#set-general input[type=text]');
      return [input.value, input.disabled, /This browser is part of Desktop: its Beam app sets the name/.test($('#set-general').textContent)]; })()`),
      ['Desktop', true, true], 'next to Beam for Windows: its name, not changed here');
    await page.evaluate(`$('#settingsDlg').close(); deviceById(me.id).platform = 'web'; deviceById(me.id).name = me.name; showDeviceLabel(); window.fetch = window.__realFetch`);
    eq(page.errors, [], 'no page errors');
  });

  test('host: Receiving offers "Open links sent to this PC automatically"', async ctx => {
    const { page } = await hostPage(ctx, { state: {} });
    await page.waitFor(`paired && hostState.ready`);
    await page.evaluate(`hostState.settings.autoOpenLinks = false; openSettings('receiving')`);
    await page.waitFor(`$('#set-receiving') !== null && /Open links sent to this PC automatically/.test($('#set-receiving').textContent)`, 5000, 'switch shown');
    const card = await page.evaluate(`[...$('#set-receiving').querySelectorAll('label.check')].find(l => /Open links sent/.test(l.textContent)).closest('.set-card').querySelector('h4').textContent`);
    eq(card, 'Links', 'in the Links card');
    await page.evaluate(`[...$('#set-receiving').querySelectorAll('label.check')].find(l => /Open links sent/.test(l.textContent)).querySelector('input').click()`);
    await page.waitFor(`__host.log.some(m => m.type === 'setSettings' && m.settings.autoOpenLinks === true)`, 3000, 'setSettings sent');
    // An older app without the setting: no toggle.
    const { page: old } = await hostPage(ctx);
    await old.waitFor(`paired && hostState.ready`);
    await old.evaluate(`delete hostState.settings.autoOpenLinks; openSettings('receiving')`);
    await old.waitFor(`$('#set-receiving') !== null && /Copy received text/.test($('#set-receiving').textContent)`, 5000);
    assert(!(await old.evaluate(`/Open links sent/.test($('#set-receiving').textContent)`)), 'hidden when the app has no such setting');
  });

  test('pickers: a cold start with nothing saved waits for the device list (no lone "All devices" to tap)', async ctx => {
    const page = await ctx.signedIn({ mobile: true, width: 390, height: 800 });
    const phone = app(ctx, 'Pixel');
    await phone.me();
    await page.waitFor(`deviceById('${phone.id}') !== undefined`, 8000, 'phone known');
    // Something shared through the installed app waits in the share cache (what sw.js does with a share).
    const share = text => page.evaluate(`caches.open('beam-share').then(c => c.put(new Request('share/${ctx.uid()}'), new Response(${JSON.stringify(text)}, { headers: { 'X-Kind': 'text' } }))).then(() => true)`);
    await share('shared on a cold start');
    // A first launch after the update: no offline cache yet, and a slow device list (and event stream).
    await page.goto('about:blank');
    await page.send('Storage.clearDataForOrigin', { origin: ctx.srv.base, storageTypes: 'indexeddb' });
    let release = await holdRequests(page, ['*/api/devices*', '*/api/events*']);
    await page.goto(`${ctx.srv.base}/`);
    // (2026-11-05, the review's M12) what was shared, first; then where it goes
    const preview = async text => {
      await page.waitFor(`$('#genDlg')?.open === true && $('#genDlg').textContent.includes(${JSON.stringify(text)}) && /Shared from another app/.test($('#genDlg').textContent)`, 10000, `the preview of "${text}"`);
      await page.evaluate(`[...$('#genDlg').querySelectorAll('button')].find(b => b.textContent === 'Choose where…').click()`);
    };
    await preview('shared on a cold start');
    await page.waitFor(`$('#chooseDlg')?.open === true`, 10000, 'the chooser opens for the share');
    await ctx.sleep(300);
    const waiting = await page.evaluate(`({ rows: $$('#chooseList .conv').length, text: $('#chooseList').textContent, sidebar: $('#convList .devices-loading') !== null })`);
    eq(waiting.rows, 0, 'nothing to tap while the devices load');
    assert(/Loading your devices/.test(waiting.text) && !/All devices/.test(waiting.text), `loading state: ${waiting.text}`);
    assert(waiting.sidebar, 'the conversation list says so too');
    // The rows arrive; a tap that lands just as they appear doesn't count.
    await page.evaluate(`window.__early = new Promise(done => { const mo = new MutationObserver(() => { const b = $('#chooseList .conv[data-conv="all"]'); if (b) { mo.disconnect(); b.click(); done($('#chooseDlg').open); } }); mo.observe($('#chooseList'), { childList: true }); }); true`);
    await release();
    eq(await page.evaluate(`__early`), true, 'an early tap is ignored');
    await page.waitFor(`$$('#chooseList .conv').length >= 2 && $('#convList .devices-loading') === null`, 8000, 'devices listed');
    await ctx.sleep(500);
    await page.evaluate(`$('#chooseList .conv[data-conv="${phone.id}"]').click()`);
    await page.waitFor(`!$('#chooseDlg').open`, 3000, 'picked');
    assert(await until(ctx, async () => (await phone.items()).some(i => i.text === 'shared on a cold start')), 'the share was sent');
    eq((await phone.items()).find(i => i.text === 'shared on a cold start').to, [phone.id], 'to the phone only, not every device');
    // Next time the saved devices show at once, even while the server is slow.
    await share('shared again');
    release = await holdRequests(page, ['*/api/devices*', '*/api/events*']);
    await page.goto(`${ctx.srv.base}/`);
    await preview('shared again');
    await page.waitFor(`($('#chooseDlg')?.open === true && $$('#chooseList .conv').length >= 2) || $('#chooseList')?.textContent`, 10000, 'saved devices at once');
    await release();
    await page.evaluate(`$('#chooseDlg').close()`);
  }, { timeout: 60000 });

  test('2026-11-05 review: a paste link previews and never sends by itself; a toast shows inside the open dialog; a dangerous confirm has Cancel focused', async ctx => {
    const page = await ctx.signedIn();
    const phone = app(ctx, 'Pixel');
    await phone.me();
    const b = await ctx.browser.browserConn();
    await b.send('Browser.grantPermissions', { origin: ctx.srv.base, browserContextId: page.contextId, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });
    await page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await page.evaluate(`navigator.clipboard.writeText('a secret on the clipboard').then(() => true)`);
    // M11: ?action=paste&conv=all opens the preview (Send, Put in message box, Cancel); ?conv= doesn't choose for it
    await page.goto(`${ctx.srv.base}/?action=paste&conv=all`);
    await page.waitFor(`$('#genDlg')?.open === true && $('#genDlg').textContent.includes('a secret on the clipboard')`, 10000, 'the paste preview');
    eq(await page.evaluate(`[...$('#genDlg').querySelectorAll('button')].map(b => b.textContent).includes('Cancel')`), true, 'the preview asks first (Send or Cancel)');
    await page.evaluate(`[...$('#genDlg').querySelectorAll('button')].find(b => b.textContent === 'Cancel').click()`);
    await ctx.sleep(800);
    eq((await phone.items()).some(i => i.text === 'a secret on the clipboard'), false, 'nothing was sent');
    // M14: a toast while a dialog is open shows inside it (not dimmed and inert under it)
    await page.evaluate(`openDialog({ title: 'A dialog', body: [el('p', {}, 'open')] }); toast('Hello from a toast'); true`);
    eq(await page.evaluate(`$('#toast').parentElement === $('#genDlg') && $('#toast').classList.contains('show')`), true, 'the toast is in the open dialog');
    await page.evaluate(`$('#genDlg').close(); toast('And now outside'); true`);
    eq(await page.evaluate(`$('#toast').parentElement === document.body`), true, 'back on the page');
    // a dangerous confirm: Cancel focused, so Enter doesn't confirm it
    await page.evaluate(`window.__c = confirmDialog({ title: 'Delete everything?', text: 'Gone for good.', confirm: 'Delete', danger: true }); true`);
    eq(await page.evaluate(`document.activeElement?.textContent`), 'Cancel', 'Cancel has the focus');
    await page.evaluate(`document.activeElement.click()`);
    eq(await page.evaluate(`__c`), false, 'cancelled');
    eq(page.errors, [], 'no page errors');
  });

  test('trusted sign-ins (1.25): a device not approved yet has "Can control PCs and install apps" off in Settings → Devices (with why) and in Device info; on approves it, off takes it back', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('trust') && me.trusted === true`, 8000, 'this sign-in (a pairing link) is trusted');
    const name = `Work Laptop ${ctx.uid()}`; // (the shared server knows other laptops from other tests)
    const laptop = app(ctx, name, 'windows');
    await laptop.me();
    const asKey = { Authorization: `Bearer ${ctx.srv.key}` };
    const trusted = () => fetch(`${ctx.srv.base}/api/devices`, { headers: asKey }).then(r => r.json()).then(r => r.devices.find(d => d.id === laptop.id)?.trusted);
    // As if it had signed in by itself (Tailscale): not approved.
    const r = await fetch(`${ctx.srv.base}/api/devices/${laptop.id}/trust`, { method: 'PUT', headers: { ...asKey, 'Content-Type': 'application/json' }, body: '{"trusted":false}' }).then(x => x.json());
    eq(r.trusted, false, JSON.stringify(r));
    await page.waitFor(`deviceById('${laptop.id}')?.trusted === false`, 8000, 'the page hears it');
    await page.evaluate(`openSettings('devices'); true`);
    const box = `[...[...document.querySelectorAll('#set-devices .dev-item')].find(r => r.textContent.includes(${JSON.stringify(name)}))?.querySelectorAll('label.check') || []].find(l => /Can control PCs and install apps/.test(l.textContent))`;
    await page.waitFor(`${box}?.querySelector('input').checked === false`, 8000, 'off in its row');
    assert(await page.evaluate(`/need this once/.test(${box}.textContent)`), 'and why, while it isn’t approved');
    await page.evaluate(`${box}.querySelector('input').click(); true`);
    assert(await until(ctx, async () => (await trusted()) === true), 'approved');
    await page.evaluate(`$('#settingsDlg').close(); openDeviceInfo(deviceById('${laptop.id}')); true`);
    const info = `[...document.querySelectorAll('#genBody label.check')].find(l => /Can control PCs and install apps/.test(l.textContent))`;
    await page.waitFor(`${info}?.querySelector('input').checked === true`, 8000, 'on in its Device info');
    await page.evaluate(`${info}.querySelector('input').click(); true`);
    assert(await until(ctx, async () => (await trusted()) === false), 'taken back');
    await page.evaluate(`$('#genDlg').close(); true`);
  });
}
