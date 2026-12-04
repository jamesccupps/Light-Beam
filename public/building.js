'use strict';
// ---------------------------------------------------------------- the Building row's view (1.51)
// Loaded by work.js (withBuilding) the first time the Building view, the #work page's summary or Settings → Work PCs
// → Building is shown; the row and the status (loadBuilding, buildingState) are work.js's. The server: GET/PUT/DELETE
// /api/building.

const bldWord = (st, word) => el('span', { class: `bld-word bs-${st}` }, word || BLD_WORD[st] || '?');

function renderBuilding(box) {
  loadBuilding();
  box.setAttribute('aria-label', 'Building');
  const s = buildingState?.status;
  const bar = el('div', { class: 'inbox-bar work-bar' },
    s?.link && smallBtn('Open the hub', () => openLink(s.link), { ic: 'open' }),
    smallBtn('Refresh', () => loadBuilding(true), { kind: 'ghost', ic: 'refresh' }),
    smallBtn('Hub settings…', () => openSettings('work'), { kind: 'ghost', ic: 'gear', title: 'The hub’s feed address and key (Settings → Work PCs)' }));
  box.replaceChildren(bar, ...buildingBody(buildingState, true));
}

// The overall state, what's waiting on you, and the tiles. links: false on the #work page (its links go nowhere).
function buildingBody(b, links) {
  if (!b) return [el('p', { class: 'muted small' }, 'Loading…')];
  if (!b.set) {
    return [el('div', { class: 'thread-empty inbox-empty' }, icon('building', 'i big'), el('strong', {}, 'Not connected'),
      el('span', { class: 'muted small' }, 'Settings → Work PCs → Building: your hub’s status feed address and key.'))];
  }
  const s = b.status;
  const out = [];
  const why = b.error || b.failed;
  if (why) out.push(el('p', { class: 'set-info small warn' }, `Can’t read the hub now: ${why}${s && b.statusAt ? `. What it said ${timeAgo(b.statusAt)}:` : '.'}`));
  if (!s) return out;
  const o = s.overall;
  const c = s.counts || {};
  const open = (label, href, cls) => (links && href ? el('button', { class: `linkish ${cls}`, type: 'button', onclick: () => openLink(href) }, label) : el('strong', {}, label));
  out.push(el('div', { class: `work-card bld-overall bs-${o.state}` },
    el('div', { class: 'bld-head' }, bldWord(o.state), el('strong', {}, o.title || s.hub || 'The hub')),
    o.summary && el('span', {}, o.summary),
    el('span', { class: 'muted small' }, [s.at && `As of ${timeAgo(s.at)}`, `${bldWaiting(s)} waiting on you`, c.snoozed ? `${c.snoozed} acknowledged or snoozed` : null].filter(Boolean).join(' · '))));
  if (s.attention.length) {
    out.push(el('div', { class: 'work-card bld-waiting' }, el('h4', {}, 'Waiting on you'),
      el('ul', { class: 'bld-list' }, ...s.attention.map(a => el('li', {}, bldWord(a.state),
        el('span', {}, open(a.title, a.link, ''), ' ', el('span', { class: 'muted small' }, [a.where, a.detail, a.at && timeAgo(a.at)].filter(Boolean).join(' · '))))))));
  }
  out.push(el('div', { class: 'bld-tiles' }, ...s.tiles.map(t => {
    const kids = [el('span', { class: 'bld-tile-top' }, el('strong', {}, t.label), bldWord(t.state, t.word)), t.detail && el('span', { class: 'muted small' }, t.detail)];
    return links && t.link ? el('button', { class: `bld-tile bs-${t.state}`, type: 'button', title: `${t.label} on the hub`, onclick: () => openLink(t.link) }, ...kids)
      : el('div', { class: `bld-tile bs-${t.state}` }, ...kids);
  })));
  return out;
}

// On top of the #work page: one line, opened when something needs a look.
function buildingOnPage() {
  const b = buildingState;
  if (!b?.set) return [];
  const s = b.status;
  const st = b.error ? 'unknown' : s?.overall?.state || 'unknown';
  const waiting = bldWaiting(s);
  return [el('details', { class: 'work-card bld-page', ...((st !== 'ok' || waiting > 0) && { open: true }) },
    el('summary', {}, bldWord(st, b.error ? 'Stale' : null), el('strong', {}, s?.hub || 'Building'),
      el('span', { class: 'muted small' }, !s ? 'can’t read the hub' : waiting ? `${waiting} waiting on you` : s.overall.summary || s.overall.title || '')),
    ...buildingBody(b, false))];
}

// Settings → Work PCs → Building
function buildingCard() {
  if (!serverHas('building')) return null;
  const b = buildingState;
  if (!b) { loadBuilding(); return card('Building', cardInfo('Loading…')); }
  if (!b.set) {
    return listCard('Building', [el('li', { class: 'set-row' },
      el('span', { class: 'grow muted small' }, 'Your building hub’s own status as a row under All devices: its overall state, each tile and the alerts waiting on you. Beam reads it only while you look.'),
      smallBtn('Connect…', () => openBuildingSetup(null)))]);
  }
  return listCard('Building', [el('li', { class: 'set-row' },
    el('span', { class: 'grow' }, el('strong', {}, b.status?.hub || 'The hub'),
      el('span', { class: 'muted small' }, ` · ${b.url} · key ${b.key}${b.by ? ` · connected on ${b.by}` : ''}`),
      b.error && el('span', { class: 'small warn' }, ` · ${b.error}`)),
    smallBtn('Change…', () => openBuildingSetup(b), { kind: 'ghost' }),
    smallBtn('Remove', removeBuilding, { kind: 'ghost' }))]);
}

function openBuildingSetup(b) {
  const url = el('input', { type: 'url', maxlength: '500', value: b?.url || '', placeholder: 'http://hub:8090/api/status', 'aria-label': 'The feed address', spellcheck: 'false', autocomplete: 'off' });
  const key = el('input', { type: 'password', maxlength: '200', value: '', placeholder: b ? 'Empty: keep the key set' : 'The key the hub showed', 'aria-label': 'The key', spellcheck: 'false', autocomplete: 'off' });
  const go = el('button', { class: 'btn', type: 'button' }, b ? 'Save' : 'Connect');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  go.addEventListener('click', async () => {
    if (!url.value.trim()) { url.focus(); return; }
    if (!b && !key.value.trim()) { key.focus(); return; }
    go.disabled = true;
    try {
      const d = await apiJson('api/building', jsonBody({ url: url.value.trim(), ...(key.value.trim() && { key: key.value.trim() }) }, 'PUT'));
      buildingState = { ...d, got: Date.now() };
      $('#genDlg').close();
      toast(`Connected to ${d.status?.hub || 'the hub'}`);
      renderSidebar();
      if ($('#settingsDlg').open) renderSettings();
    } catch (err) { go.disabled = false; toast(friendlyError(err), { error: true }); }
  });
  openDialog({
    title: b ? 'The Building row' : 'Connect the Building row',
    body: [
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, 'The feed address'), url),
      el('label', { class: 'field' }, el('span', { class: 'field-label' }, 'The key'), key),
      el('p', { class: 'muted small' }, 'Both are on the hub, where it makes its status feed key. Beam asks the hub once to check them, keeps the key on its server, and never shows it again or puts it in its log.'),
    ],
    buttons: [cancel, go],
  });
}

async function removeBuilding() {
  const ok = await confirmDialog({ title: 'Remove the Building row?', text: 'Beam forgets the hub’s address and key. The key itself works until you turn it off on the hub.', confirm: 'Remove', danger: true });
  if (!ok) return;
  try {
    await api('api/building', { method: 'DELETE' });
    buildingState = { set: false, got: Date.now() };
    renderSidebar();
    renderSettings();
  } catch (err) { toast(friendlyError(err), { error: true }); }
}
