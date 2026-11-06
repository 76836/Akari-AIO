import { ProcessHead } from '../../../lib/process-head.js';
import { Downsampler } from '../../../lib/audio-utils.js';
import { loadOrt } from '../../../lib/ort.js';

const OWW = new URL('models', import.meta.url).href;
const CORE = { melspectrogram: `${OWW}/melspectrogram.onnx`, embedding: `${OWW}/embedding_model.onnx` };
const RATE = 16000;
const CHUNK = 1280;          // 80 ms: 8 mel frames
const CTX = 480;             // 3 mel hops of left context, as in reference openWakeWord
const MEL_KEEP = 84;         // 76-frame embedding window + 8 new frames
const WINDOW = 76;

export function createHead(ctx) { return new WakeHead(ctx); }

function keywordList(cfg) {
  const base = (cfg.baseUrl ?? OWW).replace(/\/+$/, '');
  const list = cfg.keywords ?? [{ name: 'akari', url: `${OWW}/v2_hey_A_kar_e.onnx` }];
  return list.map((k) => {
    if (typeof k === 'object') return { name: k.name ?? nameOf(k.url), url: k.url, threshold: k.threshold };
    if (/^(https?:|\.{0,2}\/)/.test(k)) return { name: nameOf(k), url: k };
    if (/\.onnx$/.test(k)) return { name: nameOf(k), url: `${base}/${k}` };
    return { name: k, url: `${base}/${k}_v0.1.onnx` };
  });
}

function nameOf(url) {
  return url.split('/').pop().replace(/\.onnx$/, '').replace(/_v\d+(\.\d+)*$/, '');
}

function windowSize(session) {
  const meta = session.inputMetadata;
  const name = session.inputNames?.[0];
  if (!meta || !name) return undefined;
  const m = Array.isArray(meta) ? (meta.find((x) => x?.name === name) || meta[0]) : meta[name];
  const dim = m?.isTensor && Array.isArray(m.shape) ? m.shape[1] : undefined;
  return typeof dim === 'number' && Number.isFinite(dim) ? dim : undefined;
}

// Streaming openWakeWord. One mel stream (with left context so frames are
// continuous across chunks), and N "phase" streams that take the embedding at
// different offsets inside each 80 ms chunk. Wake-word models are sensitive to
// where chunk boundaries fall, so taking the max over phases makes detection
// much steadier. Phases are shed under thermal load (stream 0 always runs).
// The mel buffer and embedding histories are private to this head.
class WakeHead extends ProcessHead {
  async init() {
    const c = this.cfg;
    const ort = await loadOrt(this.ctx.assets?.ort);
    const opts = { executionProviders: ['wasm'] };
    const make = async (url) => ort.InferenceSession.create(new Uint8Array(await this.ctx.files.get(url)), opts);
    this.ort = ort;
    this.mel = await make(c.coreModels?.melspectrogram ?? CORE.melspectrogram);
    this.emb = await make(c.coreModels?.embedding ?? CORE.embedding);
    this.kw = [];
    for (const k of keywordList(c)) {
      const session = await make(k.url);
      this.kw.push({ name: k.name, threshold: k.threshold ?? c.threshold ?? 0.5, session, ws: windowSize(session) ?? 16, score: 0 });
    }
    const maxWs = Math.max(...this.kw.map((k) => k.ws));
    const phases = [1, 2, 4, 8].includes(c.phases) ? c.phases : 4;
    this.streams = Array.from({ length: phases }, (_, i) => ({
      offset: 7 - i * (8 / phases),
      hist: Array.from({ length: maxWs }, () => new Float32Array(96)),
      n: 0,
      lastChunk: -1
    }));
    this.cooldownMs = c.cooldownMs ?? 2000;
    this.maxQ = c.maxQueueFrames ?? 12;
    this.holdFrames = c.voiceHoldFrames ?? 12;
    this.maxGap = c.maxGapFrames ?? 12;
    this.melBuf = Array.from({ length: MEL_KEEP }, () => new Float32Array(32).fill(1));
    this.rawCtx = new Float32Array(CTX);
    this.q = [];
    this.acc = new Float32Array(0);
    this.ds = null;
    this.busy = false;
    this.chunkNo = 0;
    this.lastSeq = -1;
    this.lastVoiceSeq = -1e9;
    this.lastWakeT = -1e9;
    this.dropped = 0;
    this.avgMs = 0;
    this.maxMs = 0;
    this.ready = true;
  }

  async destroy() { this.ready = false; this.q.length = 0; }

  status() {
    return {
      id: 'wake',
      keywords: this.kw?.map((k) => k.name) ?? [],
      phases: this.streams?.length,
      dropped: this.dropped,
      queued: this.q.length,
      avgChunkMs: +this.avgMs.toFixed(1),
      maxChunkMs: +this.maxMs.toFixed(1)
    };
  }

  onFrame(f) {
    if (!this.ready) return true;
    if (this.q.length >= this.maxQ) { this.dropped++; return false; }
    this.q.push(f);
    this._pump();
    return true;
  }

  async _pump() {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.q.length) {
        const f = this.q.shift();
        const gap = this.lastSeq < 0 ? 0 : f.seq - this.lastSeq - 1;
        if (gap > 0) {
          // Frames were routed away or dropped: keep the model's timeline with
          // silence instead of splicing speech across the hole.
          this.ds = null;
          this.acc = new Float32Array(0);
          for (let i = 0; i < Math.min(gap, this.maxGap); i++) await this._chunk(new Float32Array(CHUNK), f, false);
        }
        this.lastSeq = f.seq;
        if (f.voice) this.lastVoiceSeq = f.seq;
        if (!this.ds) this.ds = new Downsampler(f.rate, RATE);
        const out = this.ds.process(f.samples);
        const nb = new Float32Array(this.acc.length + out.length);
        nb.set(this.acc);
        nb.set(out, this.acc.length);
        this.acc = nb;
        while (this.acc.length >= CHUNK) {
          const chunk = this.acc.slice(0, CHUNK);
          this.acc = this.acc.slice(CHUNK);
          await this._chunk(chunk, f, true);
        }
      }
    } catch (e) {
      this.link.emit('error', { head: 'wake', message: String(e.message || e) });
    } finally { this.busy = false; }
  }

  _activeStreams() {
    const rank = this.ctx.thermal.rank;
    const want = rank >= 2 ? 1 : rank === 1 ? Math.min(2, this.streams.length) : this.streams.length;
    return this.streams.slice(0, want);
  }

  async _chunk(chunk, f, emit) {
    const t0 = performance.now();
    const ort = this.ort;
    const input = new Float32Array(CTX + CHUNK);
    input.set(this.rawCtx);
    input.set(chunk, CTX);
    this.rawCtx = input.slice(CHUNK);

    const m = await this.mel.run({ [this.mel.inputNames[0]]: new ort.Tensor('float32', input, [1, CTX + CHUNK]) });
    const md = m[this.mel.outputNames[0]].data;
    const n = md.length / 32;
    for (let j = Math.max(0, n - 8); j < n; j++) {
      const fr = new Float32Array(32);
      for (let i = 0; i < 32; i++) fr[i] = md[j * 32 + i] / 10 + 2;
      this.melBuf.push(fr);
    }
    while (this.melBuf.length > MEL_KEEP) this.melBuf.shift();
    this.chunkNo++;

    const active = this._activeStreams();
    for (const k of this.kw) k.best = 0;
    for (const s of active) {
      if (s.lastChunk !== this.chunkNo - 1) { for (const h of s.hist) h.fill(0); s.n = 0; }
      s.lastChunk = this.chunkNo;
      const end = this.melBuf.length - 8 + s.offset;
      const flat = new Float32Array(WINDOW * 32);
      for (let j = 0; j < WINDOW; j++) flat.set(this.melBuf[end - WINDOW + 1 + j], j * 32);
      const e = await this.emb.run({ [this.emb.inputNames[0]]: new ort.Tensor('float32', flat, [1, WINDOW, 32, 1]) });
      s.hist.shift();
      s.hist.push(new Float32Array(e[this.emb.outputNames[0]].data));
      s.n++;
      for (const k of this.kw) {
        if (s.n < k.ws) continue;
        const inp = new Float32Array(k.ws * 96);
        const off = s.hist.length - k.ws;
        for (let j = 0; j < k.ws; j++) inp.set(s.hist[off + j], j * 96);
        const r = await k.session.run({ [k.session.inputNames[0]]: new ort.Tensor('float32', inp, [1, k.ws, 96]) });
        const sc = r[k.session.outputNames[0]].data[0];
        if (sc > k.best) k.best = sc;
      }
    }

    const tEnd = f.t + f.dur;
    for (const k of this.kw) {
      k.score = k.best;
      if (emit && k.score > k.threshold && f.seq - this.lastVoiceSeq <= this.holdFrames && tEnd - this.lastWakeT >= this.cooldownMs) {
        this.lastWakeT = tEnd;
        this.link.emit('wake', { keyword: k.name, score: k.score, t: tEnd });
      }
    }
    if (this.ctx.debug && emit) this.link.emit('status', { type: 'scores', scores: Object.fromEntries(this.kw.map((k) => [k.name, k.score])) });

    const ms = performance.now() - t0;
    this.avgMs = this.avgMs ? this.avgMs * 0.95 + ms * 0.05 : ms;
    if (ms > this.maxMs) this.maxMs = ms;
  }
}
