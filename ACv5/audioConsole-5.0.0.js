import { Hub } from './lib/hub.js';

export const VERSION = '5.0.0';
const HERE = new URL('./', import.meta.url);

const KINDS = {
  read: { dir: 'heads/read', prefix: 'read' },
  split: { dir: 'heads/split', prefix: 'split' },
  cache: { dir: 'heads/proc-cache', prefix: 'cache' },
  wake: { dir: 'heads/proc-wake', prefix: 'wake', engine: 'OpenWakeWord' },
  transcribe: { dir: 'heads/proc-transcribe', prefix: 'transcribe', engine: 'NeMo' },
  record: { dir: 'heads/proc-record', prefix: 'record' }
};
// Newest tested version of each engine, used when a config names no version.
const ENGINE_VERSIONS = {
  'wake:OpenWakeWord': '1.0.1',
  'transcribe:Vosk': '1.0.1',
  'transcribe:Whisper': '1.0.0',
  'transcribe:NeMo': '1.0.0'
};
const ORDER = ['cache', 'split', 'wake', 'transcribe', 'record', 'read'];

// The complete list of who may talk to whom. Anything else is refused.
const EDGES = [
  ['read', 'split'], ['read', 'cache'],
  ['split', 'cache'], ['split', 'wake'], ['split', 'transcribe'], ['split', 'record'],
  ['wake', 'split'], ['wake', 'cache'],
  ['transcribe', 'split'], ['transcribe', 'cache'],
  ['record', 'split'], ['record', 'cache'], ['cache', 'split'],
  ['boot', 'read'], ['boot', 'split'], ['boot', 'cache'], ['boot', 'wake'], ['boot', 'transcribe'], ['boot', 'record']
];

const RANKS = { normal: 0, warm: 1, hot: 2 };
const NAMES = ['normal', 'warm', 'hot'];

class Thermal {
  #manual = null;
  #pressure = 0;
  #lag = 0;
  #level = 0;
  #down = 0;
  #subs = new Set();
  #timer = null;
  #observer = null;
  #ema = 0;

  start(mode) {
    if (mode === 'manual') return;
    let last = performance.now();
    this.#timer = setInterval(() => {
      const now = performance.now();
      const hidden = typeof document !== 'undefined' && document.hidden;
      if (!hidden) {
        this.#ema = this.#ema * 0.8 + Math.max(0, now - last - 250) * 0.2;
        this.#lag = this.#ema > 200 ? 2 : this.#ema > 80 ? 1 : 0;
        this.#recalc();
      }
      last = now;
    }, 250);
    try {
      if (typeof PressureObserver !== 'undefined') {
        this.#observer = new PressureObserver((records) => {
          const s = records.at(-1)?.state;
          this.#pressure = s === 'critical' || s === 'serious' ? 2 : s === 'fair' ? 1 : 0;
          this.#recalc();
        });
        this.#observer.observe('cpu', { sampleInterval: 1000 }).catch(() => {});
      }
    } catch { /* unsupported */ }
  }

  stop() {
    clearInterval(this.#timer);
    try { this.#observer?.disconnect(); } catch {}
  }

  #recalc() {
    const want = Math.max(this.#pressure, this.#lag);
    const before = this.level;
    if (want > this.#level) { this.#level = want; this.#down = 0; }
    else if (want < this.#level) { if (++this.#down >= 20) { this.#level = want; this.#down = 0; } }
    else this.#down = 0;
    if (this.level !== before) this.#notify();
  }

  #notify() { for (const fn of this.#subs) { try { fn(this.level); } catch {} } }

  get rank() { return this.#manual ?? this.#level; }
  get level() { return NAMES[this.rank]; }

  set(level) {
    if (level !== null && !(level in RANKS)) throw new Error('thermal level must be normal, warm, hot or null');
    const before = this.level;
    this.#manual = level === null ? null : RANKS[level];
    if (this.level !== before) this.#notify();
  }

  onChange(fn) { this.#subs.add(fn); return () => this.#subs.delete(fn); }

  view() {
    const t = this;
    return Object.freeze({ get level() { return t.level; }, get rank() { return t.rank; }, onChange: (fn) => t.onChange(fn) });
  }
}

export class AudioConsole extends EventTarget {
  #cfg;
  #hub = null;
  #boot = null;
  #heads = new Map();
  #thermal = new Thermal();
  #state = 'new';
  #pub = new Set();
  #events = {};
  #continuedPending = false;
  #debug;

  constructor(config = {}) {
    super();
    const heads = { read: {}, ...(config.heads || {}) };
    if (!heads.split) heads.split = { policy: { url: new URL('policy/default.yaml', HERE).href } };
    this.#debug = !!config.debug;
    this.#cfg = {
      heads,
      baseUrl: config.baseUrl ? new URL(config.baseUrl, location.href) : HERE,
      allowExternalHeads: !!config.allowExternalHeads,
      assets: { ort: { url: new URL('lib/vendor/ort/ort.wasm.min.mjs', HERE).href, wasmPaths: new URL('lib/vendor/ort/', HERE).href, workerUrl: new URL('lib/vendor/ort/ort.wasm.min.js', HERE).href, ...(config.assets?.ort || {}) } },
      thermal: config.thermal ?? { mode: 'auto' },
      continued: { enabled: false, listenMs: undefined, ...(config.continuedConversation || {}) }
    };
  }

  get state() { return this.#state; }

  #url(kind) {
    const spec = KINDS[kind];
    const c = this.#cfg.heads[kind];
    if (c.url) {
      const u = new URL(c.url, location.href);
      if (u.origin !== location.origin && !this.#cfg.allowExternalHeads) throw new Error(`head "${kind}": external head URLs need allowExternalHeads: true`);
      return u.href;
    }
    const engine = spec.engine ? (c.engine ?? spec.engine) : null;
    if (engine && !/^[\w-]+$/.test(engine)) throw new Error(`head "${kind}": bad engine name "${engine}"`);
    const version = c.version ?? ENGINE_VERSIONS[`${kind}:${engine}`] ?? '1.0.0';
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`head "${kind}": bad version "${version}"`);
    let dir = spec.dir;
    if (engine) dir += `/${engine}`;
    return new URL(`${dir}/${spec.prefix}-${version}.js`, this.#cfg.baseUrl).href;
  }

  #files(link, hasCache) {
    const plain = async (url, kind) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`fetch ${url} failed (${r.status})`);
      return kind === 'text' ? r.text() : r.arrayBuffer();
    };
    return Object.freeze({
      get: (url) => (hasCache ? link.request('cache', 'getFile', { url }) : plain(url, 'buffer')),
      text: (url) => (hasCache ? link.request('cache', 'getText', { url }) : plain(url, 'text')),
      url: async (url) => (hasCache ? link.request('cache', 'getFileURL', { url }) : new URL(url, location.href).href)
    });
  }

  #log = (level, msg) => {
    if (level === 'error' || level === 'warn' || this.#debug) console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](`[AC5] ${msg}`);
  };

  async start() {
    if (this.#state !== 'new') throw new Error(`AudioConsole already ${this.#state}`);
    this.#state = 'starting';
    this.#thermal.start(this.#cfg.thermal.mode);
    if (this.#cfg.thermal.level) this.#thermal.set(this.#cfg.thermal.level);
    this.#thermal.onChange((level) => this.#dispatch('status', { from: 'boot', type: 'thermal', level }));
    const hub = (this.#hub = new Hub(EDGES));
    this.#boot = hub.link('boot');
    hub.onEmit((from, name, payload) => this.#onHeadEvent(from, name, payload));
    const kinds = ORDER.filter((k) => this.#cfg.heads[k]);
    try {
      const mods = new Map(await Promise.all(kinds.map(async (k) => [k, await import(/* @vite-ignore */ this.#url(k))])));
      const hasCache = kinds.includes('cache');
      for (const k of kinds) {
        const { authorize, ...config } = this.#cfg.heads[k];
        const link = hub.link(k);
        const ctx = {
          id: k,
          config,
          link,
          thermal: this.#thermal.view(),
          files: this.#files(link, hasCache),
          log: this.#log,
          debug: this.#debug,
          assets: this.#cfg.assets,
          heads: new Set(kinds)
        };
        const head = mods.get(k).createHead(ctx);
        hub.register(k, head);
        this.#heads.set(k, head);
        await head.init();
      }
      const info = await this.#boot.request('split', 'policy');
      this.#pub = new Set(info.public);
      this.#events = info.events;
      for (const k of kinds) await this.#heads.get(k).start?.();
    } catch (e) {
      await this.destroy();
      throw e;
    }
    this.#state = 'ready';
    this.#dispatch('ready', { version: VERSION, heads: kinds });
  }

  async destroy() {
    if (this.#state === 'destroyed') return;
    this.#state = 'destroyed';
    this.#thermal.stop();
    for (const k of [...ORDER].reverse()) {
      try { await this.#heads.get(k)?.destroy?.(); } catch (e) { this.#log('warn', `destroy ${k}: ${e.message}`); }
    }
    this.#heads.clear();
    this.#hub = null;
  }

  #dispatch(name, detail) { this.dispatchEvent(new CustomEvent(name, { detail })); }

  #clean(payload) {
    if (this.#debug || !payload || typeof payload !== 'object') return payload;
    const { text, scores, ...rest } = payload;
    return rest;
  }

  #onHeadEvent(from, name, payload) {
    if (name === 'status') {
      if (from === 'split' && payload.type === 'released' && payload.head === 'transcribe' && this.#continuedPending) {
        this.#continuedPending = false;
        if ('continued' in this.#events) this.arm('continued', { listenMs: this.#cfg.continued.listenMs }).catch(() => {});
      }
      this.#dispatch('status', { from, ...this.#clean(payload) });
      return;
    }
    if (name === 'error') { this.#dispatch('error', { from, ...payload }); return; }
    if (name === 'transcript' && payload.trigger !== 'oneshot' && this.#cfg.continued.enabled) this.#continuedPending = true;
    if (this.#pub.has(name)) this.#dispatch(name, payload);
  }

  on(name, fn) {
    const h = (e) => fn(e.detail);
    this.addEventListener(name, h);
    return () => this.removeEventListener(name, h);
  }

  #need(kind) {
    if (this.#state !== 'ready') throw new Error('AudioConsole is not running');
    if (!this.#heads.has(kind)) throw new Error(`the ${kind} head is not enabled`);
  }

  // ---- control ----------------------------------------------------------

  async arm(event = 'manual', opts = {}) {
    this.#need('split');
    const r = await this.#boot.request('split', 'arm', { event, listenMs: opts.listenMs });
    if (!r.ok) throw new Error(r.reason);
    return r;
  }

  // Tell the console something it was told to wait for has happened, e.g. the assistant
  // finished speaking: ac.signal('reply_done'). Same channel as arm(); routes using
  // hold_until: <event> start listening now, and listenMs overrides their timeout.
  async signal(event, opts = {}) { return this.arm(event, opts); }

  async cancel() { this.#need('split'); this.#continuedPending = false; this.#boot.send('split', 'cancel', {}); }

  async listInputDevices() { this.#need('read'); return this.#boot.request('read', 'devices'); }
  async switchInput(index) { this.#need('read'); return this.#boot.request('read', 'switch', { index }); }

  getThermal() { return this.#thermal.level; }
  setThermal(level) { this.#thermal.set(level); }

  async getPolicy() { this.#need('split'); return this.#boot.request('split', 'policy'); }

  async getStatus() {
    const out = { state: this.#state, thermal: this.#thermal.level, heads: {} };
    for (const k of this.#heads.keys()) {
      try { out.heads[k] = await this.#boot.request(k, 'status'); } catch (e) { out.heads[k] = { error: e.message }; }
    }
    return out;
  }

  // ---- transcription, cache, recording ---------------------------------

  async transcribeCache(opts = {}) { this.#need('transcribe'); return this.#boot.request('transcribe', 'oneShotCache', opts); }

  async transcribeBuffer(samples, sampleRate) {
    this.#need('transcribe');
    return this.#boot.request('transcribe', 'oneShot', { samples, sampleRate });
  }

  async clearCache() { this.#need('cache'); return this.#boot.request('cache', 'clear'); }

  async getRecording(opts = {}) {
    this.#need('record');
    const gate = this.#cfg.heads.record.authorize;
    if (typeof gate === 'function' && !(await gate({ ...opts }))) throw new Error('recording request was not authorized');
    return this.#boot.request('record', 'get', opts);
  }

  async downloadRecording(opts = {}) {
    const rec = await this.getRecording({ ...opts, format: 'wav' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(rec.blob);
    a.download = opts.filename ?? `recording-${new Date().toISOString().replace(/[:.]/g, '-')}.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    return rec;
  }
}

export default AudioConsole;
