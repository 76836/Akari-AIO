import { ProcessHead } from '../../../lib/process-head.js';
import { Downsampler } from '../../../lib/audio-utils.js';

const VOSK_JS = new URL('models/vosk.js', import.meta.url).href;
const MODEL = new URL('models/vosk-model-small-en-us-0.15.tar.gz', import.meta.url).href;
const RATE = 16000;

export function createHead(ctx) { return new VoskHead(ctx); }

// Streams frames into Vosk while the user speaks (unless the device is hot,
// then it holds them), and only releases a transcript once the model has
// produced its finalize result after the split head stops sending frames.
//
// vosk-browser answers every audio chunk with exactly one `partialresult` or
// `result` event, in order. Finalize therefore counts events: it is complete
// when every chunk fed so far plus the final result has been answered. (The
// first `result` is not the last one: endpoints fire mid-stream.)
class VoskHead extends ProcessHead {
  async init() {
    const c = this.cfg;
    const src = await this.ctx.files.text(c.libUrl ?? VOSK_JS);
    const mod = { exports: {} };
    new Function('module', 'exports', src)(mod, mod.exports);
    this.Vosk = [mod.exports, mod.exports?.default, globalThis.Vosk].find((v) => v?.createModel);
    if (!this.Vosk) throw new Error('vosk-browser did not expose createModel');
    this.model = await this.Vosk.createModel(await this.ctx.files.url(c.modelUrl ?? MODEL));
    this.maxHeld = ((c.maxHeldMs ?? 30000) * RATE) / 1000;
    this.utt = null;
    this.osId = 0;
    this.rec = await this._newRec();
  }

  async destroy() {
    try { this.rec?.k.remove(); } catch {}
    try { this.model?.terminate(); } catch {}
    this.rec = null;
    this.utt = null;
  }

  status() { return { id: 'transcribe', engine: 'Vosk', active: !!this.utt }; }

  _newRec() {
    return new Promise((resolve, reject) => {
      const rec = { k: new this.model.KaldiRecognizer(RATE), segs: [], waiters: [], probing: true, probes: 0, fed: 0, events: 0, samples: 0 };
      const probe = () => { try { rec.k.retrieveFinalResult(); } catch (e) { reject(e); } };
      const tick = () => {
        rec.events++;
        for (const w of rec.waiters.splice(0)) w();
      };
      rec.k.on('result', (m) => {
        if (rec.probing) { rec.probing = false; resolve(rec); return; }
        const t = m?.result?.text?.trim();
        if (t) rec.segs.push(t);
        tick();
      });
      rec.k.on('partialresult', (m) => {
        const p = m?.result?.partial;
        if (p && this.rec === rec && this.utt && !this.utt.oneShot) this.link.emit('partial', { id: this.utt.id, text: p });
        tick();
      });
      rec.k.on('error', (m) => {
        const msg = String(m?.error || m?.message || m || '');
        if (rec.probing && /not exist|deleted/i.test(msg)) {
          if (++rec.probes > 200) reject(new Error('Vosk recognizer never became ready'));
          else setTimeout(probe, 15);
          return;
        }
        if (rec.probing) { rec.probing = false; reject(new Error(msg)); return; }
        rec.failed = true;
        for (const w of rec.waiters.splice(0)) w();
      });
      probe();
    });
  }

  async _reset() {
    try { this.rec?.k.remove(); } catch {}
    this.rec = null;
    try { this.rec = await this._newRec(); } catch (e) {
      this.link.emit('error', { head: 'transcribe', message: `recognizer reset failed: ${e.message || e}` });
    }
  }

  _feed(chunk) {
    const rec = this.rec;
    rec.k.acceptWaveformFloat(chunk, RATE);
    rec.fed++;
    rec.samples += chunk.length;
  }

  onUtteranceStart(u) {
    this.utt = { id: u.id, trigger: u.trigger, pending: [], held: 0, truncated: false, ds: null };
    if (this.rec) this.rec.segs.length = 0;
  }

  onFrame(f) {
    const u = this.utt;
    if (!u || u.oneShot || !this.rec) return true;
    if (!u.ds) u.ds = new Downsampler(f.rate, RATE);
    const out = u.ds.process(f.samples);
    if (u.held + out.length > this.maxHeld) { u.truncated = true; return false; }
    u.pending.push(out);
    u.held += out.length;
    if (this.ctx.thermal.rank < 2) this._flush(u);
    return true;
  }

  _flush(u) {
    if (!this.rec) return;
    for (const c of u.pending) this._feed(c);
    u.pending = [];
    u.held = 0;
  }

  async _finalize(u) {
    const rec = this.rec;
    this._flush(u);
    this._feed(new Float32Array(RATE / 4));
    rec.k.retrieveFinalResult();
    const expect = rec.fed + 1;
    const deadline = Date.now() + 15000 + (rec.samples / RATE) * 1000;
    while (rec.events < expect && !rec.failed && Date.now() < deadline) {
      await new Promise((res) => { rec.waiters.push(res); setTimeout(res, 500); });
    }
    return rec.segs.join(' ').trim();
  }

  async onUtteranceEnd({ id, reason }) {
    const u = this.utt;
    if (!u || u.id !== id) { this.okay(id); return; }
    try {
      const text = this.rec ? await this._finalize(u) : '';
      this.utt = null;
      if (text) this.link.emit('transcript', { id, text, trigger: u.trigger, final: true, truncated: u.truncated, reason });
      else this.link.emit('status', { type: 'discarded', reason: 'empty', id });
    } catch (e) {
      this.utt = null;
      this.link.emit('error', { head: 'transcribe', message: String(e.message || e) });
    } finally {
      await this._reset();
      this.okay(id);
    }
  }

  async onCancel() {
    if (!this.utt) return;
    this.utt = null;
    await this._reset();
  }

  async onRequest(from, type, p = {}) {
    switch (type) {
      case 'oneShot': return this._oneShot(p.samples, p.sampleRate);
      case 'oneShotCache': {
        const w = await this.link.request('cache', 'getWindow', p);
        if (!w.samples.length) return '';
        return this._oneShot(w.samples, w.sampleRate);
      }
      case 'status': return this.status();
      default: throw new Error(`transcribe: unknown request ${type}`);
    }
  }

  async _oneShot(samples, rate) {
    if (this.utt || !this.rec) throw new Error('transcribe: busy');
    if (rate < RATE) throw new Error(`transcribe: sample rate ${rate} is below ${RATE}`);
    const id = `os${++this.osId}`;
    this.utt = { id, oneShot: true, trigger: 'oneshot', pending: [], held: 0 };
    try {
      this.rec.segs.length = 0;
      const pcm = new Downsampler(rate, RATE).process(samples);
      for (let i = 0; i < pcm.length; i += RATE) this._feed(pcm.slice(i, i + RATE));
      const text = await this._finalize(this.utt);
      if (text) this.link.emit('transcript', { id, text, trigger: 'oneshot', final: true });
      return text;
    } finally {
      this.utt = null;
      await this._reset();
    }
  }
}
