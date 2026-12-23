'use strict';
// Devices you can check on and act on: the info line (battery, free storage, Beam version, OS), Ring / Stop,
// Wake-on-LAN, Remote Desktop, and alerts (low battery or storage, a device going offline, the server's disk).
// Everything here only shows when the server and the device report it (docs/API.md → devices `status` / `can`).

const RING_MS = 60000;
const ringing = new Map(); // device id -> until (ms), from `ring` events and our own requests
let recentAlerts = null;   // GET /api/alerts, newest first (loaded when Settings → Alerts opens)

const lowBattery = b => b && Number.isFinite(b.level) && b.level <= 15 && !b.charging;
const lowStorage = s => s && Number.isFinite(s.free) && s.free < Math.max(2 * 1024 ** 3, (s.total || 0) * 0.05);
// (1.22) Beam for Linux: the CPU's temperature, and what a Raspberry Pi's firmware says (status.throttled { now, sinceBoot })
const tooHot = s => Number.isFinite(s.temperature) && s.temperature >= 80;
const underVoltage = t => (t?.now?.includes('undervoltage') ? 'now' : t?.sinceBoot?.includes('undervoltage') ? 'since' : '');
const SLOWING = ['throttled', 'softLimit', 'capped'];
function piPowerLine(t) {
  if (!t) return null;
  const under = underVoltage(t);
  return under ? { text: `Too weak ${under === 'now' ? 'right now' : 'at times since it started'} (under-voltage): it needs a stronger power supply`, low: true } : { text: 'Fine' };
}
function piSpeedLine(t) {
  if (t?.now?.some(f => SLOWING.includes(f))) return { text: `Slowing itself down right now${t.now.includes('softLimit') ? ' (too hot)' : ''}`, low: true };
  if (t?.sinceBoot?.some(f => SLOWING.includes(f))) return { text: 'Slowed itself down at times since it started' };
  return null;
}
const isRinging = id => (ringing.get(id) || 0) > Date.now();
const beamVersionOf = d => d.appVersion || ''; // the Beam apps report it; browsers don't
// Where Remote Desktop connects: the MagicDNS name, else the Tailscale address (the server only offers it with one).
const rdpHost = d => d.tailscale?.dns || d.tailscale?.ip || '';

// (1.17) Why an app is offline, as Tailscale sees its machine (the server's `tailscale.online`, `expired`): { short, long,
// low, on } or null. Not for browsers or the command line, which are often away. And "still on Tailscale" only once Beam
// has missed it for 4 minutes: Tailscale notices a machine that lost power or network only after a few.
// (1.42.1, the user: "tailscale showed it online, beam didn't though") `on`: the PC is on while its Beam app isn't (an
// amber dot, this in place of "Last seen", Remote Desktop first). This server's own PC (`host`) the server knows itself:
// at once when nobody has signed in since it started (`pcOn.signedIn` false), else after a minute (an app restarting).
const WHY_PLATFORMS = new Set(['windows', 'work', 'android', 'ios', 'mac', 'linux']); // (1.46.2: the work agent)
const SIGN_IN_HINT = 'Its Beam app starts when someone signs in there: Remote Desktop can sign in.';
function offlineWhy(d) {
  if (!d.online && d.host && d.pcOn && WHY_PLATFORMS.has(d.platform)) {
    const p = d.pcOn;
    const since = Number.isFinite(p.since) ? `, started ${historyWhen(p.since)}` : '';
    if (p.signedIn === false) return { short: 'On, nobody signed in', long: `It’s on (Beam’s server runs on it${since}), but nobody has signed in since. ${SIGN_IN_HINT}`, on: true };
    if (Date.now() - (d.lastSeen || 0) >= 60e3) {
      return { short: 'On, Beam not running', long: `It’s on (Beam’s server runs on it${since}), but its Beam app isn’t running${p.signedIn ? ' (someone has signed in)' : `. ${SIGN_IN_HINT}`}`, on: true };
    }
  }
  const t = d.tailscale;
  if (d.online || !t || typeof t.online !== 'boolean' || !WHY_PLATFORMS.has(d.platform)) return null;
  if (t.expired) return { short: 'Tailscale sign-in ran out', long: 'Its Tailscale sign-in ran out: sign in to Tailscale on it again', low: true };
  if (t.online) {
    if (Date.now() - (d.lastSeen || 0) < 4 * 60e3) return null;
    return d.platform === 'windows'
      ? { short: 'PC on, Beam not running', long: `The PC is on (Tailscale still sees it), but Beam isn’t running there: nobody may have signed in yet, or Beam was closed. ${SIGN_IN_HINT}`, on: true }
      : { short: 'On Tailscale, Beam not connected', long: 'It’s on Tailscale, but Beam isn’t connected (the app may be closed)' };
  }
  return { short: 'Off or asleep', long: `Tailscale can’t reach it either: it’s off, asleep or without internet${t.lastSeen ? ` (Tailscale last saw it ${timeAgo(t.lastSeen)})` : ''}` };
}

// (1.17) When a machine's Tailscale sign-in (its key) runs out: { text, low } or null when the server doesn't say.
const longDate = t => dateFormat({ year: 'numeric', month: 'long', day: 'numeric' }).format(t);
function keyExpiryLine(t) {
  if (!t || !('keyExpiry' in t)) return null;
  if (t.expired) return { text: 'Ran out: sign in to Tailscale on it again', low: true };
  if (!Number.isFinite(t.keyExpiry)) return { text: 'Doesn’t run out (key expiry is off)' };
  const days = Math.ceil((t.keyExpiry - Date.now()) / 86400e3);
  return { text: `Runs out ${longDate(t.keyExpiry)}${days <= 30 ? ` (in ${plural(Math.max(days, 1), 'day')})` : ''}`, low: days <= 14 };
}

// The facts about a device, most useful first: [{ text, cls, icon, title }].
function deviceFacts(d, { long = false } = {}) {
  const facts = [];
  const s = d.status || {};
  const reported = s.at ? `Reported ${timeAgo(s.at)}` : '';
  const why = offlineWhy(d);
  if (why?.on) { // (1.42.1) on, its Beam app not: that first, then when Beam last saw it
    facts.push({ text: why.short, cls: 'pc-on', title: why.long });
    facts.push({ text: `Beam last saw it ${timeAgo(d.lastSeen)}` });
  } else {
    facts.push({ text: d.online ? 'Online' : long ? `Offline, last seen ${timeAgo(d.lastSeen)}` : `Last seen ${timeAgo(d.lastSeen)}` });
    if (why) facts.push({ text: why.short, cls: why.low ? 'low' : '', title: why.long });
  }
  if (isRinging(d.id)) facts.push({ text: 'Ringing…', cls: 'ringing', icon: 'bell' });
  if (s.battery && Number.isFinite(s.battery.level)) {
    facts.push({ label: 'Battery', text: `${Math.round(s.battery.level)}%${s.battery.charging ? ' charging' : ''}`, icon: s.battery.charging ? 'bolt' : 'battery',
      cls: lowBattery(s.battery) ? 'low' : '', title: `Battery${reported ? ` · ${reported}` : ''}` });
  }
  if (s.storage && Number.isFinite(s.storage.free)) {
    facts.push({ label: 'Storage', text: long && s.storage.total ? `${formatSize(s.storage.free)} free of ${formatSize(s.storage.total)}` : `${formatSize(s.storage.free)} free`,
      icon: 'disk', cls: lowStorage(s.storage) ? 'low' : '', title: `Free storage${reported ? ` · ${reported}` : ''}` });
  }
  if (Number.isFinite(s.temperature)) facts.push({ label: 'Temperature', text: `${Math.round(s.temperature)} °C`, cls: tooHot(s) ? 'low' : '', title: `CPU temperature${reported ? ` · ${reported}` : ''}` }); // (1.22)
  if (underVoltage(s.throttled)) facts.push({ text: 'Power too weak', cls: 'low', title: piPowerLine(s.throttled).text });
  const v = beamVersionOf(d);
  if (v) facts.push({ text: `Beam ${v}` });
  facts.push({ text: s.os || PLATFORM_NAME[d.platform] || d.platform });
  if (d.temporary) facts.push({ text: 'this session only' });
  if (d.signedIn === false) facts.push({ text: 'signed out' });
  return facts;
}

// (1.50) A work PC's sessions.
function screensText(s) {
  const list = Array.isArray(s?.screens) ? s.screens : [];
  // (1.56) a Remote Desktop session's client computer
  const from = x => (x.clientName || x.clientAddress ? ` from ${[x.clientName, x.clientAddress].filter(Boolean).join(' ')}` : '');
  return list.map(x => x.console ? `${x.user || 'nobody'} at its screen` : `${x.user || 'someone'} by Remote Desktop${from(x)}${x.state === 'disconnected' ? ' (disconnected)' : ''}`).join(' · ');
}

function factNodes(facts) {
  return facts.map((f, i) => el('span', { class: `fact${f.cls ? ` ${f.cls}` : ''}`, title: f.title || null },
    i ? el('span', { class: 'sep', 'aria-hidden': 'true' }, ' · ') : '', f.icon && icon(f.icon, 'i tiny'), f.label && el('span', { class: 'visually-hidden' }, `${f.label} `), f.text));
}

// ---------------------------------------------------------------- actions

function deviceActions(d) {
  const can = d.can || {};
  const acts = [];
  if (can.ring) {
    acts.push(isRinging(d.id)
      ? { label: 'Stop ringing', icon: 'bell-off', action: () => ringDevice(d, true) }
      : { label: 'Ring', icon: 'bell', action: () => ringDevice(d) });
  }
  const on = !d.online && offlineWhy(d)?.on; // (1.42.1) on, its Beam app not: Remote Desktop (to sign in) first, no Wake
  const rdpOk = can.remoteDesktop && (!HOST || (hostHas('remoteDesktop') && rdpHost(d)));
  if (on && rdpOk) acts.push({ label: 'Remote Desktop', icon: 'screen', sub: RDP_SIGN_IN_SUB, action: () => remoteDesktop(d) });
  if (can.wake && !d.online && !on) acts.push({ label: 'Wake', icon: 'power', action: () => wakeDevice(d) });
  // Control (1.6, remote.js): a PC whose switch is on; a locked one says to use Remote Desktop instead.
  acts.push(...rcActions(d));
  // In the Windows app it opens directly (Beam for Windows 1.3+); in a browser it's a .rdp file.
  // (1.38, the 2026-11-21 audit's RD3) a line under each says how it differs from Control (a wrong pick locks the PC)
  if (rdpOk && !on) acts.push({ label: 'Remote Desktop', icon: 'screen', sub: RDP_SUB, action: () => remoteDesktop(d) });
  // (1.20) its Beam log, from anywhere (Beam for Windows 1.14+)
  if (can.log && d.online && d.id !== me.id && serverHas('device-logs')) acts.push({ label: 'Beam log', icon: 'file', action: () => showDeviceLog(d) });
  // (1.26) the folders it shares with this device (Beam for Windows 1.18+; chosen there): files.js
  if (canBrowseShared(d)) acts.push({ label: 'Files', icon: 'folder', action: () => openSharedFolders(d) }); // (1.52: every PC's) (1.47: a work PC's whole drives)
  // (1.32) a command on it (Beam for Windows 1.25+, "Allow commands too" on there): commands.js
  if (canRunCommandsOn(d)) acts.push({ label: 'Run a command', icon: 'terminal', action: () => openCommands(d) });
  // (1.46) a work PC's agent: restart, shut down, sign out, lock (work.js)
  if (can.power && d.online && typeof openPower === 'function') acts.push({ label: 'Restart or shut down…', icon: 'power', action: () => openPower(d) });
  return acts;
}

// (1.20) The end of a PC's beam.log, asked from its Beam app through the server (nothing kept there).
async function showDeviceLog(d) {
  toast(`Asking ${d.name} for its Beam log…`, { ms: 4000 });
  let r;
  try { r = await apiJson(`api/devices/${encodeURIComponent(d.id)}/log`, jsonBody({})); } catch (err) { toast(friendlyError(err), { error: true }); return; }
  const pre = el('pre', { class: 'logs' });
  const filter = lineFilter(pre, { important: true }); // (1.25.3; Copy and Save take the whole log)
  filter.set(r.text || '(empty)');
  const copy = el('button', { class: 'btn', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(r.text || ''); toast('Copied'); } catch { toast('Copying didn’t work here: use Save', { error: true }); }
  } }, icon('copy'), 'Copy');
  const save = el('button', { class: 'btn', type: 'button', onclick: async () => {
    const name = `${d.name} ${r.name || 'beam.log'}`;
    if (HOST && hostHas('saveText')) { // (Windows 1.23, the user's review: the app's window blocks blob: downloads)
      try { await hostCall('saveText', { name, text: r.text || '' }); toast('Saved'); }
      catch (err) { if (err.code !== 'cancelled') toast(err.message || 'Couldn’t save it', { error: true }); }
      return;
    }
    const a = el('a', { href: URL.createObjectURL(new Blob([r.text || ''], { type: 'text/plain' })), download: name });
    document.body.append(a);
    a.click();
    a.remove();
  } }, icon('download'), 'Save');
  openDialog({ title: `${d.name}: ${r.name || 'beam.log'}`, body: [note(`The last ${formatSize(r.size || 0)}, as of ${clock(r.at || Date.now())}.`), filter.bar, pre], wide: true, buttons: [copy, save] });
  pre.scrollTop = pre.scrollHeight;
}

async function ringDevice(d, stop = false) {
  try {
    const r = await apiJson(`api/devices/${encodeURIComponent(d.id)}/ring`, jsonBody(stop ? { stop: true } : {}));
    if (stop) {
      ringing.delete(d.id);
      toast(`Stopped ringing ${d.name}`);
    } else if (r && r.online === false) {
      toast(`${d.name} is offline, so it can’t ring right now.`, { error: true });
    } else {
      ringing.set(d.id, Date.now() + RING_MS);
      toast(`Ringing ${d.name}…`, { action: 'Stop', onAction: () => ringDevice(d, true), ms: 8000 });
      setTimeout(refreshDeviceViews, RING_MS + 500);
    }
  } catch (err) {
    toast(friendlyError(err), { error: true });
  }
  refreshDeviceViews();
}

async function wakeDevice(d) {
  try {
    const r = await apiJson(`api/devices/${encodeURIComponent(d.id)}/wake`, jsonBody({}));
    // (1.24) also through each Beam for Linux on another network (a Pi at the office)
    const through = r?.relays?.length ? ` from Beam’s server and through ${r.relays.join(', ')}` : '';
    toast(`Sent a wake-up signal to ${d.name}${through}${r?.macs > 1 ? ` (${r.macs} network cards)` : ''}. It may take a minute to come online.`, { ms: 6000 });
  } catch (err) {
    toast(err.status === 409 ? `Beam doesn’t know ${d.name}’s network card yet. Open the Beam app on it once while it’s on.` : friendlyError(err), { error: true, ms: 6000 });
  }
}

// (1.38, the 2026-11-21 audit's RD2) Device info's "Remote Desktop" row: the PC's settings that decide how fast and sharp
// Remote Desktop's picture is (Group Policy there, read by its Beam app; Beam never changes them), and where they are.
const RDP_WHERE = 'Group Policy at that PC: Computer Configuration → Administrative Templates → Windows Components → Remote Desktop Services → Remote Desktop Session Host → Remote Session Environment';
function rdpGraphicsNode(g) {
  const on = v => (v === true ? 'on' : v === false ? 'off' : 'not set');
  const lines = [`Graphics card: ${on(g.gpu)}`, `H.264/AVC 444: ${on(g.avc444)}`, `Hardware encoding: ${on(g.hwEncode)}`,
    `Frame rate: ${Number.isInteger(g.fps) ? `up to ${g.fps} fps` : 'up to 30 fps (Windows’ default)'}`];
  const open = Boolean($('#genDlg .rdp-how')?.open); // (a refresh keeps it open)
  return [el('span', { class: 'rdp-lines' }, ...lines.map(l => el('span', {}, l))), el('details', { class: 'rdp-how', open }, el('summary', {}, 'Where these are set'),
    el('p', {}, `${RDP_WHERE}: “Use hardware graphics adapters for all Remote Desktop Services sessions”, “Prioritize H.264/AVC 444 graphics mode for Remote Desktop Connections” and “Configure H.264/AVC hardware encoding for Remote Desktop Connections”. Up to 60 fps: the value DWMFRAMEINTERVAL = 15 (decimal) under HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations, then a restart. Beam only reads them.`))];
}

// In the Windows app: Remote Desktop opens directly (the app checks `host` and runs mstsc /v:host).
// In a browser: a .rdp file for the Remote Desktop app.
// Either way Windows asks who to sign in as. With a personal or local account a PIN or Windows Hello doesn't work there, and picking it ends in "A
// certification authority could not be contacted" (1.7.1: say so up front).
// (1.7.6: between PCs on the same work or school account Windows Hello does work, the user found.)
const RDP_SUB = 'Windows’ own: signs in to a session of its own, and the PC’s screen locks';
const RDP_SIGN_IN_SUB = 'Windows’ own: signs in from its sign-in screen (then Beam starts there); the PC’s own screen stays locked'; // (1.42.1)
const RDP_SIGN_IN = 'Sign in with that PC’s Windows account: its email address (or user name) and password. Windows Hello or a PIN works only between PCs on the same work or school account.';

async function remoteDesktop(d) {
  if (HOST) {
    try {
      await hostCall('remoteDesktop', { host: rdpHost(d) });
      toast(`Opening Remote Desktop. ${RDP_SIGN_IN}`, { ms: 10000 });
    } catch (err) {
      toast(err.code === 'bad-request' ? `Beam doesn’t have a usable address for ${d.name}.` : 'Remote Desktop couldn’t start on this PC.', { error: true });
    }
    return;
  }
  const a = el('a', { href: url(`api/devices/${encodeURIComponent(d.id)}/remote-desktop.rdp`), download: `${d.name}.rdp` });
  document.body.append(a);
  a.click();
  a.remove();
  toast(`Open ${d.name}.rdp to connect with Remote Desktop. ${RDP_SIGN_IN}`, { ms: 10000 });
}

// `ring { device, by, stop, at }`: only the target rings; everyone else just shows it.
function onRingEvent(r) {
  if (!r || !r.device || r.device === me.id) return; // this device: the Windows app rings by itself (the page never makes a sound)
  if (r.stop) ringing.delete(r.device);
  else if (deviceById(r.device)?.online === false) return; // it can't hear it (whoever rang was told so)
  else {
    ringing.set(r.device, (r.at || Date.now()) + RING_MS);
    setTimeout(refreshDeviceViews, RING_MS + 500);
  }
  refreshDeviceViews();
}

function refreshDeviceViews() {
  if (current !== 'all' && deviceById(current)) renderHeader();
  if ($('#settingsDlg').open) renderSettings();
  refreshDeviceInfo();
}

function refreshDeviceInfo() {
  const dlg = $('#genDlg');
  if (dlg.open && dlg.dataset.device) openDeviceInfo(deviceById(dlg.dataset.device), { refresh: true });
}

// Everything about one device, with its actions (the "Device info" item in the conversation menu). While it's open
// it follows the device (ringing, coming online, a new status report) in place, keeping the focus where it was.
// (1.48) Which notifications a PC's Beam app pops up: all, only alerts (Beam's own and your apps'), none (the user:
// "I want to turn off windows notification from showing on certain computers, like the shop and office desktop").
// A server setting of that PC: set in its Device info on any trusted device, or on the PC itself (Settings →
// Notifications); the PC follows at once. Beam for Windows 1.38 and later.
const NOTIFY_CHOICES = [['all', 'All notifications'], ['alerts', 'Only alerts'], ['none', 'None']];
const notifyLevelOf = d => d?.settings?.notifications || 'all';
// True when a reported app version is at least `min` (numbers only; none: false).
function versionAtLeast(version, min) {
  if (!version) return false;
  const parts = v => String(v).split(/[-+]/)[0].split('.').map(x => Number(x) || 0);
  const a = parts(version), b = parts(min);
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return true;
}
const notifyShowable = d => Boolean(d) && serverHas('device-notifications') && me.trusted === true && d.platform === 'windows' && !d.work;
function notifyLevelRow(d, here = false) {
  if (!notifyShowable(d)) return null;
  const old = d.appVersion && !versionAtLeast(d.appVersion, '1.38.0');
  const box = el('select', { 'aria-label': 'Notifications that pop up', onchange: () => setNotifyLevel(d, box.value, box) },
    ...NOTIFY_CHOICES.map(([v, text]) => el('option', { value: v, selected: v === notifyLevelOf(d) }, text)));
  const hint = old ? `Its Beam app (${d.appVersion}) shows all of them until it updates to 1.38`
    : `Windows notifications from Beam ${here ? 'on this PC' : 'there'}. Only alerts: Beam’s own and your apps’ (Settings → Alerts).`;
  return el('label', { class: 'check switch set-row choice-row' }, el('span', {}, 'Notifications', el('small', { class: 'muted block' }, hint)), box);
}

async function setNotifyLevel(d, level, box) {
  const was = notifyLevelOf(d);
  try {
    await api(`api/devices/${d.id === me.id ? 'me' : encodeURIComponent(d.id)}/settings`, jsonBody({ notifications: level }, 'PUT'));
    const x = deviceById(d.id);
    if (x) { const s = { ...(x.settings || {}) }; if (level === 'all') delete s.notifications; else s.notifications = level; x.settings = s; } // (the devices event confirms it)
    toast(`${d.id === me.id ? 'This PC' : d.name} shows ${level === 'all' ? 'all notifications' : level === 'alerts' ? 'only alerts' : 'no notifications'} now`);
  } catch (err) {
    if (box) box.value = was;
    toast(friendlyError(err), { error: true });
  }
}

// (1.48) index.html#device=<id> (a monitoring program's link to a device): its Device info, once the app knows the device.
function openDeviceLink() {
  const id = (/^#device=([A-Za-z0-9_-]{1,64})$/.exec(location.hash) || [])[1];
  if (!id) return;
  history.replaceState(history.state, '', BASE.pathname + location.search);
  const until = Date.now() + 20000;
  const tryOpen = () => {
    const d = deviceById(id);
    if (d) return openDeviceInfo(d);
    if (Date.now() < until) setTimeout(tryOpen, 300);
    else if (devices.length) toast('That device isn’t one of this Beam’s', { error: true });
  };
  tryOpen();
}

function openDeviceInfo(d, { refresh = false } = {}) {
  if (!d) return;
  const dlg = $('#genDlg');
  if (refresh && !(dlg.open && dlg.dataset.device === d.id)) return;
  const s = d.status || {};
  const why = offlineWhy(d);
  const key = keyExpiryLine(d.tailscale);
  const up = d.online && historyCache.get(d.id)?.data?.up;
  if (!refresh || !historyCache.has(d.id)) loadHistory(d.id); // (1.18) on every open; a refresh keeps what's there
  // (1.45) a phone's health: on every open, and again when it reports something newer than what's shown
  if (s.phone && (!refresh || !phoneCache.has(d.id) || (phoneCache.get(d.id).data?.at || 0) < (s.phone.at || 0))) loadPhone(d.id);
  if (!refresh || !problemsCache.has(d.id)) loadProblems(d.id); // (1.53)
  const power = piPowerLine(s.throttled); // (1.22)
  const speed = piSpeedLine(s.throttled);
  const rows = [
    ['Status', d.online ? 'Online' : why?.on ? `${why.short} (Beam last saw it ${timeAgo(d.lastSeen)})` : `Offline, last seen ${timeAgo(d.lastSeen)}`],
    why && ['Why', why.long, why.low],
    up && ['Up since', `${historyWhen(up.since)}${UP_AFTER[up.kind] ? `, ${UP_AFTER[up.kind]}` : ''}`, INCIDENTS.has(up.kind) && Date.now() - up.since < 86400e3],
    !up && d.online && Number.isFinite(s.bootedAt) && ['Up since', historyWhen(s.bootedAt)], // (1.22) Beam for Linux says when it started
    isRinging(d.id) && ['Ringing', 'Now'],
    s.battery && Number.isFinite(s.battery.level) && ['Battery', `${Math.round(s.battery.level)}%${s.battery.charging ? ', charging' : ''}`, lowBattery(s.battery)],
    s.storage && Number.isFinite(s.storage.free) && ['Storage', `${formatSize(s.storage.free)} free${s.storage.total ? ` of ${formatSize(s.storage.total)}` : ''}`, lowStorage(s.storage)],
    Number.isFinite(s.temperature) && ['Temperature', `${s.temperature} °C (its processor)`, tooHot(s)],
    power && ['Power', power.text, power.low],
    speed && ['Speed', speed.text, speed.low],
    d.work && ['Work PC', 'Sees nothing of your Beam: you control it and look after it from here'], // (1.46)
    screensText(s) && ['Signed in', screensText(s)], // (1.50)
    ['System', s.os || PLATFORM_NAME[d.platform] || d.platform],
    s.model && ['Hardware', s.model],
    // (1.20) whether Windows' own startup list has its Beam app
    typeof s.startsWithWindows === 'boolean' && ['Starts with Windows', s.startsWithWindows ? 'Yes' : s.startWanted === false ? 'No (turned off in its settings)' : 'No', !s.startsWithWindows && s.startWanted !== false],
    // (1.30.1, the user's review M28) "Answer Windows' prompts" is on there: a warning, not a fault
    s.uacOnScreen === true && ['Windows’ prompts (UAC)', 'On its normal screen: your devices can answer them, and so could any program on that PC', true],
    // (1.32) "Allow commands too" there (turned on only at that PC)
    typeof s.commands === 'boolean' && s.remoteControl === true && ['Commands', s.commands ? 'Allowed, for the devices that may control it' : 'Off (turned on at that PC: “Allow commands too”)'],
    // (1.41) "Let approved devices collect logs" there (read only; turned on only at that PC)
    typeof s.collect === 'boolean' && ['Collecting logs', s.collect ? 'Allowed, for approved devices (read only: beam collect)' : 'Off (turned on at that PC: Settings → This PC)'],
    // (1.38, Windows 1.30, the 2026-11-21 audit's RD2) how Remote Desktop's picture is set up there: words, never a change
    d.can?.remoteDesktop && s.rdpGraphics && typeof s.rdpGraphics === 'object' && ['Remote Desktop', rdpGraphicsNode(s.rdpGraphics)],
    beamVersionOf(d) && ['Beam', beamVersionOf(d)],
    (d.tailscale?.dns || d.tailscale?.ip) && ['Tailscale', d.tailscale.dns || d.tailscale.ip],
    key && ['Tailscale sign-in', key.text, key.low],
    d.backup?.at && ['Settings backed up', timeAgo(d.backup.at)], // (1.8.1; Settings → Devices' rows said it before the remake)
    s.at && ['Reported', timeAgo(s.at)],
  ].filter(Boolean);
  const facts = el('dl', { class: 'facts' }, ...rows.flatMap(([k, v, low]) => [el('dt', {}, k), el('dd', { class: low ? 'low' : null }, ...[v].flat())]));
  const buttons = deviceActions(d).map(a => el('button', { class: 'btn', type: 'button', title: a.sub || null, disabled: Boolean(a.disabled), onclick: () => a.action() }, icon(a.icon), a.label));
  // (1.59) what was done to it through Beam (audit.js, loaded now)
  if (serverHas('audit')) buttons.push(el('button', { class: 'btn', type: 'button', title: 'What was done to it through Beam: who, from where, what and when', onclick: () => lazyScript('auditScript', 'audit.js').then(() => openAudit({ pc: d.id }), err => toast(friendlyError(err), { error: true })) }, icon('clock'), 'Audit'));
  // Everything about this device in one place (Settings → Devices opens this): its switches, remote control, history,
  // signing it out.
  const other = d.id !== me.id;
  const rc = rcDeviceRows(d);
  const body = [facts,
    card(null, trustToggle(d), typeof workToggle === 'function' && workToggle(d), typeof auditFeedToggle === 'function' && auditFeedToggle(d), alertsSupported() && offlineAlertToggle(d), // (1.46)
      other && phoneFeature() && phoneShowable(d) && switchRow('Show phone notifications', phoneShownFor(d), (v, box) => setPhoneShown(d.id, v, box)),
      notifyLevelRow(d)), // (1.48)
    rc.length > 0 && el('div', { class: 'dev-rc' }, ...rc),
    hwbSection(d),
    healthSection(d), // (1.49)
    phoneSection(d),
    problemsSection(d), // (1.53)
    historySection(d),
    other && el('div', { class: 'dev-end' }, el('button', { class: 'btn small-btn ghost danger', type: 'button', onclick: () => removeDevice(d) }, serverHas('tokens') ? 'Sign out…' : 'Forget…'))].filter(Boolean);
  if (refresh) {
    const focusables = () => [...dlg.querySelectorAll('button, input')];
    const at = focusables().indexOf(document.activeElement);
    $('#genTitle').textContent = d.name;
    $('#genBody').replaceChildren(...body);
    $('#genFoot').replaceChildren(...buttons);
    $('#genFoot').hidden = !buttons.length;
    if (at >= 0) focusables()[Math.min(at, focusables().length - 1)]?.focus({ preventScroll: true });
    return;
  }
  openDialog({ title: d.name, body, buttons });
  dlg.dataset.device = d.id;
  // The offline-alert toggle needs the server's settings: load them once, then fill it in.
  if (!serverSettings && serverHas('settings')) loadServerSettings().then(() => openDeviceInfo(deviceById(d.id), { refresh: true }));
}

// ---------------------------------------------------------------- HW Blackbox (1.35)
// Where a PC runs HW Blackbox (the user's hardware monitor), its Beam app (Windows 1.27) sends what HW Blackbox's
// Diagnose found there with its status (read every 15 minutes at most): the findings that aren't fine, most serious
// first, and the last time the PC went off without shutting down, with the power supply's last readings before it.

const HWB_ICON = { bad: 'alert', warn: 'alert', info: 'eye' };
const HWB_LEVEL = { bad: 'Problem', warn: 'Warning', info: 'Worth a look' };
// (a rail and its reading never split across lines: no-break spaces)
const railReading = (rail, v) => `${rail}\u00a0V\u00a0rail\u00a0${Number(v).toFixed(2)}\u00a0V`;

// (1.49, the work agent 1.3) A work PC's health: its findings first (as HW Blackbox's), then what it read: processor,
// memory, each drive, each disk, the battery, the antivirus, a restart waiting, the System log's last 7 days.
const healthPct = (a, b) => (b > 0 ? Math.round(100 * a / b) : 0);
function healthSection(d) {
  const h = d.status?.health;
  if (!h) return null;
  const checks = Array.isArray(h.checks) ? h.checks : [];
  const rows = checks.map(x => el('li', { class: x.level === 'bad' ? 'warn-row bad-row' : x.level === 'info' ? '' : 'warn-row' },
    icon(HWB_ICON[x.level] || 'eye'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, x.title), x.summary && el('span', { class: 'muted small' }, x.summary)),
    el('span', { class: 'muted small' }, HWB_LEVEL[x.level] || '')));
  const facts = [];
  if (h.cpu) facts.push(['Processor', `${h.cpu.load}% busy`]);
  if (h.memory) facts.push(['Memory', `${formatSize(h.memory.used)} of ${formatSize(h.memory.total)} in use (${healthPct(h.memory.used, h.memory.total)}%)`, healthPct(h.memory.used, h.memory.total) >= 95]);
  for (const x of h.drives || []) {
    facts.push([`Drive ${x.name}${x.label ? ` (${x.label})` : ''}`, `${formatSize(x.free)} free of ${formatSize(x.total)}`, healthPct(x.free, x.total) < 10]);
  }
  for (const x of h.disks || []) {
    const bits = [x.media !== 'unknown' && x.media, x.size && formatSize(x.size), x.failing ? 'SMART predicts a failure' : x.health !== 'unknown' && x.health,
      Number.isFinite(x.temp) && `${x.temp} °C (${cToFDeg(x.temp)} °F)`, Number.isFinite(x.wear) && `${x.wear}% worn`, Number.isFinite(x.hours) && `${Math.round(x.hours).toLocaleString()} h on`,
      (x.readErrors || x.writeErrors) && `${(x.readErrors || 0) + (x.writeErrors || 0)} errors`,
      x.badBlocks && `${x.badBlocks} bad block${x.badBlocks === 1 ? '' : 's'} (7 days)`, x.resets && `${x.resets} retried read${x.resets === 1 ? '' : 's'} (7 days)`].filter(Boolean);
    // (1.49.2) its number and drive letters: which recording drive it is
    const where = [Number.isInteger(x.number) && `disk ${x.number}`, x.letters?.length && x.letters.join(' ')].filter(Boolean).join(': ');
    facts.push([where ? `${x.model} (${where})` : x.model, bits.join(' · '), x.failing || x.health === 'unhealthy' || x.health === 'warning' || x.badBlocks > 0 || x.resets >= 5]);
  }
  if (h.battery) facts.push(['Battery', `holds ${h.battery.health}% of what it was made to${h.battery.cycles ? ` · ${h.battery.cycles} cycles` : ''}`, h.battery.health < 70]);
  if (h.antivirus?.length) facts.push(['Antivirus', h.antivirus.map(a => `${a.name}${a.on ? (a.current ? '' : ' (out of date)') : ' (off)'}`).join(', '), !h.antivirus.some(a => a.on)]);
  if (h.restartPending) facts.push(['Restart', 'One is waiting (Windows Update or a servicing step)']);
  // (1.54, the work agent 1.6) the building hub's checks: remote-access tools, Windows Update, BitLocker, what's new
  const day = ts => dateFormat({ month: 'short', day: 'numeric' }).format(ts);
  if (h.remoteTools) facts.push(['Remote access', h.remoteTools.map(t => `${t.name}${t.version ? ` ${t.version}` : ''}${t.running ? ' (running)' : ''}`).join(', ') || 'No remote-access tools']);
  const u = h.updates;
  if (u) facts.push(['Windows Update', [u.pending ? `${u.pending} waiting${u.pendingSince ? ` since ${day(u.pendingSince)}` : ''}` : 'Nothing waiting',
    u.lastInstalled && `last installed ${day(u.lastInstalled)}`, u.rebootRequired && 'a restart finishes them'].filter(Boolean).join(' · '), u.pendingSince < Date.now() - 3 * 864e5]);
  if (h.bitlocker?.length) facts.push(['BitLocker', h.bitlocker.map(b => `${b.drive} ${b.protection}${b.protection !== 'on' && b.encrypted ? ` (${b.encrypted}% encrypted)` : ''}`).join(', ')]);
  for (const [k, label] of [['services', 'New service'], ['tasks', 'New task'], ['autostart', 'Starts by itself']]) {
    for (const a of h[k]?.added || []) facts.push([`${label}, ${day(a.at)}`, [a.where ? `${a.where}: ${a.name}` : a.display || a.name, a.run, a.account && `as ${a.account}`, a.flags?.join(', ')].filter(Boolean).join(' · '), a.flags]);
    if (h[k]?.more) facts.push([`${label}`, `${h[k].more} more in 30 days`]);
  }
  // (1.55, the agent 1.7 / Windows 1.43) sign-ins, network, accounts, firewall, root certificates, programs
  const sum = list => list.reduce((s, g) => s + g.n, 0);
  // (1.56) sessions in through remote tools in the last 24 hours, a remote-service VPN connected now
  for (const s of h.remoteSessions?.sessions || []) {
    facts.push([`${s.tool}, ${historyWhen(Date.parse(s.at))}`, [s.who, s.from && `from ${s.from}`, s.user && `as ${s.user}`, s.via, s.end && `until ${historyClock(Date.parse(s.end), Date.parse(s.at))}`].filter(Boolean).join(' · ') || 'a session', true]);
  }
  for (const c of h.remoteSessions?.connected || []) facts.push([`${c.tool} connected`, [c.adapter, c.ipv4.join(', ')].filter(Boolean).join(' · ')]);
  const l = h.logons;
  if (l) facts.push([`Sign-ins (${l.first ? '14 days' : '24 h'})`, [`${sum(l.ok)} in ${l.ok.length} way${l.ok.length === 1 ? '' : 's'}`, l.failed.length && `${sum(l.failed)} failed`,
    l.other.length && `${l.other.length} account change${l.other.length === 1 ? '' : 's'}`].filter(Boolean).join(' · '), sum(l.failed) >= 10 || l.other.length > 0]);
  for (const a of h.network?.adapters || []) facts.push([a.name, [a.ipv4.join(', ') || 'no IPv4', a.gateway.length && `via ${a.gateway[0]}`, a.dns.length && `DNS ${a.dns.join(', ')}`, a.dhcp ? 'DHCP' : 'typed in', a.ssid && `Wi-Fi ${a.ssid}`].filter(Boolean).join(' · ')]);
  const px = h.network?.proxy;
  if (px?.winhttp || px?.users?.length) facts.push(['Proxy', [px.winhttp && `WinHTTP ${px.winhttp}`, ...px.users.map(u => `${u.user}: ${u.enabled ? u.server || 'on' : 'off'}${u.autoConfig ? ` (script ${u.autoConfig})` : ''}`)].filter(Boolean).join(' · '), true]);
  const ac = h.accounts;
  if (ac) {
    facts.push(['Administrators', ac.admins.map(m => m.name).join(', ') || 'none']);
    if (ac.rdpUsers.length) facts.push(['Remote Desktop users', ac.rdpUsers.map(m => m.name).join(', ')]);
    facts.push(['Local accounts', [`${ac.users.filter(u => u.enabled).length} on, ${ac.users.filter(u => !u.enabled).length} off`, ac.rdp && `Remote Desktop ${ac.rdp.enabled ? (ac.rdp.nla ? 'on (NLA)' : 'on without NLA') : 'off'}`, `LAPS ${ac.laps}`].filter(Boolean).join(' · '), ac.rdp?.enabled && !ac.rdp.nla]);
  }
  const sc = h.security;
  if (sc) facts.push(['Firewall', [...['domain', 'private', 'public'].filter(k => k in sc.firewall).map(k => `${k} ${sc.firewall[k] ? 'on' : 'off'}`), sc.smb1.server && 'SMBv1 server on', sc.smb1.client && 'SMBv1 client on',
    sc.hosts && `hosts file ${sc.hosts.lines} line${sc.hosts.lines === 1 ? '' : 's'}${sc.hosts.tailscale ? ` (+${sc.hosts.tailscale} Tailscale)` : ''}`].filter(Boolean).join(' · '), sc.smb1.server]);
  for (const c of sc?.roots?.added || []) facts.push([`New root certificate, ${day(c.at)}`, `${c.subject || c.thumbprint} (${c.store})`, true]);
  if (h.programs) facts.push(['Programs', `${h.programs.total} installed${h.programs.added.length ? ` · new: ${h.programs.added.map(p => `${p.name} ${p.version || ''}`.trim()).join(', ')}` : ''}`]);
  const e = h.events;
  if (e) {
    const parts = [e.hardware && `${e.hardware} hardware`, e.disk && `${e.disk} disk`, e.unexpected && `${e.unexpected} unexpected start${e.unexpected === 1 ? '' : 's'}`,
      e.serviceCrashes && `${e.serviceCrashes} service crash${e.serviceCrashes === 1 ? '' : 'es'}`].filter(Boolean);
    facts.push([`Last ${e.days || 7} days`, parts.length ? parts.join(' · ') : 'No hardware, disk or crash records', parts.length > 0 && (e.hardwareFatal || e.badBlocks || e.corruption)]);
    if (e.services?.length) facts.push(['Services that stopped', e.services.map(x => `${x.name} (${x.count})`).join(', '), e.serviceCrashes >= 3]);
  }
  return el('div', { class: 'history hwb health' },
    el('h4', {}, 'Health'),
    note([d.platform === 'work' ? 'Read by its work agent' : 'Read by its Beam app (without administrator rights: no disk temperature, wear or SMART)', Number.isFinite(h.at) && `${timeAgo(h.at)}`].filter(Boolean).join(' ')),
    !checks.length && note('Nothing to look at.'),
    rows.length > 0 && el('ul', { class: 'alert-list history-list' }, ...rows),
    facts.length > 0 && el('dl', { class: 'facts health-facts' }, ...facts.flatMap(([k, v, low]) => [el('dt', {}, k), el('dd', { class: low ? 'low' : null }, v)])));
}

function hwbSection(d) {
  const h = d.status?.hwBlackbox;
  if (!h || !h.version) return null;
  const c = h.counts || {};
  const checks = Array.isArray(h.checks) ? h.checks : [];
  const p = h.powerOff;
  const rows = checks.map(x => el('li', { class: x.level === 'bad' ? 'warn-row bad-row' : x.level === 'info' ? '' : 'warn-row' },
    icon(HWB_ICON[x.level] || 'eye'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, x.title), x.summary && el('span', { class: 'muted small' }, x.summary)),
    el('span', { class: 'muted small' }, HWB_LEVEL[x.level] || '')));
  if (p?.up) {
    const lines = [[p.down && `went down ${historyWhen(p.down)}`, `back up ${p.down ? historyClock(p.up, p.down) : historyWhen(p.up)}`].filter(Boolean).join(' · ')];
    if (p.why) lines.push(p.why);
    const r = p.rails || {};
    const readings = [r.v12 && railReading('12', r.v12), r.v5 && railReading('5', r.v5), r.v33 && railReading('3.3', r.v33)].filter(Boolean);
    if (readings.length) lines.push(`The power supply just before: ${readings.join(' · ')}`);
    rows.push(el('li', { class: Date.now() - p.up < 7 * 86400e3 ? 'warn-row' : '' }, icon('bolt'),
      el('span', { class: 'alert-text history-text' }, el('span', {}, 'Last went off without shutting down'), ...lines.map(l => el('span', { class: 'muted small' }, l))),
      el('span', { class: 'muted small' }, historyWhen(p.up))));
  }
  if (h.ups?.state) rows.push(hwbUpsRow(h.ups));
  const total = ['bad', 'warn', 'info', 'ok'].reduce((n, k) => n + (Number.isFinite(c[k]) ? c[k] : 0), 0);
  const allFine = !checks.length && total > 0 ? `All ${total} of its checks are fine.` : !checks.length ? 'Nothing to look at.' : null;
  // On that PC itself: its own dashboard (127.0.0.1 there; it answers only that Windows session)
  const open = d.id === me.id && Number.isInteger(h.port) && el('a', { class: 'btn small-btn', href: `http://127.0.0.1:${h.port}/#diagnose`, target: '_blank', rel: 'noopener' }, 'Open HW Blackbox');
  return el('div', { class: 'history hwb' },
    el('h4', {}, 'HW Blackbox'),
    note([`Version ${h.version}`, Number.isFinite(h.at) && h.at > 0 && `checked ${timeAgo(h.at)}`].filter(Boolean).join(' · ')),
    allFine && note(allFine),
    rows.length > 0 && el('ul', { class: 'alert-list history-list' }, ...rows),
    open);
}

// (1.58, Windows 1.46) The UPS HW Blackbox reads there: its state, readings, battery, the wall voltage's day.
const HWB_UPS_WARNINGS = new Set(['low battery', 'shutdown imminent', 'runtime limit', 'empty', 'replace battery', 'overload', 'internal failure', 'too hot', 'communication lost']);
const upsVolts = x => `${Number.isInteger(x) ? x : x.toFixed(1)} V`;

function hwbUpsRow(u) {
  const has = x => Number.isFinite(x);
  const lines = [];
  const rating = [has(u.ratedVA) && `${u.ratedVA} VA`, has(u.ratedW) && `${u.ratedW} W`].filter(Boolean).join(' / ');
  if (u.model || rating) lines.push([u.model, rating].filter(Boolean).join(' · '));
  const live = u.state === 'on wall power' || u.state === 'on battery';
  if (live) {
    // (under 60 V: the wall power is gone, as HW Blackbox reads it)
    const now = [has(u.inputV) && (u.inputV < 60 ? 'no wall power' : `wall ${upsVolts(u.inputV)}`), has(u.outputV) && `out ${upsVolts(u.outputV)}`,
      has(u.loadPct) && `load ${u.loadPct} %${has(u.loadW) ? ` (${u.loadW} W)` : ''}`].filter(Boolean);
    if (now.length) lines.push(now.join(' · '));
    const battery = [has(u.chargePct) && `battery ${u.chargePct} %`, has(u.runtimeMin) && `about ${Math.round(u.runtimeMin)} min at this load`, has(u.batteryV) && upsVolts(u.batteryV)].filter(Boolean);
    if (battery.length) lines.push(battery.join(' · '));
  }
  const r = u.runtime;
  if (r) lines.push(`Runtime at a full charge: ${r.pct} % of its best (${Math.round(r.nowMin)} min now, ${Math.round(r.bestMin)} min on ${r.bestDay}; ${r.days} day${r.days === 1 ? '' : 's'} measured)`);
  if (u.wallSpell) lines.push(`The wall voltage is ${u.wallSpell.kind} since ${historyWhen(u.wallSpell.since)}${has(u.wallSpell.lowestV) && u.wallSpell.kind === 'low' ? ` (down to ${upsVolts(u.wallSpell.lowestV)})` : has(u.wallSpell.highestV) && u.wallSpell.kind === 'high' ? ` (up to ${upsVolts(u.wallSpell.highestV)})` : ''}`);
  const w = u.wall;
  if (w) {
    const range = Array.isArray(w.rangeV) ? ` ${upsVolts(w.rangeV[0])}–${upsVolts(w.rangeV[1])}` : '';
    lines.push([`Wall voltage, the last 24 hours: usually ${upsVolts(w.usualV[0])}–${upsVolts(w.usualV[1])}`, `lowest ${upsVolts(w.lowestV)}`, `highest ${upsVolts(w.highestV)}`,
      w.dips > 0 && `${w.dips} dip${w.dips === 1 ? '' : 's'}`, w.outside > 0 && `${w.outside} time${w.outside === 1 ? '' : 's'} outside${range}`].filter(Boolean).join(', '));
  }
  const flags = (u.flags || []).filter(f => f !== 'fully charged');
  if (flags.length) lines.push(`It says: ${flags.join(', ')}`);
  if (u.test && u.test !== 'none run') lines.push(`Last self-test: ${u.test}`);
  if (u.lastEvent) lines.push(`Last event: ${u.lastEvent.text}, ${historyWhen(u.lastEvent.at)}`);
  const warn = u.state !== 'on wall power' || flags.some(f => HWB_UPS_WARNINGS.has(f)) || Boolean(u.wallSpell) || (u.test && /error|warning/.test(u.test));
  const title = `UPS: ${u.state}${(u.state === 'on battery' || u.state === 'not answering') && has(u.since) ? ` since ${historyWhen(u.since)}` : ''}`;
  return el('li', { class: warn ? 'warn-row' : '' }, icon('bolt'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, title), ...lines.map(l => el('span', { class: 'muted small' }, l))),
    el('span', { class: 'muted small' }, has(u.readAt) ? timeAgo(u.readAt) : ''));
}

// ---------------------------------------------------------------- a phone's health (1.45, Android 1.24)
// The user, 2026-12-02: "monitor my phone like we do with hwblackbox ... what's taking all the battery and all the device
// info and network and everything". The phone's Beam app sends status `phone` (at most every 5 minutes, when it's awake
// anyway); the server keeps a sample of each for 48 hours and says what's worth a look (GET /api/devices/{id}/phone).
// Which app uses the battery only Android knows (its Settings → Battery → Battery usage); with Usage access on, the
// phone says how long each app was used today and what it sent and got.

const phoneCache = new Map(); // device id -> { data, error, loading }
const PHONE_PLUG = { ac: 'a charger', usb: 'USB', wireless: 'a wireless pad', dock: 'a dock' };
const PHONE_HEAT = { none: 'Normal', light: 'Warm (light)', moderate: 'Hot: Android slows it a little', severe: 'Hot: Android slows it down', critical: 'Very hot: Android slows it a lot', emergency: 'Very hot: Android may close apps', shutdown: 'Very hot: about to shut down' };
const PHONE_BATTERY_HEALTH = { good: 'Good', overheat: 'Overheating', dead: 'Dead', 'over-voltage': 'Too much voltage', cold: 'Too cold', failure: 'Failing', unknown: 'Not said' };
const cToFDeg = c => Math.round(c * 9 / 5 + 32);
const wifiWord = rssi => (rssi >= -55 ? 'excellent' : rssi >= -65 ? 'good' : rssi >= -72 ? 'fair' : rssi >= -80 ? 'weak' : 'very weak');
const wifiBand = mhz => (mhz >= 5925 ? '6 GHz' : mhz >= 4900 ? '5 GHz' : mhz >= 2400 ? '2.4 GHz' : '');
const hoursText = h => (h >= 10 ? `${Math.round(h)} h` : h >= 1 ? `${Math.floor(h)} h ${Math.round((h % 1) * 60)} min` : `${Math.max(1, Math.round(h * 60))} min`);

async function loadPhone(id) {
  if (!serverHas('phone-health')) return;
  const c = phoneCache.get(id) || {};
  if (c.loading) return;
  phoneCache.set(id, { ...c, loading: true });
  try {
    phoneCache.set(id, { data: await apiJson(`api/devices/${encodeURIComponent(id)}/phone`) });
  } catch (err) {
    phoneCache.set(id, { ...c, loading: false, error: friendlyError(err) });
  }
  refreshDeviceInfo();
}

// The rate now (%/hour, + charging): the latest stretch of the same charging state, its last hour (20 minutes at least).
function phoneRate(samples) {
  const last = samples[samples.length - 1];
  if (!last || !Number.isFinite(last.l)) return null;
  let i = samples.length - 1;
  while (i > 0 && samples[i - 1].c === last.c && last.at - samples[i - 1].at <= 3600e3) i--;
  const first = samples[i];
  const hours = (last.at - first.at) / 3600e3;
  if (hours < 1 / 3 || !Number.isFinite(first.l)) return null;
  return { perHour: (last.l - first.l) / hours, charging: last.c === 1, level: last.l };
}

// Going down with the screen on and off, over the samples (each stretch between two samples, by its start).
function phoneDrains(samples) {
  const acc = { on: [0, 0], off: [0, 0] };
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    const hours = (b.at - a.at) / 3600e3;
    if (a.c !== 0 || b.c !== 0 || hours <= 0 || hours > 1 || !Number.isFinite(a.l) || !Number.isFinite(b.l)) continue;
    const k = a.s === 1 ? 'on' : 'off';
    acc[k][0] += a.l - b.l;
    acc[k][1] += hours;
  }
  const rate = ([drop, hours]) => (hours >= 0.5 ? Math.max(0, drop / hours) : null);
  return { on: rate(acc.on), off: rate(acc.off), onHours: acc.on[1], offHours: acc.off[1] };
}

// The last 24 hours (or since its first sample, 2 hours at least): the battery's level, charging shaded, the screen on
// marked along the bottom.
function phoneChart(samples) {
  const end = Date.now();
  const pts = samples.filter(x => x.at >= end - 24 * 3600e3 && Number.isFinite(x.l));
  if (pts.length < 2) return null;
  const start = Math.min(end - 2 * 3600e3, Math.max(end - 24 * 3600e3, pts[0].at));
  const W = 480, H = 120, top = 6, base = 100, bar = 110;
  const X = at => Math.round(((at - start) / (end - start)) * W * 10) / 10;
  const Y = l => Math.round((top + (1 - l / 100) * (base - top)) * 10) / 10;
  const svgEl = (tag, attrs) => { const n = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v); return n; };
  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'phone-chart-svg', role: 'img', 'aria-label': `The battery over the last 24 hours: ${pts[0].l}% to ${pts[pts.length - 1].l}%` });
  for (const l of [0, 50, 100]) svg.append(svgEl('line', { x1: 0, x2: W, y1: Y(l), y2: Y(l), class: 'grid' }));
  for (const l of [100, 0]) { const label = svgEl('text', { x: 2, y: l ? Y(l) + 10 : Y(l) - 3, class: 'axis' }); label.textContent = `${l}%`; svg.append(label); }
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    if (b.at - a.at > 3 * 3600e3) continue; // (a gap: the phone's app wasn't reporting)
    if (a.c === 1) svg.append(svgEl('rect', { x: X(a.at), y: top, width: Math.max(0.5, X(b.at) - X(a.at)), height: base - top, class: 'charging' }));
    if (a.s === 1) svg.append(svgEl('rect', { x: X(a.at), y: bar, width: Math.max(0.5, X(b.at) - X(a.at)), height: 6, class: 'screen' }));
  }
  let d = '';
  for (let i = 0; i < pts.length; i++) d += `${i && pts[i].at - pts[i - 1].at <= 3 * 3600e3 ? 'L' : 'M'}${X(pts[i].at)},${Y(pts[i].l)}`;
  svg.append(svgEl('path', { d, class: 'level' }));
  return el('div', { class: 'phone-chart' }, svg,
    el('div', { class: 'phone-chart-legend muted small' }, el('span', {}, start <= end - 24 * 3600e3 + 60e3 ? '24 h ago' : historyWhen(start)),
      el('span', { class: 'key charging' }, 'charging'), el('span', { class: 'key screen' }, 'screen on'), el('span', {}, 'now')));
}

function phoneSection(d) {
  const ph = d.status?.phone;
  if (!ph) return null;
  const c = phoneCache.get(d.id);
  const samples = c?.data?.samples || [];
  const findings = c?.data?.findings || [];
  const b = ph.battery || {};
  const rate = phoneRate(samples);
  const drains = phoneDrains(samples);
  const power = Number.isFinite(b.voltageMv) && Number.isFinite(b.currentMa) ? b.voltageMv * b.currentMa / 1e6 : null;
  const rows = [];
  if (Number.isFinite(b.level)) {
    const how = b.charging ? `charging${b.plug && PHONE_PLUG[b.plug] ? ` from ${PHONE_PLUG[b.plug]}` : ''}` : 'on battery';
    const watts = power !== null && Math.abs(power) >= 0.05 ? ` · ${Math.abs(power).toFixed(1)} W ${power >= 0 ? 'in' : 'out'}` : '';
    rows.push(['Battery', `${Math.round(b.level)}%, ${how}${watts}`, b.charging && power !== null && power < 0]);
  }
  if (rate) {
    const r = rate.perHour;
    if (rate.charging && r > 0.2) rows.push(['Charging', `${r.toFixed(1)}% an hour${rate.level < 100 ? ` (full in about ${hoursText((100 - rate.level) / r)})` : ''}`]);
    else if (rate.charging) rows.push(['Charging', `Not going up (${r.toFixed(1)}% an hour)`, true]);
    else if (r < -0.2) rows.push(['Going down', `${(-r).toFixed(1)}% an hour (about ${hoursText(rate.level / -r)} left at this rate)`, -r >= 10]);
  }
  if (drains.on !== null || drains.off !== null) {
    rows.push(['Screen on / off', [drains.on !== null && `${drains.on.toFixed(1)}% an hour on`, drains.off !== null && `${drains.off.toFixed(1)}% an hour off`].filter(Boolean).join(' · ')
      + ` (the last ${Math.round(drains.onHours + drains.offHours)} h on battery)`, drains.off !== null && drains.off >= 3]);
  }
  if (Number.isFinite(b.tempC)) rows.push(['Battery temperature', `${b.tempC} °C (${cToFDeg(b.tempC)} °F)`, b.tempC >= 40]);
  if (b.health || Number.isFinite(b.cycles) || Number.isFinite(b.fullMah)) {
    rows.push(['Battery health', [b.health && PHONE_BATTERY_HEALTH[b.health], Number.isFinite(b.cycles) && `${b.cycles} charge cycles`, Number.isFinite(b.fullMah) && b.fullMah > 0 && `about ${b.fullMah.toLocaleString()} mAh when full`].filter(Boolean).join(' · '),
      b.health && !['good', 'unknown'].includes(b.health)]);
  }
  if (ph.thermal) rows.push(['Heat', PHONE_HEAT[ph.thermal] || ph.thermal, !['none', 'light'].includes(ph.thermal)]);
  const modes = [ph.saver && 'Battery saver on', ph.idle && 'resting (Doze)', typeof ph.screen === 'boolean' && (ph.screen ? 'screen on' : 'screen off')].filter(Boolean);
  if (modes.length) rows.push(['Now', modes.join(' · ')]);
  const n = ph.net;
  if (n) {
    let text = n.type === 'wifi' ? 'Wi-Fi' : n.type === 'cellular' ? 'Mobile data' : n.type === 'ethernet' ? 'Ethernet' : n.type === 'vpn' ? 'VPN' : 'No network';
    if (n.type === 'wifi' && n.wifi) {
      const w = n.wifi;
      text += [Number.isFinite(w.rssi) && `, ${w.rssi} dBm (${wifiWord(w.rssi)})`, Number.isFinite(w.freqMhz) && wifiBand(w.freqMhz) && `, ${wifiBand(w.freqMhz)}`,
        w.std && `, Wi-Fi ${({ n: '4', ac: '5', ax: '6', be: '7' })[w.std] || w.std}`, Number.isFinite(w.linkMbps) && w.linkMbps > 0 && `, ${w.linkMbps} Mbps link`].filter(Boolean).join('');
    }
    if (n.type === 'cellular' && Number.isFinite(n.cell?.level)) text += `, ${n.cell.level} of 4 bars`;
    if (n.metered) text += ' · metered';
    rows.push(['Network', text, n.type === 'wifi' && Number.isFinite(n.wifi?.rssi) && n.wifi.rssi <= -78]);
  }
  if (ph.memory) rows.push(['Memory', `${formatSize(ph.memory.avail)} free of ${formatSize(ph.memory.total)}${ph.memory.low ? ' (low: Android is closing apps)' : ''}`, ph.memory.low]);
  if (ph.android) {
    const age = ph.android.patch ? Math.floor((Date.now() - Date.parse(`${ph.android.patch}T00:00:00Z`)) / 86400e3) : null;
    rows.push(['Android', `${ph.android.release}${ph.android.patch ? ` · security update ${ph.android.patch}${age > 45 ? ` (${Math.round(age / 30)} months old)` : ''}` : ''}`, age > 90]);
  }
  if (ph.data && (Number.isFinite(ph.data.rx) || Number.isFinite(ph.data.tx))) {
    const mobile = (ph.data.mobileRx || 0) + (ph.data.mobileTx || 0);
    rows.push(['Data since it started', `${formatSize(ph.data.rx || 0)} down, ${formatSize(ph.data.tx || 0)} up${mobile ? ` (mobile ${formatSize(mobile)})` : ''}`]);
  }
  if (Number.isFinite(ph.at)) rows.push(['Read', timeAgo(ph.at)]);
  const facts = el('dl', { class: 'facts' }, ...rows.flatMap(([k, v, low]) => [el('dt', {}, k), el('dd', { class: low ? 'low' : null }, v)]));
  const found = findings.map(f => el('li', { class: f.level === 'bad' ? 'warn-row bad-row' : 'warn-row' }, icon('alert'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, f.title), f.summary && el('span', { class: 'muted small' }, f.summary)),
    el('span', { class: 'muted small' }, f.level === 'bad' ? 'Problem' : 'Warning')));
  const apps = Array.isArray(ph.apps) && ph.apps.length ? ph.apps.map(a => el('li', {}, icon('phone'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, a.name), (a.rx || a.tx) ? el('span', { class: 'muted small' }, `${formatSize((a.rx || 0) + (a.tx || 0))} of data`) : null),
    el('span', { class: 'muted small' }, a.fgMin >= 1 ? hoursText(a.fgMin / 60) : 'under a minute'))) : null;
  return el('div', { class: 'history phone-health' },
    el('h4', {}, 'Phone health'),
    facts,
    phoneChart(samples) || note(c?.error ? `Beam couldn’t get its history: ${c.error}` : c?.data ? 'The chart fills in as the phone reports (every 5 minutes or so, while its Beam app runs).' : 'Loading…'),
    found.length > 0 && el('ul', { class: 'alert-list history-list' }, ...found),
    apps && el('h4', {}, 'Apps used today'),
    apps && el('ul', { class: 'alert-list history-list' }, ...apps),
    !apps && ph.usage === 'off' && note('How long each app was used, and its data: turn on Usage access for Beam (in the phone’s Beam: Settings → Phone health).'),
    note('Which app uses the battery only Android knows: the phone’s Settings → Battery → Battery usage.'));
}

// ---------------------------------------------------------------- Beam's own problems (1.53)
// What Beam itself ran into on a device in the last 14 days (GET /api/problems?of=, trusted sign-ins): each kind, how
// often, its last words; Clear once it's fixed (a new one alerts again). Settings → Alerts lists every device's and the
// server's own (problemsOverview). The user, 2026-12-08: "Why do I have to always be the one to tell you about bugs".

const problemsCache = new Map(); // device id, or '*' (all of them) -> { data, error, loading }
const problemsShown = () => serverHas('problems') && me.trusted === true;

async function loadProblems(id) {
  if (!problemsShown()) return;
  const c = problemsCache.get(id) || {};
  if (c.loading) return;
  problemsCache.set(id, { ...c, loading: true });
  try {
    problemsCache.set(id, { data: await apiJson(id === '*' ? 'api/problems' : `api/problems?of=${encodeURIComponent(id)}`) });
  } catch (err) {
    problemsCache.set(id, { ...c, loading: false, error: friendlyError(err) });
  }
  if (id !== '*') refreshDeviceInfo();
  else if ($('#settingsDlg').open) renderSettings();
}

// A problem's alert came in: what's shown is read again.
function problemsChanged(deviceId) {
  problemsCache.delete('*');
  if (deviceId) problemsCache.delete(deviceId);
  refreshDeviceInfo();
}

function problemRow(p) {
  const days = p.days?.length || 0;
  const often = `${p.total} time${p.total === 1 ? '' : 's'}${days > 1 ? ` on ${days} days` : ''}${p.today && p.today !== p.total ? `, ${p.today} today` : ''}`;
  return el('li', { class: 'warn-row' }, icon('alert'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, p.kind), p.sample && el('span', { class: 'muted small' }, p.sample), el('span', { class: 'muted small' }, often)),
    el('span', { class: 'muted small' }, historyWhen(p.last)));
}

async function clearProblemsOf(of, name) {
  try {
    await api(`api/problems?of=${encodeURIComponent(of)}`, { method: 'DELETE' });
    toast(`Cleared ${name}’s problems`);
  } catch (err) {
    toast(friendlyError(err), { error: true });
  }
  problemsChanged(of === 'server' ? null : of);
  if ($('#settingsDlg').open) renderSettings();
}

function problemsSection(d) {
  if (!problemsShown()) return null;
  const c = problemsCache.get(d.id);
  const list = c?.data?.devices?.[0]?.problems || [];
  if (!list.length) return null; // none (or not read yet): nothing to say
  return el('div', { class: 'history problems' },
    el('h4', {}, 'Beam’s own problems'),
    note(`What Beam itself ran into here in the last ${c.data.days || 14} days (network trouble left out). Clear them once they’re fixed: a new one alerts again.`),
    el('ul', { class: 'alert-list history-list' }, ...list.slice(0, 12).map(problemRow)),
    list.length > 12 && note(`And ${list.length - 12} more (Settings → Alerts, or beam problems, lists them all).`),
    el('div', { class: 'dev-end' }, el('button', { class: 'btn small-btn', type: 'button', onclick: () => clearProblemsOf(d.id, d.name) }, 'Clear')));
}

// Settings → Alerts: every device's, and the server's own, the most recent first.
function problemsOverview() {
  if (!problemsShown()) return null;
  const title = 'Beam’s own problems (14 days)';
  const c = problemsCache.get('*');
  if (!c) loadProblems('*');
  if (!c?.data) return card(title, cardInfo(c?.error ? `Beam couldn’t get them: ${c.error}` : 'Loading…'));
  const groups = [];
  if (c.data.server?.length) groups.push({ name: 'Beam’s server', of: 'server', list: c.data.server });
  for (const x of c.data.devices || []) if (x.problems?.length) groups.push({ name: x.name, of: x.id, list: x.problems });
  if (!groups.length) return card(title, cardInfo(`None in the last ${c.data.days || 14} days.`));
  return card(title, ...groups.map(g => {
    const times = g.list.reduce((n, p) => n + p.total, 0);
    const d = g.of !== 'server' && deviceById(g.of);
    return el('div', { class: 'set-row set-stack' },
      el('span', { class: 'set-label' }, `${g.name}: ${g.list.length} kind${g.list.length === 1 ? '' : 's'}, ${times} time${times === 1 ? '' : 's'}`),
      el('ul', { class: 'alert-list history-list' }, ...g.list.slice(0, 5).map(problemRow)),
      g.list.length > 5 && note(`And ${g.list.length - 5} more${d ? ' in its Device info' : ''}.`),
      buttonRow(d && smallBtn('Device info', () => openDeviceInfo(d)), smallBtn('Clear', () => clearProblemsOf(g.of, g.name))));
  }));
}

// ---------------------------------------------------------------- history (1.18)
// What happened to a device, newest first (GET /api/devices/{id}/history): a PC's restarts and shutdowns and who asked,
// power losses, blue screens, when someone signed in after, Beam's own crashes; and the spells Beam saw it offline.

const historyCache = new Map(); // device id -> { data, error, at, all }
const INCIDENTS = new Set(['power-loss', 'crash', 'forced-off', 'app-crash', 'app-hang']);
const HISTORY_ICON = { 'power-loss': 'bolt', crash: 'alert', 'forced-off': 'power', restart: 'refresh', shutdown: 'power', start: 'power', 'app-crash': 'alert', 'app-hang': 'clock', offline: 'offline' };
const UP_AFTER = { 'power-loss': 'after a power loss or freeze', crash: 'after a blue screen', 'forced-off': 'after being forced off', restart: 'after a restart', shutdown: 'after being shut down' };
const historyWhen = ts => (dayKey(ts) === dayKey(Date.now()) ? clock(ts) : `${dateFormat({ month: 'short', day: 'numeric' }).format(ts)}, ${clock(ts)}`);
const historyClock = (ts, ref) => (dayKey(ts) === dayKey(ref) ? clock(ts) : historyWhen(ts));
const spellLength = ms => formatDuration(ms / 1000);

async function loadHistory(id) {
  if (!serverHas('history')) return;
  const c = historyCache.get(id) || {};
  if (c.loading) return;
  historyCache.set(id, { ...c, loading: true });
  try {
    const data = await apiJson(`api/devices/${encodeURIComponent(id)}/history`);
    historyCache.set(id, { data, at: Date.now(), all: c.all });
  } catch (err) {
    historyCache.set(id, { ...c, loading: false, error: friendlyError(err) });
  }
  refreshDeviceInfo();
}

function historyRow(e, latestUp) {
  const lines = [];
  let head = e.text;
  if (e.kind === 'offline') {
    if (e.ongoing) head = 'Beam is offline';
    lines.push(`${historyClock(e.at, e.at)} – ${e.ongoing ? 'now' : historyClock(e.until, e.at)} (${spellLength(e.until - e.at)})`);
  } else if (e.up) {
    const parts = [];
    if (e.down) parts.push(`went down ${e.downEstimate ? 'after ' : ''}${historyClock(e.down, e.at)}`);
    parts.push(`${e.kind === 'shutdown' ? 'on again' : 'back up'} ${historyClock(e.up, e.at)}${e.down && e.up - e.down >= 60e3 ? ` (${spellLength(e.up - e.down)} later)` : ''}`);
    if (e.signedIn) parts.push(`signed in ${historyClock(e.signedIn, e.at)}${e.signedIn - e.up >= 5 * 60e3 ? ` (${spellLength(e.signedIn - e.up)} later)` : ''}`);
    else if (e.up === latestUp) parts.push('nobody has signed in since');
    lines.push(parts.join(' · '));
  }
  if (e.detail) lines.push(e.detail);
  return el('li', { class: INCIDENTS.has(e.kind) ? 'warn-row' : '' },
    icon(HISTORY_ICON[e.kind] || 'clock'),
    el('span', { class: 'alert-text history-text' }, el('span', {}, head), ...lines.map(l => el('span', { class: 'muted small' }, l))),
    el('span', { class: 'muted small' }, historyWhen(e.at)));
}

function historySection(d) {
  if (!serverHas('history')) return null;
  const c = historyCache.get(d.id);
  const head = el('h4', {}, 'History');
  if (!c?.data) return el('div', { class: 'history' }, head, note(c?.error ? `Beam couldn’t get it: ${c.error}` : 'Loading…'));
  const list = c.data.entries || [];
  if (!list.length) {
    return el('div', { class: 'history' }, head, note(d.platform === 'windows'
      ? 'Nothing yet. A PC sends Windows’ record of its restarts and crashes when its Beam app (1.13 or later) connects.'
      : 'Nothing yet. Times Beam saw it offline for 10 minutes or more show up here.'));
  }
  const shown = c.all ? list : list.slice(0, 8);
  return el('div', { class: 'history' }, head,
    el('ul', { class: 'alert-list history-list' }, ...shown.map(e => historyRow(e, c.data.up?.since))),
    list.length > shown.length && el('button', { class: 'btn', type: 'button', onclick: () => { c.all = true; refreshDeviceInfo(); } }, `Show all ${list.length}`));
}

// ---------------------------------------------------------------- alerts

const alertsSupported = () => Boolean(serverSettings?.alerts) || serverHas('alerts');

// `alert { id, kind, device, level, text, at }`: a toast (and a notification when Beam is in the background).
function onAlertEvent(a) {
  if (!a || !a.text) return;
  if (recentAlerts) recentAlerts = [a, ...recentAlerts.filter(x => x.id !== a.id)].slice(0, 100); // the history has them all
  if (a.kind === 'problems') problemsChanged(a.device); // (1.53)
  if ($('#settingsDlg').open) renderSettings();
  if (a.device && a.device === me.id && !['serverDisk', 'tailscaleKey', 'powerLoss'].includes(a.kind)) return; // the device itself tells its user (not about its Tailscale key or a power loss)
  if (!document.hidden) {
    toast(a.text, { warn: a.level === 'warn', ms: 9000, action: a.device && deviceById(a.device) ? 'Show' : null, onAction: () => { openConv(a.device); } });
  } else if (!HOST && 'Notification' in window && Notification.permission === 'granted') {
    showNotification(a.level === 'warn' ? 'Beam alert' : 'Beam', { body: a.text, icon: url('icon-192.png'), tag: `alert-${a.id || a.at}`, data: { conv: a.device && deviceById(a.device) ? a.device : 'all' } },
      () => { if (a.device) openConv(a.device); });
  }
}

async function loadAlerts() {
  try {
    const res = await apiJson('api/alerts');
    recentAlerts = (Array.isArray(res) ? res : res.alerts || []).slice().sort((x, y) => (y.at || 0) - (x.at || 0));
  } catch { recentAlerts = recentAlerts || []; }
  return recentAlerts;
}

// Only what changed (the server merges); `offline` is always the whole list.
async function setAlerts(fields) {
  await patchServerSettings({ alerts: fields });
  refreshDeviceInfo();
}

// (1.25, the security review) A device that signed in by itself (Tailscale) can send and receive, but controls PCs,
// installs apps and sees the phone's notifications only once a device that can approves it here (PUT …/trust): in its
// Device info, and in Settings → Devices while it isn't approved (`row`). Shown on such a device for the others (a Linux
// computer can be approved, but never controls others).
function trustToggle(d, row = false) {
  if (!serverHas('trust') || !me.trusted || d.id === me.id || typeof d.trusted !== 'boolean' || d.work) return null; // (1.46: a work PC never is)
  // (2026-11-05, the review's H1) more than one sign-in of its own: say so, approving lets each of them
  const many = !d.trusted && d.signIns > 1 ? ` It has ${d.signIns} sign-ins; approving lets each of them. Expected only one? Sign it out and sign it in again.` : '';
  const hint = (d.platform === 'linux'
    ? 'Install apps and see the phone’s notifications from it. A Linux computer is only ever controlled, never controls others.'
    : 'Also see the phone’s notifications. Devices that signed in by themselves (Tailscale) need this once.') + many;
  return switchRow('Can control PCs and install apps', d.trusted, async (v, box) => {
    try {
      await apiJson(`api/devices/${encodeURIComponent(d.id)}/trust`, jsonBody({ trusted: v }, 'PUT'));
      d.trusted = v;
    } catch (err) {
      box.checked = !v;
      toast(friendlyError(err), { error: true });
    }
    refreshDeviceInfo();
  }, { hint: row && d.trusted ? null : hint });
}

// In its Device info, or (`label`: its name) in Settings → Alerts' list of devices.
function offlineAlertToggle(d, label = null) {
  const watched = (serverSettings?.alerts?.offline || []).includes(d.id);
  return switchRow(label || 'Alert me when it goes offline', watched, v => {
    const list = new Set(serverSettings?.alerts?.offline || []);
    if (v) list.add(d.id); else list.delete(d.id);
    setAlerts({ offline: [...list] });
  }, { hint: label ? null : 'After 10 minutes offline, and again when it’s back.' });
}

function sectionAlerts() {
  const a = serverSettings?.alerts;
  if (!a) return card(null, cardInfo('This Beam server doesn’t send alerts.'));
  const others = devices.filter(d => d.id !== me.id).sort((x, y) => (y.online - x.online) || x.name.localeCompare(y.name));
  let recent;
  if (!recentAlerts) {
    recent = cardInfo('Loading…');
    loadAlerts().then(() => { if ($('#settingsDlg').open) renderSettings(); });
  } else if (!recentAlerts.length) recent = cardInfo('No alerts so far.');
  else {
    recent = el('ul', { class: 'set-row alert-list' }, ...recentAlerts.slice(0, 30).map(x => el('li', { class: x.level === 'warn' ? 'warn-row' : '' },
      icon(x.level === 'warn' ? 'alert' : 'bell'), el('span', { class: 'alert-text' }, x.text), el('span', { class: 'muted small' }, x.at ? shortWhen(x.at) : ''))));
  }
  return [
    intro('Alerts show up here and on your devices (and through ntfy, if the server has it set up).'),
    typeof inboxSendersCard === 'function' && inboxSendersCard(), // (1.33) the apps that send their alerts to Beam (first: it has things to do)
    card('Tell me when',
      switchRow('A device’s battery is low', a.battery, v => setAlerts({ battery: v }), { hint: '15% or less and not charging.' }),
      switchRow('A device is running out of storage', a.storage, v => setAlerts({ storage: v }), { hint: 'Less than 2 GB (or 5%) free.' }),
      switchRow('The Beam server’s disk is almost full', a.serverDisk, v => setAlerts({ serverDisk: v })),
      typeof a.tailscaleKey === 'boolean' && switchRow('A Tailscale sign-in is running out', a.tailscaleKey, v => setAlerts({ tailscaleKey: v }), { hint: 'Two weeks and three days before, for your devices and this server.' }), // (1.17)
      typeof a.powerLoss === 'boolean' && switchRow('A PC lost power or crashed', a.powerLoss, v => setAlerts({ powerLoss: v }), { hint: 'When it’s back on after a power loss, a freeze, a blue screen or being forced off.' }), // (1.18)
      typeof a.setup === 'boolean' && switchRow('Something in Beam’s setup is wrong', a.setup, v => setAlerts({ setup: v }), { hint: 'The setup check (Settings → Server) looks every 6 hours: servers starting with Windows, Tailscale, backups, every PC up to date and starting with Windows.' }), // (1.20)
      typeof a.health === 'boolean' && switchRow(serverHas('phone-health') ? 'A device’s health: HW Blackbox finds a problem on a PC, or a phone’s battery is hot or won’t charge' : 'HW Blackbox finds a problem on a PC', a.health, v => setAlerts({ health: v }),
        { hint: `A new “Problem” in its findings (Device info shows them all), where a PC runs HW Blackbox${serverHas('phone-health') ? ', or in a phone’s health (Beam for Android 1.24)' : ''}. The same one alerts again once it has been gone 6 hours.` }), // (1.39; 1.45 phones)
      typeof a.hardware === 'boolean' && switchRow('A Raspberry Pi is too hot or short of power', a.hardware, v => setAlerts({ hardware: v }), { hint: 'Its processor at 80 °C or more, or a power supply too weak for it (Beam for Linux says).' }), // (1.22)
      typeof a.down === 'boolean' && switchRow('The Beam server was down', a.down, v => setAlerts({ down: v }), { hint: 'Once it’s back: for how long, and why when it can tell (an update of Node.js, the computer restarting).' }), // (1.27.2)
      typeof a.problems === 'boolean' && switchRow('Beam itself runs into a problem', a.problems, v => setAlerts({ problems: v }), { hint: 'Something new going wrong in Beam on a device or on the server, or something known happening far more often than usual: at most 3 a device a day. Network trouble and the server restarting are left out.' })), // (1.53)
    problemsOverview(), // (1.53)
    others.length > 0 && card('A device goes offline',
      cardInfo('After 10 minutes offline, and again when it’s back.'),
      ...others.map(d => offlineAlertToggle(d, d.name))),
    card('Recent alerts', recent),
  ];
}

// ---------------------------------------------------------------- remote control, the chat app's side: Control, Settings
// (1.6; here since 1.12.2: the viewer itself, remote.js, loads only on its own page)

let rcSessionList = null;       // the sessions going on (GET /api/rc/sessions, `rc-sessions`), for Settings
const rcTurningOff = new Set(); // PCs asked to turn remote control off, until their switch says so
const rcFeature = () => serverHas('remote-control');

// Control (next to Remote Desktop) for a PC this device can control. A locked one says what to use instead.
// (1.38, the 2026-11-21 audit's RD3) Control's line in the device's menu, beside Remote Desktop's
const RC_SUB = 'Beam’s: its screen as it is, nobody signed out';
function rcActions(d) {
  if (!rcFeature() || !d || d.id === me.id) return [];
  if (d.can?.remoteControl && (!HOST || hostHas('remoteControl'))) {
    const acts = [{ label: 'Control', icon: 'pointer', sub: RC_SUB, action: () => openRemote(d) }];
    // (1.50) each active Remote Desktop session
    if (d.platform === 'work' && serverHas('work-screens')) {
      for (const x of (d.status?.screens || []).filter(x => x.rdp && x.state === 'active')) {
        acts.push({ label: `Control ${x.user || `session ${x.id}`}’s Remote Desktop`, icon: 'screen', sub: 'Their Remote Desktop session’s screen, not the PC’s own', action: () => openRemote(d, x.id) });
      }
    }
    return acts;
  }
  // (1.57) at its lock or sign-in screen (also after a restart), its sign-in helper connected: sign in from here
  if (d.can?.signIn && (!HOST || hostHas('remoteControl'))) {
    return [{ label: 'Sign in…', icon: 'lock', sub: 'Its lock or sign-in screen, through its sign-in helper: type its PIN or password', action: () => openRemote(d) }];
  }
  if (d.status?.remoteControl === true && d.status?.locked === true && !rcTurningOff.has(d.id) && (!HOST || hostHas('remoteControl'))) {
    return [{ label: `${d.name} is locked: use Remote Desktop`, icon: 'lock', disabled: true, action: () => {} }];
  }
  return [];
}

// The viewer: the Windows app's own window, else a new tab. (1.23) A Linux computer's is the VNC one (vnc.js); the
// Windows app's window opens the PCs' viewer, which moves over to it by itself.
// (1.50) screen: a work PC's session
function openRemote(d, screen) {
  const session = Number.isInteger(screen) ? `&screen=${screen}` : '';
  if (HOST) {
    // (Windows < 1.39: in the browser)
    if (session && !hostHas('remoteScreens')) { openLink(`${BASE.href}#vnc=${encodeURIComponent(d.id)}${session}`); return; }
    hostCall('openRemote', { device: d.id, ...(session && { screen }) }).catch(err => toast(err.message || 'The Beam app couldn’t open the remote screen.', { error: true }));
    return;
  }
  window.open(`${BASE.href}#${d.platform === 'linux' || d.platform === 'work' ? 'vnc' : 'remote'}=${encodeURIComponent(d.id)}${session}`, '_blank', 'noopener'); // (1.46: a work PC too)
}

function onRcSessions(d) {
  rcSessionList = Array.isArray(d?.sessions) ? d.sessions.filter(s => s && typeof s.id === 'string') : [];
  if ($('#settingsDlg')?.open) renderSettings();
}

async function loadRcSessions() {
  if (!rcFeature()) return;
  try { onRcSessions(await apiJson('api/rc/sessions')); } catch {}
}

// What a session line says. (1.16) A kvm session is another device's own keyboard and mouse working the PC (no picture).
const rcLineText = s => (s.kind === 'kvm'
  ? (s.state === 'live' ? `Using ${nameOf(s.viewer)}’s keyboard and mouse` : `${nameOf(s.viewer)}’s keyboard and mouse are connecting`)
  : s.state === 'live' ? `Being controlled from ${nameOf(s.viewer)}` : `${nameOf(s.viewer)} is connecting to control it`);

// A PC's sessions going on (who controls it, End): under it in Settings → Devices and in its Device info.
function rcSessionLines(d) {
  if (!rcFeature() || !d) return [];
  return (rcSessionList || []).filter(x => x.host === d.id).map(s => el('p', { class: 'rc-line small' }, icon('screen', 'i tiny'),
    el('span', {}, rcLineText(s)), ' · ',
    el('button', { class: 'linkish', type: 'button', onclick: () => endRcFromHere(s, d) }, 'End')));
}

// A PC's Device info: its sessions, and turning remote control off. Never on: that's only at the PC itself.
function rcDeviceRows(d) {
  if (!rcFeature() || !d) return [];
  if (rcTurningOff.has(d.id) && d.status?.remoteControl !== true) rcTurningOff.delete(d.id);
  const out = rcSessionLines(d);
  if (d.status?.remoteControl === true) {
    out.push(rcTurningOff.has(d.id) ? el('p', { class: 'muted small' }, `Turning off remote control on ${d.name}…`)
      : el('div', { class: 'dev-actions' }, el('button', { class: 'btn small-btn ghost', type: 'button', onclick: () => disableRemote(d) }, icon('power'), 'Turn off remote control')));
  }
  // (1.57) its sign-in helper: off from any of your devices (on only at that PC)
  if (d.signIn?.on && d.id !== me.id) {
    out.push(el('p', { class: 'muted small' }, d.signIn.online ? 'Sign in from afar is on: its sign-in helper is connected.' : 'Sign in from afar is on (its sign-in helper isn’t connected now).'),
      el('div', { class: 'dev-actions' }, el('button', { class: 'btn small-btn ghost', type: 'button', onclick: () => disableSignIn(d) }, icon('lock'), 'Turn off signing in from afar')));
  }
  return out;
}

async function disableSignIn(d) {
  const fromInfo = $('#genDlg').open && $('#genDlg').dataset.device === d.id;
  const ok = await confirmDialog({
    title: `Turn off signing in from afar on ${d.name}?`,
    text: `Nobody can reach ${d.name}’s lock or sign-in screen from afar until it’s turned on again at that PC (its helper stays installed, without a sign-in, until it’s turned off there).`,
    confirm: 'Turn off', danger: true,
  });
  if (ok) {
    try {
      await api(`api/devices/${encodeURIComponent(d.id)}/signin`, { method: 'DELETE' });
      toast(`Signing in from afar is off on ${d.name}`);
    } catch (err) { toast(friendlyError(err), { error: true }); }
  }
  if (fromInfo) openDeviceInfo(deviceById(d.id));
}

async function endRcFromHere(s, d) {
  try {
    await api(`api/rc/sessions/${encodeURIComponent(s.id)}/end`, jsonBody({}));
    toast(`Ended the session on ${d?.name || 'the PC'}`);
    rcSessionList = (rcSessionList || []).filter(x => x.id !== s.id);
    if ($('#settingsDlg')?.open) renderSettings();
  } catch (err) { toast(friendlyError(err), { error: true }); }
}

async function disableRemote(d) {
  const fromInfo = $('#genDlg').open && $('#genDlg').dataset.device === d.id; // (its Device info comes back after the question)
  const ok = await confirmDialog({
    title: `Turn off remote control on ${d.name}?`,
    text: `A session going on ends at once, and nobody can control ${d.name} until someone turns “Allow remote control” on again at that PC.`,
    confirm: 'Turn off', danger: true,
  });
  if (!ok) { if (fromInfo) openDeviceInfo(deviceById(d.id)); return; }
  try {
    await api('api/rc/disable', jsonBody({ device: d.id }));
    rcTurningOff.add(d.id);
    toast(`Turning off remote control on ${d.name}`);
  } catch (err) { toast(friendlyError(err), { error: true }); }
  if ($('#settingsDlg')?.open) renderSettings();
  if (fromInfo) openDeviceInfo(deviceById(d.id));
}

// Settings → Control & sharing (the Windows app): its own switch, which the page can only turn off (`native-only` for
// on), and who may control it (read-only here: the list is changed in the app's own settings).
function rcPcCard(s) {
  if (typeof s?.allowRemoteControl !== 'boolean') return null;
  const mine = (rcSessionList || []).filter(x => x.host === me.id);
  const allowed = Array.isArray(s.remoteControlDevices) ? s.remoteControlDevices.filter(x => x && typeof x.id === 'string') : null;
  return card('Remote control',
    s.allowRemoteControl
      ? inlineRow('On: your devices can see and control this PC', smallBtn('Turn off remote control', async () => {
        const r = await hostDo('setSettings', { settings: { allowRemoteControl: false } });
        if (r?.settings) { hostState.settings = r.settings; renderSettings(); }
      }, { kind: 'ghost', ic: 'power' }), 'It shows a banner while they do, with Stop (or press Ctrl+Alt+Shift+F12).')
      : hostHas('allowRemoteControl')
        ? inlineRow('Off: your devices can’t see or control this PC', smallBtn('Allow remote control…', async () => {
          const r = await hostDo('allowRemoteControl'); // (1.19.1) Beam's own question: which devices may
          if (r?.settings) { hostState.settings = r.settings; renderSettings(); }
        }), 'Also in Settings → Security.')
        : cardInfo('Off. To let your devices control this PC, turn on “Allow remote control” in Beam’s menu in the taskbar corner (it asks you to confirm).'),
    allowed && stackRow('Can be controlled from', el('p', { class: 'small rc-allowed' }, allowed.length ? allowed.map(x => cleanName(x.name) || nameOf(x.id)).join(', ') : 'No device yet'),
      el('small', { class: 'muted' }, 'Changed in Beam’s own settings on this PC: tray → Remote control devices…')),
    mine.length > 0 && el('div', { class: 'set-row' }, ...mine.map(x => el('p', { class: 'rc-line small' }, icon('screen', 'i tiny'), el('span', {}, rcLineText(x)), ' · ',
      el('button', { class: 'linkish', type: 'button', onclick: () => endRcFromHere(x, { name: 'this PC' }) }, 'End')))));
}

// ---- (1.52) a PC's files: the browser is files.js (and files.css), loaded the first time it's opened
const canBrowseShared = d => Boolean(d?.can?.files) && d.online && d.id !== me.id && serverHas('shared-folders');
const withFiles = then => lazyScript('filesScript', 'files.js').then(then, err => toast(friendlyError(err), { error: true }));
function openSharedFolders(d) { withFiles(() => openFiles(d)); }
function startSharedPage(id) { withFiles(() => filesPage(id)); } // (#files=<PC id>: the Android app's Files screen)
function sharedBack() { return typeof filesBack === 'function' ? filesBack() : false; } // (that screen's back button)
