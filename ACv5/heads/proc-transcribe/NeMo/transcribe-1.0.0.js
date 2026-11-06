import { ProcessHead } from '../../../lib/process-head.js';
import { Downsampler, concatF32 } from '../../../lib/audio-utils.js';
import { makePrompt } from './core/prompt.js';
import { normalizeWords } from './core/normalize.js';

const HERE = new URL('./', import.meta.url);
const RATE = 16000;
const ORT_DIST = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/dist/';
const abs = (u) => new URL(u, globalThis.location?.href ?? HERE).href;

export function createHead(ctx) { return new NeMoHead(ctx); }

// Silence at the ends skews the per-feature normalisation the model applies,
// so the held utterance is trimmed to its speech plus a short margin.
function trimSilence(x, padFrames = 25) {
  const n = Math.floor(x.length / 160);
  if (n < 12) return x;
  const e = new Float32Array(n);
  for (let t = 0; t < n; t++) {
    let s = 0;
    for (let i = 0; i < 160; i++) { const v = x[t * 160 + i]; s += v * v; }
    e[t] = 10 * Math.log10(s / 160 + 1e-10);
  }
  const floor = [...e].sort((a, b) => a - b)[Math.floor(n * 0.1)];
  const th = Math.max(floor + 10, -52);
  let a = -1, b = -1;
  for (let t = 0; t < n - 2; t++) if (e[t] > th && e[t + 1] > th && e[t + 2] > th) { a = t; break; }
  for (let t = n - 1; t >= 2; t--) if (e[t] > th && e[t - 1] > th && e[t - 2] > th) { b = t; break; }
  if (a < 0 || b < a) return x;
  return x.slice(Math.max(0, a - padFrames) * 160, Math.min(n, b + 1 + padFrames) * 160);
}

// Phrase-level engine (NVIDIA NeMo FastConformer-style CTC). Frames are held
// while the split head streams them; a live preview decode runs every
// `tickMs` of speech when the device is not under load, and the real
// transcript comes from one finalize pass over the held audio. The transcript
// is released, and okay() sent, only after that pass. Besides text it returns
// word timing, pauses, pitch/emphasis, pronunciations and n-best readings.
class NeMoHead extends ProcessHead {
  async init() {
    const c = this.cfg;
    const files = this.ctx.files;
    const u = (name, key) => c[key] ?? new URL(`models/${name}`, HERE).href;
    const [model, tokText, phnText, head] = await Promise.all([
      files.get(u('model_int8.onnx', 'modelUrl')),
      files.text(u('tokens.json', 'tokensUrl')),
      files.text(u('phonemes.json', 'phonemesUrl')),
      c.phonemeHead === false ? null : files.get(u('phoneme-head.bin', 'phonemeHeadUrl')).catch(() => null)
    ]);
    const a = this.ctx.assets?.ort ?? {};
    const wasmPaths = abs(c.ortWasmPaths ?? a.wasmPaths ?? ORT_DIST);
    const ortUrl = abs(c.ortWorkerUrl ?? a.workerUrl ?? `${wasmPaths}ort.wasm.min.js`);

    this.tickSamples = ((c.previewMs ?? 1500) * RATE) / 1000;
    this.previews = c.previews !== false;
    this.maxHeld = ((c.maxHeldMs ?? 60000) * RATE) / 1000;
    this.maxFill = c.maxGapFrames ?? 25;
    this.noise = c.gapNoise ?? 3e-4;
    this.norm = { spelling: c.spelling ?? 'us', joins: c.joins !== false };
    this.prompt = c.prompt ? (c.prompt === true ? {} : c.prompt) : null;
    this.calls = new Map();
    this.callId = 0;
    this.inflight = 0;
    this.utt = null;
    this.osId = 0;
    this.seed = 12345;

    this.worker = new Worker(abs(c.workerUrl ?? new URL('core/worker.js', HERE).href));
    const info = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('NeMo worker timed out while loading the model')), 90000);
      this.worker.onerror = (e) => { clearTimeout(timer); reject(new Error(e.message || 'NeMo worker error')); };
      this.worker.onmessage = ({ data }) => {
        if (data.type === 'ready') { clearTimeout(timer); this.worker.onmessage = (ev) => this._onMsg(ev.data); resolve(data); }
        else if (data.type === 'error') { clearTimeout(timer); reject(new Error(data.msg)); }
      };
      const msg = { type: 'init', tok: JSON.parse(tokText), phn: JSON.parse(phnText), model, head, ortUrl, wasmPaths };
      this.worker.postMessage(msg, [model, ...(head ? [head] : [])]);
    });
    this.info = info;
    if (info.enc === false) this.link.emit('status', { type: 'nemo-no-phones', reason: 'model has no encoder output; pronunciations disabled' });
  }

  async destroy() {
    this.worker?.terminate();
    this.worker = null;
    this.utt = null;
    for (const p of this.calls.values()) p.reject(new Error('NeMo head destroyed'));
    this.calls.clear();
  }

  status() {
    return { id: 'transcribe', engine: 'NeMo', active: !!this.utt, phones: !!this.info?.enc, loadMs: this.info?.create, inflight: this.inflight, lastMs: this.lastMs };
  }

  _onMsg(m) {
    const p = this.calls.get(m.id);
    if (!p) return;
    this.calls.delete(m.id);
    this.inflight--;
    if (m.type === 'result') p.resolve(m);
    else p.reject(new Error(m.msg || 'decode failed'));
  }

  _decode(audio, kind) {
    return new Promise((resolve, reject) => {
      const id = this.callId++;
      this.calls.set(id, { resolve, reject });
      this.inflight++;
      this.worker.postMessage({ type: 'decode', id, kind, audio }, [audio.buffer]);
      if (kind === 'final') {
        setTimeout(() => {
          if (this.calls.delete(id)) { this.inflight--; reject(new Error('NeMo decode timed out')); }
        }, 120000);
      }
    });
  }

  _fill(n) {
    const out = new Float32Array(n);
    let s = this.seed;
    for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; out[i] = ((s / 4294967296) - 0.5) * 2 * this.noise; }
    this.seed = s;
    return out;
  }

  onUtteranceStart(u) {
    this.utt = { id: u.id, trigger: u.trigger, t0: u.t ?? 0, chunks: [], held: 0, sinceTick: 0, lastSeq: -1, ds: null, truncated: false };
  }

  onFrame(f) {
    const u = this.utt;
    if (!u || u.oneShot) return true;
    if (u.held >= this.maxHeld) { u.truncated = true; return false; }
    if (!u.ds) u.ds = new Downsampler(f.rate, RATE);
    // Voice-only routing removes the pauses between words; restore them as
    // low-level noise so word timing and pause lengths stay true.
    if (u.lastSeq >= 0 && f.seq > u.lastSeq + 1) {
      const gap = Math.min(f.seq - u.lastSeq - 1, this.maxFill);
      const fill = this._fill(Math.round(gap * f.dur * RATE / 1000));
      u.chunks.push(fill);
      u.held += fill.length;
      u.ds = new Downsampler(f.rate, RATE);
    }
    u.lastSeq = f.seq;
    const out = u.ds.process(f.samples);
    u.chunks.push(out);
    u.held += out.length;
    u.sinceTick += out.length;
    if (this.previews && u.sinceTick >= this.tickSamples && this.inflight === 0 && this.ctx.thermal.rank < 1) {
      u.sinceTick = 0;
      const id = u.id;
      this._decode(concatF32(u.chunks), 'interim').then((r) => {
        if (this.utt?.id === id && !this.utt.finalizing && r.words.length) {
          this.link.emit('partial', { id, text: r.words.map((w) => w.w).join(' '), final: false });
        }
      }).catch(() => {});
    }
    return true;
  }

  _transcript(base, r, extra) {
    const words = normalizeWords(r.words, this.norm);
    const out = {
      ...base,
      text: words.map((w) => w.w).join(' '),
      final: true,
      words,
      nbest: r.nb.map((x) => x.s),
      fin: r.fin,
      prosody: { ref: r.ref, emax: r.emax, wps: r.wps },
      durationMs: Math.round(r.dur * 1000),
      computeMs: r.ms,
      ...extra
    };
    if (this.prompt) {
      out.prompt = makePrompt([{ t0: (base.t0 ?? 0) / 1000, words, nb: r.nb, fin: r.fin, ref: r.ref, emax: r.emax, wps: r.wps }],
        this.prompt.detail ?? 1, this.prompt.threshold ?? 0.9, this.prompt.mode ?? 'pron');
    }
    return out;
  }

  async onUtteranceEnd({ id, reason }) {
    const u = this.utt;
    if (!u || u.id !== id) { this.okay(id); return; }
    u.finalizing = true;
    try {
      const audio = trimSilence(concatF32(u.chunks));
      if (audio.length < 3200) {
        this.link.emit('status', { type: 'discarded', reason: 'too-short', id });
      } else {
        const r = await this._decode(audio, 'final');
        this.lastMs = r.ms;
        if (r.words.length) this.link.emit('transcript', this._transcript({ id, trigger: u.trigger, t0: u.t0 }, r, { reason, truncated: u.truncated }));
        else this.link.emit('status', { type: 'discarded', reason: 'empty', id });
      }
    } catch (e) {
      this.link.emit('error', { head: 'transcribe', message: String(e.message || e) });
    } finally {
      if (this.utt?.id === id) this.utt = null;
      this.okay(id);
    }
  }

  onCancel() { this.utt = null; }

  async onRequest(from, type, p = {}) {
    switch (type) {
      case 'oneShot': return this._oneShot(p.samples, p.sampleRate);
      case 'oneShotCache': {
        const w = await this.link.request('cache', 'getWindow', p);
        return w.samples.length ? this._oneShot(w.samples, w.sampleRate) : '';
      }
      case 'status': return this.status();
      default: throw new Error(`transcribe: unknown request ${type}`);
    }
  }

  async _oneShot(samples, rate) {
    if (this.utt) throw new Error('transcribe: busy');
    if (rate < RATE) throw new Error(`transcribe: sample rate ${rate} is below ${RATE}`);
    const id = `os${++this.osId}`;
    this.utt = { id, oneShot: true };
    try {
      const audio = trimSilence(new Downsampler(rate, RATE).process(samples));
      if (audio.length < 3200) return '';
      const r = await this._decode(audio, 'final');
      const out = this._transcript({ id, trigger: 'oneshot', t0: 0 }, r, {});
      if (out.text) this.link.emit('transcript', out);
      return out.text;
    } finally { this.utt = null; }
  }
}
