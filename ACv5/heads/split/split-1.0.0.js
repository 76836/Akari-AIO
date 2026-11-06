import { parseYaml } from './yaml-lite.js';

const RANK = { normal: 0, warm: 1, hot: 2 };
const TARGETS = ['cache', 'wake', 'transcribe', 'record'];
const camel = (s) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
const fail = (m) => { throw new Error(`Split policy: ${m}`); };
const only = (o, keys, where) => {
  for (const k of Object.keys(o)) if (!keys.includes(k)) fail(`unknown key "${k}" in ${where}`);
};
const num = (v, where) => {
  if (typeof v !== 'number' || !(v >= 0)) fail(`${where} must be a non-negative number`);
  return v;
};

export function compilePolicy(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) fail('policy must be a map');
  only(p, ['version', 'name', 'description', 'globals', 'routes', 'events', 'public'], 'policy');
  if (String(p.version) !== '5.0') fail(`unsupported version "${p.version}"`);

  const g = { silence_timeout_ms: 1600, default_listen_ms: 12000, keep_alive: true, preroll_buffer_ms: 1000, okay_timeout_ms: 30000, hold_timeout_ms: 30000 };
  if (p.globals) {
    only(p.globals, Object.keys(g), 'globals');
    Object.assign(g, p.globals);
  }

  const events = {};
  for (const [name, def] of Object.entries(p.events || {})) {
    if (!def || typeof def !== 'object') fail(`event "${name}" must be a map`);
    only(def, ['source'], `event "${name}"`);
    const source = def.source === 'bootstrapper' ? 'boot' : def.source;
    if (!['wake', 'boot', 'transcribe', 'record'].includes(source)) fail(`event "${name}" has unsupported source "${def.source}"`);
    events[name] = { source };
  }

  const seen = new Set();
  const routes = (p.routes || []).map((r) => {
    if (!r || typeof r !== 'object') fail('each route must be a map');
    only(r, ['name', 'to', 'when', 'flags', 'preroll_ms', 'lead_in_ms', 'settle_ms'], `route "${r.name}"`);
    if (!r.name || seen.has(r.name)) fail(`route name missing or duplicated: "${r.name}"`);
    seen.add(r.name);
    if (!TARGETS.includes(r.to)) fail(`route "${r.name}": "to" must be one of ${TARGETS.join(', ')}`);

    const out = {
      name: r.name, to: r.to, voiceOnly: false, afterEvent: null,
      silence: g.silence_timeout_ms, timeout: g.default_listen_ms,
      hold: false, requireWake: false, shedAt: 99, preroll: 0, leadIn: 0, settle: 0, holdUntil: null, holdTimeout: g.hold_timeout_ms
    };
    const w = r.when;
    if (typeof w === 'string') {
      if (w === 'voice_active') out.voiceOnly = true;
      else if (w !== 'always') fail(`route "${r.name}": unknown condition "${w}"`);
    } else if (w && typeof w === 'object') {
      only(w, ['after_event', 'and', 'until', 'hold_until', 'hold_timeout_ms'], `route "${r.name}" when`);
      out.afterEvent = w.after_event ?? null;
      if (w.and === 'voice_active') out.voiceOnly = true;
      else if (w.and !== undefined && w.and !== 'always') fail(`route "${r.name}": unknown "and" condition "${w.and}"`);
      if (w.until) {
        if (!out.afterEvent) fail(`route "${r.name}": "until" requires "after_event"`);
        only(w.until, ['silence', 'timeout_ms'], `route "${r.name}" until`);
        if (w.until.silence !== undefined) out.silence = num(w.until.silence, 'until.silence');
        if (w.until.timeout_ms !== undefined) out.timeout = num(w.until.timeout_ms, 'until.timeout_ms');
      }
      if (out.afterEvent && !events[out.afterEvent]) fail(`route "${r.name}": event "${out.afterEvent}" is not declared in events`);
      if (w.hold_until !== undefined) {
        out.holdUntil = w.hold_until;
        if (!out.afterEvent) fail(`route "${r.name}": "hold_until" requires "after_event"`);
        if (!events[out.holdUntil]) fail(`route "${r.name}": hold_until event "${out.holdUntil}" is not declared in events`);
        if (events[out.holdUntil].source !== 'boot') fail(`route "${r.name}": hold_until event must have source: bootstrapper`);
        if (out.holdUntil === out.afterEvent) fail(`route "${r.name}": hold_until must differ from after_event`);
      }
      if (w.hold_timeout_ms !== undefined) {
        if (!out.holdUntil) fail(`route "${r.name}": "hold_timeout_ms" requires "hold_until"`);
        out.holdTimeout = num(w.hold_timeout_ms, 'hold_timeout_ms');
      }
    } else {
      fail(`route "${r.name}": "when" is required`);
    }

    if (r.flags) {
      only(r.flags, ['hold_until_okay', 'require_wake', 'shed_at'], `route "${r.name}" flags`);
      out.hold = !!r.flags.hold_until_okay;
      out.requireWake = !!r.flags.require_wake;
      if (r.flags.shed_at !== undefined) {
        if (!(r.flags.shed_at in RANK) || r.flags.shed_at === 'normal') fail(`route "${r.name}": shed_at must be warm or hot`);
        out.shedAt = RANK[r.flags.shed_at];
      }
    }
    if (r.preroll_ms !== undefined) out.preroll = num(r.preroll_ms, 'preroll_ms');
    if (r.lead_in_ms !== undefined) out.leadIn = num(r.lead_in_ms, 'lead_in_ms');
    if (r.settle_ms !== undefined) out.settle = num(r.settle_ms, 'settle_ms');
    if (out.requireWake && events[out.afterEvent]?.source !== 'wake') {
      fail(`route "${r.name}": require_wake needs an after_event sourced from the wake head`);
    }
    return out;
  });

  return {
    name: p.name || 'unnamed',
    description: p.description || '',
    globals: g,
    events,
    routes,
    public: (p.public || []).map(camel)
  };
}

export function createHead(ctx) { return new SplitHead(ctx); }

class SplitHead {
  constructor(ctx) {
    this.ctx = ctx;
    this.id = 'split';
    this.link = ctx.link;
    this.cfg = ctx.config || {};
    this.state = new Map();
    this.stats = new Map();
    this.busy = new Map();
    this.ring = [];
    this.last = null;
    this.uttSeq = 0;
    this.frames = 0;
    this.busyDrops = 0;
    this.timers = new Set();
    this.lastDel = new Map();
    this.seqGaps = 0;
    this.seqDups = 0;
  }

  async init() {
    const src = await this._source();
    this.source = typeof src === 'string' ? src : JSON.stringify(src, null, 2);
    this.pol = compilePolicy(typeof src === 'string' ? parseYaml(src) : src);
    this.routes = [];
    for (const r of this.pol.routes) {
      if (!this.ctx.heads.has(r.to)) {
        this.link.emit('status', { type: 'route-skipped', route: r.name, head: r.to });
        continue;
      }
      this.routes.push(r);
      this.state.set(r.name, { armed: false });
      this.stats.set(r.name, { delivered: 0, dropped: 0 });
    }
    this.byName = new Map(this.routes.map((r) => [r.name, r]));
  }

  async destroy() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  async _source() {
    const p = this.cfg.policy;
    if (typeof p === 'string') return /\n/.test(p) ? p : this._fetch(p);
    if (p && typeof p === 'object') return p.url ? this._fetch(p.url) : p;
    throw new Error('split: config.policy is required (YAML text, URL, or object)');
  }

  async _fetch(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`split: policy fetch failed (${r.status}) ${url}`);
    return r.text();
  }

  onMessage(from, type, p) {
    switch (type) {
      case 'frame':
        if (from !== 'read') return false;
        this._frame(p);
        return true;
      case 'okay':
        this._okay(from, p);
        return true;
      case 'cancel':
        if (from === 'boot') this._cancel();
        return true;
      default:
        return false;
    }
  }

  onEvent(from, name, p) { this._event(from, name, p); }

  async onRequest(from, type, p) {
    switch (type) {
      case 'policy':
        return {
          name: this.pol.name,
          description: this.pol.description,
          public: this.pol.public,
          events: Object.fromEntries(Object.entries(this.pol.events).map(([k, v]) => [k, v.source])),
          source: this.source
        };
      case 'arm': {
        if (from !== 'boot') throw new Error('split: only the bootstrapper may arm events');
        const def = this.pol.events[p?.event];
        if (!def) return { ok: false, reason: `event "${p?.event}" is not declared in the policy` };
        if (def.source !== 'boot') return { ok: false, reason: `event "${p.event}" is not bootstrapper-sourced` };
        const armed = this._event('boot', p.event, p);
        return armed.length ? { ok: true, armed } : { ok: false, reason: 'nothing armed or released (head busy, already listening or waiting, or no matching route)' };
      }
      case 'status': return this.status();
      default: throw new Error(`split: unknown request ${type}`);
    }
  }

  status() {
    const routes = {};
    for (const r of this.routes) routes[r.name] = { ...this.stats.get(r.name), armed: this.state.get(r.name).armed, waiting: !!this.state.get(r.name).waiting };
    return { id: 'split', policy: this.pol.name, frames: this.frames, busy: [...this.busy.keys()], busyDrops: this.busyDrops, seqGaps: this.seqGaps, seqDups: this.seqDups, routes };
  }

  _event(from, name, p) {
    const def = this.pol.events[name];
    if (!def || def.source !== from) return [];
    const armed = [];
    for (const r of this.routes) {
      const st = this.state.get(r.name);
      if (r.holdUntil === name && st.waiting && this._release(r, st, p)) armed.push(r.name);
    }
    for (const r of this.routes) if (r.afterEvent === name && this._arm(r, name, p || {})) armed.push(r.name);
    return armed;
  }

  _arm(r, evName, ev) {
    const st = this.state.get(r.name);
    if (st.armed || st.waiting) return false;
    for (const [n, s] of this.state) if ((s.armed || s.waiting) && this.byName.get(n).to === r.to) return false;
    if (this.busy.has(r.to)) {
      this.busyDrops++;
      this.link.emit('status', { type: 'busy-drop', route: r.name, head: r.to });
      return false;
    }
    if (r.holdUntil) {
      // Not listening yet: wait for the bootstrapper's release event (e.g. the
      // assistant finished speaking). Nothing is routed to the head meanwhile.
      const last = this.last;
      Object.assign(st, { waiting: true, waitT: last ? last.t + last.dur : 0, evName, ev });
      this.link.emit('status', { type: 'waiting', route: r.name, until: r.holdUntil });
      return true;
    }
    this._listen(r, st, evName, ev, false);
    return true;
  }

  _release(r, st, p) {
    st.waiting = false;
    if (this.busy.has(r.to)) {
      this.busyDrops++;
      this.link.emit('status', { type: 'busy-drop', route: r.name, head: r.to });
      return false;
    }
    this._listen(r, st, st.evName, typeof p?.listenMs === 'number' ? p : st.ev, true);
    return true;
  }

  _listen(r, st, evName, ev, released) {
    const last = this.last;
    const armT = last ? last.t + last.dur : 0;
    Object.assign(st, {
      waiting: false,
      armed: true,
      id: ++this.uttSeq,
      armT,
      // After a hold the room has just gone quiet (or holds the assistant's
      // tail): start fresh and never replay what was heard during the wait.
      spoke: released ? false : !!last?.voice,
      settled: released || !(r.settle > 0 && last?.voice),
      settleUntil: armT + r.settle,
      lastVoiceEnd: armT,
      silence: r.silence,
      timeout: typeof ev?.listenMs === 'number' ? ev.listenMs : r.timeout
    });
    if (released && last) this.lastDel.set(r.name, last.seq);
    this.link.send(r.to, 'utteranceStart', { id: st.id, route: r.name, trigger: evName, t: armT });
    if (released) this.link.emit('status', { type: 'listening', route: r.name, trigger: evName });
    else if (r.preroll > 0 && last && st.settled) {
      for (const pf of this.ring) {
        if (pf.t + pf.dur > armT - r.preroll && (!r.voiceOnly || pf.voice)) this._deliver(r, pf);
      }
    }
  }

  _end(r, st, reason) {
    st.armed = false;
    if (r.hold) {
      const id = st.id;
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        if (this.busy.get(r.to)?.id === id) {
          this.busy.delete(r.to);
          this.link.emit('status', { type: 'okay-timeout', head: r.to, id });
        }
      }, this.pol.globals.okay_timeout_ms);
      this.timers.add(timer);
      this.busy.set(r.to, { id, timer });
    }
    this.link.send(r.to, 'utteranceEnd', { id: st.id, reason });
  }

  _okay(from, p) {
    const b = this.busy.get(from);
    if (from !== p?.head || !b || b.id !== p.id) return;
    clearTimeout(b.timer);
    this.timers.delete(b.timer);
    this.busy.delete(from);
    this.link.emit('status', { type: 'released', head: from, id: p.id });
  }

  _cancel() {
    for (const r of this.routes) {
      const st = this.state.get(r.name);
      st.waiting = false;
      if (st.armed) {
        st.armed = false;
        this.link.send(r.to, 'cancel', { id: st.id });
      }
    }
    for (const b of this.busy.values()) { clearTimeout(b.timer); this.timers.delete(b.timer); }
    for (const head of this.busy.keys()) this.link.send(head, 'cancel', {});
    this.busy.clear();
    this.link.emit('status', { type: 'cancelled' });
  }

  _deliver(r, f) {
    this.lastDel.set(r.name, f.seq);
    const s = this.stats.get(r.name);
    let ok = false;
    try { ok = this.link.send(r.to, 'frame', f) !== false; } catch (e) {
      this.link.emit('error', { head: 'split', message: String(e.message || e) });
    }
    if (ok) s.delivered++; else s.dropped++;
  }

  // Voice-only routes: when speech starts, first replay the few frames just
  // before it that the VAD had not yet flagged (word onsets are quiet).
  _send(r, f) {
    if (r.voiceOnly && r.leadIn > 0) {
      const lastSeq = this.lastDel.get(r.name) ?? -1;
      if (f.seq - lastSeq > 1) {
        for (const pf of this.ring) {
          if (pf.seq > lastSeq && pf.seq < f.seq && f.t - pf.t <= r.leadIn) this._deliver(r, pf);
        }
      }
    }
    this._deliver(r, f);
  }

  _frame(f) {
    if (this.last) {
      if (f.seq <= this.last.seq) this.seqDups++;
      else if (f.seq !== this.last.seq + 1) this.seqGaps++;
    }
    this.frames++;
    this.last = f;
    const tEnd = f.t + f.dur;
    this.ring.push(f);
    const keep = this.pol.globals.preroll_buffer_ms + f.dur;
    while (this.ring.length > 1 && tEnd - this.ring[0].t > keep) this.ring.shift();
    const rank = this.ctx.thermal.rank;

    for (const r of this.routes) {
      if (rank >= r.shedAt) continue;
      if (!r.afterEvent) {
        if (!r.voiceOnly || f.voice) this._send(r, f);
        continue;
      }
      const st = this.state.get(r.name);
      if (st.waiting) {
        if (tEnd - st.waitT >= r.holdTimeout) {
          st.waiting = false;
          this.link.emit('status', { type: 'hold-timeout', route: r.name, until: r.holdUntil });
        }
        continue;
      }
      if (!st.armed) continue;
      if (f.voice) { st.spoke = true; st.lastVoiceEnd = tEnd; }
      // Armed mid-speech (wake word still sounding): hold audio back until the
      // speaker pauses or settle_ms passes, so the wake word's tail is not
      // handed to the transcriber.
      if (!st.settled) {
        if (!f.voice || tEnd >= st.settleUntil) { st.settled = true; this.lastDel.set(r.name, f.seq - 1); }
      }
      if (st.settled && (!r.voiceOnly || f.voice)) this._send(r, f);
      if (tEnd - st.armT >= st.timeout) this._end(r, st, 'timeout');
      else if (st.spoke && !f.voice && tEnd - st.lastVoiceEnd >= st.silence) this._end(r, st, 'silence');
    }
  }
}
