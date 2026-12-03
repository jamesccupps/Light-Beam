// Features: search and find, forward, pin, delete with undo, clear, menus, the image viewer, previews,
// keyboard shortcuts, drafts, the "new messages" pill, drops, QR codes, drag-out, settings, paste, incoming progress.
import { assert, eq } from './harness.mjs';
import { dev, msgCount, PNG_1PX } from './tests-core.mjs';

const serverItems = async server => (await (await fetch(`${server.base}/api/items`, { headers: { Authorization: `Bearer ${server.key}` } })).json()).items;
async function withPhone(ctx, texts = [], opts = {}) {
  const page = await ctx.signedIn(opts);
  const meId = await page.evaluate('me.id');
  const phone = dev(ctx, 'Pixel');
  await phone.me();
  for (const t of texts) await phone.text(t, [meId]);
  await page.waitFor(`Boolean(deviceById('${phone.id}')) && itemsIn('${phone.id}').length === ${texts.length}`, 8000, 'phone known');
  await page.evaluate(`openConv('${phone.id}')`);
  return { page, phone, meId };
}
const key = (page, k, mods = {}) => page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true, ctrlKey: ${Boolean(mods.ctrl)}, altKey: ${Boolean(mods.alt)}, shiftKey: ${Boolean(mods.shift)} }))`);

// (1.34) wait until the server's copy of an item passes `check` (undefined once it's gone)
async function waitForServer(ctx, id, check, what = 'the server') {
  const deadline = Date.now() + 5000;
  for (;;) {
    if (check((await serverItems(ctx.srv)).find(i => i.id === id))) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await ctx.sleep(100);
  }
}

export default function register(test) {
  test('search: finds messages in every conversation (sidebar) and highlights matches in the thread', async ctx => {
    const { page, phone } = await withPhone(ctx, ['the invoice number is 4471', 'something else', 'invoice sent again']);
    await page.evaluate(`openSearch(); $('#searchInput').value = 'invoice'; runSearch.flush()`);
    eq(await page.evaluate(`$$('#searchResults .search-hit').length`), 2, 'two results in the sidebar');
    eq(await page.evaluate(`[...$$('#searchResults .search-hit mark')].map(m => m.textContent)`), ['invoice', 'invoice'], 'the word marked in each text');
    eq(await page.evaluate(`[...$('#searchResults').childNodes].filter(n => n.nodeType === 3).map(n => n.textContent)`), [], 'no stray text (it said "false")');
    // (the audit, 2026-10-29) Found by the sender's name: the name is marked, not the text's first letters
    await page.evaluate(`$('#searchInput').value = 'pixel'; runSearch.flush()`);
    eq(await page.evaluate(`[...$$('#searchResults .search-hit')].map(h => [h.querySelector('.conv-name mark')?.textContent, h.querySelector('.conv-preview mark')?.textContent || null])[0]`), ['Pixel', null], 'the sender’s name marked');
    await page.evaluate(`$('#searchInput').value = 'invoice'; runSearch.flush()`);
    await page.evaluate(`$('#searchResults .search-hit').click()`);
    await page.waitFor(`current === '${phone.id}'`);
    await page.evaluate(`openThreadSearch(); $('#threadSearchInput').value = 'invoice'; runFind.flush()`);
    eq(await page.evaluate(`$('#threadSearchCount').textContent`), '2 of 2', 'match count');
    const hl = await page.evaluate(`HAS_HIGHLIGHTS ? [CSS.highlights.get('beam-find').size, CSS.highlights.get('beam-find-current').size] : 'none'`);
    eq(hl, [1, 1], 'matches highlighted without touching the DOM');
    await page.evaluate(`stepFind(-1)`);
    eq(await page.evaluate(`$('#threadSearchCount').textContent`), '1 of 2', 'previous match');
  });

  test('forward, pin (and the pinned view), delete with undo, clear a conversation', async ctx => {
    const { page, phone } = await withPhone(ctx, ['forward me', 'pin me', 'delete me']);
    const laptop = dev(ctx, 'Laptop', 'windows');
    await laptop.me();
    await page.waitFor(`Boolean(deviceById('${laptop.id}'))`);
    const id = text => page.evaluate(`itemsIn('${phone.id}').find(i => i.text === '${text}').id`);
    await page.evaluate(`forwardItem(itemMap.get('${await id('forward me')}'), ['${laptop.id}'])`);
    await page.waitFor(`itemsIn('${laptop.id}').some(i => i.text === 'forward me')`, 5000, 'forwarded');
    const fwd = (await serverItems(ctx.srv)).find(i => i.text === 'forward me' && i.to.includes(laptop.id));
    assert(fwd?.forwardedFrom, 'server made a forwarded copy');
    await page.evaluate(`togglePin(itemMap.get('${await id('pin me')}'))`);
    await page.waitFor(`!$('#pinnedBtn').hidden && $('#pinnedCount').textContent === '1'`, 5000, 'pinned count in the header');
    await page.evaluate(`togglePinnedView()`);
    eq(await page.evaluate(msgCount), 1, 'pinned-only view');
    await page.evaluate(`togglePinnedView()`);
    const del = await id('delete me');
    await page.evaluate(`deleteItems(['${del}'])`);
    assert(await page.evaluate(`!itemMap.has('${del}') && /Deleted/.test($('#toastText').textContent) && !$('#toastAction').hidden`), 'gone at once, with Undo');
    await page.evaluate(`$('#toastAction').click()`);
    await page.waitFor(`itemMap.has('${del}') && document.querySelector('[data-id="${del}"]') !== null`, 3000, 'undo brings it back');
    await page.evaluate(`deleteItems(['${del}'])`);
    await ctx.sleep(5600);
    assert(!(await serverItems(ctx.srv)).some(i => i.id === del), 'deleted on the server after the undo window');
    await page.evaluate(`void clearConversation('${phone.id}')`); // it waits for the confirm dialog
    await page.waitFor(`$('#genDlg').open`);
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].at(-1).click()`);
    await page.waitFor(`itemsIn('${phone.id}').length === 0`, 3000, 'cleared');
    await ctx.sleep(5600);
    eq((await serverItems(ctx.srv)).filter(i => i.from === phone.id).length, 0, 'cleared on the server');
  }, { timeout: 60000 });

  test('menus: right-click and long-press open Beam’s menu; arrows, Enter and Esc work', async ctx => {
    const { page, phone } = await withPhone(ctx, ['see https://example.com/a and this']);
    const r = await page.evaluate(`(() => {
      const a = document.querySelector('#thread .text a'); const rect = a.getBoundingClientRect();
      a.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 2, clientY: rect.top + 2 }));
      return [...$('#menu').querySelectorAll('.menu-item span')].map(s => s.textContent);
    })()`);
    for (const label of ['Copy', 'Copy link', 'Open link', 'Select text', 'Forward…', 'Delete for everyone']) assert(r.includes(label), `menu has ${label} (${r})`);
    eq(await page.evaluate(`document.activeElement.classList.contains('menu-item')`), true, 'focus is in the menu');
    await key(page, 'ArrowDown');
    await key(page, 'Escape');
    assert(await page.evaluate(`$('#menu').hidden`), 'Esc closes it');
    // A phone: long-press shows the same actions as a bottom sheet.
    await page.viewport(390, 844, true);
    await page.evaluate(`openConv('${phone.id}')`); // phones show one pane at a time
    await ctx.sleep(300); // (the viewport's resize event closes open menus: let it pass first)
    await page.evaluate(`window.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch' })); document.querySelector('#thread .text').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 50, clientY: 300 }))`);
    assert(await page.evaluate(`!$('#menu').hidden && $('#menu').classList.contains('sheet')`), 'bottom sheet on a phone');
    await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].find(b => b.textContent.includes('Select text')).click()`);
    eq(await page.evaluate(`getSelection().toString()`), 'see https://example.com/a and this', '"Select text" selects the message');
  });

  test('image viewer: opens from a photo, zooms, steps with arrow keys and closes with Esc', async ctx => {
    const { page, phone, meId } = await withPhone(ctx, []);
    await phone.file('one.png', PNG_1PX, [meId]);
    await phone.file('two.png', PNG_1PX, [meId]);
    await page.waitFor(`itemsIn('${phone.id}').length === 2`);
    await page.evaluate(`document.querySelector('#thread .preview').click()`);
    await page.waitFor(`$('#lightbox').open`, 3000, 'viewer open');
    eq(await page.evaluate(`$('#lbCount').textContent`), '1 / 2', 'position');
    await page.evaluate(`$('#lbZoomIn').click()`);
    assert(await page.evaluate(`/scale\\(1\\.5\\)/.test($('#lbImg').style.transform)`), 'zoomed');
    await page.evaluate(`$('#lightbox').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))`);
    eq(await page.evaluate(`[$('#lbCount').textContent, $('#lbImg').style.transform.includes('scale(1)')]`), ['2 / 2', true], 'next photo, zoom reset');
    await page.evaluate(`$('#lightbox').close()`);
  });

  test('previews: a text file shows its first 64 KB; a link gets a QR code', async ctx => {
    const { page, phone, meId } = await withPhone(ctx, ['https://example.com/scan-me']);
    await phone.file('notes.md', Buffer.from('# Notes\n\nline two\n'), [meId]);
    await page.waitFor(`itemsIn('${phone.id}').length === 2`);
    const md = await page.evaluate(`itemsIn('${phone.id}').find(i => i.name === 'notes.md').id`);
    await page.evaluate(`document.querySelector('[data-id="${md}"] .text-peek').click()`);
    await page.waitFor(`$('#genDlg').open && /line two/.test($('#genBody').textContent)`, 5000, 'text preview');
    await page.evaluate(`$('#genDlg').close(); showQr('https://example.com/scan-me')`);
    await page.waitFor(`$('#genBody img')?.complete && $('#genBody img').naturalWidth > 0`, 5000, 'QR image');
  });

  test('keyboard: Ctrl+K, Alt+↓, ↑ into the messages, Delete with undo, Esc back to the composer', async ctx => {
    const { page, phone } = await withPhone(ctx, ['older', 'newest']);
    await page.evaluate(`$('#text').focus()`);
    await key(page, 'k', { ctrl: true });
    await page.waitFor(`$('#genDlg').open && $('#genDlg').classList.contains('switcher')`, 3000, 'switcher');
    await page.evaluate(`$('#genDlg').close(); openConv('all')`);
    await page.evaluate(`$('#text').focus()`);
    await key(page, 'ArrowDown', { alt: true });
    await page.waitFor(`current !== 'all'`, 3000, 'Alt+↓ moved to the next conversation');
    await page.evaluate(`openConv('${phone.id}'); $('#text').value = ''; $('#text').focus()`);
    await key(page, 'ArrowUp');
    eq(await page.evaluate(`document.activeElement.querySelector('.text')?.textContent`), 'newest', '↑ focuses the last message');
    await key(page, 'ArrowUp');
    eq(await page.evaluate(`document.activeElement.querySelector('.text')?.textContent`), 'older', '↑ again');
    const id = await page.evaluate(`document.activeElement.dataset.id`);
    await key(page, 'Delete');
    assert(await page.evaluate(`!itemMap.has('${id}') && !$('#toastAction').hidden`), 'Delete removes it with Undo');
    await page.evaluate(`$('#toastAction').click()`);
    await page.waitFor(`itemMap.has('${id}')`, 3000);
    await page.evaluate(`document.querySelector('#thread .msg[data-id]').focus()`);
    await key(page, 'Escape');
    eq(await page.evaluate(`document.activeElement.id`), 'text', 'Esc returns to the composer');
  });

  test('keyboard and screen readers (2026-10-28, audit 2026-10-11): the thread is one Tab stop and a message’s buttons join it only while it has focus; Enter opens its menu, whose reactions keys reach; arrivals read out, not the whole thread; errors as alerts', async ctx => {
    const { page, phone, meId } = await withPhone(ctx, ['older', 'newest']);
    await page.evaluate(`openConv('${phone.id}')`);
    eq(await page.evaluate(`[$('#thread').getAttribute('aria-live'), $('#arrivals').getAttribute('aria-live')]`), ['off', 'polite'], 'no live thread; a live region for arrivals');
    const stops = `[...$('#thread').querySelectorAll('.msg[data-id]')].map(m => m.tabIndex)`;
    eq(await page.evaluate(stops), [-1, 0], 'one message in the Tab order: the newest');
    eq(await page.evaluate(`[...$('#thread').querySelectorAll('.msg[data-id] button, .msg[data-id] a[href]')].filter(b => b.tabIndex >= 0).length`), 0, 'no message’s buttons in it');
    await page.evaluate(`$('#text').value = ''; $('#text').focus()`);
    await key(page, 'ArrowUp');
    await key(page, 'ArrowUp');
    eq(await page.evaluate(stops), [0, -1], 'the one focused last is the Tab stop');
    eq(await page.evaluate(`[...document.activeElement.querySelectorAll('button')].every(b => b.tabIndex === 0)`), true, 'with its buttons while it has focus');
    await key(page, 'Enter');
    await page.waitFor(`!$('#menu').hidden && document.activeElement.classList.contains('menu-item')`, 3000, 'Enter opens its menu');
    eq(await page.evaluate(`$$('#menu .quick-emoji').length`), 6, 'with the quick reactions');
    await key(page, 'ArrowUp');
    eq(await page.evaluate(`document.activeElement.textContent`), '👍', '↑ from the first item: the reactions');
    await key(page, 'ArrowRight');
    eq(await page.evaluate(`document.activeElement.textContent`), '❤️', '→ along them');
    await key(page, 'ArrowDown');
    eq(await page.evaluate(`document.activeElement === $$('#menu .menu-item:not(:disabled)')[0]`), true, '↓ back to the first item');
    await key(page, 'Escape');
    await phone.text('Are you there?', [meId]);
    await page.waitFor(`$('#arrivals').textContent.endsWith(': Are you there?')`, 5000, 'an arrival is read out');
    await page.evaluate(`toast('That didn’t work', { error: true })`);
    eq(await page.evaluate(`[$('#toast').getAttribute('role'), $('#toast').getAttribute('aria-live')]`), ['alert', 'assertive'], 'an error: an alert');
    await page.evaluate(`toast('Saved')`);
    eq(await page.evaluate(`$('#toast').getAttribute('role')`), 'status', 'the rest: a status');
    eq(page.errors, [], 'no page errors');
  });

  test('drafts are kept per conversation; "new messages" pill when scrolled up', async ctx => {
    const texts = Array.from({ length: 40 }, (_, i) => `line ${i}\n`.repeat(3));
    const { page, phone, meId } = await withPhone(ctx, texts);
    await page.evaluate(`$('#text').value = 'half-written for the phone'; onComposerInput(); openConv('all')`);
    eq(await page.evaluate(`$('#text').value`), '', 'the other conversation has its own (empty) draft');
    await page.evaluate(`openConv('${phone.id}')`);
    eq(await page.evaluate(`$('#text').value`), 'half-written for the phone', 'draft restored');
    await page.evaluate(`$('#thread').scrollTop = 0; $('#thread').dispatchEvent(new Event('scroll'))`);
    await ctx.sleep(200);
    await phone.text('while you were reading', [meId]);
    await page.waitFor(`!$('#newPill').hidden`, 5000, 'pill shown');
    await page.evaluate(`$('#newPill').click()`);
    await page.waitFor(`$('#newPill').hidden && atBottom($('#thread'))`, 5000, 'jumped to the new message');
  });

  test('dropping text or a link on the thread sends it; dragging a file out carries a download', async ctx => {
    const { page, phone, meId } = await withPhone(ctx, []);
    await phone.file('drag-me.pdf', Buffer.from('%PDF-1.4'), [meId]);
    await page.waitFor(`itemsIn('${phone.id}').length === 1`);
    const rect = await page.evaluate(`(() => { const r = $('#thread').getBoundingClientRect(); return [r.left + r.width / 2, r.top + 40]; })()`);
    const data = { items: [{ mimeType: 'text/uri-list', data: 'https://example.com/dropped' }, { mimeType: 'text/plain', data: 'https://example.com/dropped' }], dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await page.send('Input.dispatchDragEvent', { type, x: rect[0], y: rect[1], data });
    await page.waitFor(`itemsIn('${phone.id}').some(i => i.text === 'https://example.com/dropped')`, 5000, 'dropped link sent');
    const dl = await page.evaluate(`(() => { const dt = new DataTransfer(); document.querySelector('#thread .file-row').dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt })); return dt.getData('DownloadURL'); })()`);
    assert(/^application\/pdf:drag-me\.pdf:http:\/\/127\.0\.0\.1:\d+\/api\/file\/[0-9a-f]+$/.test(dl), `DownloadURL: ${dl}`);
  });

  test('paste: Office text+picture pastes the text; Ctrl+V outside a field asks before sending', async ctx => {
    const { page } = await withPhone(ctx, []);
    const r = await page.evaluate(`(() => {
      const box = $('#text'); box.focus();
      const dt = new DataTransfer(); dt.setData('text/plain', 'Q3 total\\t41,200');
      dt.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }));
      const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      box.dispatchEvent(ev);
      return [ev.defaultPrevented, $('#toastText').textContent, $('#toastAction').textContent];
    })()`);
    eq(r, [false, 'Pasted as text', 'Send the picture instead'], 'text wins; the picture is offered');
    await page.evaluate(`(() => { document.activeElement.blur(); const dt = new DataTransfer(); dt.setData('text/plain', 'my-secret-password'); document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
    await page.waitFor(`$('#genDlg').open && /my-secret-password/.test($('#genBody').textContent)`, 3000, 'preview first');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'Cancel').click()`);
    await ctx.sleep(500);
    eq(await page.evaluate(`items.some(i => i.text === 'my-secret-password')`), false, 'nothing sent without a confirm');
  });

  test('another device’s upload shows as “Receiving…” until the file arrives', async ctx => {
    const { page, phone, meId } = await withPhone(ctx, []);
    const size = 3 * 1024 * 1024;
    const init = await phone.post('/api/uploads', { name: 'incoming.bin', size, mime: 'application/octet-stream', to: [meId] });
    const put = (offset, n) => fetch(`${ctx.srv.base}/api/uploads/${init.id}?offset=${offset}`, { method: 'PUT', headers: { ...phone.headers, 'Content-Type': 'application/octet-stream' }, body: Buffer.alloc(n, 1) }).then(r => r.json());
    await put(0, 1024 * 1024);
    await page.waitFor(`document.querySelector('#thread .msg.pending')?.textContent.includes('Receiving from Pixel')`, 5000, 'receiving row');
    await ctx.sleep(1100);
    await put(1024 * 1024, 2 * 1024 * 1024);
    await page.waitFor(`itemsIn('${phone.id}').some(i => i.name === 'incoming.bin') && !document.querySelector('#thread .msg.pending')`, 5000, 'row replaced by the file');
  });

  test('settings: blocked Tailscale machines are listed with Unblock', async ctx => {
    const page = await ctx.signedIn();
    const calls = ctx.track(page, /\/api\/settings\/blocked-nodes\//);
    await page.evaluate(`openSettings('security')`);
    await page.waitFor(`serverSettings !== null && $('#set-security') !== null`, 8000);
    await page.evaluate(`serverSettings = { ...serverSettings, blockedNodes: [{ node: 'nABC123', name: 'old-phone', since: Date.now() - 7200e3, device: 'Pixel 7' }] }; document.activeElement.blur(); renderSettings()`);
    const text = await page.evaluate(`$('#set-security').textContent`);
    assert(/Blocked machines/.test(text) && /old-phone/.test(text) && /was Pixel 7/.test(text), `listed: ${text}`);
    await page.evaluate(`[...$('#set-security').querySelectorAll('button')].find(b => b.textContent === 'Unblock').click()`);
    await page.waitFor(`true`);
    await ctx.sleep(500);
    eq(calls.map(c => [c.method, new URL(c.url).pathname]), [['DELETE', '/api/settings/blocked-nodes/nABC123']], 'unblock request');
  });

  test('settings: Tailscale accounts: an owner from Settings can be removed, one from the configuration not; another account that signed in can be allowed, after asking (1.7.3)', async ctx => {
    const page = await ctx.signedIn();
    const calls = ctx.track(page, /\/api\/settings$/);
    await page.evaluate(`openSettings('security')`);
    await page.waitFor(`serverSettings !== null && $('#set-security') !== null`, 8000);
    await page.evaluate(`serverSettings = { ...serverSettings, tailscaleSignIn: true, tailscaleOwners: ['me@example.com', 'env@example.com'], tailscaleOwnersFixed: ['env@example.com'],
      tailscaleSeen: [{ login: 'aunt@example.com', since: Date.now() - 3600e3, last: Date.now() - 60e3, devices: ['Aunt PC'] }] }; document.activeElement.blur(); renderSettings()`);
    const text = await page.evaluate(`$('#set-security').textContent`);
    assert(/me@example\.com/.test(text) && /Set in the server’s configuration/.test(text) && /Other accounts that signed in/.test(text) && /aunt@example\.com/.test(text) && /on Aunt PC/.test(text), `listed: ${text}`);
    eq(await page.evaluate(`[...$('#set-security').querySelectorAll('button')].filter(b => b.textContent === 'Remove').length`), 1, 'only the owner from Settings has Remove');
    await page.evaluate(`[...$('#set-security').querySelectorAll('button')].find(b => b.textContent === 'Allow').click()`);
    await page.waitFor(`$('#genDlg').open && /aunt@example\\.com/.test($('#genTitle').textContent)`, 3000, 'asks first');
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'Allow').click()`);
    await page.waitFor(`true`);
    await ctx.sleep(500);
    eq(calls.filter(c => c.method === 'PATCH').map(c => JSON.parse(c.body || '{}')), [{ allowOwner: 'aunt@example.com' }], 'the allow request');
  });

  test('settings: devices, password, retention (server settings), pairing link with expiry', async ctx => {
    const page = await ctx.signedIn();
    const phone = dev(ctx, 'Pixel');
    await phone.me();
    await page.evaluate(`openSettings('devices')`);
    await page.waitFor(`$('#set-devices')?.textContent.includes('Pixel')`, 8000, 'devices');
    await page.evaluate(`showSettingsPage('security')`);
    await page.waitFor(`$('#set-security input[type=password]') !== null`, 5000, 'Security');
    await page.evaluate(`(() => { const i = $('#set-security input[type=password]'); i.value = 'correct horse battery'; i.nextElementSibling.click(); })()`);
    await page.waitFor(`server.info && server.info.passwordSet === true`, 5000, 'password set');
    await page.evaluate(`showSettingsPage('server')`);
    await page.waitFor(`$('#set-server')?.textContent.includes('used by') && $('#set-server input[type=number]') !== null`, 8000, 'storage and retention');
    await page.evaluate(`(() => { const i = $('#set-server input[type=number]'); i.value = '21'; i.dispatchEvent(new Event('change')); })()`);
    await page.waitFor(`serverSettings && serverSettings.retentionDays === 21`, 5000, 'retention changed');
    const s = await (await fetch(`${ctx.srv.base}/api/settings`, { headers: { Authorization: `Bearer ${ctx.srv.key}` } })).json();
    eq(s.retentionDays, 21, 'saved on the server');
    await fetch(`${ctx.srv.base}/api/settings`, { method: 'PATCH', headers: { Authorization: `Bearer ${ctx.srv.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ retentionDays: 14 }) });
    await fetch(`${ctx.srv.base}/api/password`, { method: 'POST', headers: { Authorization: `Bearer ${ctx.srv.key}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: '' }) });
    await page.evaluate(`$('#settingsDlg').close(); openPairDialog()`);
    await page.waitFor(`$('#pairDlg').open`);
    await page.evaluate(`$('#pairLinkBox').open = true`);
    await page.waitFor(`/\\?key=bp_/.test($('#pairLink').value) && /Works once/.test($('#pairLinkExpiry').textContent)`, 5000, 'single-use link with expiry');
  });

  test('settings (1.8.1): Server → Backups (where, how often, the last one) and Back up now; a PC’s Device info says when its settings were backed up', async ctx => {
    const page = await ctx.signedIn();
    const pc = dev(ctx, 'Desk PC', 'windows');
    await pc.me();
    const put = await fetch(`${ctx.srv.base}/api/devices/me/backup`, { method: 'PUT', headers: { ...pc.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ install: 'webtest-install-1', app: 'windows', version: '1.8.1', settings: { deviceName: 'Desk PC' } }) });
    eq(put.status, 204, 'the PC’s app keeps its settings there');
    await page.evaluate(`openSettings('server')`);
    await page.waitFor(`/A backup of this Beam every 24 h/.test($('#set-server')?.textContent || '') && /None yet/.test($('#set-server').textContent)`, 8000, 'Backups: none yet');
    await page.evaluate(`[...$$('#set-server button')].find(b => b.textContent === 'Back up now').click(); true`);
    await page.waitFor(`/The last: just now \\(/.test($('#set-server').textContent)`, 15000, 'backed up now');
    await page.waitFor(`Boolean(deviceById('${pc.id}')?.backup)`, 8000, 'the page knows the PC and its backup');
    await page.evaluate(`$('#settingsDlg').close(); openDeviceInfo(deviceById('${pc.id}')); true`);
    await page.waitFor(`$('#genDlg').open && /Settings backed up\\s*just now/.test($('#genBody').textContent)`, 8000, 'Device info: the PC’s settings backed up');
    await page.evaluate(`$('#genDlg').close(); true`);
    eq(page.errors, [], 'no page errors');
  });

  test('settings: only the page scrolls, its title and × stay in view (a long page, a small window); a click outside closes it', async ctx => {
    const page = await ctx.signedIn();
    await page.viewport(1000, 640);
    for (const name of ['Pixel', 'Laptop', 'Camera PC']) await dev(ctx, name).me();
    await page.evaluate(`openSettings('devices')`);
    await page.waitFor(`$('#set-devices')?.textContent.includes('Camera PC')`, 8000, 'devices listed');
    // (1.7.3) Hidden labels far down (the device facts' screen-reader text) made the whole dialog scroll as well, and
    // opening it scrolled the title and × out of view.
    const r = await page.evaluate(`(async () => {
      const d = $('#settingsDlg'), b = $('#settingsBody');
      showSettingsPage('help');
      const deep = el('span', { class: 'visually-hidden' }, 'Battery ');
      b.lastElementChild.append(deep);
      await new Promise(res => setTimeout(res, 50));
      b.scrollTop = b.scrollHeight;
      await new Promise(res => setTimeout(res, 50));
      const head = d.querySelector('.dlg-head').getBoundingClientRect(), box = d.getBoundingClientRect();
      const out = { dialogScrolls: d.scrollHeight > d.clientHeight + 1, dialogTop: d.scrollTop, pageScrolled: b.scrollTop > 0, headInView: head.top >= box.top && head.bottom <= box.bottom };
      deep.remove();
      return out;
    })()`);
    eq(r, { dialogScrolls: false, dialogTop: 0, pageScrolled: true, headInView: true }, 'one scrolling area');
    const left = await page.evaluate(`$('#settingsDlg').getBoundingClientRect().left`);
    const p = { x: Math.max(2, Math.round(left / 2)), y: 300 };
    for (const type of ['mousePressed', 'mouseReleased']) await page.send('Input.dispatchMouseEvent', { type, x: p.x, y: p.y, button: 'left', clickCount: 1 });
    await page.waitFor(`!$('#settingsDlg').open`, 3000, 'closed by a click outside');
  });

  test('appearance (1.27): Settings → Appearance sets the look for all devices (another page follows at once) or this device’s own (it wins; the others keep theirs); a reload starts in it', async ctx => {
    const server = await ctx.startServer(8823); // (its own server: the look for all devices would follow other tests)
    ctx.defer(() => server.stop());
    const page = await ctx.signedIn({ server });
    const other = await ctx.signedIn({ server });
    const look = p => p.evaluate(`[document.documentElement.dataset.theme || '', getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()]`);
    eq(await look(page), ['', '#5a4bf0'], 'Beam’s own to start with (light, like the device here)');
    await page.evaluate(`openSettings('look')`);
    await page.waitFor(`$('#set-look') !== null && $$('#set-look .swatch').length === 10`, 5000, 'Appearance: the swatches');
    // All devices: dark, teal
    // Dark, then Teal at once (the second click builds on the first even before the server answers)
    await page.evaluate(`[...$$('#set-look .seg')].find(b => b.textContent === 'Dark').click(); $$('#set-look .swatch')[2].click(); true`);
    await page.waitFor(`fetch('api/settings').then(r => r.json()).then(s => s.appearance?.theme === 'dark' && s.appearance?.accent === '#0e7c86')`, 5000, 'dark and teal, saved for all devices');
    eq(await look(page), ['dark', await page.evaluate(`accentVars('#0e7c86')['--u-accent-d']`)], 'drawn: dark, teal readable on dark');
    await other.waitFor(`document.documentElement.dataset.theme === 'dark' && getComputedStyle(document.documentElement).getPropertyValue('--u-accent').trim() !== ''`, 8000, 'the other page follows at once');
    eq(await other.evaluate(`JSON.parse(localStorage.getItem('beam.look'))`), { theme: 'dark', accent: '#0e7c86' }, 'and keeps it for its next start');
    // This device only: light; the other page keeps the look for all devices
    await page.evaluate(`[...$$('#set-look input[type=radio]')][1].click()`);
    await page.waitFor(`Boolean(ownLook())`, 5000, 'its own look (a copy of the shared one to start)');
    await page.evaluate(`[...$$('#set-look .seg')].find(b => b.textContent === 'Light').click()`);
    await page.waitFor(`document.documentElement.dataset.theme === 'light' && ownLook()?.theme === 'light'`, 5000, 'light, here only');
    await ctx.sleep(800);
    eq((await look(other))[0], 'dark', 'the other page keeps dark');
    eq(await page.evaluate(`/has a look of its own/.test($('#set-look').textContent)`), true, 'the page says so');
    // A reload starts in its look, before the server answers (theme.js)
    await page.goto('about:blank');
    await page.goto(`${server.base}/`);
    eq(await page.evaluate(`document.documentElement.dataset.theme`), 'light', 'at once after a reload');
    await page.waitFor(`typeof paired !== 'undefined' && paired && net.state === 'online'`, 10000, 'signed in again');
    // Back to all devices: its own is dropped, the shared look comes back
    await page.evaluate(`openSettings('look')`);
    await page.waitFor(`$$('#set-look input[type=radio]').length === 2`, 5000);
    await page.evaluate(`[...$$('#set-look input[type=radio]')][0].click()`);
    await page.waitFor(`!ownLook() && document.documentElement.dataset.theme === 'dark'`, 5000, 'back to all devices: dark');
    // Like the device and Beam's own accent: nothing left over
    await page.evaluate(`[...$$('#set-look .seg')].find(b => b.textContent === 'Like the device').click()`);
    await page.waitFor(`serverLook?.theme === 'auto'`, 5000);
    await page.evaluate(`$$('#set-look .swatch')[0].click()`);
    await page.waitFor(`serverLook?.accent === null`, 5000);
    eq(await look(page), ['', '#5a4bf0'], 'Beam’s own again');
    await other.waitFor(`!document.documentElement.dataset.theme && getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#5a4bf0'`, 8000, 'on the other page too');
    eq([...page.errors, ...other.errors], [], 'no page errors');
  });

  test('text size (1.29): Settings → Appearance → Text size sizes every text (rem), for all devices or this one; another page follows; a reload starts in it; Normal leaves nothing', async ctx => {
    const server = await ctx.startServer(8823); // (its own server: the look for all devices would follow other tests)
    ctx.defer(() => server.stop());
    const page = await ctx.signedIn({ server });
    const other = await ctx.signedIn({ server });
    // The sizes: the body's text, a dialog title's, and the root's (16 px: the browser's own)
    const sizes = p => p.evaluate(`[getComputedStyle(document.body).fontSize, getComputedStyle(document.documentElement).fontSize, document.documentElement.dataset.text || '']`);
    eq(await sizes(page), ['15px', '16px', ''], 'Normal to start with');
    await page.evaluate(`openSettings('look')`);
    await page.waitFor(`[...$$('#set-look .seg')].some(b => b.textContent === 'Largest')`, 5000, 'Appearance: Text size');
    const pick = (p, label) => p.evaluate(`[...$$('#set-look .seg')].find(b => b.textContent === ${JSON.stringify(label)}).click(); true`);
    await pick(page, 'Largest');
    await page.waitFor(`document.documentElement.dataset.text === 'larger'`, 3000, 'at once here');
    eq(await sizes(page), ['19.5px', '20.8px', 'larger'], 'every text 130 %');
    await page.waitFor(`fetch('api/settings').then(r => r.json()).then(s => s.appearance?.text === 'larger')`, 5000, 'saved for all devices');
    await other.waitFor(`document.documentElement.dataset.text === 'larger'`, 8000, 'the other page follows');
    eq(await page.evaluate(`[...$$('#set-look .seg')].find(b => b.textContent === 'Largest').getAttribute('aria-pressed')`), 'true', 'shown as chosen');
    // A field keeps 16 px at least (a phone zooms into a smaller one): at Smaller too
    await pick(page, 'Smaller');
    await page.waitFor(`document.documentElement.dataset.text === 'small'`, 3000);
    eq(await page.evaluate(`[getComputedStyle(document.body).fontSize, getComputedStyle($('#text')).fontSize]`), ['13.5px', '16px'], 'Smaller: 90 %, the message box 16 px');
    // This device only: Larger here, the other page keeps Smaller
    await page.evaluate(`[...$$('#set-look input[type=radio]')][1].click()`);
    await page.waitFor(`Boolean(ownLook())`, 5000, 'its own look');
    await pick(page, 'Larger');
    await page.waitFor(`document.documentElement.dataset.text === 'large' && ownLook()?.text === 'large'`, 5000, 'Larger, here only');
    await ctx.sleep(800);
    eq((await sizes(other))[2], 'small', 'the other page keeps Smaller');
    // A reload starts in it (theme.js), before the server answers
    await page.goto('about:blank');
    await page.goto(`${server.base}/`);
    eq(await page.evaluate(`document.documentElement.dataset.text`), 'large', 'at once after a reload');
    await page.waitFor(`typeof paired !== 'undefined' && paired && net.state === 'online'`, 10000, 'signed in again');
    // Normal: nothing left (the server keeps no text at all)
    await page.evaluate(`openSettings('look')`);
    await page.waitFor(`[...$$('#set-look .seg')].some(b => b.textContent === 'Normal')`, 5000);
    await pick(page, 'Normal');
    await page.waitFor(`!document.documentElement.dataset.text`, 3000, 'Normal here');
    await page.waitFor(`fetch('api/devices').then(r => r.json()).then(r => { const a = r.devices.find(d => d.id === me.id)?.settings?.appearance; return a && !('text' in a); })`, 5000, 'nothing kept for Normal');
    eq(await sizes(page), ['15px', '16px', ''], 'as it was');
    eq([...page.errors, ...other.errors], [], 'no page errors');
  });

  test('settings, remade (2026-10-15): one page at a time by group; the search finds rows on every page and Esc clears it; old section names open the right page; a phone shows the list first and ‹ goes back', async ctx => {
    const page = await ctx.signedIn();
    await dev(ctx, 'Pixel').me();
    await page.evaluate(`openSettings('devices')`);
    await page.waitFor(`$('#set-devices')?.textContent.includes('Pixel')`, 8000, 'Devices');
    eq(await page.evaluate(`[$$('#settingsBody > .set-page').length, $('#settingsNav [aria-current="true"]').dataset.page, [...$$('#settingsNav .set-group-label')].map(x => x.textContent)]`),
      [1, 'devices', ['This device', 'All devices', 'Your Beam']], 'one page, its button current, the groups');
    await page.evaluate(`$('#settingsNav [data-page="security"]').click()`);
    await page.waitFor(`$('#set-security') !== null && !$('#set-devices')`, 3000, 'Security instead');
    const search = q => page.evaluate(`(() => { const s = $('#settingsSearch'); s.value = ${JSON.stringify(q)}; s.dispatchEvent(new Event('input')); return true; })()`);
    await search('password');
    await page.waitFor(`$('#settingsDlg').classList.contains('searching') && $('#set-security') !== null`, 3000, 'results');
    eq(await page.evaluate(`[...$$('#settingsBody .set-page')].map(p => p.id)`), ['set-security'], 'only Security has a password');
    // (1.46) "battery is low": since 1.45 the health switch says "a phone’s battery is hot", so "battery" alone finds two
    await search('battery is low');
    await page.waitFor(`$('#set-alerts') !== null && [...$$('#set-alerts label.check')].filter(l => !l.closest('[hidden]')).length === 1`, 3000, 'Alerts: just the battery switch');
    await search('zzzz nothing');
    await page.waitFor(`/No settings match/.test($('#settingsBody').textContent)`, 3000, 'nothing found');
    await page.evaluate(`$('#settingsSearch').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); true`);
    await page.waitFor(`!$('#settingsDlg').classList.contains('searching') && $('#settingsSearch').value === '' && $('#set-security') !== null && $('#settingsDlg').open`, 3000, 'Esc: the page again, Settings open');
    await page.evaluate(`openSettings('device')`);
    await page.waitFor(`$('#set-general input[type=text]') !== null`, 3000, 'the old "device": General');
    await page.evaluate(`$('#settingsDlg').close()`);
    // A phone: the list of pages, then a page with its name in the head and ‹ back.
    await page.viewport(390, 844, true);
    await page.evaluate(`openSettings()`);
    await page.waitFor(`$('#settingsDlg').classList.contains('on-list') && $('#settingsBody').children.length === 0`, 3000, 'the list of pages');
    await page.evaluate(`$('#settingsNav [data-page="alerts"]').click()`);
    await page.waitFor(`$('#settingsDlg').classList.contains('on-page') && $('#set-alerts') !== null && $('#settingsTitle').textContent === 'Alerts'`, 3000, 'Alerts, its name in the head');
    await page.evaluate(`$('#settingsBack').click()`);
    await page.waitFor(`$('#settingsDlg').classList.contains('on-list') && $('#settingsTitle').textContent === 'Settings'`, 3000, 'back to the list');
    await page.evaluate(`$('#settingsDlg').close()`);
    eq(page.errors, [], 'no page errors');
  });

  test('dialogs: one that replaces another (or a second chooser) is not ended by the first one closing', async ctx => {
    const page = await ctx.signedIn();
    const phone = dev(ctx, 'Pixel');
    await phone.me();
    await page.waitFor(`deviceById('${phone.id}') !== undefined`, 8000);
    // The browser fires the first dialog's "close" a moment later, while the second is already showing.
    const r = await page.evaluate(`(async () => {
      openDialog({ title: 'First', body: [] });
      let answer = 'pending';
      confirmDialog({ title: 'Second', text: 'Still here?' }).then(v => { answer = v; });
      await new Promise(res => setTimeout(res, 300));
      const shown = [$('#genDlg').open, $('#genTitle').textContent, answer];
      [...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'OK').click();
      await new Promise(res => setTimeout(res, 100));
      return [...shown, answer];
    })()`);
    eq(r, [true, 'Second', 'pending', true], 'the confirm stays open and answers for itself');
    const c = await page.evaluate(`(async () => {
      let first = 'pending', second = 'pending';
      chooseConv('first').then(v => { first = v; });
      chooseConv('second').then(v => { second = v; });
      await new Promise(res => setTimeout(res, 300));
      const shown = [$('#chooseDlg').open, $('#chooseWhat').textContent, first, second];
      $('#chooseList .conv[data-conv="${phone.id}"]').click();
      await new Promise(res => setTimeout(res, 100));
      return [...shown, second];
    })()`);
    eq(c, [true, 'second', null, 'pending', phone.id], 'the first chooser gives way; the second one picks');
  });

  test('text preview (1.25.3): UTF-16 with its mark or without, the Windows code page and UTF-8 read right; a file that isn’t text says so; a big log’s end; “Show only lines with…”', async ctx => {
    const { page, phone, meId } = await withPhone(ctx);
    const utf16 = (s, bom = true) => Buffer.concat([bom ? Buffer.from([0xff, 0xfe]) : Buffer.alloc(0), Buffer.from(s, 'utf16le')]);
    const lines = n => Array.from({ length: n }, (_, i) => `line ${i + 1}${i % 50 === 0 ? ' ERROR disk full' : ''}`).join('\r\n');
    const files = [
      ['ipconfig.txt', utf16('Windows IP Configuration\r\nIPv4 Address. . : 192.0.2.7\r\n')], // (Windows PowerShell's `>`)
      ['nobom.log', utf16('started fine\r\nstill fine\r\n', false)],
      ['ansi.csv', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x3b, 0x31, 0x0d, 0x0a])], // "café;1" in Windows-1252
      ['program.ppcl', Buffer.from('00010 C THE AIR HANDLER\n00020 ON(AHU1)\n')],
      ['really.txt', PNG_1PX], // a picture named .txt
      ['big.log', Buffer.from(lines(20000))],
    ];
    for (const [name, bytes] of files) await phone.file(name, bytes, [meId]);
    await page.waitFor(`itemsIn('${phone.id}').length === ${files.length}`, 8000, 'the files');
    eq(await page.evaluate(`TEXTLIKE.test('program.ppcl') && TEXTLIKE.test('settings.reg')`), true, 'PPCL and .reg are previewed');
    const open = async name => {
      await page.evaluate(`previewTextFile(itemsIn('${phone.id}').find(i => i.name === ${JSON.stringify(name)})); true`);
      await page.waitFor(`$('#genDlg').open && $('#genTitle').textContent === ${JSON.stringify(name)} && !/^Loading/.test($('#genBody pre').textContent)`, 8000, `${name} shown`);
      return page.evaluate(`[$('#genBody p').textContent, $('#genBody pre').textContent]`);
    };
    let [about, text] = await open('ipconfig.txt');
    assert(/UTF-16/.test(about) && text.startsWith('Windows IP Configuration') && !text.includes('\u0000'), `${about} | ${text.slice(0, 80)}`);
    [about, text] = await open('nobom.log');
    assert(/UTF-16/.test(about) && text.startsWith('started fine'), `${about} | ${text.slice(0, 40)}`);
    [about, text] = await open('ansi.csv');
    assert(/Windows \(ANSI\)/.test(about) && text.startsWith('café;1'), `${about} | ${text}`);
    [about, text] = await open('program.ppcl');
    assert(/UTF-8/.test(about) && /ON\(AHU1\)/.test(text), `${about} | ${text}`);
    [, text] = await open('really.txt');
    assert(/doesn’t look like a text file/.test(text), text);
    eq(await page.evaluate(`$('#genBody .line-filter').hidden`), true, 'no filter for it');
    // A big log: its start, then its end, then only its lines with “error” (case doesn't count).
    [about, text] = await open('big.log');
    assert(/^The first 64 KB of/.test(about) && text.startsWith('line 1 ERROR'), about);
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent === 'End').click(); true`);
    await page.waitFor(`/^The last 64 KB/.test($('#genBody p').textContent)`, 8000, 'its end');
    text = await page.evaluate(`$('#genBody pre').textContent`);
    assert(text.trimEnd().endsWith('line 20000') && !text.startsWith('line 1 '), text.slice(-40));
    await page.evaluate(`(() => { const i = $('#genBody .line-filter input[type=search]'); i.value = 'error'; i.dispatchEvent(new Event('input')); return true; })()`);
    await page.waitFor(`/ of /.test($('#genBody .line-count').textContent)`, 3000, 'filtered');
    const shown = await page.evaluate(`$('#genBody pre').textContent.split('\\n')`);
    assert(shown.length > 10 && shown.every(l => /ERROR disk full/.test(l)), shown.slice(0, 3).join(' | '));
    await page.evaluate(`$('#genDlg').close()`);
  });

  test('server log (1.25.3): Settings → Server log shows only the lines with what you type, or only warnings and errors; More lines', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`serverHas('logs')`, 8000, 'the server has its log');
    await page.evaluate(`showLogs(); true`);
    await page.waitFor(`$('#genDlg').open && $('#genBody pre').textContent.length > 0 && !/^Loading/.test($('#genBody pre').textContent)`, 8000, 'the log');
    const all = await page.evaluate(`$('#genBody pre').textContent.split('\\n').length`);
    await page.evaluate(`(() => { const i = $('#genBody .line-filter input[type=search]'); i.value = 'signed in'; i.dispatchEvent(new Event('input')); return true; })()`);
    await page.waitFor(`/ of /.test($('#genBody .line-count').textContent)`, 3000, 'filtered');
    const lines = await page.evaluate(`$('#genBody pre').textContent.split('\\n')`);
    assert(lines.length < all && lines.every(l => /signed in/i.test(l)), lines.slice(0, 3).join(' | '));
    await page.evaluate(`(() => { const i = $('#genBody .line-filter input[type=search]'); i.value = ''; i.dispatchEvent(new Event('input')); $('#genBody .line-filter label.check input').click(); return true; })()`);
    await page.waitFor(`/ of /.test($('#genBody .line-count').textContent)`, 3000, 'warnings and errors');
    const important = await page.evaluate(`$('#genBody pre').textContent.split('\\n')`);
    assert(important.every(l => /WARN|ERROR|FAIL|Crashed|Exception|!!|No warnings/i.test(l)), important.slice(0, 3).join(' | '));
    eq(await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].map(b => b.textContent)`), ['More lines', 'Refresh']);
    await page.evaluate(`$('#genDlg').close()`);
  });

  test('1.33 Alerts inbox: an app added in Settings (its key once), alerts posted the ntfy way: the Alerts row with its count, the list in place of a conversation (newest first, chips, Open, High, new ones marked), a toast with Show when it’s closed (none for a quiet one), delete, mute; the list alone at #alerts', async ctx => {
    const page = await ctx.signedIn();
    const shot = name => process.env.BEAM_INBOX_SHOTS ? page.screenshot(`${ctx.SHOTS}/${name}.png`) : null;
    await page.waitFor(`serverHas('inbox') && me.trusted === true`, 8000, 'an approved sign-in on a Beam with the inbox');
    // (The suite's server has run other tests: Beam's own alerts from them go, and everything so far counts as read.)
    await page.evaluate(`(async () => { await api('api/inbox/alerts?sender=beam', { method: 'DELETE' }); await api('api/inbox/read', jsonBody({ at: Date.now() }, 'PUT')); await loadInbox(); return true; })()`);
    await page.waitFor(`alertsBox.loaded && !alertsBox.list.length && alertsBox.read > 0`, 5000, 'a clean start');
    // Settings → Alerts: add an app; its key and addresses are shown once.
    await page.evaluate(`openSettings('alerts'); true`);
    await page.waitFor(`Boolean($('.inbox-add input'))`, 8000, 'the add box');
    await page.evaluate(`(() => { const f = $('.inbox-add'); f.querySelector('input').value = 'Stock Watcher'; f.requestSubmit(); return true; })()`);
    await page.waitFor(`Boolean($('.inbox-made'))`, 8000, 'the key, once');
    const made = await page.evaluate(`({ key: alertsBox.made.key, labels: $$('.inbox-made .set-label').map(x => x.textContent), values: $$('.inbox-made-value').map(x => x.textContent) })`);
    assert(/^bn_[A-Za-z0-9_-]{32}$/.test(made.key), made.key);
    eq(made.labels.includes('Topic') && made.labels.includes('Try it'), true, made.labels.join());
    assert(made.values.includes(made.key) && made.values.some(v => v.endsWith(`/notify/${made.key}`)), made.values.join(' | '));
    await shot('inbox-settings');
    await page.evaluate(`[...$$('.inbox-made .btn')].find(b => b.textContent.trim() === 'Done').click(); true`);
    await page.waitFor(`!$('.inbox-made') && $$('.inbox-app-row').length === 1`, 3000, 'the key hidden; the app listed').catch(async err => {
      throw new Error(`${err.message} ${await page.evaluate(`JSON.stringify([Boolean($('.inbox-made')), $$('.inbox-app-row').length, alertsBox.loaded, [...alertsBox.senders.keys()], $("#settingsDlg").open, settingsSection])`)}`);
    });
    await page.evaluate(`$('#settingsDlg').close(); true`);
    // Two alerts the ntfy way (JSON at the root, as Stock Watcher and SHOPTrend send them).
    const post = body => fetch(`${ctx.srv.base}/notify/`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: made.key, ...body }) }).then(r => r.status);
    eq(await post({ title: 'Back in stock', message: 'UniFi U7 Pro, us store', priority: 4, tags: ['package'], click: 'https://store.example.com/u7' }), 200);
    eq(await post({ title: 'Price drop', message: 'Dream Router 7: $279 (was $299)', priority: 3, tags: ['chart_with_downwards_trend'] }), 200);
    await page.waitFor(`Boolean($('.inbox-row')) && $('.inbox-row .badge').textContent === '2'`, 8000, 'the Alerts row with 2 new');
    eq(await page.evaluate(`$('.inbox-row .conv-preview').textContent`), 'Stock Watcher: 📉 Price drop');
    // Open: newest first, in place of a conversation; looked at (the count goes); the toast stays away while it's open.
    await page.evaluate(`$('.inbox-row').click(); true`);
    await page.waitFor(`inboxOpen() && $$('#inboxPanel .inbox-alert').length === 2`, 5000, 'the list');
    eq(await page.evaluate(`[$('#threadName').textContent, $('#app').classList.contains('inbox-open'), getComputedStyle($('#thread')).display, getComputedStyle($('#composer')).display]`), ['Alerts', true, 'none', 'none']);
    eq(await page.evaluate(`$$('#inboxPanel .inbox-alert').map(c => [c.querySelector('.inbox-title').textContent, c.classList.contains('new'), c.querySelector('.inbox-prio')?.textContent || ''])`),
      [['📉 Price drop', true, ''], ['📦 Back in stock', true, 'High']]);
    eq(await page.evaluate(`[...$$('#inboxPanel .inbox-alert')[1].querySelectorAll('.inbox-actions .btn')].map(b => b.textContent.trim())`), ['Open']);
    await page.waitFor(`$('.inbox-row .badge').hidden && alertsBox.read === alertsBox.list[0].at`, 3000, 'read');
    await page.waitFor(`fetch('api/inbox', { headers: idHeaders() }).then(r => r.json()).then(j => j.read === alertsBox.read)`, 3000, 'the server knows');
    eq(await page.evaluate(`$$('#inboxPanel .inbox-chips .chip').map(c => c.textContent)`), ['All', 'Stock Watcher']);
    await shot('inbox-panel');
    eq(await post({ message: 'Third one', priority: 4 }), 200);
    await page.waitFor(`$$('#inboxPanel .inbox-alert').length === 3 && $('#inboxPanel .inbox-alert .inbox-text').textContent === 'Third one'`, 5000, 'a new one on top');
    eq(await page.evaluate(`$('#toast')?.classList.contains('show') && /Third one/.test($('#toast').textContent) ? 'toast' : 'none'`), 'none', 'no toast while the list is open');
    // A chip narrows it; the app's bar has its menu (Mute).
    await page.evaluate(`$$('#inboxPanel .inbox-chips .chip')[1].click(); true`);
    await page.waitFor(`alertsBox.filter !== '' && Boolean($('#inboxPanel .inbox-sender'))`, 3000, 'one app');
    await page.evaluate(`$('#inboxPanel .inbox-sender .icon-btn').click(); true`);
    await page.waitFor(`$('#menu') && !$('#menu').hidden`, 3000, 'its menu');
    eq(await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].map(b => b.textContent.trim())`),
      ['Mute', 'Snooze for an hour', 'Snooze for 8 hours', 'Snooze until tomorrow 8:00', 'Rename', 'New key…', 'Clear its alerts', 'Remove the app…']);
    await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].find(b => b.textContent.trim() === 'Mute').click(); true`);
    await page.waitFor(`/Muted/.test($('#inboxPanel .inbox-sender').textContent)`, 5000, 'muted');
    await page.evaluate(`patchSender(alertsBox.senders.get(alertsBox.filter), { muted: false }); true`);
    // Delete one.
    await page.evaluate(`$('#inboxPanel .inbox-alert .inbox-del').click(); true`);
    await page.waitFor(`$$('#inboxPanel .inbox-alert').length === 2`, 3000, 'deleted');
    // Closed (a conversation open): a toast with Show; a quiet one (priority 2) only lists.
    await page.evaluate(`openConv('all'); true`);
    await page.waitFor(`!inboxOpen() && getComputedStyle($('#thread')).display !== 'none'`, 3000, 'back to a conversation');
    eq(await post({ message: 'Morning check-in: all quiet', priority: 2 }), 200);
    await page.waitFor(`$('.inbox-row .badge').textContent === '1'`, 5000, 'counted');
    await new Promise(r => setTimeout(r, 400));
    eq(await page.evaluate(`/all quiet/.test($('#toast')?.textContent || '') && $('#toast').classList.contains('show') ? 'toast' : 'none'`), 'none', 'a quiet one doesn’t pop up');
    eq(await post({ title: 'Controller dark', message: 'AHU-3 hasn’t answered for 10 minutes', priority: 5 }), 200);
    await page.waitFor(`/Stock Watcher: Controller dark/.test($('#toast')?.textContent || '')`, 5000, 'a toast');
    await page.evaluate(`$('#toastAction').click(); true`);
    await page.waitFor(`inboxOpen() && alertsBox.filter !== ''`, 3000, 'Show opens its app’s alerts');
    // The list alone (#alerts: the phone's screen), its own stream keeping it up to date; Back clears the chip first.
    await page.goto('about:blank');
    await page.goto(`${ctx.srv.base}/#alerts`);
    await page.waitFor(`document.documentElement.classList.contains('alerts-mode') && $$('#inboxPage .inbox-alert').length === 4`, 8000, 'the page of its own');
    eq(await page.evaluate(`[$('#genTitle').textContent, Boolean($('#inboxPage .inbox-bar .btn'))]`), ['Alerts', false], 'no Apps… there');
    eq(await page.evaluate(`$('#genFoot').hidden`), true, '(1.35.2) one way to close it: its x, no Close button below');
    eq(await post({ message: 'Live on the page', priority: 3 }), 200);
    await page.waitFor(`$('#inboxPage .inbox-alert .inbox-text')?.textContent === 'Live on the page'`, 5000, 'its stream');
    await page.evaluate(`$$('#inboxPage .inbox-chips .chip')[1].click(); true`);
    eq(await page.evaluate('alertsBack()'), true, 'Back: all of them again');
    eq(await page.evaluate('alertsBack()'), false, 'then the app closes it');
    eq(page.errors, [], 'no page errors');
  }, { requires: 'inbox' });

  test('1.32 Commands: Device info runs one on a PC that allows it; its output streams in (errors apart), the exit code; Stop; recent ones; Command Prompt takes one line; the panel alone at #commands=', async ctx => {
    const page = await ctx.signedIn();
    // The PC's side: its app's requests (from a Tailscale address of its own), its stream, its answers to command-run.
    const fakeCmdPc = cfg => {
      const H = { Authorization: `Bearer ${cfg.key}`, 'X-Beam-Device-Id': cfg.id, 'X-Beam-Device': encodeURIComponent(cfg.name), 'X-Beam-Platform': 'windows', 'X-Beam-App-Version': '1.25.0', 'X-Beam-Profile': 'b1c2d3e4f5a60718' };
      const f = window.fakeCmd = { runs: [], stops: [] };
      const api = (method, p, body) => fetch(p, { method, headers: { ...H, ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
      const post = (id, seq, body) => api('POST', '/api/devices/me/commands', { id, seq, ...body }).then(r => r.json().catch(() => ({})));
      const wait = ms => new Promise(r => setTimeout(r, ms));
      f.status = fields => api('PUT', '/api/devices/me/status', fields).then(r => r.status);
      f.me = () => api('GET', '/api/me').then(r => r.status);
      async function answer(d) {
        f.runs.push({ id: d.id, shell: d.shell, command: d.command, by: d.by });
        let seq = 0;
        await post(d.id, ++seq, { running: true });
        if (d.command.startsWith('long')) {
          await post(d.id, ++seq, { out: [{ s: 'o', t: 'working\n' }] });
          for (let i = 0; i < 150 && !f.stops.includes(d.id); i++) await wait(100);
          await post(d.id, ++seq, { end: { code: -1, stopped: true, ms: 1234 } });
          return;
        }
        await post(d.id, ++seq, { out: [{ s: 'o', t: `ran: ${d.command}\n` }] });
        await wait(600);
        await post(d.id, ++seq, { out: [{ s: 'e', t: 'a warning\n' }, { s: 'o', t: 'done\n' }] });
        await post(d.id, ++seq, { end: { code: d.command.includes('fail') ? 2 : 0, ms: 900 } });
      }
      f.open = () => new Promise(resolve => {
        fetch(`/api/events?device=${encodeURIComponent(cfg.id)}&platform=windows&name=${encodeURIComponent(cfg.name)}&version=1.25.0`, { headers: H }).then(async res => {
          resolve(res.status);
          const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += value;
            let i;
            while ((i = buf.indexOf('\n\n')) >= 0) {
              const lines = buf.slice(0, i).split('\n');
              buf = buf.slice(i + 2);
              const ev = lines.find(l => l.startsWith('event: '))?.slice(7);
              const data = lines.find(l => l.startsWith('data: '))?.slice(6);
              if (ev === 'command-run') answer(JSON.parse(data));
              if (ev === 'command-stop') f.stops.push(JSON.parse(data).id);
            }
          }
        }).catch(() => resolve(0));
      });
    };
    const id = `cmdpc${ctx.uid()}${ctx.uid()}`.slice(0, 18);
    const pc = await ctx.browser.newPage({ xff: ctx.nextIp() });
    await pc.goto(`${ctx.srv.base}/manifest.webmanifest`);
    await pc.evaluate(`(${fakeCmdPc})(${JSON.stringify({ id, name: 'Cmd PC', key: ctx.srv.key })}); true`);
    eq(await pc.evaluate('fakeCmd.me()'), 200, 'the PC signs in');
    eq(await pc.evaluate(`fakeCmd.status({ remoteControl: true, locked: false, commands: false })`), 204);
    eq(await pc.evaluate('fakeCmd.open()'), 200, 'the PC’s app stream');
    // Off there: Device info says how it's turned on, and has no Run a command.
    await page.waitFor(`deviceById('${id}')?.online && deviceById('${id}')?.status?.commands === false`, 8000, 'the PC with commands off');
    await page.evaluate(`openDeviceInfo(deviceById('${id}')); true`);
    const info = await page.evaluate(`[$('#genBody .facts').textContent, [...$('#genFoot').querySelectorAll('button')].map(b => b.textContent.trim())]`);
    assert(/CommandsOff \(turned on at that PC/.test(info[0]) && !info[1].includes('Run a command'), JSON.stringify(info));
    eq(await pc.evaluate(`fakeCmd.status({ commands: true })`), 204);
    await page.waitFor(`deviceById('${id}')?.can?.commands === true`, 8000, 'the PC allows commands now');
    await page.evaluate(`openDeviceInfo(deviceById('${id}')); true`);
    await page.evaluate(`[...$('#genFoot').querySelectorAll('button')].find(b => b.textContent.trim() === 'Run a command').click(); true`);
    await page.waitFor(`commandsOpen() && $('#genTitle').textContent === 'Run a command on Cmd PC'`, 8000, 'the panel').catch(async err => { throw new Error(`${err.message} ${await page.evaluate(`JSON.stringify([$('#genTitle').textContent, [...$('#genFoot').querySelectorAll('button')].map(b => b.textContent.trim()), typeof openCommands, typeof commandsOpen])`)} ${JSON.stringify(page.errors)}`); });
    eq(await page.evaluate(`[$('#cmdShell').value, $('#cmdRunBtn').disabled, $('#cmdStopBtn').hidden, $('#cmdOut').hidden]`), ['powershell', true, true, true], 'PowerShell first; Run waits for a command');
    // A command: Enter runs it; its output comes as it's printed, errors in their own colour, then the exit code.
    await page.evaluate(`(() => { const t = $('#cmdText'); t.value = 'Get-Date'; t.dispatchEvent(new Event('input')); t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); return true; })()`);
    await page.waitFor(`/ran: Get-Date/.test($('#cmdOut').textContent) && !$('#cmdStopBtn').hidden`, 5000, 'its first output, while it runs');
    await page.evaluate(`refreshDeviceInfo(); true`); // (a device update while it runs: the panel stays, not Device info)
    assert(await page.evaluate(`commandsOpen() && Boolean($('#cmdOut'))`), 'the panel stays through a device update');
    assert(/Running on Cmd PC/.test(await page.evaluate(`$('#cmdStatus').textContent`)), 'says it runs');
    await page.waitFor(`/Exit code 0/.test($('#cmdStatus').textContent)`, 5000, 'its end');
    eq(await page.evaluate(`[$('#cmdOut .cmd-head').textContent, $('#cmdOut .cmd-err').textContent, /done/.test($('#cmdOut').textContent), $('#cmdStatus').textContent, $('#cmdRunBtn').hidden]`),
      ['PS> Get-Date\n', 'a warning\n', true, 'Exit code 0 · 0.9 s', false]);
    eq(await pc.evaluate('fakeCmd.runs.map(r => [r.shell, r.command])'), [['powershell', 'Get-Date']], 'the PC got it as typed');
    if (process.env.BEAM_CMD_SHOTS) await page.screenshot(`${ctx.SHOTS}/commands-desktop.png`); // (a look, on request)
    // Shift+Enter is a new line in PowerShell; a failing one says its code.
    await page.evaluate(`(() => { const t = $('#cmdText'); t.value = 'Get-Item nope'; t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })); return true; })()`);
    eq(await pc.evaluate('fakeCmd.runs.length'), 1, 'Shift+Enter didn’t run it');
    await page.evaluate(`$('#cmdText').value = '$x = 1\\nWrite-Output fail'; $('#cmdRunBtn').click(); true`);
    await page.waitFor(`/Exit code 2/.test($('#cmdStatus').textContent)`, 5000, 'a failing one');
    eq(await page.evaluate(`[$$('#cmdOut .cmd-head').length, $$('#cmdOut .cmd-head')[1].textContent, $('#cmdStatus').classList.contains('err')]`), [2, 'PS> $x = 1 …\n', true]);
    // Stop: the PC is told; the end says stopped.
    await page.evaluate(`$('#cmdText').value = 'long-one'; $('#cmdRunBtn').click(); true`);
    await page.waitFor(`/working/.test($('#cmdOut').textContent)`, 5000, 'the long one runs');
    await page.evaluate(`$('#cmdStopBtn').click(); true`);
    await page.waitFor(`/^Stopped \\(exit code -1\\) · 1\\.2 s$/.test($('#cmdStatus').textContent)`, 8000, 'stopped');
    eq(await pc.evaluate('fakeCmd.stops.length'), 1, 'the PC heard the stop');
    // Command Prompt takes one line (nothing is sent); one line runs.
    await page.evaluate(`(() => { $('#cmdShell').value = 'cmd'; $('#cmdShell').dispatchEvent(new Event('change')); $('#cmdText').value = 'dir\\ncd ..'; $('#cmdRunBtn').click(); return true; })()`);
    assert(/takes one line/.test(await page.evaluate(`$('#cmdStatus').textContent`)), 'one line');
    eq(await pc.evaluate('fakeCmd.runs.length'), 3);
    await page.evaluate(`$('#cmdText').value = 'ver'; $('#cmdRunBtn').click(); true`);
    await page.waitFor(`/Exit code 0/.test($('#cmdStatus').textContent) && $$('#cmdOut .cmd-head').length === 4`, 5000, 'Command Prompt');
    eq(await page.evaluate(`$$('#cmdOut .cmd-head')[3].textContent`), '> ver\n');
    // Recent ones, newest first: one click puts it back (its shell too); they can be forgotten.
    eq(await page.evaluate(`$$('#cmdRecent .cmd-recent-item').map(b => b.textContent)`), ['cmdver', 'PSlong-one', 'PS$x = 1', 'PSGet-Date']);
    await page.evaluate(`$$('#cmdRecent .cmd-recent-item')[3].click(); true`);
    eq(await page.evaluate(`[$('#cmdShell').value, $('#cmdText').value]`), ['powershell', 'Get-Date']);
    // Copy and Clear.
    await page.evaluate(`$('#cmdClearBtn').click(); true`);
    eq(await page.evaluate(`[$('#cmdOut').hidden, $('#cmdOut').textContent, $('#cmdStatus').textContent]`), [true, '', '']);
    // Closing the panel while one runs stops it.
    await page.evaluate(`$('#cmdText').value = 'long-two'; $('#cmdRunBtn').click(); true`);
    await page.waitFor(`/working/.test($('#cmdOut').textContent)`, 5000, 'another long one');
    await page.evaluate(`$('#genDlg').close(); true`);
    await pc.waitFor('fakeCmd.stops.length === 2', 5000, 'closing it stopped it');
    // The page of its own (#commands=): the panel alone; Close leaves it.
    await page.goto('about:blank');
    await page.goto(`${ctx.srv.base}/#commands=${id}`);
    await page.waitFor(`typeof commandsOpen === 'function' && commandsOpen() && document.documentElement.classList.contains('commands-mode')`, 8000, 'the panel alone');
    eq(await page.evaluate(`$$('#cmdRecent .cmd-recent-item').length`), 5, 'its recent ones (this browser)');
    await page.evaluate(`(() => { const t = $('#cmdText'); t.value = 'hostname'; t.dispatchEvent(new Event('input')); $('#cmdRunBtn').click(); return true; })()`);
    await page.waitFor(`/Exit code 0/.test($('#cmdStatus').textContent)`, 5000, 'runs from the page of its own').catch(async err => { throw new Error(`${err.message} ${await page.evaluate(`JSON.stringify([$('#cmdStatus').textContent, $('#cmdOut').textContent.slice(0, 200), me.id])`)} ${JSON.stringify(page.errors)}`); });
    if (process.env.BEAM_CMD_SHOTS) {
      const phone = await ctx.signedIn({ width: 412, height: 860, mobile: true });
      await phone.evaluate(`localStorage.setItem('beam.commands.${id}', localStorage.getItem('beam.commands.${id}') || '[]'); true`);
      await phone.goto('about:blank');
      await phone.goto(`${ctx.srv.base}/#commands=${id}`);
      await phone.waitFor(`typeof commandsOpen === 'function' && commandsOpen()`, 8000, 'the phone page').catch(async err => { throw new Error(`${err.message} ${await phone.evaluate(`JSON.stringify([$('#genTitle')?.textContent, $('#genBody')?.textContent, location.hash])`)}`); });
      await phone.evaluate(`(() => { document.documentElement.dataset.theme = 'dark'; const t = $('#cmdText'); t.value = 'Get-Date'; t.dispatchEvent(new Event('input')); $('#cmdRunBtn').click(); return true; })()`);
      await phone.waitFor(`/Exit code 0/.test($('#cmdStatus').textContent)`, 5000, 'its end');
      await phone.evaluate(`document.activeElement.blur(); true`);
      await phone.screenshot(`${ctx.SHOTS}/commands-phone-dark.png`);
    }
    eq(await page.evaluate('commandsBack()'), false, 'Back: the app closes it');
    await page.evaluate(`$$('#cmdRecent .btn').find(b => b.textContent === 'Forget them').click(); true`);
    eq(await page.evaluate(`[$('#cmdRecent').textContent, localStorage.getItem('beam.commands.${id}')]`), ['', null], 'forgotten');
    eq(page.errors, [], 'no page errors');
  }, { requires: 'commands' });

  test('1.31 Sites: the globe opens the list; a site added by address is checked and named by its title; rename, remove with Undo; a found one says its PC and is hidden, not removed', async ctx => {
    const page = await ctx.signedIn();
    const http = await import('node:http');
    const pages = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<title>Garden Pi</title>'); });
    await new Promise(r => pages.listen(0, '127.0.0.1', r));
    const port = pages.address().port;
    const pickMenu = label => page.evaluate(`(() => { const b = [...$('#menu').querySelectorAll('.menu-item')].find(x => x.textContent.trim() === ${JSON.stringify(label)}); if (b) b.click(); return Boolean(b); })()`);
    try {
      await page.waitFor(`!$('#sitesBtn').hidden`, 8000, 'the globe (an approved sign-in)');
      await page.evaluate(`$('#sitesBtn').click(); true`);
      await page.waitFor(`sitesOpen() && /No sites yet/.test($('#sitesList').textContent)`, 8000, 'an empty list');
      await page.evaluate(`(() => { $('#siteAddress').value = '127.0.0.1:${port}'; $('.site-add').requestSubmit(); return true; })()`);
      await page.waitFor(`$$('#sitesList .site-row').length === 1 && $('#sitesList .site-name').textContent === 'Garden Pi'`, 8000, 'added, named by its title');
      eq(await page.evaluate(`[$('#sitesList .site-row').classList.contains('up'), $('#sitesList .site-link').getAttribute('href'), $('#sitesList .site-link').target, $('#siteAddress').value]`),
        [true, `http://127.0.0.1:${port}/`, '_blank', ''], 'answering; it opens in a tab of its own; the box is empty again');

      // Rename in place (Enter saves); Remove goes at once, with Undo.
      await page.evaluate(`siteMenu(sitesState.sites[0], $('#sitesList .site-row .icon-btn')); true`);
      assert(await pickMenu('Rename'), 'Rename in the menu');
      await page.waitFor(`Boolean($('#sitesList .site-name-input'))`, 3000, 'the name box');
      await page.evaluate(`(() => { $('#sitesList .site-name-input').value = 'Greenhouse'; $('#sitesList .site-rename').requestSubmit(); return true; })()`);
      await page.waitFor(`$('#sitesList .site-name')?.textContent === 'Greenhouse'`, 8000, 'renamed');
      await page.evaluate(`siteMenu(sitesState.sites[0], $('#sitesList .site-row .icon-btn')); true`);
      eq(await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].map(b => b.textContent.trim())`), ['Open', 'Copy address', 'Rename', 'Use the page’s own title', 'Remove']);
      assert(await pickMenu('Remove'), 'Remove');
      await page.waitFor(`/No sites yet/.test($('#sitesList').textContent)`, 8000, 'removed');
      await page.evaluate(`$('#toastAction').click(); true`);
      await page.waitFor(`$$('#sitesList .site-row').length === 1 && $('#sitesList .site-name').textContent === 'Greenhouse'`, 8000, 'back with Undo, its name too');

      // Found ones, as the server lists them: the PC they're on, why one isn't answering, Hide (not Remove), the hidden folded away.
      await page.evaluate(`(() => { sitesState.sites.push(
        { id: 'shoppc000001.8000', kind: 'found', url: 'http://shop-pc.tail1234.ts.net:8000/', host: 'shop-pc:8000', name: 'Trends', deviceName: 'Shop PC', up: false, problem: 'it didn’t answer in time' },
        { id: 'shoppc000001.9000', kind: 'found', url: 'http://shop-pc.tail1234.ts.net:9000/', host: 'shop-pc:9000', name: 'Old tool', deviceName: 'Shop PC', hidden: true }); renderSites(); return true; })()`);
      eq(await page.evaluate(`$$('#sitesList .site-row .site-text').map(t => [...t.children].map(c => c.textContent))`),
        [['Greenhouse', `127.0.0.1:${port} · added`], ['Trends', 'shop-pc:8000 · on Shop PC', 'Not answering: it didn’t answer in time']]);
      eq(await page.evaluate(`[$('#sitesHidden summary')?.textContent, $$('#sitesHidden .site-name').map(n => n.textContent), $('#sitesList .site-row.down .site-dot').getAttribute('aria-label')]`),
        ['Hidden (1)', ['Old tool'], 'Not answering: it didn’t answer in time']);
      await page.evaluate(`siteMenu(sitesState.sites[1], $$('#sitesList .site-row .icon-btn')[1]); true`);
      eq(await page.evaluate(`[...$('#menu').querySelectorAll('.menu-item')].map(b => b.textContent.trim())`), ['Open', 'Copy address', 'Rename', 'Hide']);
      await page.evaluate(`closeMenu(); $('#genDlg').close(); true`);
      eq(page.errors, [], 'no page errors');
    } finally {
      await new Promise(r => pages.close(r));
    }
  });

  test('1.34 Notes: the row under All devices; a note written here (to this device, no tick, no read marker); one written on the phone shows with its name; Done both ways; Save to Notes; Send to… (Notes gets its own copy); its menu; Delete', async ctx => {
    const page = await ctx.signedIn();
    await page.waitFor(`notesOn()`, 8000, 'a Beam with notes');
    const meId = await page.evaluate('me.id');
    const phone = dev(ctx, 'Pixel');
    await phone.me();
    await page.waitFor(`Boolean(deviceById('${phone.id}'))`, 8000, 'phone known');
    const order = await page.evaluate(`[...$('#convList').querySelectorAll('button.conv')].map(b => b.dataset.conv)`);
    const at = c => order.indexOf(c);
    assert(at('notes') > at('all') && at('notes') < at(phone.id), `Notes under All devices, before the devices (${order})`);
    eq(await page.evaluate(`targetsOf('notes')`), [meId], 'a note goes to this device (never [], that would be every device)');
    await page.evaluate(`openConv('notes')`);
    eq(await page.evaluate(`[$('#threadName').textContent, $('#text').placeholder, $('#text').disabled]`), ['Notes', 'Write a note…', false]);
    assert(await page.evaluate(`/Your notes/.test($('#thread').textContent)`), 'the empty view says what Notes is');

    // a note written here: to this device, kept as a note, on the right, without a tick
    await page.evaluate(`sendText('buy milk', 'notes')`);
    await page.waitFor(`itemsIn('notes').some(i => i.text === 'buy milk' && !i.sending)`, 8000, 'the note');
    const mine = await page.evaluate(`itemsIn('notes').find(i => i.text === 'buy milk')`);
    eq([mine.note, mine.to], [true, [meId]]);
    eq(await page.evaluate(`(() => { const m = document.querySelector('[data-id="${mine.id}"]'); return [m.classList.contains('mine'), m.querySelector('.tick') === null, m.querySelector('.sender').textContent]; })()`), [true, true, '']);
    await page.evaluate(`checkRead()`);
    eq(await page.evaluate(`readMarks.notes`), undefined, 'no read marker for Notes');
    eq(await page.evaluate(`apiJson('api/me').then(m => m.read?.notes ?? null)`), null, 'none on the server either');

    // one written on the phone: in Notes here too, on the right, with where it came from; nothing unread
    const theirs = await phone.text('from the phone', [phone.id]);
    eq(theirs.note, true);
    await page.waitFor(`itemsIn('notes').some(i => i.id === '${theirs.id}') && document.querySelector('[data-id="${theirs.id}"]') !== null`, 8000, 'the phone’s note');
    eq(await page.evaluate(`(() => { const m = document.querySelector('[data-id="${theirs.id}"]'); return [m.classList.contains('mine'), m.querySelector('.sender').textContent, unread('notes'), itemsIn('${phone.id}').length]; })()`), [true, 'From Pixel', 0, 0], 'not in the phone’s conversation');

    // Done here (the server and the bubble), and the phone ticking its own off arrives live
    await page.evaluate(`toggleNoteDone(itemMap.get('${mine.id}'))`);
    await page.waitFor(`document.querySelector('[data-id="${mine.id}"]').classList.contains('done') && Boolean(document.querySelector('[data-id="${mine.id}"] .done-mark'))`, 5000, 'struck through');
    await waitForServer(ctx, mine.id, i => i.done === true);
    await fetch(`${ctx.srv.base}/api/items/${theirs.id}`, { method: 'PATCH', headers: { ...phone.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ done: true }) });
    await page.waitFor(`itemMap.get('${theirs.id}').done === true && document.querySelector('[data-id="${theirs.id}"]').classList.contains('done')`, 5000, 'the phone’s tick arrived');

    // its menu
    const labels = await page.evaluate(`itemMenuEntries(itemMap.get('${mine.id}'), null, null).filter(e => e && e.label).map(e => e.label)`);
    for (const l of ['Not done', 'Edit', 'Send to…', 'Delete']) assert(labels.includes(l), `the note's menu has ${l} (${labels})`);
    for (const l of ['Reply', 'Save to Notes', 'Delete for everyone']) assert(!labels.includes(l), `not ${l} (${labels})`);

    // Save to Notes from a conversation
    const msg = await phone.text('keep this', [meId]);
    await page.evaluate(`openConv('${phone.id}')`);
    await page.waitFor(`itemMap.has('${msg.id}')`);
    const elsewhere = await page.evaluate(`itemMenuEntries(itemMap.get('${msg.id}'), null, null).filter(e => e && e.label).map(e => e.label)`);
    assert(elsewhere.includes('Save to Notes') && elsewhere.includes('Forward…'), elsewhere);
    await page.evaluate(`saveToNotes(itemMap.get('${msg.id}'))`);
    await page.waitFor(`itemsIn('notes').some(i => i.text === 'keep this' && i.forwardedFrom === '${msg.id}')`, 5000, 'saved to Notes');
    assert(await page.evaluate(`/Saved to Notes/.test($('#toastText').textContent)`), 'toast');

    if (process.env.BEAM_NOTES_SHOTS) { // (screenshots for a look: BEAM_NOTES_SHOTS=1)
      await page.evaluate(`openConv('notes')`);
      await ctx.sleep(500);
      await page.screenshot(`${ctx.SHOTS}/notes-desk.png`);
      await page.evaluate(`applyLook({ theme: 'dark' })`);
      await ctx.sleep(500);
      await page.screenshot(`${ctx.SHOTS}/notes-desk-dark.png`);
      await page.evaluate(`applyLook({ theme: 'auto' })`);
      await page.viewport(390, 844, true);
      await ctx.sleep(300);
      await page.evaluate(`openConv('notes')`);
      await ctx.sleep(500);
      await page.screenshot(`${ctx.SHOTS}/notes-phone.png`);
      await page.evaluate(`showList()`);
      await ctx.sleep(400);
      await page.screenshot(`${ctx.SHOTS}/notes-phone-list.png`);
      await page.viewport(1280, 860, false);
      await ctx.sleep(300);
    }

    // Send to… a device and Notes at once: Notes gets a copy of its own (one item to both would be no note)
    await page.evaluate(`forwardItems([itemMap.get('${mine.id}')], ['notes', '${phone.id}'])`);
    await page.waitFor(`items.filter(i => i.forwardedFrom === '${mine.id}').length === 2`, 5000, 'two copies');
    const copies = (await serverItems(ctx.srv)).filter(i => i.forwardedFrom === mine.id).map(i => [i.note || false, i.to]).sort();
    eq(copies, [[false, [phone.id]], [true, [meId]]].sort());

    // Delete
    await page.evaluate(`openConv('notes'); deleteItems(['${mine.id}'], { undo: false })`);
    await waitForServer(ctx, mine.id, i => !i, 'deleted');
  }, { timeout: 60000 });

  test('1.36 Weather: LocalCast’s weather as a row under Alerts (°F when its page shows imperial, its warning first), opening its page as it is; Settings → Server says where it comes from and turns it off', async ctx => {
    const http = await import('node:http');
    const dash = {
      meta: { site: 'Clifford St', locale: 'Biddeford, Maine', units: 'imperial' }, site: { id: 'home', name: 'Biddeford' },
      now: { age_s: 11, temp: 6.07, feels: 5.5, text: 'Partly cloudy', kind: 'partly', day: false },
      days: [{ hi: 16.04, lo: 2.2, pop: 13 }], hazards: [{ kind: 'freeze', title: 'Freeze risk' }],
    };
    const lc = http.createServer((req, res) => {
      if (req.url === '/api/dashboard') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(dash)); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>LocalCast</title>');
    });
    await new Promise(r => lc.listen(0, '127.0.0.1', r));
    ctx.defer(() => lc.close());
    const url = `http://127.0.0.1:${lc.address().port}/`;
    const page = await ctx.signedIn();
    eq(await page.evaluate(`Boolean($('.weather-row'))`), false, 'no row before LocalCast is known');
    // LocalCast's page added as a site: its title says LocalCast
    eq(await page.evaluate(`apiJson('api/sites', jsonBody({ url: '${url}' })).then(r => r.site.name)`), 'LocalCast');
    await page.evaluate(`(weatherBox.at = 0, loadWeather(true), true)`);
    await page.waitFor(`$('.weather-row .weather-now')?.textContent === '43°'`, 8000, 'the row');
    eq(await page.evaluate(`$('.weather-row .conv-preview').textContent`), 'Freeze risk · Partly cloudy · ↑61° ↓36° · rain 13%');
    eq(await page.evaluate(`$('.weather-row .conv-preview').classList.contains('warn')`), true, 'a warning in the warning colour');
    const order = await page.evaluate(`[...$('#convList').children].map(li => li.querySelector('.conv')?.dataset.conv).filter(Boolean).slice(0, 3)`);
    eq(order[0], 'all', 'All devices first');
    assert(order.indexOf('weather') === (order.includes('alerts') ? 2 : 1), `then Alerts, then Weather (${JSON.stringify(order)})`);
    // It opens LocalCast's own page (a new tab here)
    await page.evaluate(`(window.__opened = [], window.open = u => { window.__opened.push(u); return null; }, $('.weather-row').click(), true)`);
    eq(await page.evaluate('window.__opened'), [url]);
    // Settings → Server: where it comes from; off takes the row away, on brings it back
    await page.evaluate(`openSettings('server')`);
    await page.waitFor(`[...document.querySelectorAll('.set-card h4')].some(h => h.textContent === 'Weather')`, 5000, 'the card');
    const cardText = () => page.evaluate(`[...document.querySelectorAll('.set-card')].find(c => c.querySelector('h4')?.textContent === 'Weather').textContent`);
    assert((await cardText()).includes(`LocalCast, found among your sites: ${url}`), await cardText());
    await page.evaluate(`[...document.querySelectorAll('.set-card')].find(c => c.querySelector('h4')?.textContent === 'Weather').querySelectorAll('button')[1].click()`);
    await page.waitFor(`(serverSettings?.weather?.off) === true`, 5000, 'off');
    await page.evaluate(`(weatherBox.at = 0, loadWeather(true), true)`);
    await page.waitFor(`!$('.weather-row')`, 5000, 'the row gone');
    await page.waitFor(`[...document.querySelectorAll('.set-card')].find(c => c.querySelector('h4')?.textContent === 'Weather')?.textContent.includes('Off:')`, 5000, 'says off');
    await page.evaluate(`[...document.querySelectorAll('.set-card')].find(c => c.querySelector('h4')?.textContent === 'Weather').querySelector('button:last-child').click()`);
    await page.waitFor(`(serverSettings?.weather?.off) === false`, 5000, 'on again');
    await page.evaluate(`(weatherBox.at = 0, loadWeather(true), true)`);
    await page.waitFor(`$('.weather-row .weather-now')?.textContent === '43°'`, 8000, 'the row again');
    eq(page.errors, [], 'no page errors');
  }, { requires: 'weather' });

}
