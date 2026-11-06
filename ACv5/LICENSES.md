# Bundled third-party files

| Path | What | License |
|---|---|---|
| `lib/vendor/ort/` | onnxruntime-web 1.23.2 (wasm build) | MIT |
| `heads/read/models/silero_vad.onnx` | Silero VAD | MIT |
| `heads/proc-wake/OpenWakeWord/models/melspectrogram.onnx`, `embedding_model.onnx`, `hey_jarvis_v0.1.onnx` | openWakeWord core and keyword models | Apache-2.0 (models: see upstream notes) |
| `heads/proc-wake/OpenWakeWord/models/*Akari*`, `*A_kar_e*`, `A_khari` | AkariNet wake-word models | project's own |
| `heads/proc-transcribe/NeMo/models/model_int8.onnx` | NVIDIA NeMo stt_en_conformer_ctc_small, int8 export, with the project's phoneme head | NeMo model: CC-BY-4.0 (NVIDIA) |
| `heads/proc-transcribe/Vosk/models/vosk.js` | vosk-browser 0.0.8 | Apache-2.0 |
| `heads/proc-transcribe/Vosk/models/vosk-model-small-en-us-0.15.tar.gz` | Vosk small English (US) model | Apache-2.0 |
