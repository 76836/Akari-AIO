import { ProcessHead } from '../../lib/process-head.js';
import { encodeWAV } from '../../lib/audio-utils.js';

export function createHead(ctx) { return new RecordHead(ctx); }

// Pulls audio from the cache head on request. It never touches the DOM: the
// bootstrapper turns the returned blob into a download if asked.
class RecordHead extends ProcessHead {
  async onRequest(from, type, p = {}) {
    if (type === 'status') return this.status();
    if (type !== 'get') throw new Error(`record: unknown request ${type}`);
    if (from !== 'boot') throw new Error('record: only the bootstrapper may request recordings');
    const w = await this.link.request('cache', 'getWindow', { fromMsAgo: p.fromMsAgo, toMsAgo: p.toMsAgo, voiceOnly: p.voiceOnly });
    const durationMs = (w.samples.length / w.sampleRate) * 1000;
    const base = { sampleRate: w.sampleRate, durationMs, startT: w.startT, endT: w.endT, gaps: w.gaps };
    if (p.format === 'float32') return { ...base, format: 'float32', samples: w.samples };
    return { ...base, format: 'wav', blob: new Blob([encodeWAV(w.samples, w.sampleRate)], { type: 'audio/wav' }) };
  }
}
