# Load sequence: what desktop MuseScore 4.7.5 does, and what we must repeat

Paths are relative to `third_party/musescore/src` (tag v4.7.5) unless noted. Read from code, nothing run.
Legend: **[load]** needed for load+layout, **[play]** needed for playback later (M1), **[UI]** skip.

## 1. Startup

Desktop runs `EngravingModule::registerExports` then `onInit` (`engraving/engravingmodule.cpp:105`, `:166`).
`engravingmodule.cpp` is compiled even with `ENGRAVING_NO_INTERNAL` (`engraving/CMakeLists.txt:65`), but we do
not run the module (no module system), so every step below is ours to do by hand.
`ENGRAVING_NO_INTERNAL` drops `internal/engravingconfiguration.*`, `engravingfont*`, `engravingfontsprovider*`,
`qmimedataadapter*`, api (`CMakeLists.txt:332-347`) and `#ifndef ENGRAVING_NO_INTERNAL` blocks in the module
(`:108-114`, `:168-255`, `:284-293`).

Unit-test cross-check (`engraving/tests/environment.cpp:34-80`, `framework/testing/environment.cpp` `setup()`):
GlobalModule + DrawModule + EngravingModule, full lifecycle (registerResources, registerExports, resolveImports,
onPreInit, onInit, onAllInited), then post-init: `MScore::testMode = true; noGui = true`,
`loadInstrumentTemplates(":/engraving/instruments/instruments.xml")`, and a mock `IEngravingConfiguration`.
No context services are registered. So the set below is sufficient for load+layout. We differ on purpose:
`testMode` stays false.

### registerExports (`engravingmodule.cpp:105-125`)
| # | Step | Line | Mark | Us |
|---|---|---|---|---|
| 1 | `IEngravingConfiguration` = `EngravingConfiguration` | 108-112 | load | compiled out; ours: `mscz::registerServices` (`engine/src/services/engravingconfiguration.*`). Not null-checked anywhere. |
| 2 | `IEngravingFontsProvider` = `EngravingFontsProvider` | 109,113 | load | compiled out; we compile `internal/engravingfontsprovider.cpp` ourselves and must create and register it (module name is irrelevant to the IoC; `modulesioc.h` ignores it on resolve). `dom/textbase.cpp:1480` resolves it from `globalIoc()`, so register it in the **global** IoC. |
| 3 | `IScoreRenderer` = `new score::ScoreRenderer()` | 117 | load | still ours to register. Layout goes through `Score::renderer()`, not null-checked. |
| 4 | `ISingleRenderer`, `IEditModeRenderer` | 118-119 | UI | register `ISingleRenderer` anyway (cheap; palette/preview only); skip edit-mode. |
| 5 | devtools exports | 121-124 | UI | skip |

`resolveImports`, `registerApi`, `registerUiTypes` (`:127-165`): UI/API/QML only, skip.
`registerResources` (`:156`, `engraving_init_qrc` `:73-88`): `Q_INIT_RESOURCE` for 14 qrc files; no-op under `NO_QT_SUPPORT`.
Our replacement is the resource script + `/res` MEMFS (PLAN.md, "M0 result"). The files actually opened by engraving code
(grep of `":/`):
`:/fonts/<dir>/*.otf|metadata.json`, `:/fonts/smufl/glyphnames.json` (`infrastructure/smufl.cpp:59`),
`:/fonts/smufl/ranges.json` (lazy, `smufl.cpp:120`), `:/fonts/fonts_tablature.xml` (`dom/stafftype.cpp:960`),
`:/fonts/fonts_figuredbass.xml` (`dom/figuredbass.cpp:1128`), `:/engraving/instruments/instruments.xml` and `orders.xml`,
`:/engraving/styles/chords_std.xml` (and the other chord files, `dom/chordlist.cpp:2159`),
`:/engraving/styles/legacy-style-defaults-v{1,2,3,302}.mss` (pre-4.0 only; `v450` is referenced in `style/defaultstyle.cpp:42,136`
but is **not** in `engraving.qrc`, so desktop 4.7.5 has the same gap), and `"://data/harmony_to_diagram.xml"`
(`dom/fret.cpp:102`; the qrc entry has no alias, so the resource path is `data/harmony_to_diagram.xml`, spelled with a doubled slash,
so the script must write it to `<root>/data/harmony_to_diagram.xml` and the FS must tolerate `<root>//data/...`).

### onInit (`engravingmodule.cpp:166-296`), in order
All of the first block is inside `#ifndef ENGRAVING_NO_INTERNAL` (`:168-255`), i.e. **compiled out; we repeat it**.

| # | Step | Line | Mark | Covered by `engine/src/fonts/fontprovideradapter.cpp` `setup()`? |
|---|---|---|---|---|
| 1 | Resolve `IFontsDatabase`; add text fonts Edwin x4 | 173-180 | load | yes (`FONTS[]`, all `essential`) |
| 2 | Music fonts: `fdb->addFont` + `m_engravingfonts->addInternalFont(name, family, path)` for Bravura, Leland, "Emmentaler"(family MScore), "Gonville"(Gootville), MuseJazz, Petaluma, Finale Maestro, Finale Broadway; plus each `* Text` font | 182-201 | load | **database half only** (adapter `FONTS[]`, 5.0 db). **`addInternalFont` is NOT done**: engraving's names/families map is `name` (first arg) vs `family`: `("Bravura","Bravura")`, `("Leland","Leland")`, `("Emmentaler","MScore")`, `("Gonville","Gootville")`, `("MuseJazz","MuseJazz")`, `("Petaluma","Petaluma")`, `("Finale Maestro","Finale Maestro")`, `("Finale Broadway","Finale Broadway")`. Paths `:/fonts/<dir>/<File>.otf`; the provider derives `metadata.json` from the dir (`engravingfontsprovider.cpp:39-44`). |
| 3 | Tablature, FreeSerif x4, FreeSans, MScoreTabulature, MscoreBC, Campania | 203-215 | load | yes |
| 4 | Default fonts per `Font::Type` | 217-221 | load | yes |
| 5 | `setFallbackFont("Bravura")` | 224 | load | **no**. Without it `doFallbackFont()` hits `IF_ASSERT_FAILED` and returns null (`engravingfontsprovider.cpp:~70-79`) and crashes. |
| 6 | Substitutions (9 entries) | 227-236 | load | yes |
| 7 | `Smufl::init()` | 238 | load | **no** (reads `glyphnames.json`; without it every symbol code is invalid) |
| 8 | `m_engravingfonts->loadAllFonts()` | 244 | load | **no**. Calls `ensureLoad()` on every music font: `fontProvider()->addSymbolFont` (adapter dedupes) + metrics + `metadata.json`. `fontByName` also calls `ensureLoad` lazily, so this is an optimisation/eager-failure check. Requires all 8 music fonts registered in the db first (`registerAllFonts=true`); with `false`, skip it and only Bravura/Leland are safe. |
| 9 | `m_configuration->init()` | 247 | UI | skip (settings registration; ours has no settings) |
| 10 | `DefaultStyle::instance()->init(defaultStyleFilePath(), partStyleFilePath(), defaultPageSize())` | 249-251 | load | **no**. Both paths are empty by default on desktop (`internal/engravingconfiguration.cpp:77,82`), so only `applyPageSizeToStyle` + `precomputeValues` run (`style/defaultstyle.cpp:60-90`). Page size: A4 `QPageSize::size(A4, Inch)` or Letter by `PAPERSIZE`/locale (`engravingconfiguration.cpp:197-233`); our config has `setDefaultPageSizeLetter`. For 4.x scores the page size comes from the file's style, so this matters only for new/pre-4.0 scores. Must run before **any** `Score` is constructed (`score.cpp:179` copies `DefaultStyle::defaultStyle()`) and before `EngravingProject::create` (`engravingproject.cpp:45`). |
| 11 | `StaffType::initStaffTypes(config->defaultColor())` | 253 | load | **no** (also reads `fonts_tablature.xml`, `stafftype.cpp:1121`) |
| 12 | `MScore::warnPitchRange = true; warnGuitarBends = true; pedalEventsMinTicks = 1` | 258-260 | load (`pedalEventsMinTicks`: play) | **no** |
| 13 | `Drumset::initDrumset()` | 262 | load | **no** |
| 14 | `FiguredBass::readConfigFile(String())` | 263 | load | **no** |
| 15 | `MScore::setNudgeStep/10/50` | 265-267 | UI | skip |
| 16 | `gpaletteScore = createMasterScore(...)` | 270-293 | UI | skip. The only uses of `gpaletteScore` are `Score::isPaletteScore()` (`score.cpp:345-350`), which is false for every other score even if the global is null. |

Things desktop does outside EngravingModule that touch engraving state (`notation/notationmodule.cpp:68-80`,
`notation/internal/notationconfiguration.cpp:338-343`):
- `InstrumentsRepository::init()` -> `load()` (`notation/internal/instrumentsrepository.cpp:81,142-160`) calls `clearInstrumentTemplates()`,
  then `loadInstrumentTemplates(":/engraving/instruments/instruments.xml")` and `(".../orders.xml")` **[load]**: used by `Part`/`Instrument`
  (`dom/part.cpp:111`, `dom/instrument.cpp:292,884,1289`, `dom/score.cpp:3969`, `scoreorder.cpp`). Do both files. User instruments: skip.
- `MScore::warnPitchRange` / `warnGuitarBends` are overwritten from settings, defaults `true` (`notationconfiguration.cpp:296,300`): same values as step 12.
- `MScore::setVerticalOrientation(false)` (default, `notationconfiguration.cpp:291`) equals the static default (`mscore.cpp:46`): **[UI]** skip.
- `MScore::setHRaster/VRaster`: UI, skip. `MScore::testMode`: `false` on desktop (`notationconfiguration.cpp:1039`); leave it false.
- `NotationConfiguration::init` etc.: UI.

Runtime-state difference to remember: desktop `canLayoutIcons()` is true when the UI configuration exists
(`internal/engravingconfiguration.cpp:235`); ours returns false. It only affects `Icon` items (`rendering/score/tlayout.cpp:3631,3642`), which
do not appear in a printed score. Fine.

Services that must be registered before startup (already in `mscz::registerServices`): `IFileSystem`, `IEngravingConfiguration`, `IApplication`,
`ICryptographicHash`, `IImageProvider`. Fonts: `mscz::fonts::setup` registers `IFontProvider` and the 5.0 engine/db.
`IArticulationProfilesRepository` is M1.

## 2. Load (desktop call sequence)

Entry: `ProjectActionsController::loadWithFallback` (`project/internal/projectactionscontroller.cpp:325`):
`project->load(path, OpenParams(), format)` with all defaults (`project/types/projecttypes.h:57`: `forceMode=false`, `forcePageMode=false`,
`unrollRepeats=false`, `disablePlayback=false`, empty `stylePath`). If it fails, `shouldRetryLoadAfterError` (`:1741`) decides a retry with
`forceMode=true`: `FileTooOld`/`FileOld300Format` (user consent), `FileTooNew` (only if the "disable version checking" setting), `FileCorrupted`
(user consent: this is what `sanityCheck` returns). For us: first try `force=false`; return the error code to the page; retry with `true` only on explicit choice.
`forceMode` is what reaches `ignoreVersionError` and `setupMasterScore(forceMode)`. "createdWithNewerVersion" is just `Err::FileTooNew`
(`rw/mscloader.cpp:58`: `version > Constants::MSC_VERSION`); with force the reader for that version is `RWRegister::reader(version)` anyway.

`NotationProject::load` (`project/internal/notationproject.cpp:108`):
| Call | Line | Mark |
|---|---|---|
| `setupProject()`: `EngravingProject::create(iocContext())`, `new MasterNotation`, `ProjectAudioSettings` | 100-105 | **load**: only `EngravingProject::create(ctx)` (`engravingproject.cpp:40-47`: `MasterScore(ctx, DefaultStyle::defaultStyle(), weak_this)`). Rest: skip, notation facade. |
| `setPath`, `isMuseScoreFile` branch (importers) | 117-126 | skip (mscz only) |
| `doLoad(path, params, format)` | 128 | below |
| `treatAsImported` (`mscVersion < 400`), `setNeedSave`, `listenIfNeedSaveChanges` | 134-140 | skip (UI/save state) |

`doLoad` (`notationproject.cpp:145-271`):
| # | Call | Line | Mark / args |
|---|---|---|---|
| 1 | `MscReader::Params{ filePath, mode = mscIoModeBySuffix(format) }` then `reader.open()` | 149-160 | **must do**. `mscz`->Zip. `Params.device` may point to an in-memory `io::Buffer` (`infrastructure/mscreader.cpp:272-293`), so no file system is needed for the score itself. |
| 2 | `m_engravingProject->setFileInfoProvider(ProjectFileInfoProvider)` | 163 | **must do something**: the loader calls `masterScore->fileInfo()->fileName()` (`mscloader.cpp:148`) and `name()`/`displayName()`. Use `LocalFileInfoProvider(path)` (`infrastructure/localfileinfoprovider.h`; compiled; the `birthTime`/`lastModified` use `IFileSystem` only if called). |
| 3 | `ReadInOutData inOutData; inOutData.forcePageMode = openParams.forcePageMode` | 165-166 | **must do**. Desktop: `false`. See layout-mode note below. |
| 4 | `EngravingProject::loadMscz(reader, &inOutData, forceMode)` | 167 -> `engravingproject.cpp:145` | **must do**. `MScore::setError(MS_NO_ERROR)`, then `MscLoader().loadMscz(masterScore, reader, data, ignoreVersionError)`. |
| 5 | `masterScore->lockUpdates(true)` + DEFER unlock | 177-180 | **must do**. `Score::update()` returns immediately while locked (`editing/cmd.cpp:470`), so the `update()` inside `setupMasterScore` and `doPreLayout...` does **no** layout; the single real layout is step 11. |
| 6 | `EngravingProject::setupMasterScore(forceMode)` | 183 -> `engravingproject.cpp:111-138` | **must do**: `createPaddingTable`, `connectTies`, `undoRemoveStaleTieJumpPoints(false)`, `Part::updateHarmonyChannels(false)` for each part, `rebuildMidiMapping`, for each `Score` in `scoreList()`: `setPlaylistDirty`, `setLayoutAll`, `createPaddingTable`; `updateChannel`; `update()` (no-op, locked); `checkCorrupted()` = `sanityCheck()`, returns `FileCorrupted`-type Ret unless `forceMode`. |
| 7 | Migration: `migrator()->migrateEngravingProjectIfNeed` | 189-196 | **skip for 4.x** (`projectmigrator.cpp:67`: returns at once if `mscVersion >= 400`). Pre-4.0 only (Leland/Edwin/percussion remap; the web build applies all options without asking, `projectmigrator.cpp:110-119`). Out of scope (no 3.x). |
| 8 | Style file (`openParams.stylePath`) | 199-202 | skip (empty) |
| 9 | `EngravingCompat::doPreLayoutCompatIfNeeded(masterScore)` | 204 (`engraving/compat/engravingcompat.cpp:41`) | **must do** (version-gated: `<470` text/parens, `<460`, `<440`). |
| 10 | `masterScore->updateCapo(true)` | 206 (`dom/score.cpp:6152`) | **must do** (`ignoreNotationUpdate=true`; sets capo params and dirties realized harmonies). |
| 11 | else-branch of `unrollRepeats`: `lockUpdates(false); setLayoutAll(); update();` | 213-217 | **must do**: this is the layout. (`unrollRepeats` branch: skip, desktop default false.) |
| 12 | `EngravingCompat::doPostLayoutCompatIfNeeded` | 219 (`engravingcompat.cpp:314`) | **must do** (`<470`: `setLyricLineVisibility`; `<440`: cross-staff beams; may call `update()` again, so the lock must be released first as in step 11). |
| 13 | `ProjectAudioSettings::read`, compat audio | 222-229, 261-268 | skip: audio settings (M1: solo/mute, mixer). |
| 14 | cloud info | 232-241 | skip |
| 15 | `MasterNotation::setMasterScore(masterScore)` | 244 -> `notation/internal/masternotation.cpp:150` | below |
| 16 | `viewState()->read`, `soloMuteState()->read`, per-excerpt reads, `initNotationSoloMuteState` | 247-259 | skip for layout. `viewMode` here is only stored; it is applied by the view at `abstractnotationpaintview.cpp:254` via `NotationPainting::setViewMode` -> `score->setLayoutMode(mode); doLayout()` (`notationpainting.cpp:48-62`). Default `PAGE` (`rendering/layoutoptions.h:40`). |

`MasterNotation::setMasterScore` (`masternotation.cpp:150-163`):
| Call | Line | Mark |
|---|---|---|
| `setScore(score)` (signals listeners: undo stack, interaction) | 158 | skip |
| **`score->updateSwing()`** | 160 (`dom/score.cpp:6112`) | **must do** (the known miss). Master only, builds each staff's swing map from StaffText annotations. Needs no layout. |
| `initAfterSettingScore` -> `changesChannel().onReceive(updateExcerpts)` | 132-144 | skip (edit-time) |
| `m_notationPlayback->init()` | 146 | **[play]** builds `PlaybackModel` (`engraving/playback`); M1. Not compiled (`MUE_BUILD_ENGRAVING_PLAYBACK`). |
| `initExcerptNotations(score->excerpts())` | 147, `:779-797` | for each excerpt: `if (excerpt->isEmpty()) masterScore()->initEmptyExcerpt(excerpt)` (`dom/excerpt.cpp:625`; only when the excerpt score has no parts, `excerpt.cpp:233`); then `ExcerptNotation::init()` = `setScore(excerptScore)` (UI). `setExcerptsChanged(false)`. **Must do** the `isEmpty -> initEmptyExcerpt` part (for files that have such excerpts); the rest is facade. Excerpts read from a 4.x file already have parts, so `initExcerpt`/`initParts` is not needed (`addExcerpt` already calls `initParts` if `!inited()`, `masterscore.cpp:224`). |

`MscLoader::loadMscz` (`rw/mscloader.cpp:74-233`), all **must do**, in order:
1. `ScoreLoad sl;` (RAII, `dom/score.h:1267`).
2. If `mscReader.isContainer()` (zip): `readStyleFile()` -> `masterScore->style().read(&buf)`, `inOut->originalSpatium` (`:87-99`); `readChordListFile()` -> `chordList()->read`, set custom flag, otherwise `chordList->unload()` (`:101-125`); images -> `imageStore.add` unless `MScore::noImages` (`:127-135`; needs `ICryptographicHash`).
3. `readScoreFile()` -> `compat::ReadStyleHook styleHook(...)`, `XmlReader`, `readMasterScore(...)` (`:145-156`, `:235-279`): parses `<museScore version>` -> `mscVersion = major*100+minor`; `makeReader(version, ignoreVersionError)` (`:55-72`: `FileTooNew` if `> MSC_VERSION`, `FileTooOld` if `<114`, `FileOld300Format` if `==300`, all bypassed by force); `styleHook->setupDefaultStyle()` only if `<400`; `checkChordList()` if `>=400`; `reader->readScoreFile(score, e, out)`; `setExcerptsChanged(false)`.
4. Excerpts, only if `mscVersion >= 400` and container (`:158-210`): for each `excerptFileNames()`: `masterScore->createScore()`, `ReadStyleHook::setupDefaultStyle(partScore)`, `new Excerpt`, `setExcerptScore`, `setFileName`, read its `.mss` into the part style, read the excerpt xml with the same-version reader (`partReadInData.links = inOut->links`), `partScore->linkMeasures(masterScore)`, name fallback (`partName` meta tag, then file name), `masterScore->addExcerpt(ex)`.
5. `compat::CompatUtils::doCompatibilityConversions(masterScore)` after all scores are read (`:214`).
6. Audio (`masterScore->audio()`) and `automation()->read(readAutomationJsonFile())` (`:217-230`): not needed for layout; automation is M1/optional. Both are cheap null-checked reads.

Layout-mode note: for files `>=4.6` the master's `<layoutMode>` tag (line/system) is applied while reading unless `forcePageMode` (`rw/read460/read460.cpp:266-276`; also `read302.cpp:173`). Desktop passes `false`, then the view overrides it from `viewsettings.json` (default PAGE). To get pages like a PDF export: pass `forcePageMode=true`, and after load call `score->setLayoutMode(LayoutMode::PAGE)` if `score->layoutMode() != PAGE` followed by `doLayout()` (what `setViewMode` does).

Excerpts (parts) and layout: `Score::update` lays out an excerpt only when it `isOpen()` (`editing/cmd.cpp:481-486`), and `isOpen` is false after load, so only the master is laid out by step 11. Desktop opens a part with `Notation::setIsOpen(true)` -> `Score::setIsOpen` and, for excerpts, `MasterNotation::setExcerptIsOpen` -> `excerptScore->doLayout()` (`masternotation.cpp:584-595`; `notation.cpp:216-229`, `score.cpp:853`).

Not part of load: thumbnail, `ProjectAudioSettings`, undo stack, `MasterNotation::mscVersion`, autosave, recent files, `OpenProjectScenario` UI, cloud, `IProjectMigrator` (<4.0).

## 3. Sketch (not in the build)

Uses only classes in compiled engraving files (`dom`, `rw`, `style`, `infrastructure`, `rendering`, `compat`) plus our two font files.
Classes checked as compiled: `DefaultStyle`, `Smufl`, `StaffType`, `Drumset`, `FiguredBass`, `MScore`, `loadInstrumentTemplates`
(`dom/dom.cmake`), `ScoreRenderer`/`SingleRenderer` (`rendering/*.cmake`), `MscReader`, `LocalFileInfoProvider`, `EngravingProject`,
`EngravingCompat`, `Excerpt`. Not used: anything under `notation/`, `project/`, `internal/engravingconfiguration*`.

```cpp
// Session::create(): call once. Order matters.
void Session::create(const std::string& resRoot /* e.g. "/:" */)
{
    mscz::registerServices(resRoot);                      // fs, config, app, hash, image provider
    auto fonts = mscz::fonts::setup({ resRoot, /*registerAllFonts*/ true }); // 5.0 engine + IFontProvider + db entries
    if (!fonts) { throw std::runtime_error("fonts"); }

    auto ctx = muse::modularity::globalCtx();
    auto ioc = muse::modularity::globalIoc();
    auto provider = std::make_shared<mu::engraving::EngravingFontsProvider>(ctx);
    const char* m = "mscz";
    ioc->registerExport<mu::engraving::IEngravingFontsProvider>(m, provider);
    ioc->registerExport<mu::engraving::rendering::IScoreRenderer>(m, new rendering::score::ScoreRenderer());
    ioc->registerExport<mu::engraving::rendering::ISingleRenderer>(m, new rendering::single::SingleRenderer());

    using P = const char*;                                // engravingmodule.cpp:187-201 (name, family, dir/file)
    struct F { P name; P family; P path; } mf[] = {
        { "Bravura", "Bravura", ":/fonts/bravura/Bravura.otf" },
        { "Leland", "Leland", ":/fonts/leland/Leland.otf" },
        { "Emmentaler", "MScore", ":/fonts/mscore/MScore.otf" },
        { "Gonville", "Gootville", ":/fonts/gootville/Gootville.otf" },
        { "MuseJazz", "MuseJazz", ":/fonts/musejazz/MuseJazz.otf" },
        { "Petaluma", "Petaluma", ":/fonts/petaluma/Petaluma.otf" },
        { "Finale Maestro", "Finale Maestro", ":/fonts/finalemaestro/FinaleMaestro.otf" },
        { "Finale Broadway", "Finale Broadway", ":/fonts/finalebroadway/FinaleBroadway.otf" } };
    for (auto& f : mf) { provider->addInternalFont(f.name, f.family, f.path); }
    provider->setFallbackFont("Bravura");                 // :224
    mu::engraving::Smufl::init();                         // :238
    provider->loadAllFonts();                             // :244

    auto cfg = mscz::engravingConfiguration();            // set Letter here if wanted, before the next call
    mu::engraving::DefaultStyle::instance()->init(cfg->defaultStyleFilePath(), cfg->partStyleFilePath(), cfg->defaultPageSize());
    mu::engraving::StaffType::initStaffTypes(cfg->defaultColor());           // :253
    mu::engraving::MScore::warnPitchRange = true;  mu::engraving::MScore::warnGuitarBends = true;
    mu::engraving::MScore::pedalEventsMinTicks = 1;       // :258-260
    mu::engraving::Drumset::initDrumset();                // :262
    mu::engraving::FiguredBass::readConfigFile(muse::String());              // :263
    mu::engraving::loadInstrumentTemplates(":/engraving/instruments/instruments.xml");  // instrumentsrepository.cpp:151
    mu::engraving::loadInstrumentTemplates(":/engraving/instruments/orders.xml");       // :156
    // MScore::testMode stays false.
}

// Session::loadScore(): mirrors NotationProject::doLoad + MasterNotation::setMasterScore.
muse::Ret Session::loadScore(const muse::io::path_t& path, bool force = false)
{
    using namespace mu::engraving;
    m_project = EngravingProject::create(muse::modularity::globalCtx());
    m_project->setFileInfoProvider(std::make_shared<LocalFileInfoProvider>(path));

    MscReader::Params p; p.filePath = path; p.mode = MscIoMode::Zip;   // or p.device = &buffer
    MscReader reader(p);
    if (muse::Ret r = reader.open(); !r) { return r; }

    rw::ReadInOutData io; io.forcePageMode = true;       // desktop: false; true = PDF-like pages, see §2
    if (muse::Ret r = m_project->loadMscz(reader, &io, force); !r) { return r; }
    MasterScore* ms = m_project->masterScore();

    ms->lockUpdates(true);
    muse::Ret r = m_project->setupMasterScore(force);    // fails with FileCorrupted unless force
    if (!r) { ms->lockUpdates(false); return r; }
    compat::EngravingCompat::doPreLayoutCompatIfNeeded(ms);
    ms->updateCapo(/*ignoreNotationUpdate*/ true);
    ms->lockUpdates(false);
    ms->setLayoutAll();
    ms->update();                                        // the one real layout
    compat::EngravingCompat::doPostLayoutCompatIfNeeded(ms);

    if (!ms->isLayoutMode(LayoutMode::PAGE)) { ms->setLayoutMode(LayoutMode::PAGE); ms->doLayout(); }

    ms->updateSwing();                                   // MasterNotation::setMasterScore:160
    for (Excerpt* ex : ms->excerpts()) {                 // initExcerptNotations:785-792
        if (ex->isEmpty()) { ms->initEmptyExcerpt(ex); }
    }
    ms->setExcerptsChanged(false);
    // [play] later: PlaybackModel::load(ms) (= NotationPlayback::init)
    return muse::make_ok();
}
```
Open risks to verify at compile time: `EngravingFontsProvider::addInternalFont` uses `filePath.toQString()` (listed in PLAN as a Qt leftover to patch);
`SizeF`/`defaultPageSize` types are `mu::engraving::SizeF`; `ContextPtr` from `globalCtx()` matches what the adapter already passes to `FontsEngine`.
If `MasterScore` is deleted, `m_project` owns it (`engravingproject.cpp:65-68`); keep the project alive.

## 4. Reading results after layout

- **Pages**: `score->npages()` (`dom/score.h:842`), `score->pages()`.
  Page size: `page->ldata()->bbox().width()/height()` in layout units where **1200 per inch** (`DPI` = 1200, `dom/mscore.h:70`; `INCH` = 25.4 mm). Inches = value/DPI (as `rendering/score/paint.cpp:181-192` `pageSizeInch` does with page 0); mm = inch*25.4. Page margins: `page->lm()/tm()/rm()/bm()` in the same units (`dom/page.cpp:177`). Sizes are only the style's page size in PAGE mode; in LINE/SYSTEM mode they differ (`paint.cpp:186`).
- **Measures**: `score->nmeasures()` (`dom/score.cpp:4885`) counts `Measure` nodes via `firstMeasure()/nextMeasure()`, which skip boxes and **do not include multimeasure-rest measures** (an MM rest is a separate `Measure` reachable via `Measure::mmRest()` and `firstMeasureMM()`, never in the base list, `score.cpp:1744,1758`). So it counts real measures, regardless of `Sid::createMultiMeasureRests`. Desktop's displayed bar number is `measure->no() + 1` (`MeasureLayout::adjustMeasureNo`, `rendering/score/measurelayout.cpp:1186-1198`: adds `noOffset`, skips irregular/"exclude from count" measures, restarts after a section break with "start with measure one"). For "bar count as desktop shows it" use `lastMeasure()->no() + 1`; for the physical count use `nmeasures()`. To iterate bars in MM mode, step with `Measure::mmRestFirst/Last` (`measure.h:321`).
- **Parts (instruments)**: `score->parts()`; `Part::partName()` (mixer name, `dom/part.h:161`), `Part::longName(Fraction(0,1))`, `instrumentName()`, `shortName()` (`dom/part.cpp:495-514`), `Part::instrumentId()`.
- **Parts (excerpts / part scores)**: `masterScore->excerpts()` (`std::vector<Excerpt*>`); `Excerpt::name()` (`dom/excerpt.h:60`; set in loader `mscloader.cpp:196-206`), `Excerpt::excerptScore()` (a `Score*`), `Excerpt::parts()`, `Score::name()` returns the excerpt name for a part score (`score.cpp:5728`).
- **Laying out a part score**: it is not laid out after load. Do what `MasterNotation::setExcerptIsOpen` does (`masternotation.cpp:584-595`): `excerptScore->setIsOpen(true); excerptScore->doLayout();`. Its layout mode defaults to PAGE (`layoutoptions.h:40`) unless the file stored line/system (only master reading sets `<layoutMode>`, so excerpts stay PAGE unless viewsettings changes it, which we ignore). After that the same page/measure queries work on `excerptScore`. Edits to the master re-layout open parts only (`cmd.cpp:481`), irrelevant read-only. Part scores have their own style (`createMultiMeasureRests` is usually on, so use `nmeasures()` for real bar counts there too).
- **Layout of all parts at once** (if you ever need it): `ms->update(/*resetCmdState*/ true, /*layoutAllParts*/ true)` after `setLayoutAll()` skips the `isOpen` filter (`cmd.cpp:481-486`).
