'use strict';
// ---------------------------------------------------------------- a PC's files (1.26 shared folders, 1.47 a work PC's,
// 1.52 every PC's, the full-window browser)
// 1.26: a PC's folders shared with this device, chosen only at that PC; 1.28: sort, the PC's icons, thumbnails, a preview,
// a search, whole folders; 1.47: a work PC's drives and changes. 1.52 (the user, 2026-12-04: "the file browser needs to be
// better and previews need to be better, I should be able to do that feature to all my computers, not just work ones
// too"; picks: remote control's devices, full-window browser, real previews, change files on own PCs, PC to PC): a
// window of its own over the app (the phone's Files screen: the page #files=), its places down the side (the folders
// chosen for this device, and the drives of a PC this device may control), a clickable path, back and forward, a list
// or pictures, sort, select many, a preview beside the list (videos and music played, pictures zoomed, whole texts,
// PDFs, Office files as PDFs), changes where the PC allows them (`write`), Copy here and Send to another PC.
// Loaded the first time it's opened (devices.js: openSharedFolders, startSharedPage, sharedBack); styles in files.css.

const fb = {
  device: null, page: false, gen: 0, pgen: 0, // (pgen: the preview's, apart from going places)
  roots: null,          // the PC's places: [{ id, name, drive? }] (null: being asked)
  share: null, name: '', path: '', entries: [], more: false, write: false,
  back: [], fwd: [],    // where it was: [{ share, path }]
  picked: new Map(),    // rel -> is a folder
  focus: null, anchor: null,
  filter: '', search: null, // search: { q, results (null while it runs), more }
  full: false,          // the preview over the list (narrow screens, Enter, a double click)
  shown: [],            // the entries drawn, in order
  view: null,           // { dlg, side, crumbs, list, pane, status, bar, ... }
  preview: null,        // { rel, url, media }
};
const fbLook = { view: 'list', sort: 'name', desc: false, pane: true, ...store.json('beam.sharedLook', {}) };
const fbIcons = new Map(); // device id -> Map(".pdf" | "/" -> { src, name })
const fbThumbs = new Map(); // "device|share|path|m" -> a data: URL ('' none): the last 400
const fbCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const FB_THUMBS = /\.(jpe?g|jfif|png|gif|webp|bmp|tiff?|heic|heif|avif|mp4|mov|m4v|avi|mkv|wmv|webm|mpe?g|3gp|mts|m2ts|pdf|docx?|xlsx?|pptx?)$/i;
const FB_VIDEO = /\.(mp4|m4v|mov|webm|mkv|ogv)$/i;
const FB_AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus|weba)$/i;
const FB_PICTURE = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;
const FB_COPY_MAX = 100; // (a PC takes 100 names a request)
const fbExt = name => (/\.[^./]{1,16}$/.exec(name)?.[0] || '').toLowerCase();
const fbJoin = (...parts) => parts.filter(Boolean).join('/');
const fbApi = (d, what) => `api/devices/${encodeURIComponent(d.id)}/files${what ? `/${what}` : ''}`;
const fbMore = d => Boolean(d?.can?.files2) && serverHas('shared-folders-2');
const fbStream = d => Boolean(d?.can?.stream) && serverHas('files-stream');
const fbStreamUrl = (d, rel) => `${fbApi(d, 'stream')}?share=${encodeURIComponent(fb.share)}&path=${encodeURIComponent(fb.path)}&name=${encodeURIComponent(rel)}`;
const fbWide = () => matchMedia('(min-width: 1000px)').matches;
const fbTouch = () => matchMedia('(pointer: coarse)').matches;
const fbWritable = () => Boolean(fb.share) && !fb.search && (fb.write || (fb.device?.platform === 'work' && fb.device?.can?.write));

// ---- opening and closing

async function openFiles(d, { page = false } = {}) {
  Object.assign(fb, { device: d, page, roots: null, share: null, name: '', path: '', entries: [], more: false, write: false, back: [], fwd: [], picked: new Map(), focus: null, anchor: null, filter: '', search: null, full: false });
  fbBuild();
  fbRender();
  const gen = ++fb.gen;
  let r;
  try { r = await apiJson(fbApi(d), jsonBody({})); } catch (err) { if (gen === fb.gen) fbSays(friendlyError(err)); return; }
  if (gen !== fb.gen) return;
  fb.roots = r.shares || [];
  if (fb.roots.length === 1 && !fb.roots[0].drive) return fbGo(fb.roots[0].id, '', { push: false });
  fbRender();
}

function fbBuild() {
  let dlg = $('#filesDlg');
  if (!dlg) {
    dlg = el('dialog', { id: 'filesDlg', class: 'fb', 'aria-label': 'Files' });
    document.body.append(dlg);
    dlg.addEventListener('cancel', e => { if (fb.full) { e.preventDefault(); fbCloseFull(); } });
    dlg.addEventListener('close', fbClosed);
    dlg.addEventListener('keydown', fbKeys);
  }
  const v = fb.view = { dlg };
  const close = el('button', { class: 'btn ghost fb-close', type: 'button', 'aria-label': 'Close', title: 'Close (Esc)', onclick: () => dlg.close() }, icon('x'));
  v.title = el('h2', { class: 'fb-title' });
  v.crumbs = el('nav', { class: 'fb-crumbs', 'aria-label': 'Where' });
  v.search = el('input', { type: 'search', class: 'fb-filter', placeholder: 'Show only names with…', 'aria-label': 'Show only names with (Enter: in folders below too)', enterkeyhint: 'search' });
  v.search.oninput = () => { fb.filter = v.search.value; fbDrawList(); };
  v.search.onkeydown = e => { if (e.key === 'Enter' && fbMore(fb.device) && v.search.value.trim() && fb.share) { e.preventDefault(); fbSearch(v.search.value); } };
  v.head = el('header', { class: 'fb-head' }, el('span', { class: 'avatar fb-ic' }, icon('folder')), el('div', { class: 'fb-where' }, v.title, v.crumbs), v.search, close);
  v.bar = el('div', { class: 'fb-bar', role: 'toolbar', 'aria-label': 'Files' });
  v.side = el('nav', { class: 'fb-side', 'aria-label': 'Places' });
  v.list = el('div', { class: 'fb-list', role: 'listbox', 'aria-multiselectable': 'true', tabindex: '0' });
  v.pane = el('aside', { class: 'fb-pane', 'aria-label': 'Preview' });
  v.status = el('footer', { class: 'fb-status muted small', 'aria-live': 'polite' });
  v.body = el('div', { class: 'fb-body' }, v.side, v.list, v.pane);
  dlg.replaceChildren(v.head, v.bar, v.body, v.status);
  // Files dropped on the list go into the folder shown (where changes are allowed)
  v.list.addEventListener('dragover', e => { if (fbWritable() && e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); v.list.classList.add('drop'); } });
  v.list.addEventListener('dragleave', () => v.list.classList.remove('drop'));
  v.list.addEventListener('drop', e => { v.list.classList.remove('drop'); if (!fbWritable() || !e.dataTransfer?.files?.length) return; e.preventDefault(); fbUpload([...e.dataTransfer.files]); });
  if (!dlg.open) dlg.showModal();
}

function fbClosed() {
  if ($('#filesDlg')?.open) return; // (opened again before this close came through: another PC's files now)
  fbDropPreview();
  fbThumbWork.observer?.disconnect();
  fb.gen++;
  if (fb.page) location.replace(BASE.pathname); // (the phone's screen closes as the page goes)
}

function fbSays(text) {
  const v = fb.view;
  if (!v) return;
  v.list.replaceChildren(el('div', { class: 'fb-empty' }, icon('folder', 'i big'), el('p', {}, text)));
  v.status.textContent = '';
}

// ---- going places

async function fbGo(share, path, { push = true } = {}) {
  const d = fb.device;
  const gen = ++fb.gen;
  if (fb.view) fb.view.status.textContent = 'Opening…';
  let r;
  try { r = await apiJson(fbApi(d), jsonBody({ share, path })); } catch (err) {
    if (gen !== fb.gen) return;
    toast(friendlyError(err), { error: true });
    fbRender();
    return;
  }
  if (gen !== fb.gen) return;
  if (push && (fb.share !== share || fb.path !== (r.path ?? path))) { fb.back.push({ share: fb.share, path: fb.path }); fb.fwd = []; }
  Object.assign(fb, { share, name: r.name || 'Folder', path: r.path ?? path, entries: r.entries || [], more: Boolean(r.more), write: r.write === true,
    picked: new Map(), focus: null, anchor: null, filter: '', search: null, full: false });
  if (fb.view) fb.view.search.value = '';
  fbDropPreview();
  fbRender();
  fbLoadIcons(d, fb.entries);
}

function fbBackTo(stack, other) {
  const to = stack.pop();
  if (!to) return;
  other.push({ share: fb.share, path: fb.path });
  if (!to.share) { Object.assign(fb, { share: null, path: '', entries: [], search: null, picked: new Map(), focus: null, full: false }); fbDropPreview(); fbRender(); return; }
  fbGo(to.share, to.path, { push: false });
}

function fbUp() {
  if (fb.search) { fb.search = null; fbRender(); return; }
  if (!fb.share) return;
  if (fb.path) return fbGo(fb.share, fb.path.split('/').slice(0, -1).join('/'));
  if ((fb.roots || []).length > 1) { fb.back.push({ share: fb.share, path: fb.path }); Object.assign(fb, { share: null, path: '', entries: [], picked: new Map(), focus: null }); fbDropPreview(); fbRender(); }
}

// ---- drawing

function fbRender() {
  const v = fb.view, d = fb.device;
  if (!v || !d) return;
  const root = (fb.roots || []).find(r => r.id === fb.share);
  v.title.textContent = d.name;
  const steps = fb.path ? fb.path.split('/') : [];
  const crumb = (label, onclick, last) => (last ? el('b', {}, label) : el('button', { class: 'linkish', type: 'button', onclick }, label));
  v.crumbs.replaceChildren(
    crumb(d.platform === 'work' ? 'Drives' : 'Places', () => { if (fb.share) { fb.back.push({ share: fb.share, path: fb.path }); Object.assign(fb, { share: null, path: '', entries: [], search: null, picked: new Map(), focus: null }); fbDropPreview(); fbRender(); } }, !fb.share),
    ...(fb.share ? [el('span', { class: 'muted', 'aria-hidden': 'true' }, ' › '), crumb(root?.name || fb.name, () => fbGo(fb.share, ''), !steps.length && !fb.search)] : []),
    ...steps.flatMap((s, i) => [el('span', { class: 'muted', 'aria-hidden': 'true' }, ' › '), crumb(s, () => fbGo(fb.share, steps.slice(0, i + 1).join('/')), i === steps.length - 1 && !fb.search)]),
    ...(fb.search ? [el('span', { class: 'muted', 'aria-hidden': 'true' }, ' › '), el('b', {}, `Names with “${fb.search.q}”`)] : []));
  v.search.disabled = !fb.share;
  // Places down the side
  v.side.replaceChildren(...(fb.roots || []).map(r => el('button', { class: `fb-place${r.id === fb.share ? ' on' : ''}`, type: 'button', onclick: () => fbGo(r.id, ''), title: r.name },
    icon(r.drive ? 'disk' : 'folder'), el('span', {}, r.name))));
  fbDrawBar();
  fbDrawList();
  v.dlg.classList.toggle('with-pane', fbWide() && fbLook.pane && Boolean(fb.share));
  v.dlg.classList.toggle('full', fb.full);
  if (!fb.full) fbDrawPane();
}

function fbDrawBar() {
  const v = fb.view, d = fb.device, n = fb.picked.size, one = n === 1, writable = fbWritable(), more = fbMore(d);
  const btn = (ic, label, onclick, { disabled = false, kind = 'ghost', title = label, key = null } = {}) =>
    el('button', { class: `btn small-btn ${kind}`, type: 'button', onclick, disabled, title: key ? `${title} (${key})` : title, 'aria-label': label }, icon(ic), el('span', { class: 'fb-label' }, label));
  const input = el('input', { type: 'file', multiple: true, hidden: true });
  input.onchange = () => { const list = [...input.files]; input.value = ''; if (list.length) fbUpload(list); };
  const look = changes => { Object.assign(fbLook, changes); store.setJson('beam.sharedLook', fbLook); fbRender(); };
  const sort = el('select', { class: 'fb-sort', 'aria-label': 'Sort by' },
    ...[['name', 'Name'], ['date', 'Date modified'], ['size', 'Size'], ['type', 'Type']].map(([k, t]) => el('option', { value: k, selected: fbLook.sort === k }, t)));
  sort.onchange = () => look({ sort: sort.value, desc: sort.value === 'date' });
  const targets = fbSendTargets();
  v.bar.replaceChildren(...[ // (the DOM's replaceChildren keeps a false: filtered)
    el('div', { class: 'fb-group' },
      mini('back', 'Back', () => fbBackTo(fb.back, fb.fwd), { disabled: !fb.back.length }),
      mini('next', 'Forward', () => fbBackTo(fb.fwd, fb.back), { disabled: !fb.fwd.length }),
      mini('up', 'Up (Backspace)', fbUp, { disabled: !fb.share || (!fb.path && !fb.search && (fb.roots || []).length <= 1) })),
    el('div', { class: 'fb-group' },
      btn('download', 'Copy here', fbCopyPicked, { disabled: !n || !fb.share, kind: 'primary', title: 'Copy to this device' }),
      serverHas('files-send') && targets.length > 0 && btn('send', 'Send to…', fbSendPicked, { disabled: !n || !fb.share, title: 'Send to a folder on another PC' })),
    writable && el('div', { class: 'fb-group' },
      input,
      !fb.page && btn('upload', 'Upload', () => input.click(), { title: 'Files from this device into this folder (or drop them on the list)' }), // (the Android app's screen has no file picker yet)
      btn('folder', 'New folder', () => fbMake('mkdir')),
      btn('file', 'New file', () => fbMake('new'), { title: 'A new empty text file' }),
      btn('edit', 'Rename', fbRename, { disabled: !one, key: 'F2' }),
      btn('trash', 'Delete', fbDelete, { disabled: !n, key: 'Del' })),
    el('div', { class: 'fb-group fb-end' },
      sort,
      mini(fbLook.desc ? 'down' : 'up', fbLook.desc ? 'Sorted the other way: click to turn' : 'Sorted: click to turn', () => look({ desc: !fbLook.desc })),
      more && mini(fbLook.view === 'grid' ? 'file' : 'image', fbLook.view === 'grid' ? 'Show as a list' : 'Show as pictures', () => look({ view: fbLook.view === 'grid' ? 'list' : 'grid' })),
      fbWide() && mini('expand', fbLook.pane ? 'Hide the preview' : 'Show a preview beside the list', () => look({ pane: !fbLook.pane })))].filter(Boolean));
}

function fbSort(d, list) {
  const { sort, desc } = fbLook;
  const by = sort === 'size' ? (a, b) => a.s - b.s : sort === 'date' ? (a, b) => a.m - b.m
    : sort === 'type' ? (a, b) => fbCollator.compare(fbTypeName(d, a), fbTypeName(d, b)) : () => 0;
  return [...list].sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || (by(a, b) || fbCollator.compare(a.n, b.n)) * (desc ? -1 : 1));
}

function fbTypeName(d, e) {
  const icons = fbIcons.get(d.id);
  if (e.dir) return icons?.get('/')?.name || 'Folder';
  const x = fbExt(e.n);
  return icons?.get(x)?.name || (x ? `${x.slice(1).toUpperCase()} file` : 'File');
}

function fbDrawList() {
  const v = fb.view, d = fb.device;
  if (!v) return;
  const grid = fbMore(d) && fbLook.view === 'grid';
  v.list.classList.toggle('grid', grid);
  if (!fb.share) { // the places themselves
    fb.shown = [];
    if (!fb.roots) { v.list.replaceChildren(el('p', { class: 'muted fb-note' }, `Asking ${d.name} what this device may see…`)); v.status.textContent = ''; return; }
    v.list.replaceChildren(...(fb.roots.length ? fb.roots.map(r => el('button', { class: 'fb-row fb-root', type: 'button', role: 'option', onclick: () => fbGo(r.id, '') },
      icon(r.drive ? 'disk' : 'folder', 'i big'), el('span', { class: 'fb-name' }, r.name), el('span', { class: 'muted small' }, r.drive ? 'Drive' : 'Shared with this device')))
      : [el('div', { class: 'fb-empty' }, icon('folder', 'i big'), el('p', {}, d.platform === 'windows'
        ? `Nothing on ${d.name} is open to this device. At ${d.name}: Settings → Control & sharing → Shared folders… for some folders, or let this device control it for all its drives.`
        : `Nothing on ${d.name} is open to this device.`))]));
    v.status.textContent = fb.roots.length ? plural(fb.roots.length, 'place') : '';
    return;
  }
  const all = (fb.search ? (fb.search.results || []) : fb.entries).map(e => ({ ...e, rel: fb.search ? fbJoin(e.p, e.n) : e.n }));
  const q = fb.filter.trim().toLowerCase();
  fb.shown = fbSort(d, all).filter(e => !q || e.n.toLowerCase().includes(q));
  const rows = [];
  if (fb.search && !fb.search.results) rows.push(el('p', { class: 'muted fb-note' }, `Looking for “${fb.search.q}” in every folder below this one…`));
  for (const e of fb.shown) rows.push(fbEntry(d, e, grid));
  if (!fb.shown.length && (!fb.search || fb.search.results)) {
    rows.push(el('div', { class: 'fb-empty' }, icon('folder', 'i big'), el('p', {}, fb.search ? `Nothing below has “${fb.search.q}” in its name.`
      : all.length ? 'Nothing here has those letters in its name.' : 'This folder is empty (or holds only what Beam doesn’t show: hidden files, names starting with “.”, links).')));
  }
  if (fb.search?.more || (fb.more && !fb.search)) rows.push(el('p', { class: 'muted fb-note' }, `Only the first ${all.length.toLocaleString()} are listed${fb.search ? ' (or the search stopped after a while): type more of the name' : ''}.`));
  v.list.replaceChildren(...rows);
  fbStatus();
  if (grid) requestAnimationFrame(() => fbWatchThumbs(d, v.list));
}

function fbStatus() {
  const v = fb.view;
  if (!v || !fb.share) return;
  const n = fb.picked.size, dirs = [...fb.picked.values()].filter(Boolean).length;
  let bytes = 0;
  const sizes = new Map(fb.shown.map(e => [e.rel, e.s || 0]));
  for (const rel of fb.picked.keys()) bytes += sizes.get(rel) || 0;
  v.status.textContent = [plural(fb.shown.length, 'item'), n && `${plural(n, 'selected', 'selected')} (${dirs ? `${plural(dirs, 'folder')}${n > dirs ? ` and ${formatSize(bytes)}` : ''}` : formatSize(bytes)})`,
    fbWritable() && (fb.device.platform === 'work' ? 'changes allowed (as SYSTEM)' : 'changes allowed')].filter(Boolean).join(' · ');
}

// One file or folder: a row (tick, icon, name, modified, type, size) or a tile (its thumbnail or icon, and name).
function fbEntry(d, e, grid) {
  const picked = fb.picked.has(e.rel);
  const ic = fbIconOf(d, e, grid);
  const when = e.m ? historyWhen(e.m) : '';
  const size = e.dir ? '' : formatSize(e.s);
  const box = el('input', { type: 'checkbox', class: 'fb-box', 'aria-label': `Select ${e.n}`, tabindex: '-1' });
  box.checked = picked;
  box.onclick = ev => { ev.stopPropagation(); fbPick(e.rel, box.checked ? 'add' : 'remove'); };
  const where = fb.search && el('span', { class: 'fb-where-in muted small' }, e.p ? `in ${e.p.replaceAll('/', ' › ')}` : 'here');
  const node = grid
    ? el('div', { class: `fb-tile${picked ? ' picked' : ''}${fb.focus === e.rel ? ' focus' : ''}`, role: 'option', 'aria-selected': String(picked), 'data-rel': e.rel },
      box, el('span', { class: 'fb-pic' }, ic), el('span', { class: 'fb-name' }, e.n), where)
    : el('div', { class: `fb-row${picked ? ' picked' : ''}${fb.focus === e.rel ? ' focus' : ''}`, role: 'option', 'aria-selected': String(picked), 'data-rel': e.rel },
      box, ic, el('span', { class: 'fb-name' }, e.n, where), el('span', { class: 'fb-when muted small' }, when),
      el('span', { class: 'fb-type muted small', 'data-type': e.dir ? '/' : fbExt(e.n) }, fbTypeName(d, e)), el('span', { class: 'fb-size muted small' }, size));
  node.addEventListener('click', ev => {
    if (fbTouch() && !ev.ctrlKey && !ev.shiftKey && !fb.picked.size) return fbOpen(e); // (a tap opens, as on a phone; ticks select)
    fbPick(e.rel, ev.shiftKey ? 'range' : ev.ctrlKey || ev.metaKey ? 'toggle' : 'only');
  });
  node.addEventListener('dblclick', () => fbOpen(e));
  if (grid && !e.dir && fbMore(d) && FB_THUMBS.test(e.n)) {
    const key = `${d.id}|${fb.share}|${fbJoin(fb.path, e.rel)}|${e.m}`;
    const got = fbThumbs.get(key);
    if (got) ic.replaceWith(el('img', { class: 'thumb', src: got, alt: '', loading: 'lazy', decoding: 'async' }));
    else if (got === undefined) Object.assign(node.dataset, { thumb: key });
  }
  return node;
}

function fbIconOf(d, e, big) {
  const type = e.dir ? '/' : fbExt(e.n);
  const src = fbIcons.get(d.id)?.get(type)?.src;
  if (src) return el('img', { class: 'fb-ic-img', src, alt: '', 'data-ic': type });
  const ic = icon(e.dir ? 'folder' : FB_PICTURE.test(e.n) || FB_VIDEO.test(e.n) ? 'image' : 'file', big ? 'i big' : 'i');
  ic.dataset.ic = type;
  return ic;
}

// Picking: only this one, one more or less, or everything from the last one picked to this.
function fbPick(rel, how) {
  const e = fb.shown.find(x => x.rel === rel);
  if (!e) return;
  if (how === 'only') { fb.picked = new Map([[rel, Boolean(e.dir)]]); fb.anchor = rel; }
  else if (how === 'toggle') { if (fb.picked.has(rel)) fb.picked.delete(rel); else fb.picked.set(rel, Boolean(e.dir)); fb.anchor = rel; }
  else if (how === 'add') { fb.picked.set(rel, Boolean(e.dir)); fb.anchor = rel; }
  else if (how === 'remove') fb.picked.delete(rel);
  else if (how === 'range') {
    const a = fb.shown.findIndex(x => x.rel === (fb.anchor || rel)), b = fb.shown.findIndex(x => x.rel === rel);
    const [from, to] = a <= b ? [a, b] : [b, a];
    fb.picked = new Map(fb.shown.slice(from, to + 1).map(x => [x.rel, Boolean(x.dir)]));
  }
  fb.focus = rel;
  for (const node of fb.view.list.querySelectorAll('[data-rel]')) {
    const on = fb.picked.has(node.dataset.rel);
    node.classList.toggle('picked', on);
    node.classList.toggle('focus', node.dataset.rel === rel);
    node.setAttribute('aria-selected', String(on));
    const box = node.querySelector('.fb-box');
    if (box) box.checked = on;
  }
  fb.view.list.querySelector(`[data-rel="${CSS.escape(rel)}"]`)?.scrollIntoView({ block: 'nearest' });
  fbDrawBar();
  fbStatus();
  if (fb.view.dlg.classList.contains('with-pane')) fbPaneSoon();
}

// The preview beside the list once the picking settles (a click per file while looking through them would each ask the
// PC, which answers 4 requests of a device at a time: Copy here would wait behind them).
let fbPaneTimer = null;
function fbPaneSoon() {
  clearTimeout(fbPaneTimer);
  fbPaneTimer = setTimeout(() => { if (fb.view?.dlg.open && !fb.full) fbDrawPane(); }, 250);
}

function fbOpen(e) {
  if (e.dir) return fbGo(fb.share, fbJoin(fb.path, e.rel));
  fb.focus = e.rel;
  fb.full = true;
  fb.view.dlg.classList.add('full');
  fbDrawPane();
}

function fbCloseFull() {
  fb.full = false;
  fb.view.dlg.classList.remove('full');
  if (!fb.view.dlg.classList.contains('with-pane')) fbDropPreview();
  else fbDrawPane();
  fb.view.list.focus();
}

// ---- the preview (beside the list, or over it)

function fbDropPreview() {
  const p = fb.preview;
  if (p?.media) { try { p.media.pause(); p.media.removeAttribute('src'); p.media.load(); } catch {} }
  if (p?.url) URL.revokeObjectURL(p.url);
  fb.preview = null;
  fb.view?.pane.replaceChildren();
}

async function fbDrawPane() {
  const v = fb.view, d = fb.device;
  if (!v) return;
  const files = fb.shown.filter(e => !e.dir);
  const e = fb.shown.find(x => x.rel === fb.focus);
  if (!e) { fbDropPreview(); if (fb.share) v.pane.replaceChildren(el('div', { class: 'fb-empty' }, icon('image', 'i big'), el('p', { class: 'muted' }, 'Pick a file to see it here.'))); return; }
  if (fb.preview?.rel === e.rel && fb.preview.full === fb.full) return;
  fbDropPreview();
  const gen = ++fb.pgen;
  fb.preview = { rel: e.rel, full: fb.full, url: null, media: null };
  const stage = el('div', { class: 'fb-stage' });
  const i = files.indexOf(e);
  const step = by => mini(by < 0 ? 'back' : 'next', by < 0 ? 'The one before (←)' : 'The next one (→)', () => { const n = files[i + by]; if (n) { fb.focus = n.rel; fbPick(n.rel, 'only'); fb.full = true; fbDrawPane(); } }, { disabled: !files[i + by] });
  const facts = el('dl', { class: 'fb-facts small' }, ...[['Size', e.dir ? '' : formatSize(e.s)], ['Modified', e.m ? historyWhen(e.m) : ''], ['Made', e.c ? historyWhen(e.c) : ''],
    ['Type', fbTypeName(d, e)], ['In', [fb.name, ...(fb.path ? fb.path.split('/') : []), ...(e.p ? e.p.split('/') : [])].join(' › ')]].filter(([, x]) => x).flatMap(([k, x]) => [el('dt', {}, k), el('dd', {}, x)]));
  const head = el('div', { class: 'fb-pane-head' }, fb.full && mini('back', 'Back to the folder (Esc)', fbCloseFull), el('strong', { class: 'fb-pane-name' }, e.n),
    fb.full && step(-1), fb.full && step(1),
    !e.dir && el('button', { class: 'btn small-btn primary', type: 'button', onclick: () => fbCopy([e.rel], false) }, icon('download'), el('span', { class: 'fb-label' }, 'Copy here')));
  v.pane.replaceChildren(head, stage, facts);
  if (e.dir) { stage.append(el('div', { class: 'fb-empty' }, icon('folder', 'i big'), el('p', { class: 'muted' }, 'A folder: open it to look inside.'))); return; }
  const say = text => stage.replaceChildren(el('p', { class: 'muted fb-say' }, text));
  const streams = fbStream(d);
  // Played straight from the PC, in pieces: videos, music, pictures as they are, PDFs (any size)
  if (streams && FB_VIDEO.test(e.n)) {
    const video = el('video', { controls: true, preload: 'metadata', src: fbStreamUrl(d, e.rel), class: 'fb-media' });
    video.onerror = () => { if (gen === fb.pgen) stage.append(el('p', { class: 'muted small fb-say' }, 'This browser can’t play this video’s format: copy it here to open it in an app.')); };
    fb.preview.media = video;
    return stage.replaceChildren(video);
  }
  if (streams && FB_AUDIO.test(e.n)) {
    const audio = el('audio', { controls: true, preload: 'metadata', src: fbStreamUrl(d, e.rel), class: 'fb-media' });
    fb.preview.media = audio;
    audio.onerror = () => { if (gen === fb.pgen) stage.append(el('p', { class: 'muted small fb-say' }, 'This browser can’t play this format: copy it here to play it in an app.')); };
    return stage.replaceChildren(el('div', { class: 'fb-audio' }, icon('play', 'i big'), audio));
  }
  if (streams && FB_PICTURE.test(e.n)) return stage.replaceChildren(fbZoom(fbStreamUrl(d, e.rel), e.n));
  if (streams && /\.pdf$/i.test(e.n)) {
    if (navigator.pdfViewerEnabled === false) return say('This browser can’t show a PDF here: copy it to this device to open it.');
    return stage.replaceChildren(el('iframe', { src: fbStreamUrl(d, e.rel), title: e.n, class: 'fb-pdf' }));
  }
  if (!fbMore(d)) return say('This PC can’t show previews (that needs Beam for Windows 1.20 or later): copy it here to open it.');
  say('Asking for it…');
  let res;
  try { res = await api(fbApi(d, 'preview'), jsonBody({ share: fb.share, path: fb.path, name: e.rel })); } catch (err) {
    if (gen === fb.pgen) say(err.status === 415 ? 'There’s no preview for this kind of file: copy it here to open it.' : friendlyError(err));
    return;
  }
  const kind = res.headers.get('X-Beam-Preview'), cut = res.headers.get('X-Beam-Truncated') === '1';
  const blob = await res.blob().catch(() => null);
  if (gen !== fb.pgen || !blob) return;
  if (kind === 'text') return fbText(stage, d, e, new Uint8Array(await blob.arrayBuffer()), cut, streams);
  fb.preview.url = URL.createObjectURL(blob);
  if (kind === 'pdf') {
    if (navigator.pdfViewerEnabled === false) return say('This browser can’t show a PDF here: copy it to this device to open it.');
    return stage.replaceChildren(el('iframe', { src: fb.preview.url, title: e.n, class: 'fb-pdf' }));
  }
  stage.replaceChildren(fbZoom(fb.preview.url, e.n), ...(kind === 'video' ? [el('p', { class: 'muted small fb-say' }, 'A picture from the video: copy it here to watch it.')] : []));
}

// A text: its start (the preview's 256 KB), then more pieces on request when the PC sends pieces. (A log shows its end
// first on a work PC: the preview's bytes are the file's end there.)
function fbText(stage, d, e, bytes, cut, streams) {
  let all = bytes;
  const pre = el('pre', { class: 'file-preview' });
  const filter = lineFilter(pre);
  const about = el('p', { class: 'muted small' });
  const more = el('button', { class: 'btn small-btn', type: 'button' }, 'Show more');
  const draw = () => {
    const got = decodeText(all, { cut: all.length < e.s });
    if (!got) { stage.replaceChildren(el('p', { class: 'muted fb-say' }, 'This doesn’t look like a text file: copy it here to open it in an app.')); return; }
    filter.set(got.text);
    about.textContent = `${all.length < e.s ? `The first ${formatSize(all.length)} of ${formatSize(e.s)}` : formatSize(e.s)} · ${ENCODING_NAMES[got.encoding] || got.encoding}`;
    more.hidden = !(streams && all.length < e.s && d.platform !== 'work');
  };
  more.onclick = async () => {
    more.disabled = true;
    try {
      const r = await fetch(fbStreamUrl(d, e.rel), { headers: { Range: `bytes=${all.length}-${all.length + 2 * 1024 * 1024 - 1}` }, credentials: 'same-origin' });
      if (r.status !== 206) throw new Error(`the PC answered ${r.status}`);
      const piece = new Uint8Array(await r.arrayBuffer());
      const joined = new Uint8Array(all.length + piece.length);
      joined.set(all);
      joined.set(piece, all.length);
      all = joined;
      draw();
    } catch (err) { toast(friendlyError(err), { error: true }); } finally { more.disabled = false; }
  };
  stage.replaceChildren(filter.bar, pre, el('div', { class: 'fb-more' }, about, more));
  stage.classList.add('text');
  draw();
  if (cut && !streams) more.hidden = true;
}

// A picture that zooms: the wheel (at the pointer), a pinch, dragging, and Fit / 100 % / + / −.
function fbZoom(src, alt) {
  const img = el('img', { src, alt, draggable: 'false' });
  const box = el('div', { class: 'fb-zoom' }, img);
  const z = { s: 1, x: 0, y: 0, fit: 1 };
  const apply = () => { img.style.transform = `translate(${z.x}px, ${z.y}px) scale(${z.s})`; };
  const fit = () => {
    const w = box.clientWidth || 1, h = box.clientHeight || 1, iw = img.naturalWidth || 1, ih = img.naturalHeight || 1;
    z.fit = Math.min(1, w / iw, h / ih);
    z.s = z.fit;
    z.x = (w - iw * z.s) / 2;
    z.y = (h - ih * z.s) / 2;
    apply();
  };
  const zoomAt = (k, cx, cy) => {
    const s = Math.min(16, Math.max(z.fit / 2, z.s * k));
    z.x = cx - (cx - z.x) * (s / z.s);
    z.y = cy - (cy - z.y) * (s / z.s);
    z.s = s;
    apply();
  };
  img.onload = fit;
  box.addEventListener('wheel', e => { e.preventDefault(); const r = box.getBoundingClientRect(); zoomAt(e.deltaY < 0 ? 1.2 : 1 / 1.2, e.clientX - r.left, e.clientY - r.top); }, { passive: false });
  const pts = new Map();
  let last = null;
  box.addEventListener('pointerdown', e => { box.setPointerCapture(e.pointerId); pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); last = null; });
  box.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId);
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pts.size === 1) { z.x += e.clientX - prev.x; z.y += e.clientY - prev.y; apply(); return; }
    const [a, b] = [...pts.values()];
    const dist = Math.hypot(a.x - b.x, a.y - b.y), r = box.getBoundingClientRect();
    if (last) zoomAt(dist / last, (a.x + b.x) / 2 - r.left, (a.y + b.y) / 2 - r.top);
    last = dist;
  });
  const up = e => { pts.delete(e.pointerId); last = null; };
  box.addEventListener('pointerup', up);
  box.addEventListener('pointercancel', up);
  box.addEventListener('dblclick', e => { const r = box.getBoundingClientRect(); if (z.s > z.fit * 1.01) fit(); else zoomAt(1 / z.s, e.clientX - r.left, e.clientY - r.top); });
  const tools = el('div', { class: 'fb-zoom-tools' },
    mini('shrink', 'Fit', fit), el('button', { class: 'btn small-btn ghost', type: 'button', onclick: () => zoomAt(1 / z.s, box.clientWidth / 2, box.clientHeight / 2) }, '100 %'),
    mini('zoom-out', 'Smaller', () => zoomAt(1 / 1.25, box.clientWidth / 2, box.clientHeight / 2)), mini('zoom-in', 'Bigger', () => zoomAt(1.25, box.clientWidth / 2, box.clientHeight / 2)));
  new ResizeObserver(() => { if (Math.abs(z.s - z.fit) < 0.001) fit(); }).observe(box);
  return el('div', { class: 'fb-picture' }, box, tools);
}

// ---- keys: arrows, Enter, Backspace, Delete, F2, Ctrl+A; ← → in a preview over the list

function fbKeys(e) {
  if (e.target.closest?.('input, textarea, select') || !fb.view) return;
  const files = fb.shown.filter(x => !x.dir);
  if (fb.full && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    const i = files.findIndex(x => x.rel === fb.focus), n = files[i + (e.key === 'ArrowLeft' ? -1 : 1)];
    if (n) { e.preventDefault(); fbPick(n.rel, 'only'); fbDrawPane(); }
    return;
  }
  if (fb.full) return;
  const i = fb.shown.findIndex(x => x.rel === fb.focus);
  const move = by => { const n = fb.shown[Math.max(0, Math.min(fb.shown.length - 1, (i < 0 ? -1 : i) + by))]; if (n) fbPick(n.rel, e.shiftKey ? 'range' : 'only'); };
  const cols = fb.view.list.classList.contains('grid') ? Math.max(1, Math.round(fb.view.list.clientWidth / 150)) : 1;
  if (e.key === 'ArrowDown') { e.preventDefault(); move(cols); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); move(-cols); }
  else if (cols > 1 && e.key === 'ArrowRight') { e.preventDefault(); move(1); }
  else if (cols > 1 && e.key === 'ArrowLeft') { e.preventDefault(); move(-1); }
  else if (e.key === 'Enter' && i >= 0) { e.preventDefault(); fbOpen(fb.shown[i]); }
  else if (e.key === 'Backspace') { e.preventDefault(); fbUp(); }
  else if (e.key === 'Delete' && fbWritable() && fb.picked.size) { e.preventDefault(); fbDelete(); }
  else if (e.key === 'F2' && fbWritable() && fb.picked.size === 1) { e.preventDefault(); fbRename(); }
  else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a' && fb.share) {
    e.preventDefault();
    fb.picked = new Map(fb.shown.map(x => [x.rel, Boolean(x.dir)]));
    fbDrawList();
    fbDrawBar();
  }
}

// ---- the Android app's back button (#files=): a step back inside; false at the top (the app closes the screen)
function filesBack() {
  if (!$('#filesDlg')?.open) return false;
  if ($('#genDlg')?.open) { $('#genDlg').close(); return true; }
  if (fb.full) { fbCloseFull(); return true; }
  if (fb.search) { fb.search = null; fbRender(); return true; }
  if (fb.share && (fb.path || (fb.roots || []).length > 1)) { fbUp(); return true; }
  return false;
}

// ---- searching (names with q in the folder and every folder below it: the PC looks, a few seconds at most)

async function fbSearch(text) {
  const q = text.trim();
  if (!q || !fb.share) return;
  const d = fb.device, gen = ++fb.gen;
  Object.assign(fb, { search: { q, results: null }, filter: '', picked: new Map(), focus: null });
  fb.view.search.value = '';
  fbRender();
  let r;
  try { r = await apiJson(fbApi(d, 'search'), jsonBody({ share: fb.share, path: fb.path, q })); } catch (err) {
    if (gen !== fb.gen) return;
    fb.search = null;
    fbRender();
    toast(friendlyError(err), { error: true });
    return;
  }
  if (gen !== fb.gen) return;
  fb.search = { q, results: r.results || [], more: Boolean(r.more) };
  fbRender();
  fbLoadIcons(d, fb.search.results);
}

// ---- icons and thumbnails (the PC's own)

async function fbLoadIcons(d, entries) {
  if (!fbMore(d)) return;
  let icons = fbIcons.get(d.id);
  if (!icons) fbIcons.set(d.id, (icons = new Map()));
  const wanted = [...new Set(entries.map(e => (e.dir ? '/' : fbExt(e.n))).filter(x => x && !icons.has(x)))].slice(0, 64);
  if (!wanted.length) return;
  for (const x of wanted) icons.set(x, { src: null, name: null });
  let r;
  try { r = await apiJson(fbApi(d, 'icons'), jsonBody({ exts: wanted })); } catch { for (const x of wanted) icons.delete(x); return; }
  for (const x of wanted) icons.set(x, { src: r.icons?.[x] ? `data:image/png;base64,${r.icons[x]}` : null, name: r.types?.[x] || null });
  if (fb.device !== d || !fb.view) return;
  for (const node of fb.view.list.querySelectorAll('[data-ic]')) {
    const src = icons.get(node.dataset.ic)?.src;
    if (src) node.replaceWith(el('img', { class: 'fb-ic-img', src, alt: '', 'data-ic': node.dataset.ic }));
  }
  for (const node of fb.view.list.querySelectorAll('[data-type]')) { const name = icons.get(node.dataset.type)?.name; if (name) node.textContent = name; }
  if (fbLook.sort === 'type') fbDrawList();
}

const fbThumbWork = { observer: null, queue: new Map(), busy: 0, tries: new Map() };
function fbWatchThumbs(d, list) {
  const w = fbThumbWork;
  w.observer?.disconnect();
  w.queue.clear();
  if (!('IntersectionObserver' in window)) return;
  w.observer = new IntersectionObserver(seen => {
    for (const s of seen) if (s.isIntersecting && s.target.dataset.thumb) { w.queue.set(s.target.dataset.thumb, s.target); w.observer.unobserve(s.target); }
    fbFetchThumbs(d);
  }, { root: list, rootMargin: '200px' });
  for (const node of list.querySelectorAll('[data-thumb]')) w.observer.observe(node);
}

function fbFetchThumbs(d) {
  const w = fbThumbWork;
  while (w.busy < 2 && w.queue.size) {
    const batch = [...w.queue].slice(0, 24);
    for (const [key] of batch) w.queue.delete(key);
    w.busy++;
    const share = fb.share, path = fb.path;
    const px = Math.min(256, Math.round(128 * (window.devicePixelRatio || 1)));
    const show = (node, src) => { const ic = node.querySelector('.fb-pic > :first-child'); if (ic && src) ic.replaceWith(el('img', { class: 'thumb', src, alt: '', decoding: 'async' })); };
    apiJson(fbApi(d, 'thumbs'), jsonBody({ share, path, names: batch.map(([, node]) => node.dataset.rel), px })).then(r => {
      for (const [key, node] of batch) {
        const rel = node.dataset.rel, got = r.thumbs?.[rel];
        if (got) { fbThumbs.set(key, `data:image/jpeg;base64,${got}`); show(node, fbThumbs.get(key)); } else if (r.none?.includes(rel) || (w.tries.get(key) || 0) >= 1) fbThumbs.set(key, '');
        else { w.tries.set(key, 1); if (share === fb.share && path === fb.path) w.queue.set(key, node); }
      }
      while (fbThumbs.size > 400) fbThumbs.delete(fbThumbs.keys().next().value);
    }).catch(() => {}).finally(() => { w.busy--; if (share === fb.share && path === fb.path) fbFetchThumbs(d); });
  }
}

// ---- copying here (the PC sends them to this device, as it sends anything; a folder as a .zip)

function fbCopyPicked() { fbCopy([...fb.picked.keys()], [...fb.picked.values()].some(Boolean)); }

async function fbCopy(names, folders) {
  const d = fb.device, { share, path } = fb;
  if (!names.length) return;
  let n = 0, failed = null;
  const skipped = [];
  for (let i = 0; i < names.length; i += FB_COPY_MAX) {
    let r;
    try { r = await apiJson(fbApi(d, 'copy'), jsonBody({ share, path, names: names.slice(i, i + FB_COPY_MAX) })); } catch (err) {
      if (!n && !skipped.length) { toast(friendlyError(err), { error: true }); return; }
      failed = { err, left: names.length - i };
      break;
    }
    n += r.sending || 0;
    skipped.push(...(r.skipped || []));
  }
  const some = skipped.slice(0, 5).map(s => `${s.n} (${s.why})`).join(', ') + (skipped.length > 5 ? `, and ${skipped.length - 5} more` : '');
  const left = skipped.length ? `${n ? ' (' : ': '}left out: ${some}${n ? ')' : ''}` : '';
  if (n && d.platform === 'work' && typeof watchWorkCopies === 'function') watchWorkCopies(d, names); // (1.47) no conversation: downloaded here
  toast((n ? `${d.name} is sending ${plural(n, 'file')}: ${d.platform === 'work' ? 'they download here as they arrive' : 'they arrive in your conversation with it'}${left}.${folders ? ' Folders come as .zip files.' : ''}` : `${d.name} sent nothing${left}.`)
    + (failed ? ` ${plural(failed.left, 'other one')} didn’t go: ${friendlyError(failed.err)}` : ''), { ms: 6000, error: !n || Boolean(failed) });
}

// ---- changes (where the PC allows them: a work PC; a PC this device may control)

async function fbUpload(list) {
  const d = fb.device, { share, path } = fb;
  if (!fbWritable()) return;
  toast(`Sending ${plural(list.length, 'file')} to ${d.name}…`, { ms: 4000 });
  const ids = [];
  try {
    for (const f of list) {
      const r = await apiJson(`api/file?name=${encodeURIComponent(f.name)}&to=${encodeURIComponent(d.id)}&put=1`, { method: 'PUT', body: f, headers: { 'Content-Type': 'application/octet-stream' } });
      ids.push(r.id);
    }
    const r = await apiJson(fbApi(d, 'put'), jsonBody({ share, path, items: ids }));
    const skipped = r.skipped || [];
    toast(`${plural(r.saved || 0, 'file')} saved on ${d.name}${skipped.length ? ` (not: ${skipped.slice(0, 3).map(s => `${s.n}: ${s.why}`).join(', ')})` : ''}`, { error: !r.saved });
  } catch (err) { toast(friendlyError(err), { error: true }); } finally {
    for (const id of ids) api(`api/items/${id}`, { method: 'DELETE' }).catch(() => {});
    if (fb.device === d && fb.share === share && fb.path === path) fbGo(share, path, { push: false });
  }
}

// A name asked for in a small dialog: resolves it, or null.
function fbAskName(title, label, value, confirm) {
  return new Promise(resolve => {
    const input = el('input', { type: 'text', maxlength: '255', value, spellcheck: 'false', 'aria-label': label });
    let done = false;
    const go = el('button', { class: 'btn primary', type: 'button', onclick: () => { if (!input.value.trim()) return input.focus(); done = true; resolve(input.value.trim()); $('#genDlg').close(); } }, confirm);
    const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
    input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go.click(); } };
    openDialog({ title, body: [el('label', { class: 'field' }, el('span', { class: 'field-label' }, label), input)], buttons: [cancel, go], onClose: () => { if (!done) resolve(null); } });
    requestAnimationFrame(() => { input.focus(); const dot = value.lastIndexOf('.'); input.setSelectionRange(0, dot > 0 ? dot : value.length); });
  });
}

async function fbMake(what) {
  const d = fb.device, { share, path } = fb;
  const name = await fbAskName(what === 'mkdir' ? 'New folder' : 'New file', 'Name', what === 'mkdir' ? 'New folder' : 'New Text Document.txt', 'Make it');
  if (!name) return;
  try {
    await apiJson(fbApi(d, what), jsonBody({ share, path, name }));
    toast(`${name} made on ${d.name}`);
    fbGo(share, path, { push: false });
  } catch (err) { toast(friendlyError(err), { error: true }); }
}

async function fbRename() {
  const d = fb.device, { share, path } = fb;
  const [rel] = [...fb.picked.keys()];
  if (!rel) return;
  const to = await fbAskName(`Rename ${rel}`, 'New name', rel, 'Rename');
  if (!to || to === rel) return;
  try {
    await apiJson(fbApi(d, 'rename'), jsonBody({ share, path, name: rel, to }));
    toast(`Renamed to ${to}`);
    fbGo(share, path, { push: false });
  } catch (err) { toast(friendlyError(err), { error: true }); }
}

async function fbDelete() {
  const d = fb.device, { share, path } = fb;
  const names = [...fb.picked.keys()];
  if (!names.length) return;
  const ok = await confirmDialog({
    title: `Delete ${names.length === 1 ? names[0] : plural(names.length, 'item')} on ${d.name}?`,
    text: `${names.length === 1 ? 'It goes' : 'They go'} to ${d.name}’s Recycle Bin${d.platform === 'work' ? ' (as SYSTEM: an administrator there can put them back)' : ', where they can be put back'}.`,
    confirm: 'Delete', danger: true,
  });
  if (!ok) return;
  try {
    const r = await apiJson(fbApi(d, 'delete'), jsonBody({ share, path, names }));
    const skipped = r.skipped || [];
    toast(`${plural(r.deleted || 0, 'item')} in ${d.name}’s Recycle Bin${skipped.length ? ` (not: ${skipped.slice(0, 3).map(s => `${s.n}: ${s.why}`).join(', ')})` : ''}`, { error: !r.deleted });
  } catch (err) { toast(friendlyError(err), { error: true }); }
  fbGo(share, path, { push: false });
}

// ---- PC to PC: the picked files straight into a folder on another PC (never between two work PCs)

function fbSendTargets() {
  const d = fb.device;
  if (!d) return [];
  return devices.filter(x => x.id !== d.id && x.id !== me.id && x.online && x.can?.write && !(d.work && x.work));
}

async function fbSendPicked() {
  const d = fb.device, { share, path } = fb;
  const names = [...fb.picked.keys()];
  const targets = fbSendTargets();
  if (!names.length || !targets.length) return;
  const pick = { device: null, roots: [], share: null, path: '', name: '', entries: [] };
  const body = el('div', { class: 'fb-dest' });
  const go = el('button', { class: 'btn primary', type: 'button', disabled: true }, icon('send'), 'Send here');
  const cancel = el('button', { class: 'btn ghost', type: 'button', onclick: () => $('#genDlg').close() }, 'Cancel');
  const list = items => el('div', { class: 'fb-dest-list' }, ...items);
  const row = (ic, label, onclick, sub) => el('button', { class: 'fb-row fb-root', type: 'button', onclick }, icon(ic), el('span', { class: 'fb-name' }, label), sub && el('span', { class: 'muted small' }, sub));
  const draw = () => {
    go.disabled = !pick.share;
    if (!pick.device) { body.replaceChildren(el('p', { class: 'muted small' }, `To which PC? (${plural(names.length, 'item')} from ${d.name})`), list(targets.map(t => row(t.platform === 'work' ? 'server' : 'monitor', t.name, () => open(t), t.work ? 'Work PC' : '')))); return; }
    const steps = pick.path ? pick.path.split('/') : [];
    const crumbs = el('nav', { class: 'fb-crumbs' }, el('button', { class: 'linkish', type: 'button', onclick: () => { pick.device = null; pick.share = null; draw(); } }, 'PCs'),
      el('span', { class: 'muted' }, ' › '), el('button', { class: 'linkish', type: 'button', onclick: () => { pick.share = null; draw(); } }, pick.device.name),
      ...(pick.share ? [el('span', { class: 'muted' }, ' › '), el('button', { class: 'linkish', type: 'button', onclick: () => into(pick.share, '') }, pick.name)] : []),
      ...steps.flatMap((s, i) => [el('span', { class: 'muted' }, ' › '), el('button', { class: 'linkish', type: 'button', onclick: () => into(pick.share, steps.slice(0, i + 1).join('/')) }, s)]));
    const items = !pick.share ? pick.roots.map(r => row(r.drive ? 'disk' : 'folder', r.name, () => into(r.id, '')))
      : pick.entries.filter(e => e.dir).map(e => row('folder', e.n, () => into(pick.share, fbJoin(pick.path, e.n))));
    body.replaceChildren(crumbs, list(items.length ? items : [el('p', { class: 'muted small' }, pick.share ? 'No folders inside: send it here.' : `Nothing on ${pick.device.name} is open to this device.`)]));
  };
  const open = async t => {
    pick.device = t;
    body.replaceChildren(el('p', { class: 'muted' }, `Asking ${t.name}…`));
    try { pick.roots = (await apiJson(fbApi(t), jsonBody({}))).shares || []; } catch (err) { toast(friendlyError(err), { error: true }); pick.device = null; }
    pick.share = null;
    draw();
  };
  const into = async (s, p) => {
    try {
      const r = await apiJson(fbApi(pick.device), jsonBody({ share: s, path: p }));
      Object.assign(pick, { share: s, path: r.path ?? p, name: r.name || 'Folder', entries: r.entries || [] });
      if (!r.write && pick.device.platform !== 'work') toast(`This device may not change files on ${pick.device.name}: only the devices that may control it`, { error: true });
    } catch (err) { toast(friendlyError(err), { error: true }); }
    draw();
  };
  go.onclick = async () => {
    go.disabled = true;
    try {
      const r = await apiJson(fbApi(d, 'send'), jsonBody({ share, path, names, to: { device: pick.device.id, share: pick.share, path: pick.path } }));
      $('#genDlg').close();
      toast(`${d.name} is sending ${plural(r.sending || 0, 'item')} to ${pick.device.name}${r.skipped?.length ? ` (not: ${r.skipped.slice(0, 3).map(s => s.n).join(', ')})` : ''}: you’ll see when each is there.`, { ms: 6000 });
    } catch (err) { go.disabled = false; toast(friendlyError(err), { error: true }); }
  };
  openDialog({ title: 'Send to another PC', className: 'fb-dest-dlg', body: [body], buttons: [cancel, go] });
  draw();
}

// A file sent PC to PC arrived and was put there (or not): the `files-sent` event.
function onFilesSent(x) {
  if (!x?.name) return;
  toast(x.ok ? `${x.name} is on ${x.to} now` : `${x.name} didn’t reach ${x.to}: ${x.why || 'not saved'}`, { error: !x.ok, ms: 5000 });
}

// ---- the page of its own (index.html#files=<PC id>: the Android app's Files screen): the browser, and nothing of the
// chat app. Who this is comes from the server (`you`, kept in memory only); closing the browser leaves the page.

async function filesPage(id) {
  document.documentElement.classList.add('files-mode');
  const stored = store.get('beam.deviceId');
  me.id = DEVICE_ID.test(stored || '') ? stored : randomId(12);
  me.name = cleanName(store.get('beam.device')) || defaultName();
  const says = text => openDialog({ title: 'Files', body: [el('p', {}, text)], buttons: [el('button', { class: 'btn primary', type: 'button', onclick: () => $('#genDlg').close() }, 'Close')], onClose: how => { if (how !== 'replaced') location.replace(BASE.pathname); } });
  onUnauthorized = () => says('This page isn’t signed in any more: close it and open Files again.');
  onMoved = () => says('Beam has moved to another address: close this and open it again from the app.');
  adoptIdentity = you => { if (DEVICE_ID.test(you || '')) me.id = you; return false; };
  bindDialogs();
  window.addEventListener('hashchange', () => location.reload());
  let d;
  try {
    const [info, list, settings] = await Promise.all([apiJson('api/info'), apiJson('api/devices'), apiJson('api/settings').catch(() => null)]);
    server.features = new Set(info.features || []);
    server.api = info.api || 2;
    if (DEVICE_ID.test(list.you || '')) me.id = list.you;
    setDevices(list.devices || []);
    const mine = devices.find(x => x.id === me.id);
    if (typeof applyLook === 'function') applyLook(mine?.settings?.appearance || settings?.appearance || null);
    d = devices.find(x => x.id === id);
  } catch (err) {
    if (err.status !== 401) says(friendlyError(err));
    return;
  }
  if (!d) return says('That PC isn’t one of this Beam’s devices any more.');
  if (!canBrowseShared(d)) return says(!d.online ? `${d.name} is offline: its files show when it’s back.` : `${d.name} doesn’t share files with this device (that needs Beam for Windows 1.18 or later).`);
  openFiles(d, { page: true });
  const es = new EventSource('api/events?mode=foreground');
  es.addEventListener('files-sent', e => { try { onFilesSent(JSON.parse(e.data)); } catch {} });
  es.addEventListener('devices', e => { try { setDevices(JSON.parse(e.data).devices || []); } catch {} });
}
