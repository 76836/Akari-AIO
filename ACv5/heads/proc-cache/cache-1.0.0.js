import { ProcessHead } from '../../lib/process-head.js';
import { Downsampler } from '../../lib/audio-utils.js';

export function createHead(ctx) { return new CacheHead(ctx); }

// Rolling FIFO of frames held in RAM (int16 at a fixed storage rate), plus a
// file/model store other heads use instead of hitting the network directly.
// The window size is fixed at construction; changing it needs a restart.
class CacheHead extends ProcessHead {
  async init() {
    const c = this.cfg;
    this.windowMs = Math.max(0, Math.min(c.windowMs ?? 60000, 3600000));
    this.rate = c.storageRate ?? 16000;
    this.retrieval = c.retrieval !== false;
    this.allow = new Set(c.allow ?? ['transcribe', 'record', 'boot']);
    this.files = c.files !== false;
    this.cacheName = c.cacheName ?? 'acv5-files';
    this.pcm = null;
    this.urls = new Map();
  }

  async destroy() {
    for (const u of this.urls.values()) URL.revokeObjectURL(u);
    this.urls.clear();
    this.pcm = null;
  }

  _alloc(f) {
    this.dur = f.dur;
    this.S = Math.round(f.dur * this.rate / 1000);
    this.slots = Math.max(1, Math.ceil(this.windowMs / f.dur));
    this.pcm = new Int16Array(this.slots * this.S);
    this.sq = new Float64Array(this.slots).fill(-1);
    this.st = new Float64Array(this.slots);
    this.sv = new Uint8Array(this.slots);
    this.w = 0;
    this.n = 0;
    this.lastSeq = -2;
    this.ds = new Downsampler(f.rate, this.rate);
  }

  onFrame(f) {
    if (!this.windowMs) return true;
    if (!this.pcm) this._alloc(f);
    if (this.lastSeq >= 0 && f.seq !== this.lastSeq + 1) this.ds = new Downsampler(f.rate, this.rate);
    this.lastSeq = f.seq;
    const out = this.ds.process(f.samples);
    const base = this.w * this.S;
    const m = Math.min(out.length, this.S);
    for (let i = 0; i < m; i++) {
      const s = out[i] < -1 ? -1 : out[i] > 1 ? 1 : out[i];
      this.pcm[base + i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    for (let i = m; i < this.S; i++) this.pcm[base + i] = 0;
    this.sq[this.w] = f.seq;
    this.st[this.w] = f.t;
    this.sv[this.w] = f.voice ? 1 : 0;
    this.w = (this.w + 1) % this.slots;
    if (this.n < this.slots) this.n++;
    return true;
  }

  _window({ fromMsAgo = 5000, toMsAgo = 0, voiceOnly = false } = {}) {
    const empty = { samples: new Float32Array(0), sampleRate: this.rate, startT: 0, endT: 0, frames: 0, gaps: 0 };
    if (!this.pcm || !this.n) return empty;
    const newest = (this.w - 1 + this.slots) % this.slots;
    const tNow = this.st[newest] + this.dur;
    const lo = tNow - fromMsAgo;
    const hi = tNow - toMsAgo;
    const picks = [];
    for (let k = 0; k < this.n; k++) {
      const s = (this.w - this.n + k + this.slots) % this.slots;
      const t0 = this.st[s];
      if (t0 + this.dur <= lo || t0 >= hi) continue;
      if (voiceOnly && !this.sv[s]) continue;
      picks.push(s);
    }
    if (!picks.length) return empty;
    const out = new Float32Array(picks.length * this.S);
    let gaps = 0;
    for (let j = 0; j < picks.length; j++) {
      const s = picks[j];
      if (j && this.sq[s] !== this.sq[picks[j - 1]] + 1) gaps++;
      const base = s * this.S;
      for (let i = 0; i < this.S; i++) out[j * this.S + i] = this.pcm[base + i] / 32768;
    }
    return {
      samples: out,
      sampleRate: this.rate,
      startT: this.st[picks[0]],
      endT: this.st[picks.at(-1)] + this.dur,
      frames: picks.length,
      gaps
    };
  }

  status() {
    const oldest = this.pcm && this.n ? (this.w - this.n + this.slots) % this.slots : 0;
    const newest = this.pcm && this.n ? (this.w - 1 + this.slots) % this.slots : 0;
    return {
      id: 'cache',
      windowMs: this.windowMs,
      storageRate: this.rate,
      retrieval: this.retrieval,
      storedMs: this.n ? this.n * this.dur : 0,
      spanMs: this.n ? this.st[newest] + this.dur - this.st[oldest] : 0
    };
  }

  async onRequest(from, type, p = {}) {
    switch (type) {
      case 'getWindow':
        if (!this.retrieval) throw new Error('cache: retrieval is disabled');
        if (!this.allow.has(from)) throw new Error(`cache: ${from} may not retrieve audio`);
        return this._window(p);
      case 'clear':
        if (from !== 'boot') throw new Error('cache: only the bootstrapper may clear');
        if (this.pcm) { this.pcm.fill(0); this.sq.fill(-1); this.w = 0; this.n = 0; }
        return true;
      case 'getFile': return this._file(p.url, 'buffer');
      case 'getText': return this._file(p.url, 'text');
      case 'getFileURL': return this._file(p.url, 'url');
      case 'status': return this.status();
      default: throw new Error(`cache: unknown request ${type}`);
    }
  }

  async _file(url, kind) {
    const abs = new URL(url, globalThis.location?.href).href;
    if (kind === 'url' && this.urls.has(abs)) return this.urls.get(abs);
    const store = this.files && globalThis.caches ? await caches.open(this.cacheName).catch(() => null) : null;
    let resp = store ? await store.match(abs) : null;
    if (!resp) {
      resp = await fetch(abs);
      if (!resp.ok) throw new Error(`cache: fetch ${abs} failed (${resp.status})`);
      if (store) { try { await store.put(abs, resp.clone()); } catch { /* quota */ } }
    }
    if (kind === 'text') return resp.text();
    if (kind === 'url') {
      const u = URL.createObjectURL(await resp.blob());
      this.urls.set(abs, u);
      return u;
    }
    return resp.arrayBuffer();
  }
}
