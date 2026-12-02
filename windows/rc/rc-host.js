// Beam's capture host page (Beam 1.6), embedded in Beam.exe. RcHost runs it in a WebView2 window nobody sees, as
// https://beam-remote-control/rc-host.html. It captures the screen (the browser picks it, with no picker), offers it
// to the viewer over WebRTC with three data channels (ctl, in, mv: research §8.7) and hands everything else to Beam,
// which decides: Beam checks the peer before anything flows (`verified`), injects the input, owns the clipboard and
// talks to the server. This page can't reach the network itself (its CSP has no connect-src; ICE only) and keeps
// nothing: no frames, no input.
// (1.12) A kvm session (another PC's own keyboard and mouse working this one) captures nothing: the same connection
// with its three channels, and no picture at all.
'use strict';
(function () {
  const post = m => window.chrome.webview.postMessage(m);
  const log = m => post({ t: 'log', m: String(m).slice(0, 200) });
  window.addEventListener('error', e => log('error: ' + e.message));
  window.addEventListener('unhandledrejection', e => log('rejection: ' + (e.reason && (e.reason.name || e.reason))));

  // The picture's profiles: "Sharp text" and "Smooth motion" (plan/rd-spike-results.md), and from Beam 1.8 "Data saver"
  // (a phone on mobile data: smaller, fewer frames) and "Auto" (sharp while the screen is still, smooth while it moves,
  // a data saver on mobile data; budgets up to what the network carries). The viewer's settings can override frame
  // rate, data rate, size and codec.
  const PROFILES = {
    text: { fps: 30, kbps: 8000, hint: 'text', pref: 'maintain-resolution' },
    motion: { fps: 60, kbps: 16000, hint: 'motion', pref: 'maintain-framerate' },
    saver: { fps: 15, kbps: 1500, hint: 'text', pref: 'maintain-resolution', box: [1280, 720] },
  };
  const AUTO_KBPS = { text: 15000, motion: 25000 };
  // (1.15) Auto's sharp text at 60 fps too: a click's change waits half as long for the next captured frame (the user's
  // desk, 2026-10-06: 117 ms from a click to the picture at 30 fps, 92 at 60). A still screen sends no more for it.
  const AUTO_FPS = 60;
  let cfg = null, stream = null, track = null, pc = null, ch = null, tr = null;
  const outStream = new MediaStream(); // (1.15) the picture's stream id, before the capture joins it
  let verified = false, hello = null, battery = false, h264First = false, cpuStrikes = 0;
  let settings = { mode: 'text', size: 'auto', vw: 0, vh: 0, fps: 0, kbps: 0, codec: 'auto', net: '' };
  let autoPick = 'text', busyTicks = 0, calmTicks = 0, videoOn = true, src = { w: 0, h: 0 }, codecsKey = '';
  let pendingRemote = [], outCands = [], candTimer = 0, restartTimer = 0, statsTimer = 0, prev = null, lastSelected = null;
  let codecNow = null, encoderNow = null, ended = false, candidatesIn = 0, candidatesAdded = 0, recapturing = null, kvm = false;
  let startSet = false; // (1.17) the first answer has had its start bitrate
  // (1.17.7) The bandwidth floor (see floorNext): its kbps while on (0: off), and the link as this PC's Tailscale sees it
  let floor = { kbps: 0, off: false, fast: 0, bad: 0 }, pathLan = false, pathDirect = false; // (direct: 1.22.1)
  // (1.12.4) Pictures through the clipboard: the `clip` channel of their own (on `ctl` a big one would hold up the pings),
  // Beam's parts sent as it drains (at most 1 MB waiting in it), the viewer's passed to Beam.
  let clipOut = [];
  // (1.12.4) The viewer's control messages from before Beam's own peer check (its hello, when its check was quicker):
  // kept until the check passes, then handled in order; nothing of them counts before it.
  let earlyCtl = [];
  const CLIP_BUFFERED = 1 << 20;
  // Windows' "Stop sharing", or a display change that ended the capture: Beam tells them apart (1.11.4: the second
  // starts again).
  const onTrackEnded = () => { if (!ended) post({ t: 'ended', reason: 'stopped-sharing' }); };

  // The profile now: the viewer's mode (Auto's pick), with its overrides.
  function profile() {
    const mode = settings.mode === 'auto' ? (settings.net === 'cellular' ? 'saver' : autoPick) : settings.mode;
    const p = Object.assign({ name: mode }, PROFILES[mode] || PROFILES.text);
    if (settings.mode === 'auto' && mode !== 'saver') { p.kbps = AUTO_KBPS[mode]; p.fps = AUTO_FPS; }
    // (1.29, the 2026-11-21 audit's RC1) Auto's busy pick keeps the screen's content hint: maintain-framerate and the
    // higher rate do the "smooth" part. With `motion` the encoder stopped treating it as a screen: a window of text
    // opening took 396 ms (606 KB) instead of 129 (123 KB). The hand-picked Smooth motion keeps `motion`.
    if (settings.mode === 'auto' && mode === 'motion') p.hint = 'detail';
    if (settings.fps) p.fps = settings.fps;
    if (settings.kbps) p.kbps = settings.kbps;
    return p;
  }

  // How much smaller than the screen the picture goes (scaleResolutionDownBy): never larger than the viewer shows it
  // (its picture area, zoom included: `window`, and `auto` when the viewer said), or a fixed box (1080p, 720p, Data saver).
  function downscale(p) {
    if (!src.w || !src.h) return 1;
    let box = null;
    if (settings.size === '1080') box = [1920, 1080];
    else if (settings.size === '720') box = [1280, 720];
    else if (settings.size === 'full') box = null;
    else if (p.box && settings.size === 'auto') box = p.box;
    if (box && src.h > src.w) box = [box[1], box[0]];
    let s = box ? Math.max(src.w / box[0], src.h / box[1]) : 1;
    // (the viewer fits the picture into its area, so it shows it at 1/max(w/vw, h/vh) of the screen's size)
    if ((settings.size === 'window' || settings.size === 'auto') && settings.vw >= 64 && settings.vh >= 64) s = Math.max(s, src.w / settings.vw, src.h / settings.vh);
    return Math.max(1, Math.round(s * 100) / 100);
  }

  // ------------------------------------------------------------------ addresses

  const isTailscale = a => /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a) || /^fd7a:115c:a1e0:/i.test(a);
  function canon(ip) {
    if (typeof ip !== 'string' || !ip) return null;
    try { return new URL('http://' + (ip.includes(':') ? '[' + ip + ']' : ip) + '/').hostname.replace(/^\[|\]$/g, ''); } catch (e) { return null; }
  }
  const sameIp = (a, b) => { const x = canon(a); return !!x && x === canon(b); };

  // The strict rewrite (plan/rd.md, spike S2): only the viewer's addresses as the server attested them, same ports, UDP.
  // A host candidate that isn't on Tailscale (an mDNS .local name, a LAN address) becomes copies with those addresses;
  // a Tailscale candidate stays only if it is one of them; everything else is dropped.
  function rewrite(c) {
    if (!c || typeof c.candidate !== 'string' || !c.candidate) return [];
    const p = c.candidate.split(' ');
    if (p.length < 8 || (p[2] || '').toLowerCase() !== 'udp') return [];
    const addr = p[4], typ = p[7];
    const peers = [cfg.peer.ip4, cfg.peer.ip6].filter(Boolean);
    const base = { sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex };
    if (c.usernameFragment) base.usernameFragment = c.usernameFragment;
    if (isTailscale(addr)) return peers.some(ip => sameIp(ip, addr)) ? [Object.assign({ candidate: c.candidate }, base)] : [];
    if (typ !== 'host') return [];
    return peers.map(ip => { const q = p.slice(); q[4] = ip; return Object.assign({ candidate: q.join(' ') }, base); });
  }

  // ------------------------------------------------------------------ capture

  function constraints() {
    const fps = profile().fps;
    return { width: { max: 3840 }, height: { max: 2160 }, frameRate: { ideal: fps, max: fps } };
  }

  // Beam starts this through DevTools with a user gesture. A wrong source name hangs silently: 5 s at most.
  // (1.15) The connection starts at the same time (the offer, ICE, both peer checks: ~0.2 s on a home network, more
  // across the internet), and the capture joins it when it's there (~0.6 s: replaceTrack, no new offer). Until then
  // the screen's size is Beam's (`w`, `h`: its physical pixels); the capture's own frames say for sure a moment later.
  window.rcStart = async function (c) {
    if (cfg) return;
    cfg = c;
    if (c.kvm === true) { kvm = true; await connect(); return; } // (no capture, ever)
    if (c.settings && typeof c.settings === 'object') takeSettings(c.settings); // (a new page after a switch of screens)
    else settings.mode = c.mode === 'motion' ? 'motion' : 'text';
    videoOn = c.video !== false;
    battery = !!c.battery;
    if (c.w > 0 && c.h > 0) { const k = Math.min(1, 3840 / c.w, 2160 / c.h); src = { w: Math.round(c.w * k), h: Math.round(c.h * k) }; }
    let late = false, timer = 0;
    const capture = navigator.mediaDevices.getDisplayMedia({ video: constraints(), audio: false });
    capture.then(s => { if (late || ended) s.getTracks().forEach(t => t.stop()); }, () => {});
    const connecting = connect().catch(e => log('connect: ' + (e && e.name)));
    try {
      const r = await Promise.race([capture, new Promise(res => { timer = setTimeout(() => res('timeout'), 5000); })]);
      clearTimeout(timer);
      if (r === 'timeout') { late = true; post({ t: 'ended', reason: 'capture-timeout' }); return; }
      if (ended) return; // (stopped by the line above)
      stream = r;
    } catch (e) {
      clearTimeout(timer);
      post({ t: 'ended', reason: 'capture-' + (e && e.name || 'error') });
      return;
    }
    track = stream.getVideoTracks()[0];
    track.contentHint = profile().hint;
    track.onended = onTrackEnded;
    post({ t: 'capturing' });
    await connecting; // (the transceiver is there from its first line; the offer may still be on its way)
    if (tr && !ended) { try { await tr.sender.replaceTrack(track); } catch (e) { log('the picture: ' + e.name); } }
    if (videoOn && verified) watchFirstFrame();
    const size = await frameSize(stream); // getSettings() reports the constraint's maximum, not the screen
    if (size.w > 0 && size.h > 0 && (size.w !== src.w || size.h !== src.h)) { src = { w: size.w, h: size.h }; applyParams(); }
    post({ t: 'captured', w: size.w, h: size.h });
  };

  function frameSize(s) {
    return new Promise(res => {
      const v = document.createElement('video');
      let done = false;
      const finish = () => { if (done) return; done = true; const r = { w: v.videoWidth, h: v.videoHeight }; v.srcObject = null; res(r); };
      v.muted = true;
      v.onloadedmetadata = () => { if (v.videoWidth) finish(); else v.onresize = finish; };
      setTimeout(finish, 2000);
      v.srcObject = s;
      v.play().catch(() => {});
    });
  }

  // (1.11.4) A fresh capture of the same screen in place of the old one, on the same connection (replaceTrack: no new
  // offer): after a display change, which can end the capture and leaves Windows' sharing bar drawn for the old
  // scaling; the new capture comes with a new bar. Beam's gate allows it as it did the first (the session is on).
  function recapture() {
    if (recapturing || ended || !stream) return recapturing;
    recapturing = (async () => {
      let late = false, timer = 0, s;
      const capture = navigator.mediaDevices.getDisplayMedia({ video: constraints(), audio: false });
      capture.then(x => { if (late || ended) x.getTracks().forEach(t => t.stop()); }, () => {});
      try {
        s = await Promise.race([capture, new Promise(res => { timer = setTimeout(() => res('timeout'), 5000); })]);
      } catch (e) {
        clearTimeout(timer);
        if (!ended) post({ t: 'ended', reason: 'capture-' + (e && e.name || 'error') + '-again' });
        return;
      }
      clearTimeout(timer);
      if (s === 'timeout') { late = true; if (!ended) post({ t: 'ended', reason: 'capture-timeout-again' }); return; }
      if (ended) return;
      const old = stream;
      const t = s.getVideoTracks()[0];
      t.contentHint = profile().hint;
      t.onended = onTrackEnded;
      stopWatch(); // (its clone would keep the old capture going; the next probe watches the new one)
      try { if (tr) await tr.sender.replaceTrack(t); } catch (e) { log('replace track: ' + e.name); }
      stream = s;
      track = t;
      if (old) old.getTracks().forEach(x => { x.onended = null; x.stop(); });
      const size = await frameSize(s);
      src = { w: size.w, h: size.h };
      post({ t: 'recaptured', w: size.w, h: size.h });
      await applyProfile();
    })().finally(() => { recapturing = null; });
    return recapturing;
  }

  // Tests: a capture attempt with no session; Beam's gate must refuse it.
  window.rcProbe = async function () {
    let timer = 0;
    try {
      const capture = navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      capture.then(s => s.getTracks().forEach(t => t.stop()), () => {});
      const r = await Promise.race([capture, new Promise(res => { timer = setTimeout(() => res('timeout'), 5000); })]);
      clearTimeout(timer);
      post({ t: 'probe', result: r === 'timeout' ? 'no answer' : 'CAPTURED: the gate let it through' });
    } catch (e) {
      clearTimeout(timer);
      post({ t: 'probe', result: 'refused (' + (e && e.name) + ')' });
    }
  };

  // ------------------------------------------------------------------ the connection

  async function connect() {
    earlyCtl = [];
    pc = new RTCPeerConnection({ iceServers: [], bundlePolicy: 'max-bundle', rtcpMuxPolicy: 'require' });
    ch = {
      ctl: pc.createDataChannel('ctl', { negotiated: true, id: 0, ordered: true }),
      in: pc.createDataChannel('in', { negotiated: true, id: 1, ordered: true }),
      mv: pc.createDataChannel('mv', { negotiated: true, id: 2, ordered: false, maxRetransmits: 0 }),
      clip: pc.createDataChannel('clip', { negotiated: true, id: 3, ordered: true }), // (1.12.4; a viewer before it never opens it)
    };
    ch.clip.bufferedAmountLowThreshold = 256 * 1024;
    ch.clip.onbufferedamountlow = drainClip;
    ch.clip.onopen = drainClip;
    ch.clip.onmessage = e => { if (verified && typeof e.data === 'string' && e.data.length <= 80000) post({ t: 'clip', d: e.data }); };
    ch.ctl.onopen = () => { if (verified) sendHello(); };
    ch.ctl.onmessage = e => onCtl(e.data);
    ch.in.onmessage = e => {
      if (!verified || typeof e.data !== 'string' || e.data.length > 16384) return;
      if (e.data.indexOf('"probe"') !== -1) probeSeen(e.data); // (1.15: before Beam turns the square)
      post({ t: 'in', d: e.data });
    };
    ch.mv.onmessage = e => { if (verified && typeof e.data === 'string' && e.data.length <= 512) post({ t: 'mv', d: e.data }); };
    if (!kvm) {
      const p = profile();
      // No video until Beam has checked the peer: the encoding starts inactive. (1.15) And no capture yet: it joins
      // once it's there (rcStart).
      tr = pc.addTransceiver('video', { direction: 'sendonly', streams: [outStream], sendEncodings: [{ active: false, maxBitrate: p.kbps * 1000, maxFramerate: p.fps, scaleResolutionDownBy: downscale(p) }] });
      applyCodecs();
    }
    pc.onicecandidate = e => {
      if (e.candidate) noteNamed(e.candidate);
      queueCandidate(e.candidate ? e.candidate.toJSON() : { candidate: '', sdpMid: null, sdpMLineIndex: null });
    };
    pc.onconnectionstatechange = onState;
    try {
      // (kvm: the stats tick looks at the pair every 2 s instead)
      const ice = tr && tr.sender.transport && tr.sender.transport.iceTransport;
      if (ice) ice.onselectedcandidatepairchange = () => { if (pc && pc.connectionState === 'connected') reportSelected(); };
    } catch (e) { }
    await offer(false);
    statsTimer = setInterval(stats, 2000);
  }

  // AV1 first (the sharpest text), then H.264 High (hardware on NVIDIA), VP9, VP8; never H.264 Constrained Baseline
  // (software OpenH264 here). On battery, or when the CPU is the limit, H.264 High goes first; a codec the viewer
  // picked (1.8) goes before all. Returns whether the order changed (a new offer applies it).
  function applyCodecs() {
    let caps;
    try { caps = RTCRtpSender.getCapabilities('video').codecs; } catch (e) { return false; }
    const type = c => c.mimeType.toLowerCase();
    const high = c => type(c) === 'video/h264' && /profile-level-id=64/i.test(c.sdpFmtpLine || '');
    const baseline = c => type(c) === 'video/h264' && /profile-level-id=42/i.test(c.sdpFmtpLine || '');
    const groups = [c => type(c) === 'video/av1', high, c => type(c) === 'video/vp9', c => type(c) === 'video/vp8'];
    if (battery || h264First) groups.unshift(groups.splice(1, 1)[0]);
    const picked = { av1: 'video/av1', h264: 'video/h264', vp9: 'video/vp9' }[settings.codec];
    if (picked) { const i = groups.findIndex(g => caps.some(c => g(c) && type(c) === picked)); if (i > 0) groups.unshift(groups.splice(i, 1)[0]); }
    const order = [];
    for (const g of groups) for (const c of caps) if (g(c) && !order.includes(c)) order.push(c);
    for (const c of caps) if (!order.includes(c) && !baseline(c) && !/^video\/(av1|h264|vp9|vp8)$/.test(type(c))) order.push(c); // rtx, red, fec
    for (const c of caps) if (!order.includes(c) && !baseline(c)) order.push(c);
    const key = order.slice(0, 4).map(c => type(c) + (c.sdpFmtpLine || '')).join('|');
    if (key === codecsKey) return false;
    codecsKey = key;
    try { tr.setCodecPreferences(order); } catch (e) { log('codec preferences: ' + e.name); }
    return true;
  }

  async function offer(restart) {
    if (!pc) return;
    if (restart) pc.restartIce();
    const o = await pc.createOffer();
    await pc.setLocalDescription(o);
    post({ t: 'signal', kind: 'offer', sdp: pc.localDescription.sdp });
  }

  function queueCandidate(c) {
    outCands.push(c);
    if (outCands.length >= 20) flushCandidates();
    else if (!candTimer) candTimer = setTimeout(flushCandidates, 50);
  }

  function flushCandidates() {
    clearTimeout(candTimer);
    candTimer = 0;
    while (outCands.length) post({ t: 'signal', kind: 'candidates', candidates: outCands.splice(0, 20) }); // the server takes 20 a signal
  }

  function addCandidate(c) {
    pc.addIceCandidate(c).catch(e => log('a candidate: ' + e.name));
  }

  // (1.17) The first picture at a few Mbps instead of WebRTC's own start, which sends the whole first frame slowly (the
  // user's desk, 2026-10-08: 0.7 s between this PC's first frame going out and the laptop showing it; on one PC with no
  // network between, 260 → 120 ms: Beam-dev\research\rc-start\bitrate). The network this viewer had here last time, a
  // little under it (Beam passes it: `net`, kbps), else 4 Mbps; never over the profile's limit (Data saver's 1.5).
  function startKbps() {
    const net = Number(cfg && cfg.net) || 0;
    return Math.max(300, Math.min(net > 0 ? Math.round(net * 0.8) : 4000, 8000, profile().kbps));
  }

  // Bitrates (`x-google-start-bitrate=…;x-google-min-bitrate=…`) on each video codec of the viewer's answer (the sending
  // side takes them from there).
  function withBitrates(sdp, params) {
    const pts = [];
    sdp.replace(/^a=rtpmap:(\d+) (AV1|H264|VP9|VP8)\/90000/gm, (all, pt) => { pts.push(pt); return all; });
    let out = sdp;
    for (const pt of pts) {
      const fmtp = new RegExp('^(a=fmtp:' + pt + ' [^\\r\\n]*)', 'm');
      if (fmtp.test(out)) out = out.replace(fmtp, (all, line) => line + ';' + params);
      else out = out.replace(new RegExp('^(a=rtpmap:' + pt + ' [^\\r\\n]*)(\\r?\\n)', 'm'), (all, line, eol) => line + eol + 'a=fmtp:' + pt + ' ' + params + eol);
    }
    return out;
  }

  // (1.36) Opus in stereo at up to 128 kbps: the answer's fmtp asks for it (Chromium's sender reads it there), so music
  // and a film's sound keep both sides.
  function withStereo(sdp) {
    const pt = (/^a=rtpmap:(\d+) opus\/48000\/2/mi.exec(sdp) || [])[1];
    if (!pt) return sdp;
    const add = ['stereo=1', 'sprop-stereo=1', 'maxaveragebitrate=128000'];
    const fmtp = new RegExp('^(a=fmtp:' + pt + ' )([^\\r\\n]*)', 'm');
    if (fmtp.test(sdp)) {
      return sdp.replace(fmtp, (all, head, rest) => {
        const have = rest.split(';').map(x => x.trim()).filter(x => x && !/^(stereo|sprop-stereo|maxaveragebitrate)=/.test(x));
        return head + have.concat(add).join(';');
      });
    }
    return sdp.replace(new RegExp('^(a=rtpmap:' + pt + ' [^\\r\\n]*)(\\r?\\n)', 'm'), (all, line, eol) => line + eol + 'a=fmtp:' + pt + ' ' + add.join(';') + eol);
  }

  // (1.17.7) The answer's own a=candidate lines come out (they go through the rewrite instead), and a=end-of-candidates
  // too, as the viewer does with this page's offers (remote.js rcStripCandidates). The answer to a later offer (a
  // renegotiation: the floor, a codec the viewer picks) carries the viewer's candidates gathered by then, its mDNS name
  // among them; added as they were, ICE took that pair and Beam's peer check, unable to read its address, hung up
  // (windows-rc, 2026-10-15: "the peer stayed unresolved", 7 s after the floor came on).
  function stripCandidates(sdp) {
    const lines = sdp.split(/\r\n|\n/);
    const mids = [];
    let m = -1;
    for (const line of lines) {
      if (line.startsWith('m=')) mids[++m] = null;
      else if (line.startsWith('a=mid:') && m >= 0) mids[m] = line.slice(6).trim();
    }
    const out = [], candidates = [];
    m = -1;
    for (const line of lines) {
      if (line.startsWith('m=')) m++;
      if (line.startsWith('a=candidate:')) { candidates.push({ candidate: line.slice(2), sdpMid: mids[m] === undefined ? null : mids[m], sdpMLineIndex: Math.max(0, m) }); continue; }
      if (line.startsWith('a=end-of-candidates')) continue;
      out.push(line);
    }
    return { sdp: out.join('\r\n'), candidates };
  }

  // (1.17.7) A bandwidth floor on a link that has shown it's fast (the cloud session's brief, and its bench on Desktop:
  // Beam-dev\plan\rc-big-1015.md). WebRTC's estimate stays near what a mostly still screen sends (~4 Mbps), so a window
  // opening (~120 KB in AV1) went out over ~180 ms and everything after it waited (Measure the delay's square: p90 154 ms;
  // with 12 Mbps: 27; the window 230 → 146 ms). A floor holds where a higher start doesn't, and a still screen sends no
  // more for it. On once the link is fast two ticks running (Tailscale direct on the LAN, or a round trip of 10 ms or
  // less, with no loss); never on mobile data, in Data saver or for keyboard and mouse; at most the profile's limit.
  // Off for the rest of the session after two ticks of loss over 2% or a round trip over 30 ms (a link that can't carry
  // it). The answer of every renegotiation carries it while it's on.
  // (1.22.1) Across the internet too, sized from something measured, never the session's own estimate: `link`, the
  // smaller of this PC's upload and the viewer's download in their Connections speed tests to this Beam, taken where
  // they are now (Beam 1.29.4 passes it with the request). Half of it, at most 20 Mbps and the profile's limit, and only
  // when that's 5 Mbps or more (WebRTC's own estimate is ~4); only on a direct path, never through a relay. Off for the
  // session on loss as above, or when the round trip climbs well over the session's lowest (lowest × 1.5 + 20 ms: the
  // floor queuing up on a link that can't carry it); off for now when the path stops being direct.
  // Pure (rc-floor-check.mjs runs it): `s` the floor now, `t` this tick { rtt, lost, lan, direct, link, allowed, limit };
  // returns the next one, with `act` 'on' / 'off' / '' and `why`.
  function floorNext(s, t) {
    const n = { kbps: s.kbps, off: s.off, fast: s.fast, bad: s.bad, low: s.low, kind: s.kind, act: '', why: '' };
    if (n.off) return n;
    if (t.rtt != null && !(n.low <= t.rtt)) n.low = t.rtt;
    // (1.29, the audit's RC3) 30 Mbps on the LAN (was 12), across the internet half the measured link up to 40 (was 20):
    // a higher floor costs no data (a still screen sends ~89 kbps whatever it is), it only lets a big frame leave sooner
    const measured = t.direct && t.link > 0 ? Math.min(40000, Math.round(t.link * 500)) : 0;
    const wantOf = kind => (!t.allowed ? 0 : kind === 'measured' ? (measured >= 5000 ? Math.min(measured, t.limit) : 0) : Math.min(30000, t.limit));
    const lossy = t.lost != null && t.lost > 2;
    if (n.kbps) {
      const slow = t.rtt != null && (n.kind === 'measured' ? t.rtt > n.low * 1.5 + 20 : t.rtt > 30);
      n.bad = lossy || slow ? n.bad + 1 : 0;
      const want = wantOf(n.kind);
      if (n.bad >= 2) Object.assign(n, { kbps: 0, off: true, act: 'off', why: lossy ? 'loss ' + t.lost + '%' : 'a round trip of ' + t.rtt + ' ms' + (n.kind === 'measured' ? ' (lowest ' + n.low + ')' : '') });
      else if (want < 2000) Object.assign(n, { kbps: 0, fast: 0, act: 'off', why: n.kind === 'measured' && t.allowed && !t.direct ? 'the path isn\'t direct now' : 'not for this picture' });
      else if (want !== n.kbps) Object.assign(n, { kbps: want, act: 'on', why: 'the profile changed' });
      return n;
    }
    const near = t.lan || (t.rtt != null && t.rtt <= 10);
    const kind = near ? 'near' : 'measured';
    const want = wantOf(kind);
    n.fast = want >= 2000 && (near || t.rtt != null) && !lossy ? n.fast + 1 : 0;
    if (n.fast >= 2) {
      Object.assign(n, { kbps: want, kind, act: 'on', why: t.lan ? 'Tailscale direct on the LAN' : near ? 'a round trip of ' + t.rtt + ' ms' : 'the speed tests: ' + t.link + ' Mbit/s between them' });
    }
    return n;
  }

  async function onSignal(m) {
    if (!pc) return;
    if (m.kind === 'answer') {
      if (pc.signalingState !== 'have-local-offer' || typeof m.sdp !== 'string') return;
      // (1.17.7) Its own candidates only through the rewrite (stripCandidates).
      const stripped = stripCandidates(m.sdp);
      const inAnswer = stripped.candidates;
      const answer = soundTr ? withStereo(stripped.sdp) : stripped.sdp; // (1.36)
      // (1.17) The start bitrate on the first answer only: a later one (a codec switch, an ICE restart) keeps the
      // network's estimate. (1.17.7) The floor on every answer while it's on.
      const params = [];
      let start = 0;
      if (!startSet && !kvm) { startSet = true; start = startKbps(); params.push('x-google-start-bitrate=' + start); }
      if (floor.kbps && !kvm) params.push('x-google-min-bitrate=' + floor.kbps);
      if (params.length) {
        try {
          await pc.setRemoteDescription({ type: 'answer', sdp: withBitrates(answer, params.join(';')) });
          if (start) log('the first picture starts at ' + start + ' kbps' + (cfg && cfg.net ? ' (this viewer had ' + cfg.net + ' kbps last time)' : ''));
        } catch (e) { log('the answer\'s bitrates: ' + e.name); }
      }
      if (pc.signalingState === 'have-local-offer') await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      for (const c of pendingRemote.splice(0)) addCandidate(c);
      for (const c of inAnswer) { candidatesIn++; for (const r of rewrite(c)) { candidatesAdded++; addCandidate(r); } }
      await applyParams();
    } else if (m.kind === 'candidates') {
      for (const c of Array.isArray(m.candidates) ? m.candidates : []) {
        candidatesIn++;
        for (const r of rewrite(c)) { candidatesAdded++; if (pc.remoteDescription) addCandidate(r); else pendingRemote.push(r); }
      }
    } else if (m.kind === 'restart') {
      await offer(true);
    }
  }

  async function onState() {
    if (!pc) return;
    const s = pc.connectionState;
    if (s === 'connected') {
      clearTimeout(restartTimer);
      restartTimer = 0;
      await reportSelected();
    } else if (s === 'disconnected') {
      // Gone for over 3 s: an ICE restart (the viewer may ask for one too).
      if (!restartTimer) restartTimer = setTimeout(() => { restartTimer = 0; if (pc && pc.connectionState === 'disconnected') offer(true).catch(e => log('restart: ' + e.name)); }, 3000);
    } else if (s === 'failed') {
      post({ t: 'state', pc: 'failed' });
    }
  }

  async function selected() {
    const s = await pc.getStats();
    let pair = null;
    s.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = s.get(r.selectedCandidatePairId); });
    if (!pair) s.forEach(r => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
    const rc = pair && s.get(pair.remoteCandidateId);
    // (an address that isn't one, like libwebrtc's "redacted-ip.invalid" for a remote it won't reveal, reads as "":
    // not known yet; 1.7.3)
    const ip = rc ? String(rc.address || rc.ip || '') : '';
    return rc ? { ip: isIp(ip) ? ip : '', port: rc.port || 0, type: rc.candidateType || '' } : null;
  }
  function isIp(a) {
    const s = a.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return s !== '0.0.0.0';
    return s.includes(':') && /^[0-9a-f:.]+$/i.test(s) && /[1-9a-f]/i.test(s); // (IPv6, also with an IPv4 tail)
  }

  // (1.17.4) The socket this page talks through gets a candidate when nothing named it. With screen capture only (no
  // camera or microphone), Chromium takes the default route: one socket of each family, bound to every address, and a
  // candidate only for the default route's address. A PC whose network has no IPv6 names none for its IPv6 socket, yet
  // ICE uses it to reach a viewer's Tailscale IPv6 address (a phone on mobile data): the viewer then sees this PC at a
  // port it was never told about ("prflx, no address") and hangs up after 5 s (the user's phone, 2026-10-12: every try
  // over IPv6 failed, every one over IPv4 at home worked). So that socket's own candidate goes out: a host candidate
  // with the unspecified address of its family (what it's bound to) and its port. The viewer puts this PC's attested
  // address in it, as it does in every candidate of this page's, and then reads that address; its check is unchanged.
  const named = new Set(); // "<ufrag> <port>" of every candidate this page gave out
  const ufragNow = () => ((pc && pc.localDescription && /^a=ice-ufrag:(\S+)/m.exec(pc.localDescription.sdp)) || [])[1] || '';
  function noteNamed(c) {
    const p = c && typeof c.candidate === 'string' ? c.candidate.split(' ') : [];
    if (p.length >= 8 && p[2].toLowerCase() === 'udp') named.add(ufragNow() + ' ' + p[5]);
  }
  async function nameOwnSocket() {
    try {
      if (!pc || !pc.localDescription) return;
      const s = await pc.getStats();
      let pair = null;
      s.forEach(r => { if (r.type === 'transport' && r.selectedCandidatePairId) pair = s.get(r.selectedCandidatePairId); });
      const lc = pair && s.get(pair.localCandidateId), rc = pair && s.get(pair.remoteCandidateId);
      if (!lc || !rc || !lc.port || (lc.protocol && lc.protocol !== 'udp')) return;
      const ufrag = ufragNow(), key = ufrag + ' ' + lc.port, rip = String(rc.address || rc.ip || '');
      if (!ufrag || named.has(key) || !isIp(rip)) return; // (named already, or the family isn't known yet)
      named.add(key);
      const v6 = rip.includes(':');
      const mid = (/^a=mid:(\S+)/m.exec(pc.localDescription.sdp) || [])[1] || '0';
      queueCandidate({ candidate: 'candidate:beam 1 udp ' + (v6 ? 2122262783 : 2122194687) + ' ' + (v6 ? '::' : '0.0.0.0') + ' ' + lc.port + ' typ host generation 0 ufrag ' + ufrag,
        sdpMid: mid, sdpMLineIndex: 0, usernameFragment: ufrag });
      log('told the viewer about the ' + (v6 ? 'IPv6' : 'IPv4') + ' socket it talks through (it had no candidate)');
    } catch (e) { log('naming its socket: ' + e.name); }
  }

  // The remote end of the selected pair (local addresses read as ""): Beam checks it before anything flows, and again
  // whenever it changes. A peer-reflexive remote (its checks came before its candidates) reads as "" until the
  // candidate it sent (rewritten to its attested address) replaces it: up to 5 s. One that never resolves fails Beam's
  // check, as does any address but the attested one.
  let reporting = false, reportAgain = false;
  async function reportSelected() {
    if (!pc) return;
    if (reporting) { reportAgain = true; return; }
    reporting = true;
    try {
      let sel = await selected();
      nameOwnSocket();
      for (let i = 0; i < 25 && pc && sel && !sel.ip; i++) { await new Promise(r => setTimeout(r, 200)); sel = await selected(); }
      if (!pc) return;
      if (sel && sel.ip) nameOwnSocket();
      if (sel && !sel.ip) {
        // For beam.log: what the remote side looks like (kinds and counts only, never addresses).
        const s = await pc.getStats();
        const kinds = {};
        s.forEach(r => { if (r.type === 'remote-candidate') { const k = (r.candidateType || '?') + (r.address ? '' : '(no address)'); kinds[k] = (kinds[k] || 0) + 1; } });
        log('the peer stayed unresolved: remote ' + JSON.stringify(kinds) + ', candidates received ' + candidatesIn + ', added ' + candidatesAdded);
      }
      lastSelected = sel ? sel.ip + ' ' + sel.port : '';
      post({ t: 'state', pc: pc.connectionState, ice: pc.iceConnectionState, remoteIp: sel ? sel.ip : '', remotePort: sel ? sel.port : 0, type: sel ? sel.type : '' });
    } finally {
      reporting = false;
      if (reportAgain) { reportAgain = false; reportSelected(); }
    }
  }

  // The encoding's parameters from the profile now, one change at a time (setParameters takes the latest
  // getParameters only). Video flows once Beam's check passed, while the viewer is visible.
  let paramsChain = Promise.resolve();
  function applyParams() {
    paramsChain = paramsChain.then(setParams, setParams);
    return paramsChain;
  }

  // (1.29, RC3) How high the floor may go: Auto's floor up to 40 Mbps (above Auto's own 15/25), a data limit the viewer
  // set or a hand-picked profile's limit as they are.
  function floorLimit() {
    return settings.mode === 'auto' && !settings.kbps ? 40000 : profile().kbps;
  }
  async function setParams() {
    if (!tr) return;
    const pr = profile();
    const p = tr.sender.getParameters();
    if (!p.encodings || !p.encodings.length) return;
    p.encodings[0].active = verified && !ended && videoOn;
    p.encodings[0].maxBitrate = Math.max(pr.kbps, floor.kbps && !kvm ? floor.kbps : 0) * 1000; // (1.29, RC3: a floor above Auto's budget raises it)
    p.encodings[0].maxFramerate = pr.fps;
    p.encodings[0].scaleResolutionDownBy = downscale(pr);
    p.degradationPreference = pr.pref;
    try { await tr.sender.setParameters(p); } catch (e) { log('sender parameters: ' + e.name); }
  }

  // ------------------------------------------------------------------ after Beam's check

  async function onVerified(m) {
    verified = true;
    hello = m.hello || {};
    earlyCtl.splice(0).forEach(onCtl);
    await applyParams(); // the video starts
    if (ch && ch.ctl.readyState === 'open') sendHello();
    if (track && videoOn) watchFirstFrame(); // (else once the capture joins, or the viewer shows)
    if (soundWant && !sound) setSound({ on: true }).catch(() => {}); // (1.36: asked for before the check)
  }

  // (1.15) The first frame out after Beam's check: the start's last step, for Beam's log and the viewer's details. Once
  // a page; at most 15 s.
  let firstFrame = false, firstFrameTimer = 0;
  function watchFirstFrame() {
    if (firstFrame || firstFrameTimer || !tr || ended) return;
    const until = Date.now() + 15000;
    const look = async () => {
      let sent = 0;
      try { (await tr.sender.getStats()).forEach(r => { if (r.type === 'outbound-rtp' && r.kind === 'video') sent = r.framesSent || r.framesEncoded || 0; }); } catch (e) { }
      firstFrameTimer = 0;
      if (firstFrame || ended) return;
      if (sent > 0) { firstFrame = true; post({ t: 'first-frame' }); return; }
      if (Date.now() < until) firstFrameTimer = setTimeout(look, 20);
    };
    firstFrameTimer = setTimeout(look, 0);
  }

  // (1.29, the 2026-11-21 audit's RC2) The app's still of the screen (a JPEG, base64), right after the peer check: to the
  // viewer in parts on the control channel, which shows it until the first video frame. Not once a frame has gone out,
  // never for kvm.
  const STILL_PART = 48000;
  function sendStill(m) {
    if (!verified || ended || kvm || firstFrame || typeof m.d !== 'string' || m.d.length > 4 * 1024 * 1024) return;
    const n = Math.ceil(m.d.length / STILL_PART);
    for (let i = 0; i < n; i++) sendCtl({ t: 'still', i, n, w: m.w, h: m.h, d: m.d.slice(i * STILL_PART, (i + 1) * STILL_PART) });
    log('a still of the screen sent first (' + Math.round(m.d.length * 0.75 / 1024) + ' KB in ' + n + ' parts)');
  }

  function sendHello() {
    if (!hello) return;
    sendCtl(Object.assign({}, hello, { codec: codecNow, encoder: encoderNow }));
  }

  function sendCtl(m) {
    if (verified && ch && ch.ctl.readyState === 'open') { try { ch.ctl.send(JSON.stringify(m)); } catch (e) { } }
  }

  function onCtl(data) {
    if (typeof data !== 'string' || data.length > 100000) return;
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || typeof m !== 'object') return;
    if (!verified) { if (!ended && earlyCtl.length < 20) earlyCtl.push(data); return; }
    if (m.t === 'ping') { sendCtl({ t: 'pong', n: m.n, at: m.at }); return; }
    post({ t: 'ctl', d: data });
  }

  // The profile's frame rate, data rate, size and kind of content, at once (the same connection), and the viewer told
  // (`mode` for 1.6 viewers: text or motion).
  let profileChain = Promise.resolve();
  function applyProfile() {
    profileChain = profileChain.then(async () => {
      if (!track || ended) return;
      const p = profile();
      if (track.contentHint !== p.hint) track.contentHint = p.hint;
      try { await track.applyConstraints(constraints()); } catch (e) { log('constraints: ' + e.name); }
      await applyParams();
      sendCtl({ t: 'quality', mode: p.name === 'motion' ? 'motion' : 'text', profile: p.name, auto: settings.mode === 'auto', maxFps: p.fps, maxKbps: p.kbps, down: downscale(p) });
    }).catch(e => log('profile: ' + (e && e.name)));
    return profileChain;
  }

  // A 1.6 viewer's choice: Sharp text or Smooth motion.
  function setQuality(m) {
    settings.mode = m.mode === 'motion' ? 'motion' : 'text';
    return applyProfile();
  }

  // The viewer's settings (1.8; Beam checked them too).
  function takeSettings(m) {
    const one = (v, list) => (list.includes(v) ? v : list[0]);
    const px = v => (Number.isFinite(v) ? Math.max(0, Math.min(16384, Math.round(v))) : 0);
    settings = {
      mode: one(m.mode, ['auto', 'text', 'motion', 'saver']),
      size: one(m.size, ['auto', 'full', '1080', '720', 'window']),
      vw: px(m.vw), vh: px(m.vh),
      fps: [15, 30, 60].includes(m.fps) ? m.fps : 0,
      kbps: Number.isFinite(m.kbps) && m.kbps >= 500 && m.kbps <= 100000 ? Math.round(m.kbps) : 0,
      codec: one(m.codec, ['auto', 'av1', 'h264', 'vp9']),
      net: m.net === 'cellular' ? 'cellular' : '',
    };
  }

  async function setSettings(m) {
    takeSettings(m);
    if (settings.mode !== 'auto') busyTicks = calmTicks = 0;
    if (pc && tr && applyCodecs()) await offer(false); // another codec first: a new offer (the same connection)
    await applyProfile();
  }

  // Auto: busy (15+ frames a second at 2.5+ Mbps for 4 s: a video, a game, scrolling) → smooth motion; calm (under
  // 1 Mbps for 6 s) → sharp text again.
  function autoStep(fps, kbps) {
    if (settings.mode !== 'auto' || settings.net === 'cellular' || !videoOn) { busyTicks = calmTicks = 0; return; }
    if (fps >= 15 && kbps >= 2500) { busyTicks++; calmTicks = 0; }
    else if (kbps < 1000) { calmTicks++; busyTicks = 0; }
    else busyTicks = calmTicks = 0;
    const want = autoPick === 'text' ? (busyTicks >= 2 ? 'motion' : 'text') : (calmTicks >= 3 ? 'text' : 'motion');
    if (want === autoPick) return;
    autoPick = want;
    busyTicks = calmTicks = 0;
    applyProfile();
  }

  async function renegotiate(why) {
    log(why);
    applyCodecs();
    await offer(false);
  }

  async function stats() {
    if (!pc || ended) return;
    const s = await pc.getStats();
    let o = null, source = null, back = null, pair = null;
    s.forEach(r => {
      if (r.type === 'outbound-rtp' && r.kind === 'video') o = r;
      else if (r.type === 'media-source' && r.kind === 'video') source = r;
      else if (r.type === 'remote-inbound-rtp' && r.kind === 'video') back = r;
      else if (r.type === 'transport' && r.selectedCandidatePairId) pair = s.get(r.selectedCandidatePairId);
    });
    // The screen's own size now (fitting the PC to the viewer changes it): the picture's size follows.
    if (source && source.width > 0 && source.height > 0 && (source.width !== src.w || source.height !== src.h)) {
      src = { w: source.width, h: source.height };
      applyParams();
    }
    if (o) {
      const codec = o.codecId && s.get(o.codecId);
      codecNow = codec ? codec.mimeType.replace(/^video\//i, '') : null;
      encoderNow = o.encoderImplementation || null;
      const kbps = prev && o.timestamp > prev.timestamp ? Math.round((o.bytesSent - prev.bytesSent) * 8 / (o.timestamp - prev.timestamp)) : 0;
      // (1.12.6, the viewer's delay measurement) A frame's encoding and its packets' wait to go out, lately, in ms.
      const per = (total, count) => (prev && Number.isFinite(o[total]) && Number.isFinite(prev[total]) && o[count] > prev[count]
        ? Math.round((o[total] - prev[total]) / (o[count] - prev[count]) * 10000) / 10 : null);
      const encMs = per('totalEncodeTime', 'framesEncoded'), sendMs = per('totalPacketSendDelay', 'packetsSent');
      prev = o;
      const p = profile();
      const ms = v => (Number.isFinite(v) ? Math.round(v * 1000) : null);
      const st = {
        t: 'stats', codec: codecNow, encoder: encoderNow, fps: o.framesPerSecond || 0, kbps, w: o.frameWidth || 0, h: o.frameHeight || 0, qlr: o.qualityLimitationReason || 'none',
        // 1.8, for the viewer's details: the screen's size, the profile and its limits, the network's estimate, loss, delay
        srcW: src.w, srcH: src.h, down: downscale(p), profile: p.name, auto: settings.mode === 'auto', maxFps: p.fps, maxKbps: p.kbps,
        avail: pair && pair.availableOutgoingBitrate ? Math.round(pair.availableOutgoingBitrate / 1000) : 0,
        lost: back && Number.isFinite(back.fractionLost) ? Math.round(back.fractionLost * 1000) / 10 : null,
        rtt: back && Number.isFinite(back.roundTripTime) ? ms(back.roundTripTime) : pair ? ms(pair.currentRoundTripTime) : null,
        video: videoOn, encMs, sendMs,
        floor: floor.kbps, // (1.17.7)
      };
      post(st);
      sendCtl(st);
      // The CPU can't keep up (software AV1): H.264 High, the hardware encoder (unless the viewer picked a codec).
      if (st.qlr === 'cpu' && codecNow && codecNow.toLowerCase() !== 'h264' && settings.codec === 'auto') cpuStrikes++; else cpuStrikes = 0;
      if (cpuStrikes >= 3 && !h264First) { h264First = true; await renegotiate('the CPU is the limit: switching to H.264'); }
      autoStep(st.fps, kbps);
      // (1.17.7) The floor: on, changed or off by a renegotiation (the next answer carries it, or not); only once Beam's
      // peer check has passed (no video flows before it, and a renegotiation then would bring the viewer's candidates in
      // the middle of the check)
      // (1.29, RC3) In Auto the floor isn't held to Auto's own budget (15/25 Mbps), only to 40 or the viewer's data limit
      const f = !verified || ended ? Object.assign({}, floor, { act: '' }) : floorNext(floor, { rtt: st.rtt, lost: st.lost, lan: pathLan, direct: pathDirect, link: Number(cfg && cfg.link) || 0, allowed: !kvm && settings.net !== 'cellular' && profile().name !== 'saver', limit: floorLimit() });
      const was = floor.kbps;
      floor = f;
      if (f.act === 'on') await renegotiate('a bandwidth floor of ' + f.kbps + ' kbps (' + f.why + ')' + (was ? ', was ' + was : ''));
      else if (f.act === 'off') await renegotiate('no bandwidth floor' + (f.off ? ' for the rest of this session' : '') + ' (' + f.why + ')');
      if (f.act) await applyParams(); // (1.29, RC3) the sender's limit follows the floor (above Auto's own budget)
    }
    if (pc && pc.connectionState === 'connected') {
      const sel = await selected();
      const key = sel ? sel.ip + ' ' + sel.port : '';
      if (key !== lastSelected) await reportSelected();
    }
  }

  function drainClip() {
    const c = ch && ch.clip;
    if (!verified || !c || c.readyState !== 'open') { if (!c || c.readyState === 'closed') clipOut = []; return; }
    while (clipOut.length && c.bufferedAmount < CLIP_BUFFERED) {
      try { c.send(clipOut.shift()); } catch (e) { clipOut = []; return; }
    }
  }

  // ------------------------------------------------------------------ the delay's capture step (1.15)

  // While the viewer measures the delay (its probes come on `in`, and Beam turns a square in the top left corner of the
  // screen for each), this page watches its own captured frames (a clone of the capture) for the square's new colour and
  // says how long after the probe got here a frame showed it: `{ t: 'probe-cap', n, ms }`. Less Beam's own time to put
  // it on the screen, that's Edge's capture; the rest of the viewer's capture step is the wait before the encoder.
  let watch = null; // { reader, clone, want: { n, color, at } | null, timer }

  function probeSeen(data) {
    let m;
    try { m = JSON.parse(data); } catch (e) { return; }
    if (!m || m.t !== 'probe') return;
    if (m.off) { stopWatch(); return; }
    if (!watch) startWatch();
    // (it shows magenta at `on`; each probe after turns it: odd ones green)
    if (watch && !m.on && Number.isInteger(m.n) && m.n > 0) watch.want = { n: m.n, color: m.n % 2 ? 'green' : 'magenta', at: performance.now() };
  }

  function startWatch() {
    if (watch || !track || ended || typeof MediaStreamTrackProcessor !== 'function' || typeof OffscreenCanvas !== 'function') return;
    let clone, reader;
    try {
      clone = track.clone();
      reader = new MediaStreamTrackProcessor({ track: clone }).readable.getReader();
    } catch (e) { if (clone) clone.stop(); log('the capture watch: ' + e.name); return; }
    const w = watch = { reader, clone, want: null, timer: 0 };
    w.timer = setTimeout(() => { if (watch === w) stopWatch(); }, 60000); // (a measurement takes a few seconds)
    const g = new OffscreenCanvas(2, 2).getContext('2d', { willReadFrequently: true });
    (async () => {
      try {
        for (;;) {
          const { value: f, done } = await reader.read();
          if (done || watch !== w) { if (f) f.close(); break; }
          const at = performance.now(), want = w.want;
          if (want && squareColor(g, f) === want.color) {
            w.want = null;
            sendCtl({ t: 'probe-cap', n: want.n, ms: Math.round((at - want.at) * 10) / 10 });
          }
          f.close();
        }
      } catch (e) { } finally { try { clone.stop(); } catch (e) { } if (watch === w) watch = null; }
    })();
  }

  function stopWatch() {
    const w = watch;
    watch = null;
    if (!w) return;
    clearTimeout(w.timer);
    try { w.reader.cancel().catch(() => {}); } catch (e) { }
    try { w.clone.stop(); } catch (e) { }
  }

  // The middle of the square (32 px of the screen's own, top left; the frame can be smaller than the screen): magenta,
  // green or null. The viewer reads the same colours (remote.js rcProbeColor).
  function squareColor(g, f) {
    const k = Math.max(0.25, Math.min(4, cfg && cfg.w > 0 ? f.displayWidth / cfg.w : 1));
    try { g.drawImage(f, 12 * k, 12 * k, 8 * k, 8 * k, 0, 0, 2, 2); } catch (e) { return null; }
    const d = g.getImageData(0, 0, 2, 2).data;
    let R = 0, G = 0, B = 0;
    for (let i = 0; i < d.length; i += 4) { R += d[i]; G += d[i + 1]; B += d[i + 2]; }
    R /= 4; G /= 4; B /= 4;
    if (R > 150 && B > 150 && G < 110) return 'magenta';
    if (G > 150 && R < 110 && B < 110) return 'green';
    return null;
  }

  // ------------------------------------------------------------------ the end

  // ------------------------------------------------------------------ the PC's sound (1.36, the audit's RC6)

  // The app reads what the speakers play (RcSound.cs) once the viewer turned "Sound from the PC" on, and hands it here in
  // 20 ms parts; the worklet plays them into a track (nothing plays on this PC: it isn't connected to the speakers),
  // which goes on its own transceiver: added once, by a renegotiation, then only its track changes (null when off).
  let sound = null; // { ctx, node, track, rate }
  let soundTr = null;
  let soundWant = false;

  async function setSound(m) {
    soundWant = m.on === true;
    if (kvm || ended || !pc || !verified) return;
    if (!soundWant) { await stopSound(); return; }
    if (sound) return;
    const rate = Number(m.rate) > 0 ? Number(m.rate) : 48000;
    let ctx = null;
    try {
      ctx = new AudioContext({ sampleRate: rate, latencyHint: 'interactive' });
      await ctx.audioWorklet.addModule('rc-sound.js');
      if (!soundWant || ended) { ctx.close().catch(() => {}); return; }
      const node = new AudioWorkletNode(ctx, 'beam-pcm', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
      const dest = ctx.createMediaStreamDestination();
      dest.channelCount = 2;
      node.connect(dest);
      if (ctx.state !== 'running') await ctx.resume().catch(() => {});
      const track = dest.stream.getAudioTracks()[0];
      sound = { ctx, node, track, rate };
      if (!soundTr) {
        soundTr = pc.addTransceiver(track, { direction: 'sendonly', streams: [outStream] });
        await renegotiate('the PC\'s sound on: its own track');
      } else {
        await soundTr.sender.replaceTrack(track);
      }
      try {
        const p = soundTr.sender.getParameters();
        if (p.encodings && p.encodings[0]) { p.encodings[0].maxBitrate = 128000; await soundTr.sender.setParameters(p); }
      } catch (e) { }
      log('the PC\'s sound goes to the viewer (' + rate + ' Hz, ' + ctx.state + ')');
    } catch (e) {
      log('the PC\'s sound: ' + (e && e.name));
      if (ctx) ctx.close().catch(() => {});
      sound = null;
      post({ t: 'sound-failed', why: (e && e.name) || 'error' });
    }
  }

  async function stopSound() {
    const s = sound;
    sound = null;
    if (soundTr) { try { await soundTr.sender.replaceTrack(null); } catch (e) { } }
    if (s) {
      try { s.track.stop(); } catch (e) { }
      s.ctx.close().catch(() => {});
    }
  }

  function onPcm(m) {
    if (!sound || ended || typeof m.d !== 'string') return;
    if (Number(m.rate) > 0 && Number(m.rate) !== sound.rate) { // (the PC's output changed to another rate)
      const rate = Number(m.rate);
      stopSound().then(() => setSound({ on: true, rate }));
      return;
    }
    const bin = atob(m.d);
    const buf = new ArrayBuffer(bin.length & ~1);
    const b = new Uint8Array(buf);
    for (let i = 0; i < b.length; i++) b[i] = bin.charCodeAt(i);
    sound.node.port.postMessage(buf, [buf]);
  }

  function end(reason) {
    if (ended) return;
    sendCtl({ t: 'bye', reason: reason || 'stopped' });
    ended = true;
    verified = false;
    clipOut = [];
    stopWatch();
    clearTimeout(firstFrameTimer);
    clearInterval(statsTimer);
    if (stream) stream.getTracks().forEach(t => t.stop()); // the capture stops now
    stopSound(); // (1.36)
    setTimeout(() => { try { if (pc) pc.close(); } catch (e) { } pc = null; }, 200); // time for the bye to go out
  }

  // ------------------------------------------------------------------ from Beam

  window.chrome.webview.addEventListener('message', e => {
    const m = e.data;
    if (!m || typeof m !== 'object') return;
    switch (m.t) {
      case 'signal': onSignal(m).catch(err => log('signal ' + m.kind + ': ' + (err && err.name))); break;
      case 'verified': onVerified(m).catch(err => log('verified: ' + (err && err.name))); break;
      case 'send':
        if (m.ch === 'ctl' && m.m && typeof m.m === 'object') {
          if (m.m.t === 'path') { pathLan = m.m.via === 'direct' && m.m.lan === true; pathDirect = m.m.via === 'direct'; } // (1.17.7: the floor's "fast"; 1.22.1)
          sendCtl(m.m);
        }
        break;
      case 'clipout': if (typeof m.d === 'string' && m.d.length <= 80000) { clipOut.push(m.d); drainClip(); } break;
      case 'quality': setQuality(m).catch(() => {}); break;
      case 'settings': setSettings(m).catch(err => log('settings: ' + (err && err.name))); break;
      case 'video':
        videoOn = m.on !== false;
        applyParams().catch(() => {});
        if (videoOn && verified && track) watchFirstFrame();
        break;
      case 'battery':
        battery = !!m.on;
        if (battery && !h264First && codecNow && codecNow.toLowerCase() !== 'h264') renegotiate('on battery: switching to H.264').catch(() => {});
        break;
      case 'recapture': recapture(); break;
      case 'still': sendStill(m); break; // (1.29, the audit's RC2)
      case 'sound': setSound(m).catch(err => log('sound: ' + (err && err.name))); break; // (1.36, RC6)
      case 'pcm': onPcm(m); break;
      case 'end': end(m.reason); break;
    }
  });

  post({ t: 'ready' });
})();
