const RES = 256;

// Stateful windowed-sinc downsampler. process() always returns a fresh array
// the caller owns (safe to transfer to a worker).
export class Downsampler {
  constructor(inRate, outRate, taps = 8) {
    this.inRate = inRate;
    this.outRate = outRate;
    this.same = inRate === outRate;
    if (this.same) return;
    if (outRate > inRate) throw new Error(`Downsampler cannot upsample (${inRate} -> ${outRate})`);
    this.ratio = inRate / outRate;
    this.W = taps * this.ratio;
    const fc = 0.45 / this.ratio;
    const len = Math.ceil(2 * this.W * RES) + 2;
    this.k = new Float32Array(len);
    for (let j = 0; j < len; j++) {
      const x = j / RES - this.W;
      const a = 2 * fc * x;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * a) / (Math.PI * a);
      const win = Math.abs(x) >= this.W ? 0 : 0.5 * (1 + Math.cos(Math.PI * x / this.W));
      this.k[j] = 2 * fc * sinc * win;
    }
    this.reset();
  }

  reset() {
    this.buf = new Float32Array(0);
    this.base = 0;
    this.n = 0;
  }

  process(x) {
    if (this.same) return x.slice();
    const nb = new Float32Array(this.buf.length + x.length);
    nb.set(this.buf);
    nb.set(x, this.buf.length);
    this.buf = nb;
    const end = this.base + nb.length;
    const out = new Float32Array(Math.ceil(x.length / this.ratio) + 4);
    let o = 0;
    let n = this.n;
    const { W, ratio, k } = this;
    for (;;) {
      const p = n * ratio;
      const hi = Math.floor(p + W);
      if (hi >= end) break;
      const lo = Math.ceil(p - W);
      let acc = 0;
      for (let i = lo; i <= hi; i++) {
        const v = i < 0 ? 0 : nb[i - this.base];
        acc += v * k[Math.round((p - i + W) * RES)];
      }
      out[o++] = acc;
      n++;
    }
    this.n = n;
    const keep = Math.max(0, Math.ceil(n * ratio - W));
    if (keep > this.base) {
      const drop = Math.min(keep - this.base, this.buf.length);
      this.buf = this.buf.slice(drop);
      this.base += drop;
    }
    return out.slice(0, o);
  }
}

export function concatF32(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Float32Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

export function encodeWAV(samples, rate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true); w(36, 'data'); v.setUint32(40, n * 2, true);
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buf;
}
