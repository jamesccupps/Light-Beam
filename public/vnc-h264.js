// The VNC viewer's H.264 (vnc.js imports this first): noVNC's decoder (public/novnc, unchanged) with Beam's changes
// as patches to its prototypes. A module of its own so it can be tried alone (Beam-dev\tools\h264-novnc.mjs).
import RFB from './novnc/core/rfb.js';
import { H264Context, H264Parser } from './novnc/core/decoders/h264.js';

// (1.51.1) A picture's slices go to the decoder together. Windows' H.264 encoder (the work agent 1.4) splits each picture
// into slices (one per processor core); noVNC's parser passed each slice as a frame of its own, the decoder made
// nothing of them and the display waited for good (a black screen). A new picture starts at an access unit delimiter,
// an SPS or PPS, or a slice whose first macroblock is 0 (ue(v) 0: its first bit set); noVNC itself stays unchanged.
H264Parser.prototype.parse = function parsePicture() {
  const start = this._index;
  let key = false, slices = false;
  while (this._index < this._data.length) {
    const len = this._getStartSequenceLen(this._index);
    if (!len) throw new Error('Invalid start sequence in bit stream');
    const at = this._index + len, type = this._data[at] & 0x1f;
    if (slices && (type === 9 || type === 7 || type === 8 || ((type === 1 || type === 5) && (this._data[at + 1] & 0x80)))) break;
    const unit = this._parseNalUnit(at);
    const next = this._indexOfNextNalUnit(at);
    this._index = next === -1 ? this._data.length : next;
    if (unit.key) key = true;
    if (unit.slice) slices = true;
  }
  return start === this._index ? null : { frame: this._data.subarray(start, this._index), key };
};

// (1.59.1) The picture never waits for good on one video frame. Chromium's hardware H.264 decoder keeps the newest
// picture until the next one comes; noVNC's display draws in order and waits for each picture, so after a big change
// (the screen helper sends those as H.264, the rest as JPEG) the last picture stayed in the decoder and the display
// waited on it, everything after it too, until the next big change: Desktop through its sign-in helper, 2026-12-17,
// "the screen froze, but all my commands were still going through". The stream says it holds nothing back
// (max_num_reorder_frames 0); an access unit delimiter after it didn't help. So:
// - the software decoder where the browser has one (each picture out at once: Chromium/Edge/WebView2 on a PC);
// - a picture that isn't out in H264_WAIT_MS is passed over (the display goes on; the helper sends those tiles sharp
//   as JPEG once the screen is still), and comes out of the decoder later unseen; so is one a failed decoder never
//   gives (noVNC's error callback leaves its pictures waiting);
// - a decoder that fails: no more H.264 this session (the viewer asks for JPEG, as before 1.50, and the whole screen):
//   the stream starts again with a key frame only with a new encoder, so nothing after the failure could be shown.
// Tried with real pictures: Beam-dev\tools\h264-capture.mjs and h264-novnc.mjs (H264_CORRUPT: a picture that fails).
export const H264_WAIT_MS = 300;
export const h264 = { software: false, passedOver: 0, failed: false, onFail: null };
if (typeof VideoDecoder !== 'undefined' && VideoDecoder.isConfigSupported) {
  VideoDecoder.isConfigSupported({ codec: 'avc1.42c028', codedWidth: 1920, codedHeight: 1080, optimizeForLatency: true, hardwareAcceleration: 'prefer-software' })
    .then(r => { h264.software = r.supported === true; }, () => {});
}

// What the display draws for a picture passed over: nothing (a clear pixel; noVNC crops the frame to its rectangle).
function passOver(p) {
  if (p.ready) return;
  const c = document.createElement('canvas');
  c.width = c.height = 1;
  c.codedWidth = c.codedHeight = 65535;
  c.close = () => {};
  p.skipped = true;
  p.frame = c;
  p.ready = true;
  h264.passedOver++;
  p.resolve();
}

H264Context.prototype._configureDecoder = function configureDecoder(profileIdc, constraintSet, levelIdc) {
  if (this._decoder === null || this._decoder.state === 'closed') {
    for (const p of this._pendingFrames) passOver(p); // (a failed decoder's: they never come)
    this._pendingFrames = [];
    this._decoder = new VideoDecoder({ output: frame => this._handleFrame(frame), error: e => this._handleError(e) });
  }
  this._decoder.configure({
    codec: 'avc1.' + [profileIdc, constraintSet, levelIdc].map(x => x.toString(16).padStart(2, '0')).join(''),
    codedWidth: this._width,
    codedHeight: this._height,
    optimizeForLatency: true,
    ...(h264.software && { hardwareAcceleration: 'prefer-software' }),
  });
};

const prepare = H264Context.prototype._preparePendingFrame;
H264Context.prototype._preparePendingFrame = function preparePendingFrame(timestamp) {
  const p = prepare.call(this, timestamp);
  setTimeout(() => passOver(p), H264_WAIT_MS);
  return p;
};

// A picture out of the decoder: those before it that it never gave (dropped, or a failed decoder's) are passed over
// rather than noVNC throwing on the mismatch (that left this one unshown, unclosed, and the display waiting); one
// already passed over, or one nobody waits for, is closed unseen.
const handleFrame = H264Context.prototype._handleFrame;
H264Context.prototype._handleFrame = function handleLateFrame(frame) {
  const q = this._pendingFrames;
  const at = q.findIndex(p => p.timestamp === frame.timestamp);
  if (at < 0) { frame.close(); return; }
  for (const p of q.splice(0, at)) passOver(p);
  if (q[0].skipped) {
    q.shift();
    frame.close();
    return;
  }
  handleFrame.call(this, frame);
};

H264Context.prototype._handleError = function decoderFailed(e) {
  for (const p of this._pendingFrames) passOver(p);
  this._pendingFrames = [];
  if (h264.failed) return;
  h264.failed = true;
  console.warn('The H.264 decoder failed: pictures as JPEG from now on (' + (e && e.message || e) + ')');
  try { if (h264.onFail) h264.onFail(); } catch {}
};

const clientEncodings = RFB.messages.clientEncodings;
RFB.messages.clientEncodings = function encodingsWithoutFailedH264(sock, encodings) {
  return clientEncodings.call(this, sock, h264.failed ? encodings.filter(e => e !== 50) : encodings);
};
