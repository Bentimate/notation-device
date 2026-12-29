# engine/src/services

Our own, Qt-free implementations of the IoC services MuseScore 4.7.5's engraving engine resolves.
Paths are relative to `third_party/musescore/src`. Registered by `mscz::registerServices(resourceRoot)`
(`services.h`), into the global IoC. That is enough: `GlobalInject` uses it directly, and
`ContextInject` falls back to the global IoC (`conf::FALLBACK_TO_GLOBAL = true`, `ioc.cpp`).

Include directories needed to compile: `src/framework/global`, `src/framework`, `src`
(the interface headers use `"modularity/..."`, `"types/..."`, `"async/..."`, `"global/..."`, `"draw/..."`, `"engraving/..."`).
Version macros (all optional, pass quoted): `MUSE_APP_VERSION` (default "4.7.5"), `MUSE_APP_REVISION`,
`MUSE_APP_BUILD_NUMBER`, `MUSE_APP_VERSION_LABEL`.

| Service | File | Notes |
|---|---|---|
| `muse::io::IFileSystem` | `filesystem.*` | `std::filesystem` over MEMFS. `:/x` maps to `<resourceRoot>/x` (default `/res`; use `/:` for the PLAN.md layout `/:/x`). Return codes follow the desktop `FileSystem`. `birthTime` = mtime; set-attribute/permissions are no-ops. `scanFiles` filters are `*`/`?` globs and results keep the caller's `:/` spelling. |
| `mu::engraving::IEngravingConfiguration` | `engravingconfiguration.*` | Desktop defaults, no settings store. Default page size A4 (8.268 x 11.693 in); `setDefaultPageSizeLetter(true)` for Letter. Desktop picks Letter from `PAPERSIZE` or a North-American locale. The config is only used for page size through `DefaultStyle::init(..., config->defaultPageSize())` in `engravingmodule.cpp:251`, which we call by hand. |
| `muse::IApplication` | `stubs.*` | `ApplicationStub` lives in `global/globalmodule.cpp` (excluded by `GLOBAL_NO_INTERNAL`, and `BaseApplication` is in `internal/`), so this is our own. `runMode()` = ConsoleApp (nothing in engraving reads it). name "MuseScore", title "MuseScore Studio" (as desktop). |
| `muse::ICryptographicHash` | `stubs.*` | 16-byte FNV-style digest, not empty: `ImageStore::add` de-duplicates images by it. |
| `muse::draw::IImageProvider` | `stubs.*` | Images unsupported: empty `Pixmap`, `painterForImage` returns null, `saveAsPng` no-op. |

## Call sites that need them
- `IFileSystem`: `global/io/file.h:33`, `filestream.h:33`, `fileinfo.h:33`, `dir.h:33` (static `GlobalInject`), `engraving/infrastructure/localfileinfoprovider.h:33`. So `MscReader`, zip and all `io::File` use.
- `IEngravingConfiguration`: `dom/score.h:331`, `dom/stafftype.h:154` (static), plus `item->configuration()` in `rendering/score/tdraw.cpp` (colours, `maxScaledImageDim` :2043), `rw/write/twrite.cpp:497,2339...`, `rw/read400/tread.cpp:1411`, `dom/system.cpp:853`, `rendering/score/slurtielayout.cpp:2951`, `tlayout.cpp:3631`. Not null-checked.
- `IApplication`: `dom/score.h:333` (`appVersion()`, `$v` macro), `rw/write/writer.cpp:62-75` (writing only). Not null-checked.
- `ICryptographicHash`: `dom/imageStore.cpp:149`. `IImageProvider`: `dom/image.cpp:379`, `dom/paste.cpp:572`, `dom/scorefile.cpp:89` (thumbnail), `rw/mscsaver.cpp:152,216`, `rendering/score/tdraw.cpp:2054`, `rendering/single/singledraw.cpp:1861`.

## Interfaces engraving resolves that we do NOT provide here
(scan of `INJECT` / `Inject<` / `resolve<` in `src/engraving`, tests, qml, api and devtools excluded)

| Interface | Used at | Null-checked? | Who provides |
|---|---|---|---|
| `IEngravingFontsProvider` | `dom/score.h:332`, `dom/textbase.h:221`, `rw/read400/readcontext.h:77`, `internal/engravingfont.h:54`, `dom/textbase.cpp:1480` (`globalIoc()->resolve`, module name "engraving") | no, crashes without | fonts agent (`engravingfontsprovider.cpp` compiled into our module) |
| `muse::draw::IFontProvider` | `draw/fontmetrics.h:36`, `internal/engravingfont.h:53` | no | fonts agent |
| `rendering::IScoreRenderer` | `dom/score.h:337` (context inject) | no (layout and paint go through it) | register the three renderers as `EngravingModule::registerExports` does (`engravingmodule.cpp:113`) |
| `mpe::IArticulationProfilesRepository` | `playback/playbackmodel.h:53` | no; without profiles every ChordRest is skipped | M1 |
| `IEngravingElementsProvider` | `dom/score.h:334`, `engravingproject.h:60` | yes, all uses | none needed |
| `muse::IInteractive` | `infrastructure/messagebox.h:38` (`MessageBox::warning`, called from `dom/noteentry.cpp:386`, `editing/edit.cpp:289`) | no | not reached when only loading/laying out; editing only |
| `IFontsDatabase` | `engravingmodule.cpp:173` (module `onInit`, not run by us) | n/a | n/a |
| `IGlobalContext`, `IActionsDispatcher`, `IEngravingPluginAPIHelper`, `IAccessibilityController`, `IInteractiveUriRegister`, `IApiRegister` | `api/v1/*`, `qml/`, `devtools/`, `accessibility/`, `engravingmodule.cpp:130,144` | n/a | excluded by `ENGRAVING_NO_INTERNAL` / `NO_ACCESSIBILITY` / not compiled |

Risky (not null-checked, not in this directory): `IEngravingFontsProvider`, `IFontProvider`, `IScoreRenderer`, `IArticulationProfilesRepository` (M1), `IInteractive` (editing only).
