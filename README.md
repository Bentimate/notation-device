# notation-device
> *But you can use this, notation device* <br>
> *When they see me notin', they gon be hatin'*

A score editor in the browser where several people edit the same score live. Every browser runs the engine of
[MuseScore Studio](https://github.com/musescore/MuseScore) 4.7.5, compiled to WebAssembly without Qt; a small server without an engine puts
everyone's edits in one order.

**Not affiliated with or endorsed by MuseScore or Muse Group.** "MuseScore" is their trademark; it is named here to say what this is built on.

## Tech stack
| | |
|---|---|
| Score engine | MuseScore Studio 4.7.5 (C++17), compiled to WebAssembly with Emscripten 4.0.7, CMake and Ninja |
| Sound | MuseScore's playback engine with FluidSynth, in an AudioWorklet |
| App | TypeScript and Vite, without a UI framework; Canvas 2D, Web Workers |
| Live editing | WebSockets |
| Server | Node.js with SQLite and `ws` |
| Building and testing | Docker; Playwright with Chromium |

## Licence
Copyright (C) 2026 the notation-device authors.

This program is free software: you can redistribute it and/or modify it under the terms of the GNU General Public License version 3 as published by
the Free Software Foundation. It comes WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR
PURPOSE. See [LICENSE](LICENSE).

| Part of the app that isn't ours | From | Licence |
|---|---|---|
| Score engine, playback engine, icons | MuseScore Studio 4.7.5, `third_party/musescore`, with the changes in `patches/` (December 2026) | GPL 3 |
| Font engine | muse_framework, `third_party/muse_framework` | GPL 3 |
| Libraries inside those (FreeType, HarfBuzz, FluidSynth and others) | `third_party/musescore`, Emscripten's ports | in their folders |
| Music and text fonts | `third_party/musescore/fonts`; Liberation Fonts, downloaded by `scripts/gen-resources.py` | SIL OFL, or GPL with an exception for documents that use the font; see each folder |
| Instrument sounds | MS Basic, `third_party/musescore/share/sound` | MIT, see `MS Basic_License.md` there |

## Building
Needs Linux (WSL works), Git, Python 3 and Docker. The first build of the Docker image takes a while.

```sh
git clone --recursive <this repository> notation-device && cd notation-device
python3 scripts/gen-resources.py      # fonts and other files that the engine reads
scripts/build-engine.sh               # applies patches/ and builds the score engine
scripts/build-audio.sh                # the playback engine
scripts/dev.sh                        # server and app at http://localhost:5173
scripts/account.sh <name>             # in another terminal: your account, prints a link to choose a password
```

`scripts/build-web.sh` makes `build/site`, the finished files of the app.

## Good to know
Some comments mention `PLAN.md` or `CLAUDE.md`: planning notes that aren't part of this repository. The tests look for `.mscz` files in `~/scores`.
