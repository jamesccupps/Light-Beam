'use strict';
// Starts Beam: identity, the cached history (instant, and readable offline), then the server.

// Every dialog's × closes it, and so does a click on the dimmed area around it (not a sign-in approval: Esc there means
// "decide later"). Both ends of the click count: a text selection dragged out of the dialog doesn't close it. (1.17:
// the remote control viewer's page binds these too: its Picture panel's × did nothing there.)
function bindDialogs() {
  for (const b of $$('[data-close]')) b.addEventListener('click', () => b.closest('dialog').close());
  for (const dlg of $$('dialog.dlg')) {
    if (dlg.id === 'approveDlg') continue;
    const outside = e => {
      const r = dlg.getBoundingClientRect();
      return e.target === dlg && (e.clientX < r.left || e.clientX >= r.right || e.clientY < r.top || e.clientY >= r.bottom);
    };
    let downOutside = false;
    dlg.addEventListener('pointerdown', e => { downOutside = outside(e); });
    dlg.addEventListener('click', e => { if (downOutside && outside(e)) dlg.close(); downOutside = false; });
  }
}

function bindUI() {
  const box = $('#text');
  box.addEventListener('input', onComposerInput);
  box.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.ctrlKey || e.metaKey || (FINE_POINTER.matches && !e.shiftKey)) { e.preventDefault(); sendComposer(); }
  });
  $('#sendBtn').addEventListener('click', sendComposer);
  $('#attachBtn').addEventListener('click', attachFiles);
  $('#fileInput').addEventListener('change', e => { sendFiles(e.target.files); e.target.value = ''; });
  $('#folderInput').addEventListener('change', e => { onFolderPicked(e.target.files); e.target.value = ''; });
  $('#pasteBtn').hidden = HOST ? !hostHas('clipboard') : !(navigator.clipboard && (navigator.clipboard.read || navigator.clipboard.readText));
  $('#pasteBtn').addEventListener('click', pasteAndSend);
  // (Windows app 1.10) The ♥: Beam Family in a window of the app's own rather than the browser.
  $('#familyLink').addEventListener('click', e => { if (hostHas('family')) { e.preventDefault(); hostDo('openFamily'); } });
  $('#sitesBtn').addEventListener('click', openSites); // (1.31) the web pages on the tailnet

  const thread = $('#thread');
  thread.addEventListener('scroll', onThreadScroll, { passive: true });
  thread.addEventListener('focus', e => { if (e.target === thread) moveFocus(null, -1); });
  thread.addEventListener('click', e => {
    const a = e.target.closest('a[href]');
    if (a && HOST && !a.hasAttribute('download')) { e.preventDefault(); openLink(a.href); }
  });
  $('#newPill').addEventListener('click', () => { scrollToBottom(true); scheduleCheckRead(); });
  // (2026-10-28, audit 2026-10-11) One Tab stop for the thread (thread.js syncRoving): the message focused last, whose
  // own buttons and links join the Tab order while it has focus.
  thread.addEventListener('focusin', e => {
    const msg = e.target.closest('.msg[data-id]');
    if (!msg) return;
    if (view.roving !== msg.dataset.id) { view.roving = msg.dataset.id; syncRoving(); }
    for (const c of msg.querySelectorAll(TAB_STOPS)) c.tabIndex = 0;
  });
  thread.addEventListener('focusout', e => {
    const msg = e.target.closest('.msg[data-id]');
    if (msg && !msg.contains(e.relatedTarget)) for (const c of msg.querySelectorAll(TAB_STOPS)) c.tabIndex = -1;
  });
  // (2026-10-28, audit 2026-10-11) The "New messages" pill and the toast stay above the composer, however tall it grows.
  new ResizeObserver(() => document.documentElement.style.setProperty('--composer-h', `${$('#composer').offsetHeight}px`)).observe($('#composer'));
  document.addEventListener('paste', onPaste);
  document.addEventListener('copy', onCopy);
  document.addEventListener('keydown', onKeydown);
  bindDragAndDrop();
  bindMenu();
  bindLightbox();
  bindPicking();
  bindSettings();
  setInterval(() => checkWebFiles(), 30 * 60e3); // (also while hidden: then it reloads at once, unseen)
  bindGallery();

  $('#backBtn').addEventListener('click', () => (gallery.open ? closeGalleryByUser() : history.state?.conv ? history.back() : showList()));
  window.addEventListener('popstate', e => { if (!galleryPopState(e) && !e.state?.conv && NARROW.matches) showList(); });
  NARROW.addEventListener('change', () => {
    if (!NARROW.matches) { $('#app').classList.remove('in-thread'); if (paired) openConv(current, { push: false }); }
    layoutLock();
  });
  $('#threadMenuBtn').addEventListener('click', e => threadMenu(e.currentTarget));
  $('#threadSearchBtn').addEventListener('click', openThreadSearch);
  $('#pinnedBtn').addEventListener('click', togglePinnedView);

  $('#searchBtn').addEventListener('click', () => ($('#sideSearch').hidden ? openSearch() : closeSearch()));
  $('#searchInput').addEventListener('input', runSearch);
  $('#searchInput').addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); closeSearch(); }
    if (e.key === 'Enter') { e.preventDefault(); $('#searchResults .search-hit')?.click(); }
  });
  $('#searchClose').addEventListener('click', closeSearch);
  $('#threadSearchInput').addEventListener('input', runFind);
  $('#threadSearchInput').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); runFind.flush(); stepFind(e.shiftKey ? 1 : -1); }
    if (e.key === 'Escape') { e.preventDefault(); closeThreadSearch(); $('#text').focus(); }
  });
  $('#threadSearchPrev').addEventListener('click', () => stepFind(-1));
  $('#threadSearchNext').addEventListener('click', () => stepFind(1));
  $('#threadSearchClose').addEventListener('click', closeThreadSearch);

  $('#pairBtn').addEventListener('click', openPairDialog);
  $('#settingsBtn').addEventListener('click', () => openSettings());
  $('#meBtn').addEventListener('click', async () => { await openSettings('general'); $('#set-general input[type=text]')?.focus(); });
  bindDialogs();

  $('#copyAddressBtn').addEventListener('click', () => copyText($('#pairAddress').textContent, 'Address copied'));
  $('#pairLinkBox').addEventListener('toggle', () => { if ($('#pairLinkBox').open) showPairingLink(); });
  $('#copyLinkBtn').addEventListener('click', () => copyText($('#pairLink').value, 'Link copied'));
  $('#copyLinuxBtn').addEventListener('click', () => copyText($('#linuxCmd').value, 'Command copied')); // (1.22)
  $('#newLinkBtn').addEventListener('click', showPairingLink);
  $('#pairDlg').addEventListener('close', () => clearInterval(pairExpiryTimer));
  $('#approveForm').addEventListener('submit', e => {
    e.preventDefault();
    const code = $('#approveInput').value.trim();
    if (!code) return;
    $('#approveInput').value = '';
    $('#pairDlg').close();
    lookUpApproval(code, { typed: true });
  });

  $('#approveBtn').addEventListener('click', () => answerApproval('approve'));
  $('#denyBtn').addEventListener('click', () => answerApproval('deny'));
  $('#approveType').addEventListener('input', syncApproveButton); // (a move: its code typed in)
  $('#approveDlg').addEventListener('cancel', e => {
    // Esc = decide later: the request stays open (it can still be approved by its code).
    e.preventDefault();
    approving = null;
    showNextApproval();
  });

  $('#lockForm').addEventListener('submit', submitKey);
  $('#newCodeBtn').addEventListener('click', () => { renewals = 0; setLockMessage(''); layoutLock(); startLoginLoop(); });
  $('#showQrBtn').addEventListener('click', () => { showQrOnPhone = true; layoutLock(); });

  $('#toastAction').addEventListener('click', () => { const fn = toastAction; hideToast(); fn?.(); });

  navigator.serviceWorker?.addEventListener('message', e => {
    const m = e.data || {};
    if (m.type === 'open' && paired) { openConv(m.conv || 'all'); if (m.itemId) revealItem(m.itemId); }
    if (m.type === 'approve' && paired && m.code) lookUpApproval(m.code);
  });

  document.addEventListener('visibilitychange', onVisibility);
  document.addEventListener('resume', () => { if (paired && !document.hidden) goForeground(); });
  window.addEventListener('online', () => { if (paired) reconnectNow(); else if (!$('#lock').hidden) startLoginLoop(); });
  window.addEventListener('offline', () => net.fail());
  window.addEventListener('pageshow', () => { leaving = false; });
  window.addEventListener('hashchange', () => {
    if (/^#(remote|vnc)=/.test(location.hash)) location.reload(); // (the viewers: remote.js, vnc.js)
    else if (/^#device=/.test(location.hash)) openDeviceLink(); // (1.48)
  });
  window.addEventListener('pagehide', () => {
    leaving = true;
    if (pendingLogin) withdrawLogin(true);
    flushDeletes();
    cache.flushPending();
  });
  net.listeners.add((state, was) => {
    setStatus();
    renderBanner();
    for (const entry of outbox.values()) patchOutboxRow(entry);
    if (state === 'online' && was !== 'online') flushOutbox();
    if (!devicesKnown) { renderSidebar(); for (const refresh of [...devicePickers]) refresh(); } // "Loading…" vs "offline"
  });
  runClocks();
}

// Relative times ("5 min ago") stay fresh while Beam is on screen; only text that changed is touched. A hidden
// page runs no timer for them at all, and catches up when it's shown again.
let clockTimer = null;
function runClocks() {
  clearInterval(clockTimer);
  clockTimer = document.hidden ? null : setInterval(() => { if (paired) { renderSidebar(); renderHeader(); if (phone.open) renderPhone(); if (inboxOpen()) renderInbox(); if (typeof workOpen === 'function' && workOpen()) renderWork(); } }, 60000);
}

function onThreadScroll() {
  const box = $('#thread');
  // (1.35.2) The event of scrollToBottom's own scroll comes a frame later: a picture sized meanwhile (the thread taller)
  // must not unpin it (it opened ~400 px above its newest message): it follows the content down instead.
  const own = view.pinnedBottom && view.autoTop !== null && Math.abs(box.scrollTop - view.autoTop) < 1;
  view.autoTop = null;
  if (own) {
    if (!atBottom(box)) scrollToBottom();
    scheduleCheckRead();
    return;
  }
  view.pinnedBottom = atBottom(box);
  if (view.pinnedBottom && view.newCount) { view.newCount = 0; $('#newPill').hidden = true; }
  scheduleCheckRead();
}

// Set while the page is being left (closed, reloaded, navigated away or put in the back/forward cache).
let leaving = false;

function onVisibility() {
  hostViewing();
  runClocks();
  runRetryTicker();
  if (document.hidden) {
    // Hidden but still running: the stream goes quiet. A page being left needs no poke (its stream closes anyway),
    // and a request still in flight as the next page loads only gets in its way. pagehide may come just after.
    if (paired) setTimeout(() => { if (document.hidden && !leaving) goBackground(); }, 0);
    cache.flushPending();
    // Nobody is looking at the sign-in page: stop asking the signed-in devices.
    if (!$('#lock').hidden && pendingLogin) { loginRun++; withdrawLogin(true); }
    if (pendingUpdateReload) maybeReloadForUpdate(pendingUpdateReload);
    return;
  }
  if (!paired) {
    if (!$('#lock').hidden) { renewals = 0; startLoginLoop(); }
    if (dormant && !HOST) { clearTimeout(reprobeTimer); reprobeTimer = setTimeout(reprobe, 1000); } // its own Beam back?
    return;
  }
  // What happened while hidden is drawn now, in one go (relative times too).
  hiddenWork.all = true;
  resumeRendering();
  if (!live.es) reconnectNow();
  else if (live.stream && serverHas('stream-modes')) goForeground(); // also proves the stream survived the break
  else if (live.watchdog && Date.now() - live.lastEvent > 40000) reconnectNow();
  else if (!live.watchdog) sync('visible'); // older servers send no pings we could trust: catch up (cheap: nothing is rebuilt)
  scheduleCheckRead();
  pickUpShares();
  checkWebFiles(); // (a web app deployed while this page stayed open; at most every 10 minutes)
}

// ---------------------------------------------------------------- Android share sheet (the service worker parks shared items)

let pickingUp = false;
async function pickUpShares() {
  if (HOST || pickingUp || !paired || !('caches' in window)) return;
  pickingUp = true;
  try {
    const shareCache = await caches.open('beam-share');
    const requests = await shareCache.keys();
    if (!requests.length) return;
    // (2026-11-05, the review's M12) what it is, first: any web page can post a "share" to Beam's service worker, and
    // the chooser said only "1 shared item"
    const list = el('div', { class: 'paste-files' });
    for (const request of requests.slice(0, 12)) {
      const res = await shareCache.match(request);
      if (!res) continue;
      if (res.headers.get('X-Kind') === 'text') {
        const text = await res.clone().text();
        list.append(el('pre', { class: 'paste-preview' }, text.length > 600 ? `${text.slice(0, 600)}…` : text));
      } else {
        const size = Number((await res.clone().blob()).size) || 0;
        list.append(el('div', { class: 'fname' }, `${decodeURIComponent(res.headers.get('X-Name') || 'file')} · ${formatSize(size)}`));
      }
    }
    if (requests.length > 12) list.append(el('div', { class: 'muted small' }, `and ${requests.length - 12} more`));
    const ok = await confirmDialog({ title: 'Send what was shared?', text: 'Shared from another app. Check it’s what you meant to send.', extra: list, confirm: 'Choose where…' });
    if (!ok) { await Promise.all(requests.map(r => shareCache.delete(r))); return; }
    const conv = await chooseConv(`${plural(requests.length, 'shared item')}`);
    if (!conv) { await Promise.all(requests.map(r => shareCache.delete(r))); return; }
    openConv(conv);
    for (const request of requests) {
      const res = await shareCache.match(request);
      if (!res) continue;
      if (res.headers.get('X-Kind') === 'text') {
        try { await sendText(await res.text(), conv); await shareCache.delete(request); } catch (err) { toast(friendlyError(err), { error: true }); }
      } else {
        const blob = await res.blob();
        const file = new File([blob], decodeURIComponent(res.headers.get('X-Name') || 'file'), { type: blob.type });
        const up = enqueueUpload(file, conv);
        refreshPending();
        up.done.then(ok => { if (ok) shareCache.delete(request); });
      }
    }
  } catch (err) {
    console.error(err);
  } finally {
    pickingUp = false;
  }
}

// A one-time offer to turn on notifications, after something has arrived (a click is needed to ask).
function offerNotifications() {
  if (HOST || appNotifiesHere() || store.get('beam.notifyOffered') || !('Notification' in window) || !window.isSecureContext || Notification.permission !== 'default') return;
  if ($('#toast').classList.contains('show') || document.querySelector('dialog[open]')) return; // never over another message; next time

  store.set('beam.notifyOffered', '1');
  toast('Get a notification when something arrives while Beam is in the background?', {
    action: 'Turn on', ms: 9000,
    onAction: () => Notification.requestPermission().then(p => { if (p === 'granted') toast('Notifications are on'); }),
  });
}

// ---------------------------------------------------------------- start

// index.html#remote=<PC id>: this page is the remote control viewer (remote.js).
const RC_ID = (/^#remote=([A-Za-z0-9_-]{8,64})(?:&screen=\d{1,5})?$/.exec(location.hash) || [])[1] || ''; // (1.50: + &screen=, a work PC's Remote Desktop session)
// (1.23) index.html#vnc=<device id>: the viewer for a Linux computer's screen (vnc.js, a module that brings noVNC).
const VNC_ID = (/^#vnc=([A-Za-z0-9_-]{8,64})(?:&remote=[A-Za-z0-9_-]{8,64})?(?:&screen=\d{1,5})?$/.exec(location.hash) || [])[1] || ''; // (1.49.1: + &remote=; 1.50: + &screen=)
// (1.28.1) index.html#files=<PC id>: only that PC's shared folders, full screen (files.js; the Android app's screen).
const FILES_ID = (/^#files=([A-Za-z0-9_-]{8,64})$/.exec(location.hash) || [])[1] || '';
// (1.32) index.html#commands=<PC id>: only the panel that runs commands on that PC (commands.js; the Android app's screen).
const CMDS_ID = (/^#commands=([A-Za-z0-9_-]{8,64})$/.exec(location.hash) || [])[1] || '';
// (1.33) index.html#alerts: only the alerts (inbox.js; the Android app's screen).
const ALERTS_PAGE = location.hash === '#alerts';
const WORK_PAGE = location.hash === '#work'; // (1.47: the Work PCs alone, the Android app's screen)

function loadVnc() {
  document.documentElement.classList.add('remote-mode');
  const script = document.createElement('script');
  script.type = 'module';
  script.src = $('#vncScript')?.content.querySelector('script')?.getAttribute('src') || 'vnc.js';
  script.onerror = () => document.body.append(el('div', { id: 'remote', class: 'rc', 'data-state': 'ended' },
    el('div', { class: 'rc-body' }, el('div', { class: 'rc-overlay' }, el('div', { class: 'rc-card', role: 'alert' },
      el('strong', {}, 'The remote screen didn’t open'),
      el('p', {}, 'Beam couldn’t load it. Check the connection, then try again.'),
      el('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, 'Try again'))))));
  document.head.append(script);
}

// The viewer's script, only on its own page (1.12.2: the chat app never needs its ~130 KB, a quarter of what it
// loaded). index.html names it inside a <template> (inert: nothing loads), so the server gives it its version.
function loadViewer() {
  document.documentElement.classList.add('remote-mode'); // (the chat app's screens stay hidden meanwhile)
  const script = document.createElement('script');
  script.src = $('#viewerScript')?.content.querySelector('script')?.getAttribute('src') || 'remote.js';
  script.onload = () => startRemote();
  script.onerror = () => document.body.append(el('div', { id: 'remote', class: 'rc', 'data-state': 'ended' },
    el('div', { class: 'rc-body' }, el('div', { class: 'rc-overlay' }, el('div', { class: 'rc-card', role: 'alert' },
      el('strong', {}, 'The remote screen didn’t open'),
      el('p', {}, 'Beam couldn’t load it. Check the connection, then try again.'),
      el('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, 'Try again'))))));
  document.head.append(script);
}

async function init() {
  // index.html#remote=<PC id>: the remote control viewer, and nothing of the chat app (remote.js).
  if (RC_ID) return loadViewer();
  if (VNC_ID) return loadVnc(); // (1.23: a Linux computer's screen)
  if (FILES_ID) return startSharedPage(FILES_ID); // (1.28.1: a PC's shared folders alone)
  if (CMDS_ID) return startCommandsPage(CMDS_ID); // (1.32: commands on a PC, alone)
  if (ALERTS_PAGE) return startAlertsPage(); // (1.33: the alerts, alone)
  if (WORK_PAGE) return startWorkPage(); // (1.47: the Work PCs, alone)
  document.documentElement.classList.toggle('host', Boolean(HOST));
  const params = new URLSearchParams(location.search);
  const handoff = takeHandoff();
  if (params.get('approve')) sessionSet('beam.approve', params.get('approve'));
  const convParam = params.get('conv');
  const triedKey = params.has('key');
  const wantsPaste = params.get('action') === 'paste';
  const shareError = params.has('share-error');
  if ([...params.keys()].length) history.replaceState(history.state, '', BASE.pathname + location.hash);
  // (1.23.5, audit) only a conversation's shape: `?conv=__proto__` put "[object Object]" in the composer
  // (2026-11-05, M11) not with ?action=paste: a link mustn't choose where the clipboard goes
  if (convParam && !wantsPaste && (convParam === 'all' || convParam === 'notes' || (DEVICE_ID.test(convParam) && !Object.hasOwn(Object.prototype, convParam)))) current = convParam;

  initIdentity();
  bindUI();
  bindHost();
  openDeviceLink(); // (1.48) #device=<id>: that device's Device info, once the devices are in
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

  // 1. What we had last time, right away (and when there's no connection at all). If another Beam answered here last
  // time, it lies dormant instead: nothing of it shows until its own Beam answers (Windows app window included).
  const cached = await cache.load();
  if (cached) {
    server.serverId = cached.meta.serverId || '';
    server.api = cached.meta.api || 2;
    if (Array.isArray(cached.meta.features)) server.features = new Set(cached.meta.features);
    if (cached.aside) { dormant = true; cacheDisabled = true; }
    else applyCached(cached);
  }
  await loadOutbox();

  // The first catch-up runs when the event stream opens (connect → sync), so a 1.3 server's whole list isn't
  // fetched twice. With nothing saved and a server that sends deltas, it starts at once instead: the stream's own
  // catch-up is then only a delta.
  if (HOST) {
    // The app says which Beam it's signed in to (its hello, a local round trip): if that's another one than the saved
    // history's, the history lies dormant from the start (nothing of it shown); the page's own answers settle the rest.
    await Promise.race([hostHello(), sleep(1500)]);
    const appBeam = hostState.settings?.server?.serverId;
    if (appBeam && cache.owner && appBeam !== cache.owner && !dormant) goDormant(appBeam);
    await showApp();
    loadServerInfo().then(() => { if (!cached) syncEarly(); });
    return;
  }

  if (handoff) await signInWithHandoff(handoff);

  // 2. Are we signed in? With a saved history we were: show it at once and ask the server meanwhile (a revoked
  // sign-in still ends on the sign-in page, a moment later). Without one, or with a dormant one, ask first.
  const early = Boolean(cached) && !dormant && !handoff && !triedKey;
  if (early) { loadServerInfo(); await showApp(); }
  const res = await fetch(url('api/me'), { headers: idHeaders(), credentials: 'same-origin', signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!res || res.status >= 502) {
    // Offline: show what we have; the connection keeps retrying (and asks for sign-in if needed).
    net.fail({ status: res?.status });
    if (!early) await showApp();
  } else if (res.status === 410) {
    onMoved((await res.json().catch(() => ({}))).movedTo);
  } else if (res.status === 401) {
    // Signed out (or revoked) while away: the saved history shown a moment ago goes, if it's this Beam's.
    await signedOutBy((await res.json().catch(() => ({}))).serverId);
    if (await tryAutopair()) return onSignedIn('autopair');
    showLock(triedKey ? 'That pairing link didn’t work (it may be used up or expired). Ask a signed-in device for a new one, or approve this device from there.' : undefined);
  } else {
    applyMe(await res.json().catch(() => ({})));
    if (!early) { await loadServerInfo(); await showApp(); if (!cached) syncEarly(); }
  }
  if (paired) {
    loadComposerDraft(current);
    pickUpShares();
    if (wantsPaste) pasteAndSend({ confirm: true });
    if (shareError) toast('Couldn’t take that share (not enough storage on this device?).', { error: true });
  }
  window.launchQueue?.setConsumer(p => {
    if (!p?.targetURL) return;
    const q = new URL(p.targetURL).searchParams;
    if (q.get('approve') && paired) lookUpApproval(q.get('approve'));
    if (q.get('conv') && paired) openConv(q.get('conv'));
    if (q.get('action') === 'paste' && paired) pasteAndSend({ confirm: true });
  });
}

// The saved history into memory (at start, or when its Beam answers again after it lay dormant).
function applyCached(cached) {
  setDevices(cached.devices);
  if (devices.length) devicesKnown = true;
  setItems(cached.items);
  knownNames = { ...(cached.names || {}), ...knownNames };
  if (cached.read) mergeReadMarks(cached.read);
  live.cursor = cache.cursor = cached.cursor; // a warm start catches up with a delta
}

function syncEarly() {
  if (firstSync && !syncing && serverHas('items-since')) sync('start');
}

init();
