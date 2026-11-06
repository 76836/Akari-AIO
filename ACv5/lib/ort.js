const ORT_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.23.2/+esm';
let pending = null;

// opts: { url, wasmPaths } lets a deployment self-host onnxruntime-web.
export function loadOrt(opts = {}) {
  if (!pending) {
    pending = (async () => {
      let ort = globalThis.ort?.InferenceSession ? globalThis.ort : null;
      if (!ort) {
        const mod = await import(/* @vite-ignore */ opts.url ?? ORT_URL);
        ort = mod.default || mod;
      }
      if (!ort?.InferenceSession) throw new Error('onnxruntime-web loaded without InferenceSession');
      if (opts.wasmPaths) ort.env.wasm.wasmPaths = opts.wasmPaths;
      if (opts.numThreads) ort.env.wasm.numThreads = opts.numThreads;
      if (opts.proxy !== undefined) ort.env.wasm.proxy = !!opts.proxy;
      return ort;
    })();
    pending.catch(() => { pending = null; });
  }
  return pending;
}
