# Whisper transcribe head

One-shot engine (frames held, single finalize pass, transcript released before okay).

- `backend: 'transformers'` (default): transformers.js in a module worker. Needs the library and a model that are reachable
  from the page: `transformersUrl` (default: jsDelivr CDN), `modelId` (default `onnx-community/moonshine-tiny-ONNX`),
  or a self-hosted copy via `localModelPath` + `modelId`. No model is bundled in this package.
- `backend: 'server'`: POSTs a WAV to a whisper.cpp server (`server: { baseUrl, inferencePath, language, temperature, timeoutMs }`).

Status: written against the head contract and covered by the shared logic tests only; it has not been run against a real model here.
