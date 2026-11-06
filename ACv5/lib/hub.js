// In-memory message hub. Heads only ever receive a frozen `link`; the hub, the
// head instances and the edge table live in this closure and never touch
// window or any global event bus. Edges not in the table are rejected.
export class Hub {
  #heads = new Map();
  #edges;
  #sink = null;

  constructor(edges) {
    this.#edges = new Set(edges.map(([a, b]) => `${a}>${b}`));
  }

  register(id, handler) { this.#heads.set(id, handler); }
  unregister(id) { this.#heads.delete(id); }
  onEmit(fn) { this.#sink = fn; }

  link(id) {
    return Object.freeze({
      send: (to, type, payload) => this.#send(id, to, type, payload),
      request: (to, type, payload) => this.#request(id, to, type, payload),
      emit: (name, payload) => this.#emit(id, name, payload)
    });
  }

  #check(from, to) {
    if (!this.#edges.has(`${from}>${to}`)) throw new Error(`hub: route ${from} -> ${to} is not permitted`);
  }

  #send(from, to, type, payload) {
    this.#check(from, to);
    const h = this.#heads.get(to);
    return h ? h.onMessage(from, type, payload) : false;
  }

  async #request(from, to, type, payload) {
    this.#check(from, to);
    const h = this.#heads.get(to);
    if (!h?.onRequest) throw new Error(`hub: ${to} is not available`);
    return h.onRequest(from, type, payload);
  }

  #emit(from, name, payload) {
    const split = this.#heads.get('split');
    if (from !== 'split' && split?.onEvent) {
      try { split.onEvent(from, name, payload); } catch (e) { console.error(e); }
    }
    if (this.#sink) {
      try { this.#sink(from, name, payload); } catch (e) { console.error(e); }
    }
  }
}
