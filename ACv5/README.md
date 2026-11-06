<p align="center"><img src="icon.png" width="160" alt="Audio Console v5 logo"></p>

# AkariNet Audio Console v5

A modular, privacy-first microphone pipeline for the browser. One mic, one real-time heartbeat, and separate "heads" that each do one job. A YAML policy decides exactly which audio goes where. Everything needed is bundled, so it runs fully offline.

```
mic -> READ head (native-rate frames + VAD tag) -> SPLIT head (YAML policy)
                                                     |-> cache      rolling RAM window + model/file store
                                                     |-> wake       openWakeWord ("Hey Akari")
                                                     |-> transcribe NeMo (default) / Vosk / Whisper
                                                     '-> record     exports cache audio
bootstrapper (audioConsole-5.0.0.js) = the only public surface
```

## Run it

Serve this folder over http (a page needs `http://localhost` or https for the microphone):

```
node serve.mjs            # http://localhost:8080
# or: python3 -m http.server 8080
```

Open `http://localhost:8080/`, press **Start**, say "Hey Akari", then speak. No internet is used.

```js
import { AudioConsole } from './audioConsole-5.0.0.js';

const ac = new AudioConsole({
  continuedConversation: { enabled: true, listenMs: 7000 },
  heads: {
    read:       { deviceIndex: 0 },
    cache:      { windowMs: 120000 },
    wake:       { threshold: 0.5 },                     // OpenWakeWord, "Hey Akari" by default
    transcribe: { engine: 'NeMo', prompt: { detail: 2 } },
    record:     {}
  }
});
ac.on('wake', (d) => console.log('wake', d.score));
ac.on('partial', (d) => console.log('...', d.text));   // live preview while speaking
ac.on('transcript', (d) => console.log(d.text, d.words, d.prompt));
await ac.start();           // call from a click handler
await ac.arm('manual');     // push-to-talk
```

## Layout

```
audioConsole-5.0.0.js            bootstrapper
serve.mjs                        tiny static server
lib/                             hub (private messaging), base head class, resampler, ORT loader
lib/vendor/ort/                  onnxruntime-web (wasm only), self-hosted
policy/default.yaml              default split policy
policy/hold-for-reply.yaml       wake -> wait for the assistant's reply to finish -> listen
heads/read/                      read-1.0.0.js            models/silero_vad.onnx
heads/split/                     split-1.0.0.js, yaml-lite.js
heads/proc-cache/                cache-1.0.0.js
heads/proc-wake/OpenWakeWord/    wake-1.0.1.js            models/ (mel, embedding, Akari + jarvis keyword models)
heads/proc-transcribe/NeMo/      transcribe-1.0.0.js      core/ (worker, prompt, normalize)  models/ (model_int8.onnx, phoneme head, tokens)
heads/proc-transcribe/Vosk/      transcribe-1.0.1.js      models/ (vosk.js, small en-US model)
heads/proc-transcribe/Whisper/   transcribe-1.0.0.js      (transformers.js or whisper.cpp server; no model bundled)
heads/proc-record/               record-1.0.0.js
tests/                           logic.test.mjs (node), e2e/ (headless Chromium with a fake mic)
```

Heads resolve to `heads/<dir>[/<Engine>]/<prefix>-<version>.js`. Pin a version with `heads.<name>.version`; engine defaults are in `ENGINE_VERSIONS`. External head URLs are refused unless `allowExternalHeads: true`.

## Heads

- **read**: captures at the device's native rate (never downsampled), tags each 80 ms frame voice/no-voice with Silero VAD (energy gate fallback), broadcasts `speechDetected`. One persistent audio node feeds the frame counter; `switchInput(index)` crossfades to a new device without dropping or duplicating a frame.
- **split**: compiles the YAML policy and routes frames. Only events from the declared source arm a route.
- **cache**: fixed rolling window stored as 16 kHz int16 (`windowMs`, `storageRate`); `retrieval` and `allow` control who may pull audio. Also the file/model store the other heads use (Cache Storage).
- **wake (OpenWakeWord)**: streaming mel with left context (8 frames per 80 ms, as in reference openWakeWord) and embeddings taken at several phase offsets, max over phases. `phases: 4` by default; shed to 2 when warm and 1 when hot. `threshold` 0.5 default; 0.35-0.4 helps in noisy rooms. Select models with `keywords: ['v2_hey_A_kar_e.onnx']` or `{name,url,threshold}`. Bundled Akari models: `v2_hey_A_kar_e` (default), `v3_hey_Akari`, `hey_Akari`, `v2_hey_Akari`, `hey_A_khari`, `A_kar_e`, `v2_A_kar_e`, `v3_A_kar_e`, plus `hey_jarvis_v0.1`.
- **transcribe / NeMo (default)**: a phrase engine. Frames are held while you speak (gaps left by voice-only routing are refilled so pauses stay true), a live `partial` preview runs every 1.5 s when the device is not loaded, and one finalize pass produces the transcript, released before the head says okay. The transcript carries per-word timing, pauses, pitch/emphasis, pronunciations (ARPAbet), n-best readings, final intonation, and an optional LLM `prompt` (detail 0-3). Text gets light clean-up: US spelling (`spelling: 'none'` to disable) and `to day` -> `today` joins.
- **transcribe / Vosk**: streams while you speak, finalizes after the pause. `transcript` and `partial` events.
- **transcribe / Whisper**: one-shot via transformers.js (Moonshine/Whisper) or a whisper.cpp server. No model files are bundled; point `modelId` / `localModelPath` / `transformersUrl` at your own copies.
- **record**: exports cache audio as WAV (or raw samples). `heads.record.authorize(opts)` can gate requests.

## Split policy (YAML)

`ac.getPolicy()` returns the exact source in force. Unknown keys are errors.

| Key | Meaning |
|---|---|
| `routes[].to` | `cache`, `wake`, `transcribe`, `record` |
| `when` | `always`, `voice_active`, or `{ after_event, and, until: { silence, timeout_ms } }` |
| `flags.hold_until_okay` | the head is busy until it replies okay; no new utterance starts for it meanwhile |
| `flags.require_wake` | route may only follow an event sourced from the wake head |
| `flags.shed_at` | `warm` or `hot`: route is suspended at that thermal level |
| `when.hold_until` | after the arming event, do not listen until this bootstrapper event arrives (`ac.signal(name)`); nothing is routed to the head and no timers run meanwhile |
| `when.hold_timeout_ms` | give up waiting (back to waiting for the wake word) if the event never comes; default `globals.hold_timeout_ms` = 30000 |
| `lead_in_ms` | on a voice-only route, replay the quiet frames just before speech starts (word onsets) |
| `settle_ms` | armed mid-speech (wake word still sounding): hold audio back until a pause or this long, so the wake word's tail is not transcribed |
| `preroll_ms` | on arming, replay up to this much recent audio |
| `events.<name>.source` | `wake` or `bootstrapper` |
| `public` | event names the bootstrapper may export |
| `globals.okay_timeout_ms` | watchdog that releases a head that never says okay (default 30000) |

`silence` only counts once speech has been heard after arming; `timeout_ms` is the hard cap.

## Waiting for the assistant to finish talking

For a wake-gated setup where the assistant answers before you speak ("What's up?"), use `policy/hold-for-reply.yaml`:

```yaml
- name: post_wake_transcribe
  to: transcribe
  when:
    after_event: wake
    hold_until: reply_done        # don't listen yet
    hold_timeout_ms: 20000        # give up if it never comes
    and: voice_active
    ...
events:
  reply_done: { source: bootstrapper }
```

```js
ac.on('wake', async () => {            // the wake word was heard: the console is now waiting
  await akariNet.say("What's up?");    // your TTS / reply
  await ac.signal('reply_done');       // tell the console AkariNet is done: it starts listening now
});
```

While waiting, the head is not started, audio is not routed to it, and a second wake word is ignored; whatever is heard during the reply (including the assistant's own voice) is discarded. `ac.signal('reply_done', { listenMs })` can override the listening window. `ac.cancel()` abandons the wait. Status events report `waiting`, `listening` and `hold-timeout`. Continued conversation can use the same gate (`continued_listen` is held on `reply_done` in the example policy), so after each reply the console waits for you to finish being answered. In a test with the assistant speaking between the wake word and the command, the transcripts without the hold were "what up what is the weather..." and with it exactly the command.

## Public API

Events (`ac.on(name, fn)`): `ready`, `speechDetected`, `wake`, `transcript`, `partial`, `status`, `error`. Only names in the policy's `public` list are exported, plus `status`/`error`; without `debug: true`, status payloads carry no transcripts or scores.

Methods: `start()`, `destroy()`, `arm(event, {listenMs})`, `signal(event, {listenMs})`, `cancel()`, `listInputDevices()`, `switchInput(index)`, `transcribeCache({fromMsAgo,toMsAgo})`, `transcribeBuffer(samples, rate)`, `getRecording(opts)`, `downloadRecording(opts)`, `clearCache()`, `getThermal()`, `setThermal(level|null)`, `getPolicy()`, `getStatus()`.

Self-hosting overrides: `assets: { ort: { url, wasmPaths, workerUrl } }`, and per-head `modelUrl` / `vadModelUrl` / `coreModels` / `libUrl`.

## Tests

- `node tests/logic.test.mjs` (17 tests): resampler, hub routes, cache ring, policy compiler, split routing (lead-in, settle, preroll, hold-until-okay, shedding), transcript normalisation.
- `tests/e2e`: plays TTS scenarios through a fake microphone in headless Chromium. `cd tests/e2e && npm i && node run-e2e.mjs wake_flow engine=NeMo` (also `wake_flow_noisy`, `manual`, `negatives`; `node run-checks.mjs` for device switching and one-shot paths). Scenario audio is included; `gen.py` / `build_scenarios.py` regenerate it with Kokoro.

Results on the bundled files (offline, 5 synthetic voices, shipped defaults): 5/5 "Hey Akari" detections, 0 false wakes on speech-without-wake and noise, 0% word error rate on the five commands (NeMo and Vosk), 0 frame gaps/duplicates across seven rapid device switches. At about 18 dB SNR pink noise, 3-4 of 5 wakes fire (threshold 0.35-0.5): the keyword model, not the transcriber, is the limit there.

## Notes

- Configuration is fixed at start; change it by `destroy()` and creating a new instance.
- Thermal level (`normal`/`warm`/`hot`) comes from the Compute Pressure API when present plus a main-thread lag monitor, or `setThermal`.
- ACv4 API compatibility is not a goal. See `LICENSES.md` for bundled third-party files.
