# Audio RPC: main side <-> MuseAudio.js (MuseScore 4.7.5)

Everything here was read from `third_party/musescore/src/framework/audio/` and proven by
`web/test/audio-check.mjs` (a note renders at the right time and pitch). Paths below are relative to
`src/framework/audio/` unless stated.

## Pieces

| Piece | Where | Role |
|---|---|---|
| Engine | `build/audio-engine/MuseAudio.js` (`scripts/build-audio.sh`) | EngineController, mixer, FluidSynth; runs in an AudioWorklet |
| Worklet glue | `web/audio/worklet.js` | calls `_Init`, `_process`; bridges the `MessagePort` to the engine |
| Wire packer | `build/audio-engine/MuseAudioPack.js` (`engine/audio/src/pack.cpp`) | MuseScore's own `RpcPacker`, exposed as C functions to JS |
| Client | `web/audio/client.js` | transport, call ids, stream ids, sequencing |

## Transport and framing

- One `MessagePort` carries `Uint8Array` frames both ways (`common/rpc/platform/web/webrpcchannel.cpp`).
  The engine calls `Module.main_worker_rpcSend(bytes)` (JS hook, `webrpcchannel.cpp:49-55`) and receives through the
  embind function `main_worker_rpcListen` (`:58`, `:81`). The bytes passed to the hook are a view on wasm memory:
  copy before posting (the worklet does).
- A frame is a sequence of msgpack values, not an array (`webrpcchannel.cpp:115`, `:240`):
  - message: `1, callId:uint64, method:int, type:int, data:bin`
  - stream message: `2, streamName:int, streamId:uint32, data:bin`
- `data` is itself a concatenation of msgpack values, one per argument, packed by `RpcPacker::pack(a, b, c)`
  (`common/rpc/rpcpacker.h:649`, with `pack_custom` overloads per struct; `global/serialization/msgpack.h` and
  `global/thirdparty/kors_msgpack`). Structs are the fields in declaration order, no array header; maps and
  containers get msgpack map/array headers; `ByteArray` is `bin`; `String`/`Uri` are `str`;
  `secs_t`/`msecs_t`/`usecs_t` are `number_t<>` and pack their raw double/int64.
- **The unpacker is strict about widths**: a `float`/`double`/`int8`/`int32` slot only accepts its own marker
  (plus fixint for ints). Hand-writing the packer in JS is possible but fragile, so we pack in C++ (below).
- `MsgType`: `Notification=1, Request=2, Response=3` (`irpcchannel.h:216`). `Method` ids are the position in
  `enum class Method` (`irpcchannel.h:37`); `client.js` copies the list and `audio-check.mjs` fails if the header
  changes. `StreamName`: `PlaybackDataMainStream=101`, `PlaybackDataOffStream=102`, `PlaybackStatusStream=105`,
  `PlaybackPositionStream=106`.
- A response has the request's `callId` and `method` and `type=Response`. Handlers are keyed by method only; one
  per method per side.
- Stream ids: the engine counts from 100000 (`webaudioengine.cpp`, `set_last_stream_id(100000)`); the main side
  allocates its own ids (we use 1, 2, ...) for streams it sends.

## Who owns what

- **The engine owns the clock.** The `Mixer` forwards the `Clock` by the number of samples rendered in each `process()` call
  (`engine/internal/mixer.cpp:228`, `clock.cpp:43`), and the clock publishes `timeChanged` as the `PlaybackPositionStream`
  (`enginerpccontroller.cpp:488`). In our test that is one update per 128-frame quantum (2.67 ms at 48 kHz);
  an OfflineAudioContext renders faster than real time, so the clock follows the context time, not wall time.
- The main side owns the score, tempo map, repeats and all events: it sends events with absolute timestamps in
  microseconds, already tempo- and repeat-expanded (`PlaybackModel` does this: `playbackmodel.cpp:301` uses the
  repeat list `tick2utick`, `m_expandRepeats` at `:183`). The engine only plays what it was given and reports
  its position; it knows nothing about ticks.
- All handlers run synchronously inside the `onmessage` callback on the audio thread
  (`EngineRpcController::onMethod` -> `AudioEngine::execOperation`, `audioengine.cpp:189`); "quick" operations
  take a mutex that `process()` waits on, "long" operations make `process()` output silence until done.
  Loading the SoundFont and adding a track therefore glitch the output (~0.7 s and ~1.5 s here); do both
  before the first play.

## Messages for a session (all proven by audio-check)

| Step | Direction / method (type) | Payload (`RpcPacker::pack(...)`) | Response |
|---|---|---|---|
| 0 | engine -> main `EngineRunning` (Notification) | none | main waits for it after `_Init` |
| 1 | `EngineInit` (Request) | `OutputSpec{sampleRate, samplesPerChannel, audioChannelCount}`, `AudioEngineConfig{autoProcessOnlineSoundsInBackground, isLazyProcessingOfOnlineSoundsEnabled, useSoundFontLowPassFilter}` (`enginecontroller.cpp:65`) | empty Response |
| 2 | `AddSoundFontData` (Request, no response) | `Uri("file:///MS%20Basic.sf3")`, `ByteArray` bytes (`enginerpccontroller.cpp:79`) | none; handler runs inline, so a following request is answered after the font is parsed. The engine writes the bytes to MEMFS under the file's name and parses the presets; the SoundFont id is its basename without extension (`MS Basic`) |
| 3 | `AddSequence` (Request) | none | `TrackSequenceId` |
| 4 | `AddTrackWithPlaybackData` (Request) | `seqId, trackName:string, PlaybackData{originEvents, setupData, dynamics}, AudioParams{in, out}, mainStreamId, offStreamId` (`enginerpccontroller.cpp:168`) | `RetVal2<TrackId, AudioParams>` |
| 5 | stream `PlaybackDataMainStream` (main -> engine) | `(PlaybackEventsMap, DynamicLevelLayers)` | none; replaces all events of the track |
| 6 | `SetDuration` (Notification) | `seqId, msecs_t` | none |
| 7 | `GetPlaybackPosition`, `GetPlaybackStatus` (Request) | `seqId` | `(secs_t, streamId)`, `(PlaybackStatus, streamId)`; after this the engine pushes `PlaybackPositionStream` / `PlaybackStatusStream` |
| 8 | `Play` / `Resume` (`seqId, secs_t delay`), `Pause` / `Stop` (`seqId`), `Seek` (`seqId, secs_t, bool flushSound`) | | none |

Other methods exist for loops (`SetLoop`), per-track input/output params (volume, solo, mute: `SetOutputParams`
with `AudioOutputParams{fxChain, volume, balance, auxSends, solo, muted, forceMute}`), signal meters, export.
Track input params for FluidSynth: `AudioParams.in.resourceMeta{id = SoundFont name, vendor = "Fluid",
type = FluidSoundfont, attributes{soundFontName}}`; the General MIDI program comes from
`PlaybackData.setupData` (`SoundId` + category -> `fluidsynth/soundmapping.h`), not from the resource.

### An mpe event (what a note is)

`PlaybackEventsMap = SharedMap<timestamp_t(usecs), vector<PlaybackEvent>>`; `PlaybackEvent` is a variant packed
as `uint8 index` + value (`rpcpacker.h` pack_custom for `PlaybackEvent`): 0 monostate, 1 `NoteEvent`, 2 text
articulation, 3 sound preset change, 4 syllable, 5 controller change. A `NoteEvent` (`mpe/events.h`) packs three
contexts:

- `ArrangementContext`: nominal/actual timestamp and duration (usecs), voice and staff layer, bps
- `PitchContext`: `nominalPitchLevel` (`pitchLevel(PitchClass, octave)`, step = 1 semitone) and a pitch curve
- `ExpressionContext`: articulation map, nominal dynamic level, expression curve, optional `velocityOverride`

FluidSynth turns a note into NoteOn at `actualTimestamp` and NoteOff at `+actualDuration`
(`fluidsynth/fluidsequencer.cpp:135`); the NoteOn velocity comes from the expression curve's max amplitude
(`:356`), so a note without an expression curve plays at the minimum velocity. `PlaybackModel` fills the
curves from the articulation profiles; our hand-made note sets `velocityOverride` instead. Channels: one per
staff (`STAFF_TO_MIDIOUT_CHANNEL`), so keep `staffLayerIndex` right.

## Main side: Qt-free or our own client?

**Recommendation: use desktop's main side (`Playback` + `Player`) in the score engine; do not write a client.**
`main/internal/playback.cpp` and `player.cpp` are the code that builds exactly these messages. They contain no Qt
types, and `MuseAudioPack` links them already (`engine/audio/CMakeLists.txt`, target `MuseAudioPack`, which
compile and link without any Qt). Their only dependencies are IoC injection of `IRpcChannel` and
`IStartAudioController` (`playback.h:35-36`), `RpcPacker`, kors async promises and the `ONLY_AUDIO_MAIN_THREAD`
sanitizer macros. What is left to write is small and ours:
- an `IStartAudioController` stub (`isAudioStarted`, `isAudioStartedChanged`; the real
  `startaudiocontroller.cpp` pulls the driver, the settings and `workmode`), which also sends `EngineInit`
  (`startaudiocontroller.cpp:273`) and the SoundFont;
- the web `IRpcChannel` on the score worker side: `WebRpcChannel::setupOnMain` already exists and calls
  `Module.main_worker_rpcSend`, so the score worker needs the same two JS hooks (`main_worker_rpcSend` posting to
  the `MessagePort`, `main_worker_rpcListen`), exactly like `worklet.js`;
- pumping `async::processMessages` (the promises of `Playback` resolve on the main thread's queue; in the Qt app
  `GlobalModule` does it) once per message batch.
Caveat: `Playback::addTrack(IODevice*)` is compiled out for web (`playback.cpp:264`, `MUE_CONFIGURATION_IS_APPWEB`);
the `PlaybackData` overload that we need is not.

`MuseAudioPack` (this spike) is the fallback and the test tool: it calls the same `RpcPacker`, driven from JS.
It is not meant to ship; it exists because the spike has no score engine on the main thread.

## What did not bite in 4.7.5

The research notes about `src/web/audioengine` were written against `main`. In 4.7.5 the CMake paths are
fine (the framework is at `src/framework`), but two other things are stale: the `target_link_libraries` before
`add_executable`, and `webaudioengine.cpp` constructing `EngineController(rpcChannel)` without the
`ContextPtr` the class now requires. `scripts/build-audio.sh` therefore builds `engine/audio/CMakeLists.txt`
(our wrapper) with our copy of `webaudioengine.cpp`/`engine_export.cpp` (`engine/audio/src/`). The
static-initialisation crash in `audioengineconfiguration.cpp` did not reproduce.
