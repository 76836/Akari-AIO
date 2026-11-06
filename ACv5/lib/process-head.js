// Base class for process heads. Implements the hold-until-okay contract:
// the split head calls utteranceEnd, the head replies okay(id) once it has
// released its result. The default releases immediately.
export class ProcessHead {
  constructor(ctx) {
    this.ctx = ctx;
    this.id = ctx.id;
    this.link = ctx.link;
    this.cfg = ctx.config || {};
  }

  async init() {}
  async start() {}
  async destroy() {}

  onMessage(from, type, payload) {
    switch (type) {
      case 'frame': return this.onFrame(payload);
      case 'utteranceStart': return this.onUtteranceStart(payload);
      case 'utteranceEnd': return this.onUtteranceEnd(payload);
      case 'cancel': return this.onCancel(payload);
      default: return false;
    }
  }

  async onRequest(from, type) {
    if (type === 'status') return this.status();
    throw new Error(`${this.id}: unknown request ${type}`);
  }

  status() { return { id: this.id }; }
  onFrame() { return true; }
  onUtteranceStart() {}
  onUtteranceEnd(u) { this.okay(u.id); }
  onCancel() {}
  okay(id) { this.link.send('split', 'okay', { head: this.id, id }); }
}
