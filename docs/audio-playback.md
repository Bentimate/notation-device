# Score -> sound (M2 step 3)

How a loaded score becomes sound. The wire protocol is in `audio-rpc.md`.

## Pieces

- **PlaybackModel, Qt-free** (`third_party/musescore/src/engraving/playback`): compiled into the score engine with
  `set(MUE_BUILD_ENGRAVING_PLAYBACK ON)` in `engine/CMakeLists.txt`. It builds with no source change. The mpe module is
  header-only apart from the profile repository, which needs QJson and `qt_add_resources`; we replaced both:
  - `engine/src/services/articulationprofiles.{h,cpp}`: our `IArticulationProfilesRepository`, reading the five
    `general_*_articulations_profile.json` with `muse::JsonDocument`. The files are in the resource manifest
    (`gen-resources.py`, group `mpe`, path `:/mpe/resources/...`). Registered in `services.cpp`.
  - `patches/musescore/0004-articulationstringutils-no-qstring.patch`: the name tables used `QString` as map value.
  - `engine/src/session.cpp`: `Session::playbackModel()`, built on first use after each `loadScore` with desktop's defaults
    (`NotationConfiguration`: repeats on, chord symbols on, metronome off). The metronome track still exists and is skipped.
- **Audio main side** (`engine/src/audio/audio.{h,cpp}`, class `mscz::Audio`): desktop's own `muse::audio::Playback` and
  `Player` (`src/framework/audio/main/internal`, added to `muse_audio_common`) over `WebRpcChannel::setupOnMain`,
  plus a stub `IStartAudioController` (started once `EngineInit` is answered). `Audio` walks `PlaybackModel::existingTrackIdSet()`,
  `resolveTrackPlaybackData(id)` gives the `PlaybackData` (setup data = sound id + category, `originEvents`), and
  `Playback::addTrack(seq, name, data, params)` sends it. The input params are what desktop's `FluidResolver` offers as the
  "automatic" preset of the SoundFont: id `MS Basic`, vendor `Fluid`, `playbackSetupData` = generic, `soundFontName`.
  The engine maps the setup data to a General MIDI program (`fluidsynth/soundmapping.h`). Events travel in the AddTrack
  message (`originEvents`); the stream is not used, so nothing is re-sent.
- **Score worker** (`web/src/worker.ts`): `audioInit` receives a `MessagePort` and sets `Module.main_worker_rpcSend`
  (posts to the port) and feeds incoming frames to `Audio.receive` (which calls `main_worker_rpcListen`, then
  `async::processMessages`). The engine's position stream (375 Hz) is thinned to ~30 Hz by keeping only the newest
  frame (frame bytes `2, 106`). The SoundFont frame (`AddSoundFontData`) is built in JS so the 49 MB do not pass through
  wasm memory; note `muse::ByteArray` carries a trailing 0 byte on the wire (bin length = size + 1).
- **Main thread** (`web/src/audio.ts`, `main.ts`): `AudioController` owns the `AudioContext` and the worklet node and
  gives one end of a `MessageChannel` to the worklet and the other to the worker; the main thread is not in the audio path.
  Each engine instance numbers its streams from its own base (`Init(streamBase)`), because the worker outlives audio contexts.

## Transport

`setPositionMs` is still the one entry for the cursor. While playing with audio it is fed from the engine's last reported
position plus the time since (`AudioController.positionNow`). `userSeek` (click, stop) moves the cursor and calls the
engine's seek. First Play starts the engine and downloads the SoundFont; the cursor moves silently meanwhile and hands
over to the engine when the tracks are in. If the engine fails to start, silent play continues.
The engine pauses itself at the end of the score plus the 3 s tail (`NotationPlayback::PLAYBACK_TAIL_SECS`); the transport
follows when it reports Paused at or after the end.

## Numbers (a score of 11 pages / one of 19)

- score.wasm: 9.9 MB -> 12.7 MB (with `-g2`/profiling names).
- PlaybackModel for the whole score: ~100-200 ms. Events: 1768 / 5873 (1073 / 3127 notes); AddTrack payloads
  431 KB / 1.2 MB in total (largest track ~230 KB).
- Engine start to all tracks added: ~3 s (SoundFont parse ~0.8 s, each FluidSynth track ~0.4 s); worklet memory
  178 MB with one track, 256 MB with six (~15 MB per track on top of ~165 MB for the SoundFont).

## Tests

`engine/test/playback-check.mjs` (model, per track events/dynamics), `web/test/audio-check.mjs` (wire),
`scripts/render-audio.sh` (offline renders, solos, onsets, live transport).
