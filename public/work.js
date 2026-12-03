'use strict';
// ---------------------------------------------------------------- work PCs (1.46)
// The user (2026-12-03): "a beam for work part of this app, for computers like the security desktop and things like that,
// where I don't want them to be able to message or see my computers and everything but I still want to be able to
// monitor the computers and remote in"; then a separate work-only agent (a system service on each work PC), "connected to
// and controllable from the current app". A work PC sees nothing of his Beam (the server holds it to its own business);
// here: Settings → Work PCs (the PCs, the enrollment keys their installer uses, Tailscale's tag), the Work PCs row under
// All devices (opens that page), the switch in a PC's Device info, and what a browser on a work PC gets (nothing).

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
    button.addEventListener('click', () => openSettings('work'));
    workRow = { li: el('li', {}, button), button, time, preview };
  }
  const on = pcs.filter(d => d.online).length;
  const off = pcs.filter(d => !d.online);
  const line = !off.length ? `All ${pcs.length} online` : off.length === 1 ? `${off[0].name} is offline` : `${off.length} of ${pcs.length} offline`;
  if (workRow.time.textContent !== `${on}/${pcs.length}`) workRow.time.textContent = `${on}/${pcs.length}`;
  if (workRow.preview.textContent !== line) workRow.preview.textContent = line;
  workRow.preview.classList.toggle('warn', off.length > 0);
  workRow.button.setAttribute('aria-label', `Work PCs: ${line}. Opens them in Settings.`);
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

// "Add work PCs": a key for N PCs (reusable until it runs out), then what to run on each (or give ESET).
function openAddWork() {
  const count = el('input', { type: 'number', min: '1', max: '100', value: '6', class: 'num', 'aria-label': 'How many PCs' });
  const days = el('input', { type: 'number', min: '1', max: '30', value: '7', class: 'num', 'aria-label': 'Days it works' });
  const any = el('input', { type: 'checkbox' });
  const tag = workState?.tag || 'tag:work';
  const form = el('div', { class: 'work-add' },
    el('p', {}, 'Each work PC needs Tailscale (tagged ', el('code', {}, tag), ') and Beam’s work agent, which signs in with a key from here. One key can add several PCs, until it runs out.'),
    el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'How many PCs'), count),
    el('label', { class: 'set-row' }, el('span', { class: 'grow' }, 'Works for (days)'), days),
    el('label', { class: 'set-row' }, any, el('span', { class: 'grow' }, ` Also on machines without ${tag} (not recommended: anyone with the key could add a PC)`)));
  const make = el('button', { class: 'btn', type: 'button' }, 'Make the key');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  make.addEventListener('click', async () => {
    make.disabled = true;
    try {
      const k = await apiJson('api/work/enroll', jsonBody({ max: Number(count.value), days: Number(days.value), anyMachine: any.checked }));
      showWorkKey(k);
      loadWork(true);
    } catch (err) { make.disabled = false; toast(friendlyError(err), { error: true }); }
  });
  openDialog({ title: 'Add work PCs', body: [form], buttons: [cancel, make] });
}

// The key, shown this once, with the agent's install command (by hand, or as ESET's Run Command task).
async function showWorkKey(k) {
  await loadServerInfo();
  const address = (server.info?.publicUrl || BASE.href).replace(/\/$/, '');
  const command = `BeamWork.exe install --server ${address} --key ${k.key}`;
  const box = el('textarea', { class: 'work-cmd', rows: '3', readonly: '', spellcheck: 'false', 'aria-label': 'The install command' }, command);
  const copy = el('button', { class: 'btn', type: 'button', onclick: () => copyText(command, 'Copied the command') }, 'Copy the command');
  const done = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Done');
  openDialog({
    title: 'The key for your work PCs',
    wide: true,
    body: [
      el('p', {}, `For ${k.max} PC${k.max === 1 ? '' : 's'}, until ${new Date(k.expires).toLocaleString()}. It’s shown only now: copy it before closing.`),
      el('p', {}, 'On each work PC, as an administrator (or in ESET PROTECT, a Run Command task), after Tailscale is on with the tag:'),
      box,
      el('p', { class: 'muted small' }, el('a', { href: 'download/work', download: 'BeamWork.exe' }, 'Download BeamWork.exe'), ` (also at ${address}/download/work). The PC shows up under Work PCs a few seconds later.`),
    ],
    buttons: [done, copy],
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

// ---- a browser (or Beam) on a work PC: nothing to see

function showWorkPage() {
  if ($('#workPage')) return;
  document.documentElement.classList.add('work-pc');
  document.body.append(el('main', { id: 'workPage', class: 'work-page' },
    el('h1', {}, 'Beam'),
    el('p', {}, 'This is a work PC. Beam keeps it reachable so it can be looked after remotely; there is nothing to see or send from here.')));
}
