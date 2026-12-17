'use strict';
// (1.59) The audit record (server.js "the audit record", lib/audit.js): everything done through Beam to your devices,
// newest first: who did it, from which machine, to which device, what and when; a command's text and what it printed;
// and whether the record is still whole. The user, 2026-12-17: "there should be some sort of log or way to audit what
// is being done". Settings → Audit (Your Beam), and Device info's Audit (that device alone). Loaded the first time it's
// shown (index.html's auditScript).

const AUDIT_KIND_NAMES = {
  command: 'Commands', control: 'Remote control', files: 'Files', apps: 'Apps', power: 'Power, wake and ring', collect: 'Logs collected',
  phone: 'Phone notifications', access: 'Sign-ins and keys', settings: 'Settings', switch: 'Switches', beam: 'Beam itself',
};
const AUDIT_ICONS = { command: 'terminal', control: 'screen', files: 'folder', apps: 'download', power: 'power', collect: 'file', phone: 'phone', access: 'shield', settings: 'gear', switch: 'gear', beam: 'server' };
const AUDIT_DETAIL_NAMES = {
  shell: 'Shell', as: 'Ran as', chars: 'Length', code: 'Exit code', ms: 'Time', reason: 'Why', error: 'What it said', kind: 'Kind', signin: 'Sign in from afar',
  screen: 'Session', user: 'Account', live: 'Started', share: 'Folder', path: 'Path', names: 'Names', name: 'Name', to: 'To', sending: 'Sent', saved: 'Saved',
  deleted: 'In its Recycle Bin', skipped: 'Skipped', app: 'App', version: 'Version', source: 'Source', file: 'File', size: 'Size', action: 'Action', delay: 'In (seconds)',
  message: 'Message', adapters: 'Network adapters', packets: 'Packets', relays: 'Also through', host: 'Address', what: 'What', params: 'Asked for', answered: 'Answered',
  refused: 'Refused', notifications: 'Notifications', text: 'Text', phoneNotifications: 'Phone notifications', changed: 'Changed', device: 'Device', where: 'Where',
  purpose: 'For', revoked: 'Sign-ins revoked', items: 'Items', bytes: 'Size', max: 'PCs', days: 'Days', anyMachine: 'Any machine', switch: 'Switch', detail: 'Detail',
  run: 'Program', args: 'Switches', id: 'Id',
};

const auditView = {
  filters: { pc: '', kind: '', q: '' }, entries: [], more: false, loading: false, error: null, loaded: false, where: null, dlgGen: 0,
  open: new Set(), outputs: new Map(), verify: null, verifying: false, reloadTimer: 0,
};

function auditQuery(before) {
  const p = new URLSearchParams();
  const f = auditView.filters;
  if (f.pc) p.set('pc', f.pc);
  if (f.kind) p.set('kind', f.kind);
  if (f.q.trim()) p.set('q', f.q.trim());
  if (before) p.set('before', String(before));
  p.set('limit', String(before ? 100 : Math.min(500, Math.max(100, auditView.entries.length))));
  return p.toString();
}

async function auditLoad({ more = false } = {}) {
  if (auditView.loading) return;
  auditView.loading = true;
  auditView.error = null;
  if (!more) auditRedraw();
  try {
    const last = more ? auditView.entries[auditView.entries.length - 1]?.seq : null;
    const r = await apiJson(`api/audit?${auditQuery(last)}`);
    auditView.entries = more ? auditView.entries.concat(r.entries || []) : r.entries || [];
    auditView.more = Boolean(r.more);
  } catch (err) {
    auditView.error = friendlyError(err);
  }
  auditView.loading = false;
  auditView.loaded = true;
  auditRedraw();
  auditPoll();
}

// While it's shown, the first page is read again every 20 s (no event: the server doesn't tell every device of each
// entry), unless an entry is opened or older ones were loaded.
function auditPoll() {
  clearTimeout(auditView.reloadTimer);
  auditView.reloadTimer = setTimeout(() => {
    if (!auditShown()) return;
    if (!auditView.open.size && !auditView.loading && auditView.entries.length <= 100 && document.visibilityState === 'visible') auditLoad();
    else auditPoll();
  }, 20_000);
}

const auditInDialog = () => $('#genDlg')?.open && $('#genDlg').classList.contains('audit-dlg') && dialogGen === auditView.dlgGen;
const auditInSettings = () => $('#settingsDlg')?.open && settingsSection === 'audit' && !settingsQuery.trim();
const auditShown = () => (auditView.where === 'dialog' ? auditInDialog() : auditInSettings());

function auditRedraw() {
  if (auditView.where === 'dialog' && auditInDialog()) {
    const body = $('#genBody');
    const top = body.scrollTop;
    body.replaceChildren(...auditNodes());
    body.scrollTop = top;
  } else if (auditView.where === 'settings' && auditInSettings()) renderSettings();
}

// ---- one entry

const auditWhen = ms => new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const auditFrom = f => (f ? [f.node, f.user, f.ip].filter(Boolean).join(' · ') : '');

function auditValue(k, v) {
  if (v === null || v === undefined) return '—';
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (k === 'as') return v === 'system' ? 'SYSTEM' : v === 'user' ? 'the signed-in user' : String(v);
  if (k === 'shell') return { powershell: 'PowerShell', cmd: 'Command Prompt' }[v] || String(v);
  if (k === 'ms' && Number.isFinite(v)) return v >= 60e3 ? `${Math.round(v / 60e3)} min` : `${(v / 1000).toFixed(1)} s`;
  if ((k === 'size' || k === 'bytes') && Number.isFinite(v)) return formatSize(v);
  if (Array.isArray(v)) return v.map(x => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ') || '—';
  if (typeof v === 'object') return Object.entries(v).map(([a, b]) => `${a}: ${typeof b === 'object' ? JSON.stringify(b) : b}`).join(' · ');
  return String(v);
}

// The details of an entry (and of its end): a command's text in full, the rest as facts.
function auditDetails(e) {
  const out = [];
  const d = e.d || {};
  const end = e.end;
  const facts = [];
  for (const [k, v] of Object.entries(d)) {
    if (k === 'text') continue;
    facts.push([AUDIT_DETAIL_NAMES[k] || k, auditValue(k, v)]);
  }
  if (end) {
    for (const [k, v] of Object.entries(end.d || {})) {
      if (k === 'out') continue;
      facts.push([AUDIT_DETAIL_NAMES[k] || k, auditValue(k, v)]);
    }
    facts.push(['Ended', auditWhen(end.at)]);
  }
  facts.push(['Entry', `${e.seq}${end ? ` (its end: ${end.seq})` : ''} · ${new Date(e.at).toISOString()}`]);
  if (e.from?.ip || e.from?.node) facts.push(['From', auditFrom(e.from)]);
  if (typeof d.text === 'string') {
    out.push(el('div', { class: 'audit-sub' }, e.kind === 'command' ? 'The command' : 'Text'), el('pre', { class: 'logs cmd-out audit-text' }, d.text));
  }
  out.push(el('dl', { class: 'facts' }, ...facts.flatMap(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])));
  if (e.kind === 'command' && e.act === 'run') {
    const o = end?.d?.out;
    const kept = auditView.outputs.get(e.seq);
    if (kept?.text !== undefined) {
      out.push(el('div', { class: 'audit-sub' }, `What it printed${o?.cut ? ' (the first 1 MB)' : ''}`), el('pre', { class: 'logs cmd-out' }, kept.text || '(nothing)'));
    } else if (kept?.error) {
      out.push(cardInfo(kept.error));
    } else if (o?.bytes) {
      out.push(buttonRow(smallBtn(kept?.loading ? 'Loading…' : `Show what it printed (${formatSize(o.bytes)})`, () => auditOutput(e.seq), { ic: 'file', disabled: Boolean(kept?.loading) })));
    } else if (end) {
      out.push(cardInfo('It printed nothing.'));
    } else {
      out.push(cardInfo('Still running, or its end wasn’t heard (what it prints is kept as it comes).'));
    }
    if (o?.sha256) out.push(el('p', { class: 'muted small' }, `Output SHA-256 ${o.sha256}`));
    out.push(buttonRow(smallBtn('Copy the command', async () => {
      try { await navigator.clipboard.writeText(d.text || ''); toast('Copied'); } catch { toast('Copying didn’t work here', { error: true }); }
    }, { ic: 'copy' })));
  }
  return el('div', { class: 'audit-details' }, ...out);
}

async function auditOutput(seq) {
  auditView.outputs.set(seq, { loading: true });
  auditRedraw();
  try {
    const res = await api(`api/audit/${seq}/output`);
    auditView.outputs.set(seq, { text: await res.text() });
  } catch (err) {
    auditView.outputs.set(seq, { error: friendlyError(err) });
  }
  auditRedraw();
}

function auditEntry(e) {
  const self = e.pc && e.by?.id && e.pc.id === e.by.id;
  const who = e.by?.name || 'Someone';
  const open = auditView.open.has(e.seq);
  const head = el('span', { class: 'audit-who' },
    el('b', {}, self ? e.pc.name : who),
    !self && e.pc && el('span', { class: 'muted' }, ' → '), !self && e.pc && el('b', {}, e.pc.name));
  const end = e.end ? ` · ${e.end.what}` : '';
  const bad = /didn’t run to its end|not given|no answer|was stopped/.test(`${e.what} ${e.end?.what || ''}`) || (e.end?.d && Number.isFinite(e.end.d.code) && e.end.d.code !== 0);
  const toggle = () => {
    if (auditView.open.has(e.seq)) auditView.open.delete(e.seq); else auditView.open.add(e.seq);
    auditRedraw();
  };
  return el('li', { class: `audit-row${open ? ' open' : ''}` },
    el('button', { class: 'audit-line', type: 'button', 'aria-expanded': open ? 'true' : 'false', onclick: toggle },
      icon(AUDIT_ICONS[e.kind] || 'clock'),
      el('span', { class: 'audit-main' },
        el('span', { class: 'audit-top' }, head, el('span', { class: 'muted small audit-time' }, auditWhen(e.at))),
        el('span', { class: `audit-what${bad ? ' low' : ''}` }, `${e.what}${end}`),
        auditFrom(e.from) && el('span', { class: 'muted small' }, `from ${auditFrom(e.from)}`))),
    open && auditDetails(e));
}

// ---- the view (Settings → Audit, or a dialog for one device)

function auditFilters() {
  const f = auditView.filters;
  const pcs = el('select', { 'aria-label': 'Device', onchange: ev => { f.pc = ev.target.value; auditView.open.clear(); auditLoad(); } },
    el('option', { value: '' }, 'Every device'),
    ...[...devices].sort((a, b) => a.name.localeCompare(b.name)).map(d => el('option', { value: d.id, selected: d.id === f.pc }, d.name)));
  const kinds = el('select', { 'aria-label': 'Kind', onchange: ev => { f.kind = ev.target.value; auditView.open.clear(); auditLoad(); } },
    el('option', { value: '' }, 'Everything'),
    ...Object.entries(AUDIT_KIND_NAMES).map(([k, name]) => el('option', { value: k, selected: k === f.kind }, name)));
  const q = el('input', { type: 'search', placeholder: 'Words (a command’s text too)', value: f.q, 'aria-label': 'Search the audit record', autocomplete: 'off' });
  const go = () => { if (f.q !== q.value) { f.q = q.value; auditView.open.clear(); auditLoad(); } };
  q.addEventListener('keydown', ev => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
  q.addEventListener('change', go);
  return el('div', { class: 'audit-filters' }, pcs, kinds, q,
    smallBtn('Refresh', () => auditLoad(), { ic: 'refresh', disabled: auditView.loading }));
}

function auditVerifyRow() {
  const v = auditView.verify;
  const text = auditView.verifying ? 'Checking every entry…'
    : !v ? 'Each entry is chained to the one before it. Check that none was changed, taken out or put in since it was written.'
    : v.error ? `Couldn’t check: ${v.error}`
    : v.ok ? `Whole: ${v.checked} entr${v.checked === 1 ? 'y' : 'ies'}${v.first ? ` (${v.first} to ${v.last})` : ''} and ${v.outputs} command output${v.outputs === 1 ? '' : 's'} check.`
    : `Not whole: ${v.broken?.why || 'something doesn’t check'}${v.broken?.month ? ` (${v.broken.month}, line ${v.broken.line})` : ''}. ${v.checked} entr${v.checked === 1 ? 'y' : 'ies'} before it check.`;
  return [cardInfo(text, v && !v.ok && !auditView.verifying ? 'low' : ''),
    buttonRow(smallBtn(auditView.verifying ? 'Checking…' : 'Check the record', async () => {
      auditView.verifying = true;
      auditRedraw();
      try { auditView.verify = await apiJson('api/audit/verify'); } catch (err) { auditView.verify = { error: friendlyError(err) }; }
      auditView.verifying = false;
      auditRedraw();
    }, { ic: 'shield', disabled: auditView.verifying }))];
}

function auditNodes() {
  const list = auditView.entries;
  const items = list.map(auditEntry);
  const empty = !list.length && auditView.loaded && !auditView.loading && !auditView.error;
  const filtered = auditView.filters.pc || auditView.filters.kind || auditView.filters.q.trim();
  return [
    intro('Everything done through Beam to your devices: who did it, from which machine, what and when. Commands are kept with their text and what they printed. Kept a year.'),
    card(null, auditFilters()),
    auditView.error ? card(null, cardInfo(auditView.error, 'low')) : null,
    auditView.loading && !list.length ? card(null, cardInfo('Loading…')) : null,
    empty ? card(null, cardInfo(filtered ? 'Nothing matches.' : 'Nothing yet: what’s done from now on shows here.')) : null,
    list.length ? listCard(null, items, { class: 'set-rows set-list audit-list' }) : null,
    auditView.more ? buttonRow(smallBtn(auditView.loading ? 'Loading…' : 'Older', () => auditLoad({ more: true }), { disabled: auditView.loading })) : null,
    card('Is it whole?', ...auditVerifyRow()),
  ].filter(Boolean);
}

// Settings → Audit.
function auditPage() {
  if (typeof settingsQuery === 'string' && settingsQuery.trim()) return card('Audit record', cardInfo('Everything done through Beam to your devices: commands with their output, remote control, files, apps, restarts, logs collected, sign-ins approved, keys and switches.'));
  if (auditView.where !== 'settings') {
    auditView.where = 'settings';
    auditView.filters = { pc: '', kind: '', q: '' };
    auditView.entries = [];
    auditView.loaded = false;
    auditView.open.clear();
  }
  if (!auditView.loaded && !auditView.loading) setTimeout(() => auditLoad(), 0);
  return auditNodes();
}

// Device info's Audit: that device's entries (the filters can widen it).
function openAudit({ pc = '' } = {}) {
  auditView.where = 'dialog';
  auditView.filters = { pc, kind: '', q: '' };
  auditView.entries = [];
  auditView.loaded = false;
  auditView.open.clear();
  const d = pc ? deviceById(pc) : null;
  openDialog({ title: d ? `Audit: ${d.name}` : 'Audit', body: auditNodes(), wide: true, className: 'audit-dlg' });
  auditView.dlgGen = dialogGen;
  auditLoad();
}
