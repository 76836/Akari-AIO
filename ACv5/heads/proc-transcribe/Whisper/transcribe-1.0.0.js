import { ProcessHead } from '../../../lib/process-head.js';
import { Downsampler, concatF32, encodeWAV } from '../../../lib/audio-utils.js';

const RATE = 16000;
const MIN_SAMPLES = 2000;

const TRANSFORMERS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';

const WORKER = `
let pipeline, env;
let asr = null;
self.onmessage = async ({ data }) => {
  if (data.type === 'init') {
    try {
      ({ pipeline, env } = await import(data.lib));
      env.allowLocalModels = !!data.local;
      if (data.localPath) env.localModelPath = data.localPath;
      asr = await pipeline('automatic-speech-recognition', data.modelId, { dtype: data.dtype });
      self.postMessage({ type: 'ready' });
    } catch (e) { self.postMessage({ type: 'initError', message: String(e.message || e) }); }
  } else if (data.type === 'run') {
    try {
      const out = await asr(data.audio);
      self.postMessage({ type: 'result', id: data.id, text: out.text });
    } catch (e) { self.postMessage({ type: 'error', id: data.id, message: String(e.message || e) }); }
  }
};
`;

export function createHead(ctx) { return new WhisperHead(ctx); }

// One-shot engine: frames are held while the split head streams them, then a
// single finalize pass runs on the held buffer once the utterance ends. The
// transcript is released and okay() sent only after that pass completes.
class WhisperHead extends ProcessHead {
  async init() {
    const c = this.cfg;
    this.backend = c.backend ?? 'transformers';
    this.maxHeld = ((c.maxHeldMs ?? 30000) * RATE) / 1000;
    this.utt = null;
    this.calls = new Map();
    this.callId = 0;
    this.osId = 0;
    if (this.backend === 'transformers') {
      const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
      this.worker = new Worker(url, { type: 'module' });
      await new Promise((resolve, reject) => {
        const onMsg = ({ data }) => {
          if (data.type === 'ready') { this.worker.removeEventListener('message', onMsg); resolve(); }
          else if (data.type === 'initError') reject(new Error(data.message));
        };
        this.worker.addEventListener('message', onMsg);
        this.worker.postMessage({ type: 'init', lib: c.transformersUrl ?? TRANSFORMERS, modelId: c.modelId ?? 'onnx-community/moonshine-tiny-ONNX', dtype: c.quantization ?? 'q8', local: !!c.localModelPath, localPath: c.localModelPath });
      });
      this.worker.addEventListener('message', ({ data }) => {
        const cb = this.calls.get(data.id);
        if (!cb) return;
        this.calls.delete(data.id);
        data.type === 'result' ? cb.resolve(data.text) : cb.reject(new Error(data.message));
      });
    } else if (this.backend !== 'server') {
      throw new Error(`Whisper head: unknown backend "${this.backend}"`);
    }
  }

  async destroy() {
    this.worker?.terminate();
    this.worker = null;
    this.utt = null;
  }

  status() { return { id: 'transcribe', engine: 'Whisper', backend: this.backend, active: !!this.utt }; }

  _run(audio) {
    if (this.backend === 'server') return this._server(audio);
    return new Promise((resolve, reject) => {
      const id = this.callId++;
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ type: 'run', id, audio }, [audio.buffer]);
    });
  }

  async _server(audio) {
    const s = this.cfg.server || {};
    const fd = new FormData();
    fd.append('file', new Blob([encodeWAV(audio, RATE)], { type: 'audio/wav' }), 'audio.wav');
    fd.append('response_format', 'json');
    if (s.temperature !== undefined) fd.append('temperature', String(s.temperature));
    if (s.language) fd.append('language', s.language);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), s.timeoutMs ?? 30000);
    try {
      const r = await fetch((s.baseUrl ?? 'http://127.0.0.1:8080') + (s.inferencePath ?? '/inference'), { method: 'POST', body: fd, signal: ctl.signal });
      if (!r.ok) throw new Error(`whisper server returned ${r.status}`);
      const raw = await r.text();
      try {
        const j = JSON.parse(raw);
        return j.text ?? j.result?.text ?? (Array.isArray(j.segments) ? j.segments.map((x) => x.text).join(' ') : '');
      } catch { return raw; }
    } finally { clearTimeout(timer); }
  }

  onUtteranceStart(u) {
    this.utt = { id: u.id, trigger: u.trigger, chunks: [], held: 0, ds: null, truncated: false };
  }

  onFrame(f) {
    const u = this.utt;
    if (!u) return true;
    if (!u.ds) u.ds = new Downsampler(f.rate, RATE);
    const out = u.ds.process(f.samples);
    if (u.held + out.length > this.maxHeld) { u.truncated = true; return false; }
    u.chunks.push(out);
    u.held += out.length;
    return true;
  }

  async onUtteranceEnd({ id, reason }) {
    const u = this.utt;
    if (!u || u.id !== id) { this.okay(id); return; }
    try {
      const audio = concatF32(u.chunks);
      if (audio.length < MIN_SAMPLES) {
        this.link.emit('status', { type: 'discarded', reason: 'too-short', id });
      } else {
        const text = ((await this._run(audio)) || '').trim();
        if (text) this.link.emit('transcript', { id, text, trigger: u.trigger, final: true, truncated: u.truncated, reason });
        else this.link.emit('status', { type: 'discarded', reason: 'empty', id });
      }
    } catch (e) {
      this.link.emit('error', { head: 'transcribe', message: String(e.message || e) });
    } finally {
      this.utt = null;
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
    this.utt = { id, chunks: [], held: 0 };
    try {
      const text = ((await this._run(new Downsampler(rate, RATE).process(samples))) || '').trim();
      if (text) this.link.emit('transcript', { id, text, trigger: 'oneshot', final: true });
      return text;
    } finally { this.utt = null; }
  }
}
