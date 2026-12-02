// (Beam for Windows 1.36, the 2026-11-21 audit's RC6) The PC's sound: the app's 20 ms parts of 16-bit stereo (RcSound.cs)
// come in through the port into a ring, and go out as this node's samples, into the MediaStream track the viewer gets.
// It starts once ~40 ms are queued (the parts don't arrive evenly), goes quiet when the ring runs dry (nothing playing on
// the PC sends nothing) and waits for 40 ms again; more than 200 ms queued (the two clocks drifting, a stall) skips to
// the newest 60 ms, so the sound never lags further behind the picture.
/* global AudioWorkletProcessor, sampleRate, registerProcessor -- an AudioWorklet's own scope */
class BeamPcm extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ring = new Float32Array(sampleRate * 2); // 1 s of stereo, interleaved
    this.r = 0;
    this.w = 0;
    this.n = 0; // samples queued (2 a frame)
    this.playing = false;
    this.start = Math.round(sampleRate * 0.04) * 2;
    this.most = Math.round(sampleRate * 0.2) * 2;
    this.keep = Math.round(sampleRate * 0.06) * 2;
    this.port.onmessage = e => { if (e.data instanceof ArrayBuffer) this.push(new Int16Array(e.data)); };
  }

  push(pcm) {
    const cap = this.ring.length;
    for (let i = 0; i < pcm.length; i++) {
      this.ring[this.w] = pcm[i] / 32768;
      this.w = (this.w + 1) % cap;
    }
    this.n += pcm.length;
    if (this.n > this.most) {
      const drop = this.n - this.keep;
      this.r = (this.r + drop) % cap;
      this.n = this.keep;
    }
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const left = out[0], right = out[1] || out[0];
    if (!this.playing && this.n >= this.start) this.playing = true;
    const cap = this.ring.length;
    for (let i = 0; i < left.length; i++) {
      if (this.playing && this.n >= 2) {
        left[i] = this.ring[this.r];
        right[i] = this.ring[(this.r + 1) % cap];
        this.r = (this.r + 2) % cap;
        this.n -= 2;
      } else {
        left[i] = 0;
        right[i] = 0;
        this.playing = false;
      }
    }
    return true;
  }
}

registerProcessor('beam-pcm', BeamPcm);
