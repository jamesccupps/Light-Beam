'use strict';
// ---------------------------------------------------------------- work PCs (1.46)
// The user (2026-12-03): "a beam for work part of this app, for computers like the security desktop and things like that,
// where I don't want them to be able to message or see my computers and everything but I still want to be able to
// monitor the computers and remote in"; then a separate work-only agent (a system service on each work PC), "connected to
// and controllable from the current app". A work PC sees nothing of his Beam (the server holds it to its own business);
// here: Settings → Work PCs (the PCs, the enrollment keys their installer uses, Tailscale's tag), the Work PCs row under
// All devices (1.46.2: opens them where the chat goes, a card each with everything), the switch in a PC's Device info,
// and what a browser on a work PC gets (nothing).

const isWork = d => d?.work === true;
const workFeature = () => serverHas('work-pcs') && me.trusted === true && !me.temporary;
const workPcs = () => devices.filter(isWork).sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name));
let workState = null; // GET /api/work → { tag, enroll: [...] }, or { error }
let workLoading = null;
let workRow = null;

function loadWork(force = false) {
  if (!workFeature()) return null;
  if (workLoading && !force) return workLoading;
  workLoading = apiJson('api/work')
    .then(d => { workState = d; }, err => { workState = { error: friendlyError(err) }; })
    .finally(() => { workLoading = null; if ($('#settingsDlg').open && settingsSection === 'work') renderSettings(); });
  return workLoading;
}

// ---- the sidebar row (under All devices, after Weather): how many are online; opens Settings → Work PCs

function placeWorkRow(list, cursor) {
  const pcs = workFeature() ? workPcs() : [];
  if (!pcs.length) {
    if (workRow) { if (workRow.li === cursor) cursor = cursor.nextElementSibling; workRow.li.remove(); workRow = null; }
    return cursor;
  }
  if (!workRow) {
    const name = el('span', { class: 'conv-name' }, 'Work PCs');
    const time = el('span', { class: 'conv-time' });
    const preview = el('span', { class: 'conv-preview' });
    const button = el('button', { class: 'conv work-row', type: 'button', 'data-conv': 'work' },
      el('span', { class: 'av-slot' }, el('span', { class: 'avatar work' }, icon('server'))),
      el('span', { class: 'conv-body' }, el('span', { class: 'conv-top' }, name, time), el('span', { class: 'conv-bottom' }, preview)));
    button.addEventListener('click', () => openWorkPcs()); // (1.46.2: where the chat goes)
    workRow = { li: el('li', {}, button), button, time, preview };
  }
  const on = pcs.filter(d => d.online).length;
  const off = pcs.filter(d => !d.online);
  const line = !off.length ? `All ${pcs.length} online` : off.length === 1 ? `${off[0].name} is offline` : `${off.length} of ${pcs.length} offline`;
  if (workRow.time.textContent !== `${on}/${pcs.length}`) workRow.time.textContent = `${on}/${pcs.length}`;
  if (workRow.preview.textContent !== line) workRow.preview.textContent = line;
  workRow.preview.classList.toggle('warn', off.length > 0);
  workRow.button.setAttribute('aria-label', `Work PCs: ${line}. Opens them.`);
  workRow.button.classList.toggle('active', workBox.open);
  if (workBox.open) workRow.button.setAttribute('aria-current', 'true'); else workRow.button.removeAttribute('aria-current');
  if (workRow.li === cursor) return cursor.nextElementSibling;
  list.insertBefore(workRow.li, cursor);
  return cursor;
}

// ---- Settings → Work PCs

function pageWork() {
  if (!workState && !workLoading) loadWork();
  const pcs = workPcs();
  const tag = workState?.tag || 'tag:work';
  return [
    el('div', { class: 'set-intro-row' },
      intro('PCs at work that you look after from here: control them, restart them, run commands, see their health and logs. They see nothing of yours: no devices, no messages.'),
      smallBtn('Add work PCs…', openAddWork, { ic: 'server' })),
    pcs.length ? listCard(null, pcs.map(deviceItem), { class: 'set-rows set-list dev-list' })
      : card(null, cardInfo('No work PCs yet. “Add work PCs” makes the key that Beam’s work agent signs in with.')),
    enrollCard(),
    card('Tailscale',
      cardInfo(`Every machine tagged ${tag} in Tailscale is a work PC here, whatever signs in on it. Give each work PC that tag (Tailscale’s admin console: an auth key with the tag, or Edit ACL tags), and let ${tag} reach only Beam: the steps and the rules are under “Work PCs” in Beam’s USING.md.`),
      cardInfo('One of your own PCs can become a work PC too: its Device info, “Work PC”.')),
  ];
}

function enrollCard() {
  if (!workState) return card('Enrollment keys', cardInfo('Loading…'));
  if (workState.error) return card('Enrollment keys', cardInfo(workState.error, 'warn'));
  const keys = workState.enroll || [];
  const rows = keys.map(k => el('li', { class: 'set-row' },
    el('span', { class: 'grow' },
      el('strong', {}, `For ${k.max} PC${k.max === 1 ? '' : 's'}, ${k.used} used`),
      el('span', { class: 'muted small' }, ` · runs out ${shortWhen(k.expires)}${k.anyMachine ? ' · any machine' : ` · ${workState.tag} machines only`}${k.by ? ` · made on ${k.by}` : ''}`)),
    smallBtn('Remove', () => removeEnroll(k), { kind: 'ghost' })));
  return listCard('Enrollment keys', rows.length ? rows : [el('li', { class: 'set-row muted small' }, 'None: “Add work PCs” makes one.')]);
}

async function removeEnroll(k) {
  const ok = await confirmDialog({ title: 'Remove this key?', text: 'Work PCs that already signed in with it stay. Nothing new can sign in with it.', confirm: 'Remove', danger: true });
  if (!ok) return;
  try {
    await api(`api/work/enroll/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
    await loadWork(true);
  } catch (err) { toast(friendlyError(err), { error: true }); }
}

// "Add work PCs" (1.46.1, the user: "i want this to be as easy as it can to add"): a key for N PCs (reusable until it runs
// out), and one command for each PC that does it all. With Tailscale's auth key (optional; typed here and put only into
// the command: never sent to Beam) it installs Tailscale and joins your tailnet tagged; then it downloads the agent
// from Beam (/install/work/BeamWork.exe) and installs it with the enrollment key.
const TAILSCALE_KEY = /^tskey-[A-Za-z0-9_-]{10,200}$/;
const TAILSCALE_KEYS_PAGE = 'https://login.tailscale.com/admin/settings/keys';

function openAddWork() {
  const count = el('input', { type: 'number', min: '1', max: '100', value: '6', class: 'num', 'aria-label': 'How many PCs' });
  const days = el('input', { type: 'number', min: '1', max: '30', value: '7', class: 'num', 'aria-label': 'Days it works' });
  const any = el('input', { type: 'checkbox' });
  const tskey = el('input', { type: 'password', class: 'work-tskey', autocomplete: 'off', spellcheck: 'false', placeholder: 'tskey-auth-… (optional)', 'aria-label': 'Tailscale auth key (optional)' });
  const tag = workState?.tag || 'tag:work';
  const keysLink = el('a', { href: TAILSCALE_KEYS_PAGE, target: '_blank', rel: 'noopener noreferrer', onclick: e => { if (HOST) { e.preventDefault(); openLink(TAILSCALE_KEYS_PAGE); } } }, 'Tailscale’s admin console → Settings → Keys');
  const form = el('div', { class: 'work-add' },
    el('p', {}, 'Beam makes one command for your work PCs: run it on each as an administrator, or give it to ESET. One key adds several PCs, until it runs out.'),
    el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'How many PCs'), count),
    el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'Works for (days)'), days),
    el('label', { class: 'set-row work-tskey-row' }, el('span', { class: 'grow' }, 'Tailscale auth key, so the command installs Tailscale too'), tskey),
    el('p', { class: 'muted small' }, 'Make it in ', keysLink, ': Generate auth key…, Reusable, Tags: ', el('code', {}, tag), '. It goes only into the command, never to Beam. Without it, install Tailscale on each PC first (tagged ', el('code', {}, tag), ').'),
    el('label', { class: 'set-row' }, any, el('span', { class: 'grow' }, ` Also on machines without ${tag} (not recommended: anyone with the key could add a PC)`)));
  const make = el('button', { class: 'btn', type: 'button' }, 'Make the command');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  make.addEventListener('click', async () => {
    const ts = tskey.value.trim();
    if (ts && !TAILSCALE_KEY.test(ts)) { toast('That isn’t a Tailscale auth key (tskey-auth-…).', { error: true }); return; }
    make.disabled = true;
    try {
      const k = await apiJson('api/work/enroll', jsonBody({ max: Number(count.value), days: Number(days.value), anyMachine: any.checked }));
      showWorkKey(k, ts);
      loadWork(true);
    } catch (err) { make.disabled = false; toast(friendlyError(err), { error: true }); }
  });
  openDialog({ title: 'Add work PCs', body: [form], buttons: [cancel, make] });
}

// What runs on a work PC (Windows PowerShell 5.1, as an administrator or SYSTEM): Tailscale (when its key is given:
// installed if it isn't, joined unattended), then the agent from Beam (tried for 5 minutes while Tailscale connects),
// installed with the enrollment key. Every value in it is checked first (no quotes can get in).
function workScript(base, key, tskey) {
  const lines = [
    "$ErrorActionPreference = 'Stop'",
    '[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12',
    `$b = '${base}'; $k = '${key}'`,
  ];
  if (tskey) {
    lines.push(
      "$pf = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }; $ts = \"$pf\\Tailscale\\tailscale.exe\"",
      "if (-not (Test-Path $ts)) { $m = \"$env:TEMP\\tailscale-setup.msi\"; Invoke-WebRequest https://pkgs.tailscale.com/stable/tailscale-setup-latest-amd64.msi -OutFile $m -UseBasicParsing; Start-Process msiexec.exe -Wait -ArgumentList \"/i `\"$m`\" /qn TS_UNATTENDEDMODE=always\" }",
      `for ($i = 0; $i -lt 30; $i++) { & $ts up --unattended=true --auth-key=${tskey}; if ($LASTEXITCODE -eq 0) { break }; Start-Sleep 2 }`);
  }
  lines.push(
    "$e = \"$env:TEMP\\BeamWork.exe\"",
    "for ($i = 0; $i -lt 60; $i++) { try { Invoke-WebRequest \"$b/install/work/BeamWork.exe\" -OutFile $e -UseBasicParsing; break } catch { Start-Sleep 5 } }",
    '& $e install --server $b --key $k');
  return lines.join('\n');
}

// PowerShell's -EncodedCommand: the script as UTF-16LE in base64 (one line, nothing for cmd or ESET to quote).
function encodedCommand(script) {
  let bin = '';
  for (let i = 0; i < script.length; i++) { const c = script.charCodeAt(i); bin += String.fromCharCode(c & 255, c >> 8); }
  return `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${btoa(bin)}`;
}

// The key, shown this once, in the two commands.
async function showWorkKey(k, tskey = '') {
  await loadServerInfo();
  const address = (server.info?.publicUrl || BASE.href).replace(/\/$/, '');
  if (!/^https?:\/\/[A-Za-z0-9.:[\]-]+$/.test(address) || !/^be_[A-Za-z0-9_-]+$/.test(k.key)) { toast('Beam’s address or the key looks wrong: no command made.', { error: true }); return; }
  const script = workScript(address, k.key, tskey);
  const oneLine = encodedCommand(script);
  const box = (text, label, rows) => el('textarea', { class: 'work-cmd', rows: String(rows), readonly: '', spellcheck: 'false', 'aria-label': label }, text);
  const done = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Done');
  openDialog({
    title: 'Add your work PCs',
    wide: true,
    body: [
      el('p', {}, `For ${k.max} PC${k.max === 1 ? '' : 's'}, until ${new Date(k.expires).toLocaleString()}. Shown only now: copy what you need before closing. ${tskey ? 'It installs Tailscale (tagged), then Beam’s work agent.' : 'Tailscale must be on each PC first (tagged), then this installs Beam’s work agent.'}`),
      el('h4', { class: 'work-cmd-h' }, 'In ESET PROTECT (a Run Command task), or a Command Prompt as administrator'),
      box(oneLine, 'One line for ESET or a Command Prompt', 3),
      buttonRow(smallBtn('Copy this line', () => copyText(oneLine, 'Copied: give it to ESET or run it as administrator'))),
      el('h4', { class: 'work-cmd-h' }, 'Or in PowerShell as administrator'),
      box(script, 'The PowerShell for an administrator window', Math.min(10, script.split('\n').length + 1)),
      buttonRow(smallBtn('Copy the PowerShell', () => copyText(script, 'Copied: paste it into PowerShell as administrator'))),
      el('p', { class: 'muted small' }, `Both hold the keys: keep them out of chats and tickets. The PC shows up under Work PCs a minute or two after it runs. The agent alone: ${address}/install/work/BeamWork.exe.`),
    ],
    buttons: [done],
  });
}

// ---- a PC's Device info: the "Work PC" switch (a trusted device; not this one, not Beam's own PC)

function workToggle(d) {
  if (!serverHas('work-pcs') || !me.trusted || d.id === me.id || d.host || !['windows', 'linux'].includes(d.platform)) return null;
  return switchRow('Work PC', isWork(d), async (v, box) => {
    if (v) {
      const ok = await confirmDialog({
        title: `Make ${d.name} a work PC?`,
        text: `${d.name} will see nothing of your Beam (no devices, no messages, no alerts) and can’t control anything. You still control it and look after it from your devices. Its sign-ins lose “Can control PCs”.`,
        confirm: 'Make it a work PC',
      });
      if (!ok) { box.checked = false; return; }
    }
    try {
      await apiJson(`api/devices/${encodeURIComponent(d.id)}/work`, jsonBody({ work: v }, 'PUT'));
      d.work = v;
    } catch (err) {
      box.checked = !v;
      toast(friendlyError(err), { error: true });
    }
    refreshDeviceInfo();
  }, { hint: isWork(d) ? 'It sees nothing of yours. Turn off to make it one of your devices again (not while its Tailscale machine has the work tag).' : 'A PC at work that should see nothing of yours: only controlled and looked after from here.' });
}

// ---- power: restart, shut down, sign out, lock (the user: "remote restart … all of those IT IT things")

function openPower(d) {
  const action = el('select', { 'aria-label': 'What to do' },
    el('option', { value: 'restart' }, 'Restart'), el('option', { value: 'shutdown' }, 'Shut down'),
    el('option', { value: 'signout' }, 'Sign out whoever is at the screen'), el('option', { value: 'lock' }, 'Lock the screen'),
    el('option', { value: 'cancel' }, 'Cancel a restart or shutdown that’s waiting'));
  const delay = el('select', { 'aria-label': 'When' },
    el('option', { value: '0' }, 'Now'), el('option', { value: '60' }, 'In 1 minute'), el('option', { value: '300' }, 'In 5 minutes'),
    el('option', { value: '900' }, 'In 15 minutes'), el('option', { value: '3600' }, 'In an hour'));
  delay.value = '60';
  const message = el('input', { type: 'text', maxlength: '400', placeholder: 'A note for whoever is there (optional)', 'aria-label': 'Message' });
  const whenRow = el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'When'), delay);
  const noteRow = el('label', { class: 'set-row' }, message);
  const sync = () => { const timed = action.value === 'restart' || action.value === 'shutdown'; whenRow.hidden = !timed; noteRow.hidden = !timed; };
  action.addEventListener('change', sync);
  sync();
  const go = el('button', { class: 'btn danger', type: 'button' }, 'Do it');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  go.addEventListener('click', async () => {
    go.disabled = true;
    try {
      await apiJson(`api/devices/${encodeURIComponent(d.id)}/power`, jsonBody({ action: action.value, delay: Number(delay.value), ...(message.value.trim() && { message: message.value.trim() }) }));
      $('#genDlg').close();
      const what = { restart: 'restarts', shutdown: 'shuts down', signout: 'signs out', lock: 'locks', cancel: 'cancels it' }[action.value];
      toast(`${d.name} ${what}${(action.value === 'restart' || action.value === 'shutdown') && delay.value !== '0' ? ` ${delay.options[delay.selectedIndex].text.toLowerCase()} (it shows a notice first)` : ''}`);
    } catch (err) { go.disabled = false; toast(friendlyError(err), { error: true }); }
  });
  openDialog({
    title: `${d.name}: restart or shut down`,
    body: [el('div', { class: 'work-add' },
      el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'What'), action), whenRow, noteRow,
      el('p', { class: 'muted small' }, 'Whoever is at the PC sees Windows’ own notice with the time left. Unsaved work there may be lost.'))],
    buttons: [cancel, go],
  });
}

// ---- the Work PCs panel (1.46.2): where the chat goes, a card per work PC with everything on it

const workBox = { open: false };
const workOpen = () => workBox.open;

function openWorkPcs() {
  if (!paired || !workFeature()) return false;
  closeGallery();
  stopPicking();
  closePhone();
  closeInbox();
  if (!workBox.open && view.conv !== null) saveComposerDraft(view.conv);
  workBox.open = true;
  $('#app').classList.add('work-open');
  closeThreadSearch();
  if (NARROW.matches && !$('#app').classList.contains('in-thread')) {
    $('#app').classList.add('in-thread');
    history.pushState({ conv: 'work' }, '');
  }
  renderHeader();
  renderSidebar();
  renderWork();
  if (!workState && !workLoading) loadWork();
  hostViewing();
  return true;
}

function closeWorkPcs({ render = false } = {}) {
  if (!workBox.open) return;
  workBox.open = false;
  $('#app').classList.remove('work-open');
  $('#workPanel')?.replaceChildren();
  if (render) { renderAll(); hostViewing(); }
}

function renderWorkHeader() {
  const slot = $('#threadAvatar');
  if (!slot.classList.contains('work')) slot.replaceWith(Object.assign(el('span', { class: 'avatar work' }, icon('server')), { id: 'threadAvatar' }));
  $('#threadName').textContent = 'Work PCs';
  const pcs = workPcs();
  const on = pcs.filter(d => d.online).length;
  $('#threadSub').textContent = pcs.length ? `${on} of ${pcs.length} online · they see nothing of yours` : 'PCs at work you look after from here';
  $('#threadSub').title = '';
}

// The panel: Add work PCs and the keys on top, then a card per PC (online first, then by name).
function renderWork() {
  const box = $('#workPanel');
  if (!box || !workBox.open) return;
  if (renderingPaused()) { hiddenWork.all = true; return; }
  const pcs = workPcs();
  const bar = el('div', { class: 'inbox-bar work-bar' },
    smallBtn('Add work PCs…', openAddWork, { ic: 'server' }),
    smallBtn('Keys and Tailscale…', () => openSettings('work'), { kind: 'ghost', ic: 'gear', title: 'Enrollment keys, the Tailscale tag (Settings → Work PCs)' }));
  if (!pcs.length) {
    box.replaceChildren(bar, el('div', { class: 'thread-empty inbox-empty' }, icon('server', 'i big'), el('strong', {}, 'No work PCs yet'),
      el('span', { class: 'muted small' }, '“Add work PCs” makes one command for each PC: it installs Tailscale and Beam’s work agent. Or make one of your own PCs a work PC in its Device info.')));
    return;
  }
  box.replaceChildren(bar, ...pcs.map(workCard));
}

function workCard(d) {
  const s = d.status || {};
  const why = !d.online ? offlineWhy(d) : null;
  const state = d.online ? 'Online' : why?.on ? why.short : `Offline, last seen ${timeAgo(d.lastSeen)}`;
  const up = d.online && Number.isFinite(s.bootedAt) ? `up ${timeAgo(s.bootedAt).replace(/ ago$/, '')}` : '';
  const lines = [
    [s.os, s.model].filter(Boolean).join(' · '),
    s.storage && Number.isFinite(s.storage.free) ? `${formatSize(s.storage.free)} free of ${formatSize(s.storage.total)}` : '',
  ].filter(Boolean);
  const acts = deviceActions(d).map(a => el('button', { class: 'btn small-btn', type: 'button', title: a.sub || null, disabled: Boolean(a.disabled), onclick: () => a.action() }, icon(a.icon), a.label));
  acts.push(el('button', { class: 'btn small-btn ghost', type: 'button', onclick: () => openDeviceInfo(d) }, icon('eye'), 'Details'));
  return el('article', { class: `work-card${d.online ? '' : ' off'}`, 'data-device': d.id },
    el('div', { class: 'work-card-head' },
      avatar(d.id),
      el('div', { class: 'work-card-title' },
        el('strong', {}, d.name),
        el('span', { class: `small ${d.online ? 'ok-text' : 'muted'}` }, [state, up].filter(Boolean).join(' · '))),
      ...lines.map(l => el('span', { class: 'muted small work-card-line' }, l))),
    el('div', { class: 'work-card-acts' }, ...acts));
}

// ---- a browser (or Beam) on a work PC: nothing to see

function showWorkPage() {
  if ($('#workPage')) return;
  document.documentElement.classList.add('work-pc');
  document.body.append(el('main', { id: 'workPage', class: 'work-page' },
    el('h1', {}, 'Beam'),
    el('p', {}, 'This is a work PC. Beam keeps it reachable so it can be looked after remotely; there is nothing to see or send from here.')));
}
