import { loadOrt } from '../../lib/ort.js';
import { Downsampler } from '../../lib/audio-utils.js';

const FRAME_MS = 80;
const VAD_RATE = 16000;
const VAD_N = 1280;
const VAD_URL = new URL('models/silero_vad.onnx', import.meta.url).href;
const RAMP = 0.02;

const WORKLET = `
class Ac5FrameTap extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.n = o.processorOptions.frameSize;
    this.buf = new Float32Array(this.n);
    this.pos = 0;
    this.seq = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.pos++] = ch[i];
        if (this.pos === this.n) {
          const out = this.buf;
          this.buf = new Float32Array(this.n);
          this.pos = 0;
          this.port.postMessage({ seq: this.seq++, samples: out }, [out.buffer]);
        }
      }
    }
    return true;
  }
}
registerProcessor('ac5-frame-tap', Ac5FrameTap);
`;

export function createHead(ctx) { return new ReadHead(ctx); }

class ReadHead {
  constructor(ctx) {
    this.ctx = ctx;
    this.id = 'read';
    this.link = ctx.link;
    this.cfg = ctx.config || {};
    const v = this.cfg.vad || {};
    this.vad = {
      engine: v.engine ?? 'silero',
      threshold: v.threshold ?? 0.5,
      hangoverMs: v.hangoverMs ?? 320,
      energy: v.energyThreshold ?? 0.015,
      maxPending: v.maxPending ?? 4
    };
    this.index = this.cfg.deviceIndex ?? 0;
    this.cur = null;
    this.q = [];
    this.busy = false;
    this.started = false;
    this.closing = false;
    this.switching = false;
    this.speech = false;
    this.lastRaw = false;
    this.hang = 0;
    this.vbuf = new Float32Array(0);
    this.ds = null;
    this.vadKind = 'none';
    this.frames = 0;
  }

  _kickAudioContext() {
    // Chromium can leave resume() pending forever until a user gesture.
    // Never block init/mic on that — retry in the background until running.
    if (!this.ac) return;
    if (this.ac.state === 'running') return;
    const self = this;
    Promise.resolve(this.ac.resume()).catch(() => {}).then(() => {
      if (self.ac && self.ac.state !== 'running') {
        clearTimeout(self._resumeTimer);
        self._resumeTimer = setTimeout(() => self._kickAudioContext(), 400);
      }
    });
    // Also re-kick on first user gesture / visibility
    if (!this._resumeGestureBound) {
      this._resumeGestureBound = true;
      const once = () => self._kickAudioContext();
      ['pointerdown', 'keydown', 'touchstart', 'click'].forEach((ev) => {
        globalThis.addEventListener(ev, once, { passive: true, capture: true });
      });
      try {
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') self._kickAudioContext();
        });
      } catch (_) {}
    }
  }

  async init() {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    this.ac = new AC({ latencyHint: 'interactive' });
    this._kickAudioContext();
    this.rate = this.ac.sampleRate;
    this.frameSize = Math.round(this.rate * FRAME_MS / 1000);
    this.hangFrames = Math.ceil(this.vad.hangoverMs / FRAME_MS);
    await this._initVad();

    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
    await this.ac.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    this.node = new AudioWorkletNode(this.ac, 'ac5-frame-tap', { processorOptions: { frameSize: this.frameSize } });
    this.node.port.onmessage = (e) => this._onFrame(e.data);

    // Every device feeds one persistent input node; a silent constant source
    // keeps the worklet (the heartbeat) producing frames even with no mic.
    this.input = this.ac.createGain();
    this.input.gain.value = this.cfg.gain ?? 1;
    this.input.connect(this.node);
    this.silence = this.ac.createConstantSource();
    this.silence.offset.value = 0;
    this.silence.connect(this.node);
    this.silence.start();
    const mute = this.ac.createGain();
    mute.gain.value = 0;
    this.node.connect(mute);
    mute.connect(this.ac.destination);

    await this._attach(0);
    if (this.index !== 0) await this.switchTo(this.index);
    this._onDevChange = () => this._devicesChanged();
    navigator.mediaDevices.addEventListener?.('devicechange', this._onDevChange);
  }

  async start() {
    this._kickAudioContext();
    this.q.length = 0;
    this.started = true;
    this.link.emit('speechDetected', { active: false, t: 0 });
  }

  async destroy() {
    this.closing = true;
    this.started = false;
    navigator.mediaDevices?.removeEventListener?.('devicechange', this._onDevChange);
    if (this.node) this.node.port.onmessage = null;
    if (this.cur) this._dispose(this.cur);
    this.cur = null;
    try { this.silence?.stop(); } catch {}
    try { await this.ac?.close(); } catch {}
  }

  async onRequest(from, type, p = {}) {
    switch (type) {
      case 'devices': return { index: this.index, devices: await this._devices() };
      case 'switch': return this.switchTo(p.index);
      case 'status': return this.status();
      default: throw new Error(`read: unknown request ${type}`);
    }
  }

  onMessage() { return false; }

  status() {
    return { id: 'read', rate: this.rate, frameMs: FRAME_MS, deviceIndex: this.index, vad: this.vadKind, speech: this.speech, frames: this.frames };
  }

  async _initVad() {
    if (this.vad.engine === 'energy') { this.vadKind = 'energy'; return; }
    try {
      const ort = await loadOrt(this.ctx.assets?.ort);
      const buf = await this.ctx.files.get(this.cfg.vadModelUrl || VAD_URL);
      this.ort = ort;
      this.session = await ort.InferenceSession.create(new Uint8Array(buf), { executionProviders: ['wasm'] });
      this._vadReset();
      this.vadKind = 'silero';
    } catch (e) {
      this.vadKind = 'energy';
      this.link.emit('status', { type: 'vad-fallback', reason: String(e.message || e) });
    }
  }

  _vadReset() {
    const z = () => new this.ort.Tensor('float32', new Float32Array(128), [2, 1, 64]);
    this.h = z();
    this.c = z();
  }

  async _devices() {
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      return all.filter((d) => d.kind === 'audioinput').map((d, i) => ({ index: i, deviceId: d.deviceId, label: d.label }));
    } catch { return []; }
  }

  async _open(index) {
    const devs = await this._devices();
    const dev = devs[index];
    if (index > 0 && !dev) throw new Error(`No input device at index ${index}`);
    const audio = { channelCount: 1, sampleRate: { ideal: this.rate }, ...(this.cfg.constraints || {}) };
    if (dev?.deviceId) audio.deviceId = { exact: dev.deviceId };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    const track = stream.getAudioTracks()[0];
    return { stream, track, deviceId: track?.getSettings?.().deviceId || dev?.deviceId || null };
  }

  // Connect the new device and crossfade from the old one. The worklet and
  // frame counter never stop, so no frame is dropped or duplicated.
  async _attach(index) {
    const { stream, track, deviceId } = await this._open(index);
    const src = this.ac.createMediaStreamSource(stream);
    const g = this.ac.createGain();
    src.connect(g);
    g.connect(this.input);
    const now = this.ac.currentTime;
    const old = this.cur;
    if (old) {
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(1, now + RAMP);
      old.g.gain.cancelScheduledValues(now);
      old.g.gain.setValueAtTime(old.g.gain.value, now);
      old.g.gain.linearRampToValueAtTime(0, now + RAMP);
      setTimeout(() => this._dispose(old), RAMP * 1000 + 100);
    } else {
      g.gain.value = 1;
    }
    const entry = { stream, src, g, index, deviceId };
    this.cur = entry;
    this.index = index;
    if (track) track.onended = () => this._trackEnded(entry);
  }

  _dispose(c) {
    try { c.src.disconnect(); c.g.disconnect(); } catch {}
    c.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
  }

  async switchTo(index) {
    if (!Number.isInteger(index) || index < 0) throw new Error('switch: index must be a non-negative integer');
    if (this.switching) throw new Error('switch already in progress');
    if (this.cur && index === this.index) return { index };
    this.switching = true;
    try {
      await this._attach(index);
      this.link.emit('status', { type: 'input-switched', index });
      return { index };
    } finally { this.switching = false; }
  }

  _trackEnded(entry) {
    if (this.closing || this.cur !== entry) return;
    this.link.emit('status', { type: 'input-lost', index: entry.index });
    if (entry.index !== 0) this.switchTo(0).catch(() => {});
  }

  async _devicesChanged() {
    const devs = await this._devices();
    this.link.emit('status', { type: 'devices', count: devs.length });
  }

  _onFrame(msg) {
    if (!this.started) return;
    const s = msg.samples;
    let sum = 0;
    for (let i = 0; i < s.length; i++) sum += s[i] * s[i];
    this.q.push({
      seq: msg.seq,
      t: msg.seq * FRAME_MS,
      dur: FRAME_MS,
      rate: this.rate,
      wall: Date.now() - FRAME_MS,
      samples: s,
      voice: false,
      level: Math.sqrt(sum / s.length)
    });
    this._pump();
  }

  async _pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.q.length) {
        const f = this.q.shift();
        this._finish(f, await this._detect(f));
      }
    } finally { this.busy = false; }
  }

  async _detect(f) {
    if (this.vadKind === 'energy') return f.level > this.vad.energy;
    if (!this.ds) this.ds = new Downsampler(f.rate, VAD_RATE);
    const out = this.ds.process(f.samples);
    const nb = new Float32Array(this.vbuf.length + out.length);
    nb.set(this.vbuf);
    nb.set(out, this.vbuf.length);
    this.vbuf = nb;
    if (this.vbuf.length < VAD_N) return this.lastRaw;
    const chunk = this.vbuf.slice(0, VAD_N);
    this.vbuf = this.vbuf.slice(VAD_N);
    const lagging = this.q.length >= this.vad.maxPending || (this.ctx.thermal.rank >= 2 && (f.seq & 1));
    if (lagging) return this.lastRaw;
    try {
      const ort = this.ort;
      const r = await this.session.run({
        input: new ort.Tensor('float32', chunk, [1, VAD_N]),
        sr: new ort.Tensor('int64', [BigInt(VAD_RATE)], []),
        h: this.h,
        c: this.c
      });
      this.h = r.hn;
      this.c = r.cn;
      return r.output.data[0] > this.vad.threshold;
    } catch (e) {
      if (!this.vadErr) { this.vadErr = true; this.link.emit('error', { head: 'read', message: `VAD: ${e.message || e}` }); }
      return this.lastRaw;
    }
  }

  _finish(f, raw) {
    if (raw) this.hang = this.hangFrames;
    else if (this.hang > 0) this.hang--;
    this.lastRaw = raw;
    f.voice = raw || this.hang > 0;
    this.frames++;
    if (f.voice !== this.speech) {
      this.speech = f.voice;
      this.link.emit('speechDetected', { active: f.voice, t: f.t });
    }
    try { this.link.send('split', 'frame', f); } catch (e) {
      this.link.emit('error', { head: 'read', message: String(e.message || e) });
    }
  }
}
