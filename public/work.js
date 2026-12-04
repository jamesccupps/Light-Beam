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
let workState = null; // GET /api/work → { tag, enroll: [...], feeds: [...] (1.48) }, or { error }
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
  const open = workBox.open && workBox.view !== 'building'; // (1.51: or the Building view)
  workRow.button.classList.toggle('active', open);
  if (open) workRow.button.setAttribute('aria-current', 'true'); else workRow.button.removeAttribute('aria-current');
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
    feedsCard(), // (1.48)
    serverHas('building') && (typeof buildingCard === 'function' ? buildingCard() // (1.51: building.js)
      : (withBuilding(() => { if ($('#settingsDlg')?.open && settingsSection === 'work') renderSettings(); }), card('Building', cardInfo('Loading…')))),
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

// ---- (1.48) read-only feeds: a key for a program that watches your PCs (a building monitor) to read GET /api/monitor: every
// device's state, health and history, changing nothing. Shown once; removed, it stops at once.
function feedsCard() {
  if (!workState || workState.error || !serverHas('monitor-feed')) return null;
  const rows = (workState.feeds || []).map(f => el('li', { class: 'set-row' },
    el('span', { class: 'grow' },
      el('strong', {}, f.name),
      el('span', { class: 'muted small' }, ` · ${f.lastUsed ? `read ${timeAgo(f.lastUsed)}${f.lastFrom ? ` from ${f.lastFrom}` : ''}` : 'not read yet'}${f.by ? ` · made on ${f.by}` : ''}`)),
    smallBtn('Remove', () => removeFeed(f), { kind: 'ghost' })));
  return listCard('Read-only feeds', [...rows,
    el('li', { class: 'set-row' },
      el('span', { class: 'grow muted small' }, 'For a program that watches your PCs, like a building monitor: it reads every device’s state, health and history, and can change nothing.'),
      smallBtn('New feed key…', openNewFeed))]);
}

function openNewFeed() {
  const name = el('input', { type: 'text', maxlength: '60', value: '', placeholder: 'What reads it (a monitoring program)', 'aria-label': 'What reads it', spellcheck: 'false' });
  const make = el('button', { class: 'btn', type: 'button' }, 'Make the key');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  make.addEventListener('click', async () => {
    if (!name.value.trim()) { name.focus(); return; }
    make.disabled = true;
    try {
      const f = await apiJson('api/work/feeds', jsonBody({ name: name.value.trim() }));
      showFeedKey(f);
      loadWork(true);
    } catch (err) { make.disabled = false; toast(friendlyError(err), { error: true }); }
  });
  openDialog({ title: 'New feed key', body: [el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'What reads it'), name)], buttons: [cancel, make] });
}

async function showFeedKey(f) {
  await loadServerInfo();
  const address = `${(server.info?.publicUrl || BASE.href).replace(/\/$/, '')}/api/monitor`;
  const box = (text, label) => el('textarea', { class: 'work-cmd', rows: '2', readonly: '', spellcheck: 'false', 'aria-label': label }, text);
  const done = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Done');
  openDialog({
    title: `${f.name}’s feed key`,
    wide: true,
    body: [
      el('p', {}, 'Shown only now: copy it into the program before closing. It reads GET with the key as a Bearer token, and nothing else.'),
      el('h4', { class: 'work-cmd-h' }, 'The address'),
      box(address, 'The feed’s address'),
      buttonRow(smallBtn('Copy the address', () => copyText(address, 'Copied the address'))),
      el('h4', { class: 'work-cmd-h' }, 'The key (Authorization: Bearer …)'),
      box(f.key, 'The feed key'),
      buttonRow(smallBtn('Copy the key', () => copyText(f.key, 'Copied the key'))),
      el('p', { class: 'muted small' }, 'Each device: online and last seen, its status (storage, battery, health findings, Windows), MACs, hostname, Tailscale, 7 days of restarts and crashes, remote control sessions; and a link that opens it in Beam.'),
    ],
    buttons: [done],
  });
}

async function removeFeed(f) {
  const ok = await confirmDialog({ title: `Remove ${f.name}’s feed key?`, text: 'It stops reading your devices at once.', confirm: 'Remove', danger: true });
  if (!ok) return;
  try {
    await api(`api/work/feeds/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
    await loadWork(true);
  } catch (err) { toast(friendlyError(err), { error: true }); }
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

const workBox = { open: false, page: false, view: 'pcs' }; // (1.51: view pcs | building)
const workOpen = () => workBox.open;

function openWorkPcs(view = 'pcs') {
  if (!paired || !(view === 'building' ? buildingFeature() : workFeature())) return false;
  workBox.view = view === 'building' ? 'building' : 'pcs';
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
  if (workBox.view === 'building') return renderBuildingHeader();
  const slot = $('#threadAvatar');
  if (!slot.classList.contains('work') || slot.classList.contains('bld')) slot.replaceWith(Object.assign(el('span', { class: 'avatar work' }, icon('server')), { id: 'threadAvatar' }));
  $('#threadName').textContent = 'Work PCs';
  const pcs = workPcs();
  const on = pcs.filter(d => d.online).length;
  $('#threadSub').textContent = pcs.length ? `${on} of ${pcs.length} online · they see nothing of yours` : 'PCs at work you look after from here';
  $('#threadSub').title = '';
}

// The panel: Add work PCs and the keys on top, then a card per PC (online first, then by name).
function renderWork() {
  const box = workBox.page ? $('#workPageBody') : $('#workPanel'); // (1.47: or the page alone, #work)
  if (!box || !workBox.open) return;
  if (!workBox.page && renderingPaused()) { hiddenWork.all = true; return; }
  if (workBox.view === 'building') return withBuilding(() => { if (workBox.open && workBox.view === 'building') renderBuilding(box); });
  box.setAttribute('aria-label', 'Work PCs');
  const pcs = workPcs();
  const top = !workBox.page || !buildingState?.set ? [] : typeof buildingOnPage === 'function' ? buildingOnPage() : (withBuilding(renderWork), []); // (1.51)
  const bar = el('div', { class: 'inbox-bar work-bar' },
    smallBtn('Add work PCs…', openAddWork, { ic: 'server' }),
    !workBox.page && smallBtn('Keys and Tailscale…', () => openSettings('work'), { kind: 'ghost', ic: 'gear', title: 'Enrollment keys, the Tailscale tag (Settings → Work PCs)' }));
  if (!pcs.length) {
    box.replaceChildren(bar, ...top, el('div', { class: 'thread-empty inbox-empty' }, icon('server', 'i big'), el('strong', {}, 'No work PCs yet'),
      el('span', { class: 'muted small' }, '“Add work PCs” makes one command for each PC: it installs Tailscale and Beam’s work agent. Or make one of your own PCs a work PC in its Device info.')));
    return;
  }
  box.replaceChildren(bar, ...top, ...pcs.map(workCard));
}

function workCard(d) {
  const s = d.status || {};
  const why = !d.online ? offlineWhy(d) : null;
  const state = d.online ? 'Online' : why?.on ? why.short : `Offline, last seen ${timeAgo(d.lastSeen)}`;
  const up = d.online && Number.isFinite(s.bootedAt) ? `up ${timeAgo(s.bootedAt).replace(/ ago$/, '')}` : '';
  const lines = [
    [s.os, s.model].filter(Boolean).join(' · '),
    s.storage && Number.isFinite(s.storage.free) ? `${formatSize(s.storage.free)} free of ${formatSize(s.storage.total)}` : '',
    // (1.50) Remote Desktop sessions there (a server's users)
    (s.screens || []).some(x => x.rdp) ? `Remote Desktop: ${s.screens.filter(x => x.rdp).map(x => `${x.user || 'someone'}${x.state === 'disconnected' ? ' (disconnected)' : ''}`).join(', ')}` : '',
  ].filter(Boolean);
  // (1.49) its health: the worst finding, or that all is fine
  const checks = s.health?.checks || [];
  const worst = checks.find(c => c.level === 'bad') || checks.find(c => c.level === 'warn');
  const healthLine = s.health && (worst ? `${worst.title}${checks.filter(c => c.level !== 'info').length > 1 ? ` (+${checks.filter(c => c.level !== 'info').length - 1} more)` : ''}` : 'Healthy');
  const acts = deviceActions(d).map(a => el('button', { class: 'btn small-btn', type: 'button', title: a.sub || null, disabled: Boolean(a.disabled), onclick: () => a.action() }, icon(a.icon), a.label));
  acts.push(el('button', { class: 'btn small-btn ghost', type: 'button', onclick: () => openDeviceInfo(d) }, icon('eye'), 'Details'));
  return el('article', { class: `work-card${d.online ? '' : ' off'}`, 'data-device': d.id },
    el('div', { class: 'work-card-head' },
      avatar(d.id),
      el('div', { class: 'work-card-title' },
        el('strong', {}, d.name),
        el('span', { class: `small ${d.online ? 'ok-text' : 'muted'}` }, [state, up].filter(Boolean).join(' · '))),
      ...lines.map(l => el('span', { class: 'muted small work-card-line' }, l)),
      healthLine && el('span', { class: `small work-card-line ${worst ? (worst.level === 'bad' ? 'bad-text' : 'warn-text') : 'ok-text'}` }, healthLine)),
    el('div', { class: 'work-card-acts' }, ...acts));
}

// ---- a work PC's files (1.47; the user: "we should have some way to browse files on the pc and either copy from or paste
// to the pc in that or make new files, like opening windows explorer but itd be that pcs files"): Shared folders' window
// on its drives, with this toolbar (its agent writes as SYSTEM), and what's copied from it downloaded here as it arrives.

const canWriteShared = d => Boolean(d?.can?.write) && serverHas('work-files');

// The toolbar above the list. bar.sync() after a pick: Rename for one, Delete for some.
function workFilesBar() {
  const v = sharedView;
  const input = el('input', { type: 'file', multiple: true, hidden: true });
  input.onchange = () => { const list = [...input.files]; input.value = ''; if (list.length) uploadToWork(list); };
  const field = el('input', { type: 'text', class: 'shared-work-name', maxlength: '255', spellcheck: 'false', 'aria-label': 'Name' });
  const okBtn = el('button', { class: 'btn small-btn', type: 'button' }, 'OK');
  const cancelBtn = el('button', { class: 'btn small-btn ghost', type: 'button' }, 'Cancel');
  const ask = el('div', { class: 'shared-work-ask', hidden: true }, field, okBtn, cancelBtn);
  let mode = null;
  const askFor = (m, value) => { mode = m; field.value = value; ask.hidden = false; field.focus(); field.select(); };
  const done = () => { mode = null; ask.hidden = true; };
  const go = async () => {
    const name = field.value.trim();
    if (!name || !mode) return;
    const m = mode;
    okBtn.disabled = true;
    try {
      if (m === 'rename') await apiJson(sharedApi(v.device, 'rename'), jsonBody({ share: v.share, path: v.path, name: [...v.picked.keys()][0], to: name }));
      else await apiJson(sharedApi(v.device, m), jsonBody({ share: v.share, path: v.path, name }));
      done();
      toast(m === 'rename' ? `Renamed to ${name}` : m === 'mkdir' ? `Folder ${name} made` : `${name} made`);
      openSharedFolder(v.share, v.path);
    } catch (err) { toast(friendlyError(err), { error: true }); } finally { okBtn.disabled = false; }
  };
  okBtn.onclick = go;
  cancelBtn.onclick = done;
  field.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(); } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(); } };
  const rename = smallBtn('Rename…', () => askFor('rename', [...v.picked.keys()][0] || ''), { ic: 'edit', kind: 'ghost' });
  const del = smallBtn('Delete…', () => deleteWorkPicked(), { ic: 'trash', kind: 'ghost' });
  const bar = el('div', { class: 'shared-work' },
    el('div', { class: 'shared-work-row' },
      input,
      smallBtn('Upload files…', () => input.click(), { ic: 'upload', title: 'Files from this device into this folder (or drop them on the list)' }),
      smallBtn('New folder…', () => askFor('mkdir', 'New folder'), { ic: 'folder', kind: 'ghost' }),
      smallBtn('New text file…', () => askFor('new', 'New Text Document.txt'), { ic: 'file', kind: 'ghost' }),
      rename, del),
    ask);
  bar.sync = () => { const n = v.picked.size; rename.disabled = n !== 1 || Boolean(v.search); del.disabled = n === 0 || Boolean(v.search); };
  bar.sync();
  return bar;
}

// Files from here into the folder shown: each sent to the work PC alone (an item), then saved there by its agent (never
// over a file), then the items go (they were only the way there).
async function uploadToWork(files) {
  const v = sharedView, d = v.device, { share, path } = v;
  if (!share || v.search) return;
  toast(`Sending ${plural(files.length, 'file')} to ${d.name}…`, { ms: 4000 });
  const ids = [];
  try {
    for (const f of files) {
      const r = await apiJson(`api/file?name=${encodeURIComponent(f.name)}&to=${encodeURIComponent(d.id)}`, { method: 'PUT', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
      ids.push(r.id);
    }
    const r = await apiJson(sharedApi(d, 'put'), jsonBody({ share, path, items: ids }));
    const skipped = r.skipped || [];
    toast(`${plural(r.saved || 0, 'file')} saved on ${d.name}${skipped.length ? ` (not: ${skipped.slice(0, 3).map(s => `${s.n}: ${s.why}`).join(', ')})` : ''}`, { error: !r.saved });
  } catch (err) { toast(friendlyError(err), { error: true }); } finally {
    for (const id of ids) api(`api/items/${id}`, { method: 'DELETE' }).catch(() => {});
    if (sharedView.device === d && sharedView.share === share && sharedView.path === path) openSharedFolder(share, path);
  }
}

async function deleteWorkPicked() {
  const v = sharedView, d = v.device, { share, path } = v;
  const names = [...v.picked.keys()];
  if (!names.length) return;
  const ok = await confirmDialog({
    title: `Delete ${names.length === 1 ? names[0] : plural(names.length, 'item')} on ${d.name}?`,
    text: `${names.length === 1 ? 'It goes' : 'They go'} to ${d.name}’s Recycle Bin (as SYSTEM: an administrator there can put ${names.length === 1 ? 'it' : 'them'} back).`,
    confirm: 'Delete', danger: true,
  });
  if (ok) {
    try {
      const r = await apiJson(sharedApi(d, 'delete'), jsonBody({ share, path, names }));
      const skipped = r.skipped || [];
      toast(`${plural(r.deleted || 0, 'item')} in ${d.name}’s Recycle Bin${skipped.length ? ` (not: ${skipped.slice(0, 3).map(s => `${s.n}: ${s.why}`).join(', ')})` : ''}`, { error: !r.deleted });
    } catch (err) { toast(friendlyError(err), { error: true }); }
  }
  openSharedFolder(share, path);
}

// What's copied from a work PC lands as items from it; there's no conversation with it to show them, so each is
// downloaded here as it arrives (for 10 minutes; a folder comes as its .zip).
function watchWorkCopies(d, names) {
  const want = new Map();
  for (const n of names) { const base = n.split('/').pop(); want.set(base, base); want.set(`${base}.zip`, base); }
  const since = Date.now() - 5000, until = Date.now() + 10 * 60e3, got = new Set();
  const timer = setInterval(() => {
    for (const it of itemMap.values()) {
      if (it.from !== d.id || it.kind !== 'file' || it.ts < since || !want.has(it.name) || got.has(want.get(it.name))) continue;
      got.add(want.get(it.name));
      downloadItem(it);
    }
    if (got.size >= names.length || Date.now() > until) clearInterval(timer);
  }, 1000);
}

// ---- the Work PCs alone (1.47, #work): the Android app's Work PCs screen shows this page

async function startWorkPage() {
  document.documentElement.classList.add('files-mode', 'work-mode');
  workBox.page = true;
  const stored = store.get('beam.deviceId');
  me.id = DEVICE_ID.test(stored || '') ? stored : randomId(12);
  me.name = cleanName(store.get('beam.device')) || defaultName();
  const says = text => document.body.append(el('main', { class: 'work-page-list' }, el('p', {}, text)));
  onUnauthorized = () => says('This page isn’t signed in any more: close it and open Work PCs again.');
  onMoved = () => says('Beam has moved to another address: close this and open it again from the app.');
  adoptIdentity = you => { if (DEVICE_ID.test(you || '')) me.id = you; return false; };
  bindDialogs();
  // Control: the app's own viewer (it catches #remote= / #vnc= and comes back here)
  window.open = u => { try { const h = new URL(u, location.href).hash; if (/^#(remote|vnc)=/.test(h)) location.hash = h; } catch {} return null; };
  try {
    const [info, mine, list] = await Promise.all([apiJson('api/info'), apiJson('api/me'), apiJson('api/devices')]);
    server.features = new Set(info.features || []);
    server.api = info.api || 2;
    if (DEVICE_ID.test(mine.you || '')) me.id = mine.you;
    me.trusted = mine.auth?.trusted === true;
    me.temporary = Boolean(mine.auth?.session || mine.temporary);
    if (typeof applyLook === 'function') applyLook(mine.settings?.appearance || null);
    setDevices(list.devices || []);
  } catch (err) {
    if (err.status !== 401) says(friendlyError(err));
    return;
  }
  if (!workFeature()) return says('Only an approved device looks after work PCs: approve this one in Beam on a PC (Settings → Devices).');
  document.body.append(el('main', { class: 'work-page-list' }, el('div', { id: 'workPageBody', class: 'work-panel-body' })));
  workBox.open = true;
  loadBuilding(); // (1.51) the Building row's status on top
  renderWork();
  window.addEventListener('hashchange', () => { if (location.hash === '#work') renderWork(); });
  // The cards keep up while it's open (a stream of its own, as the chat app's).
  const es = new EventSource('api/events?mode=foreground');
  es.addEventListener('devices', e => { try { setDevices(JSON.parse(e.data).devices || []); renderWork(); } catch {} });
  es.addEventListener('building', () => loadBuilding(true)); // (1.51)
}

// Back (the Android app's back button on #work): a folder up in a work PC's files, else the dialog closes; false when
// nothing is open (the app closes the screen).
function workBack() {
  if (!$('#genDlg').open) return false;
  if (sharedView.device && dialogGen === sharedView.dlgGen && typeof sharedBack === 'function' && sharedBack() === true) return true;
  $('#genDlg').close();
  return true;
}

// ---- (1.51) the Building row: the building hub's own status (the user's list for work PCs, item 12). The server reads
// the hub's status feed while someone looks (GET /api/building); the row comes after Work PCs and opens as the Work PCs
// panel's other view; Settings → Work PCs → Building connects it; the #work page (the Android app's screen) shows it on top.

const buildingFeature = () => serverHas('building') && me.trusted === true && !me.temporary;
const BLD_WORD = { ok: 'OK', warn: 'Check', bad: 'Alert', unknown: '?' };
let buildingState = null; // GET /api/building, + got (when), failed (Beam's own error)
let buildingLoading = null;
let buildingRow = null;

function loadBuilding(force = false) {
  if (!buildingFeature() || buildingLoading) return buildingLoading;
  const fresh = workBox.open && workBox.view === 'building' ? 30e3 : 120e3;
  if (!force && buildingState && Date.now() - buildingState.got < fresh) return null;
  buildingLoading = apiJson('api/building')
    .then(d => { buildingState = { ...d, got: Date.now() }; }, err => { buildingState = { set: false, ...buildingState, got: Date.now(), failed: friendlyError(err) }; })
    .finally(() => {
      buildingLoading = null;
      if (!workBox.page) renderSidebar();
      if (workBox.open) { renderWork(); if (!workBox.page) renderWorkHeader(); }
      if ($('#settingsDlg')?.open && settingsSection === 'work') renderSettings();
    });
  return buildingLoading;
}

const bldWaiting = s => s?.counts?.attention ?? s?.attention?.length ?? 0;

// The view, the #work page's summary and the Settings card are building.js, loaded the first time one is shown (the
// first open stays small: index.html names it in a <template>, as remote.js). then() runs once it's there.
let buildingJs = null;
function withBuilding(then) {
  if (typeof buildingBody === 'function') return then();
  buildingJs ||= new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = $('#buildingScript')?.content.querySelector('script')?.getAttribute('src') || 'building.js';
    s.onload = ok;
    s.onerror = () => { buildingJs = null; no(new Error('not loaded')); };
    document.head.append(s);
  });
  buildingJs.then(then, () => toast('Beam couldn’t load the Building view: check the connection and try again.', { error: true }));
  return null;
}

function placeBuildingRow(list, cursor) {
  loadBuilding();
  const b = buildingFeature() && buildingState?.set ? buildingState : null;
  if (!b) {
    if (buildingRow) { if (buildingRow.li === cursor) cursor = cursor.nextElementSibling; buildingRow.li.remove(); buildingRow = null; }
    return cursor;
  }
  if (!buildingRow) {
    const name = el('span', { class: 'conv-name' });
    const time = el('span', { class: 'conv-time' });
    const preview = el('span', { class: 'conv-preview' });
    const button = el('button', { class: 'conv work-row', type: 'button', 'data-conv': 'building' },
      el('span', { class: 'av-slot' }, el('span', { class: 'avatar work bld' }, icon('building'))),
      el('span', { class: 'conv-body' }, el('span', { class: 'conv-top' }, name, time), el('span', { class: 'conv-bottom' }, preview)));
    button.addEventListener('click', () => openWorkPcs('building'));
    buildingRow = { li: el('li', {}, button), button, name, time, preview };
  }
  const s = b.status;
  const st = b.error ? 'unknown' : s?.overall?.state || 'unknown';
  const waiting = bldWaiting(s);
  const title = s?.hub || 'Building';
  const line = !s ? `Can’t read the hub${b.error ? `: ${b.error}` : ''}` : [waiting ? `${waiting} waiting on you` : s.overall.title, s.overall.summary].filter(Boolean).join(' · ');
  if (buildingRow.name.textContent !== title) buildingRow.name.textContent = title;
  const word = b.error ? 'Stale' : BLD_WORD[st];
  if (buildingRow.time.textContent !== word) buildingRow.time.textContent = word;
  buildingRow.time.className = `conv-time bld-word bs-${st}`;
  if (buildingRow.preview.textContent !== line) buildingRow.preview.textContent = line;
  buildingRow.preview.classList.toggle('warn', st !== 'ok' || waiting > 0);
  buildingRow.button.setAttribute('aria-label', `${title}: ${line}. Opens it.`);
  const open = workBox.open && workBox.view === 'building';
  buildingRow.button.classList.toggle('active', open);
  if (open) buildingRow.button.setAttribute('aria-current', 'true'); else buildingRow.button.removeAttribute('aria-current');
  if (buildingRow.li === cursor) return cursor.nextElementSibling;
  list.insertBefore(buildingRow.li, cursor);
  return cursor;
}

function renderBuildingHeader() {
  const slot = $('#threadAvatar');
  if (!slot.classList.contains('bld')) slot.replaceWith(Object.assign(el('span', { class: 'avatar work bld' }, icon('building')), { id: 'threadAvatar' }));
  const b = buildingState;
  const s = b?.status;
  $('#threadName').textContent = s?.hub || 'Building';
  $('#threadSub').textContent = !b?.set ? 'Your building hub’s status' : [s?.site, s && `as of ${timeAgo(s.at || b.statusAt)}`, b.error && 'can’t reach the hub now'].filter(Boolean).join(' · ');
  $('#threadSub').title = '';
}

// ---- a browser (or Beam) on a work PC: nothing to see

function showWorkPage() {
  if ($('#workPage')) return;
  document.documentElement.classList.add('work-pc');
  document.body.append(el('main', { id: 'workPage', class: 'work-page' },
    el('h1', {}, 'Beam'),
    el('p', {}, 'This is a work PC. Beam keeps it reachable so it can be looked after remotely; there is nothing to see or send from here.')));
}
