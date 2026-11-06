<p align="left">
  <img src="./images/banner.png" width="100%" alt="Akari-AIO"/>
</p>

> ### **Akari-AIO: Fully offline, self-contained AkariNet**
> [PocketTTS](https://github.com/76836/AkariNet-PocketTTS/tree/main)
>
> [Akari AI Server (llama.cpp)](https://github.com/76836/AkariNet-AI-Server)
>
> [AkariNet Audio Console](https://github.com/76836/AkariNet-AudioConsole/tree/main)
>
> [KittenTTS](https://github.com/76836/AkariNet-KittenTTS/tree/main)
>
> [AkariNet Automata](https://github.com/76836/AkariNet-Automata/tree/main)
>
> [emotionEngine](https://github.com/76836/emotionEngine)

<br>

# Akari-AIO

Lightweight offline distribution of AkariNet — main UI, VRM avatar, emotionEngine, **Audio Console v5**, and **PiperTTS int8**, all in-repo.

- **No setup page** — offline defaults are hardcoded
- **Single character:** Akari (optimized VRM only)
- **Speech:** ACv5 (bundled heads + models) — wake, VAD, NeMo/Vosk/Whisper transcribe
- **Voice:** PiperTTS int8 + ONNX Runtime 1.30 (local `models/piper/`)
- **AI:** prefers local llama.cpp (ready for llamafile packaging)
- **No external CDNs required** after clone

## Use

```bash
git clone https://github.com/76836/Akari-AIO.git
cd Akari-AIO
npx serve .
# or open via any static server / your llamafile packager
```

ZIP: https://github.com/76836/Akari-AIO/archive/refs/heads/main.zip

## Layout

```
index.html                 # full AkariNet UI (offline defaults → ACv5 + Piper int8)
ACv5/                      # Audio Console v5 (drop-in from AkariNet-AudioConsole)
engine/audioConsole-v5.js  # thin adapter → ./ACv5/
characters/akari/PiperTTS-int8.js
models/piper/              # int8 ONNX + config + worker + ORT 1.30 + phonemizer
models/vosk/               # legacy vosk pack (also inside ACv5)
engine/                    # VRM, emotionEngine, …
vendor/                    # legacy ACv4 scripts (optional)
```

Derived from [76836/Akari](https://github.com/76836/Akari) — curated offline subset, not a GitHub fork.

## llamafile builder

**https://76836.github.io/llamafile-builder.html**
