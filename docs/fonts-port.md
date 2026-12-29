# Font engine port: 5.0 font engine under 4.7.5's engraving

Status: written by reading code only. Nothing was compiled (no compiler in the sandbox yet).
Pins: `third_party/musescore` = v4.7.5, `third_party/muse_framework` = f830523cc (2026-12-17).
Paths below: `F50` = `third_party/muse_framework/framework/draw`, `F475` = `third_party/musescore/src/framework/draw`.

## 1. What is needed from 5.0

Compiled from the submodule in place (nothing copied), all in `F50/internal/`:

| File | Why | Notes |
|---|---|---|
| `fontsengine.{h,cpp}` | metrics/shaping front end (`IFontsEngine`) | `FontsEngine : IFontsEngine, Contextable, Asyncable`, injects `GlobalInject<IFontsDatabase>` (`fontsengine.h:36-40`). `init()` (`fontsengine.cpp:133`) only clears the render cache and subscribes to `IFontsDatabase::changed()`. |
| `fontsdatabase.{h,cpp}` | font registry, defaults, family substitutions | `new FontsDatabase()`, no deps. `addFont(key, device)` is the real entry; `addFont(key, path)` goes through `io::File` and needs `IFileSystem` (`fontsdatabase.cpp:90-93`, `:105-108`). |
| `fontfaceft.{h,cpp}` | FreeType + HarfBuzz face (the metrics source) | needs `ft2build.h`, FT_* headers, `hb-ft.h` (`fontfaceft.cpp:27-32`), uses `hb_ft_font_create` (`:314`). |
| `fontfacedu.{h,cpp}` | wrapper "face with substitutions" | no external deps. |
| `fontrendercache.{h,cpp}` | SDF glyph disk cache | Only called from `render()` (`fontsengine.cpp:502-505`, compiled out) plus `init()`/`setCacheDirPath`. Needs `io::Dir/File/FileInfo` link-time only; never executed with an empty cache path (`fontrendercache.cpp:43`). |
| `ifontface.h`, `ifontsengine.h`, `ifontsdatabase.h`, `types/fontstypes.h` | interfaces and key types | see diff below |

Not compiled: `fontengineft.*` (uses `QHash`/`QRectF`, nothing in 5.0 references it except the Qt font provider), `fontfacext.*` (XT backend, needs lodepng; `MUSE_MODULE_DRAW_USE_FONTFACE_XT` stays undefined, `isFtx()` returns false: `fontsengine.cpp:38-45`), `fontprovider.*` (replaced by our adapter, though it is nearly identical), `qfontprovider.*`, `qpainterprovider.*`, `qimage*`.

Transitive headers: only `global/` (io/path, io/file, io/iodevice, types/bytearray, types/string, stringutils, modularity/ioc + imoduleinterface, async/asyncable + notification), `types/font.h`, `types/geometry.h` and `log.h`. No `IFontsConfiguration` or similar exists: the 5.0 engine needs **no configuration interface** and no file system, apart from the path overload of `addFont` (we avoid it). All these `global/` headers exist in 4.7.5. `async::Notification::onNotify`, `Contextable`, `GlobalInject` exist in both trees (4.7.5 `global/modularity/ioc.h:68-77`).

### Diff 4.7.5 vs 5.0 (what matters)

- `IFontProvider` (`ifontprovider.h`): 5.0 adds `addSymbolFont(family, shared_ptr<IODevice>)`, `underlinePos`, `lineWidth`, `strikeOutPos`. The 4.7.5 interface is a strict subset, so our adapter only implements 4.7.5's. Everything else is identical (`lineSpacing .. tightBoundingRect`).
- `IFontsEngine`: 5.0 adds `setRenderCacheDirPath`, `clearLoadedFaces`, `underlinePos`, `lineWidth`, `strikeOutPos`. Metrics methods are the same.
- `IFontsDatabase`: **different API** (5.0: `defaultFont`, `removeSubstitutions`, `addFont(key, path, faceIndex)`, `addFont(key, device, faceIndex)`, `removeFont`, `changed()`, family-keyed `substitutionFonts`; 4.7.5: type-keyed substitutions, `fontPath`, `addAdditionalFonts`). Same `INTERFACE_ID`. Only used by 4.7.5's `EngravingModule::onInit` (`engravingmodule.cpp:173`, under `#ifndef ENGRAVING_NO_INTERNAL`) and `notation/internal/engravingfontscontroller.cpp:94`; neither is in our build.
- `Font`/`FontFamily` (`types/font.h`): 5.0 lowercases the id in the constructor and has `operator<`; 4.7.5 keeps the id and compares with `isEqualIgnoreCase`. Rest identical, same include guard `MUSE_DRAW_FONT_H`.
- `fontstypes.h`: 5.0 adds `FontData::faceIndex`, `GlyphImage::range`, `FontParams::underline/strike`; `FontDataKey::operator<` uses `FontFamily::operator<` (`:69`) which 4.7.5 lacks. 4.7.5's `fontstypes.h` is only included by 4.7.5's own `draw/internal` (not built with `DRAW_NO_INTERNAL`), so there is no other user.

### msdfgen

Used only by SDF glyph rendering (`render()`), which desktop 4.7 never used for layout. The code path is already behind a 5.0 switch: defining `MUSE_MODULE_DRAW_USE_QTTEXTDRAW` removes `#include <msdfgen.h>` (`fontfaceft.cpp:34-37`), the SDF generator (`:104-181`), `glyphImage()` (`:487-517` returns a null image), and `FontsEngine::render()` body (`fontsengine.cpp:472-517`, returns an empty vector). `draw/CMakeLists.txt` links `msdfgen::msdfgen` only when this define is off. **No patch and no stub target needed**; nothing else in the layout path is guarded by it, so metrics are unaffected. Do not define `MUSE_MODULE_DRAW_USE_QTFONTMETRICS` (it would pull in `QFontDatabase`).

## 2. Integration strategy

Chosen: **(a') compile the 5.0 sources in place, in `namespace muse::draw` unrenamed, as a separate static library `mscz_fonts`, with a force-included prelude; the engine sees only the adapter header.**

Why not rename the namespace: the 5.0 files include `global/...` and `types/font.h` by quoted path; a rename would need a copy plus edits of every include, and the 4.7.5 `muse::draw::Font` must be the *same* type in both worlds anyway (the engraving passes `Font` into the engine). Why not a 1:1 replacement of 4.7.5's `draw/internal`: it is excluded (`DRAW_NO_INTERNAL`), the interfaces differ (`IFontsDatabase`), and copying files breaks "reference the submodule".

Why it is safe from ODR/duplicate symbols:
- 4.7.5's `FontsEngine/FontsDatabase/FontFaceFT/FontProvider` are not built (`DRAW_NO_INTERNAL`), so the 5.0 definitions in `muse::draw` are the only ones: no duplicate symbols.
- Types shared with the engraving (`Font`, `Rect`, `String`, `ByteArray`, `path_t`) all come from **4.7.5's** headers (`-I F475/..` first; 5.0's `framework/` is never on an include path). `fonts_prelude.h` is force-included (`-include`) so 4.7.5's `types/font.h` wins the shared guard before 5.0's `fontstypes.h` can pull in 5.0's `font.h`.
- The prelude adds a free `operator<(FontFamily, FontFamily)` (lower-case compare, consistent with 4.7.5's `==`), found by ADL, and a C++17 `std::erase(vector,value)` shim (5.0's `fontsdatabase.cpp:71` is the only C++20 use). No source edits.
- 5.0-only types (`FontDataKey`, `FaceKey`, `IFontsEngine`...) are visible only in `mscz_fonts` TUs; the public header `fontprovideradapter.h` has forward declarations only.
- The 5.0 internal dir is on the include path (bare `#include "fontsengine.h"`); 4.7.5's `draw/internal` must never be, or the two `ifontsengine.h` (`#pragma once`) would both be included.

## 3. What was written

- `engine/src/fonts/fontprovideradapter.{h,cpp}`: `mscz::fonts::FontProviderAdapter` (4.7.5 `IFontProvider` over `IFontsEngine`) and `mscz::fonts::setup(options)`.
- `engine/src/fonts/fonts.cmake`: target `mscz_fonts` (STATIC), definitions, include order, Emscripten flags (`-sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1` as compile options and PUBLIC link options, so they reach the final link).
- `engine/src/fonts/fonts_prelude.h.in` (configured to the build dir), `engine/src/fonts/shim/muse_framework_config.h` (empty fallback, last on the include path).

Start-up contract (`setup()` does all of this; call once, after the global IoC and before any `EngravingFont`/`Score`):
1. creates `FontsDatabase`, `FontsEngine(globalCtx())`, adapter; registers `IFontsDatabase`, `IFontsEngine`, `IFontProvider` in `globalIoc()` (module "mscz_fonts"). Do **not** also register another `IFontProvider` (e.g. 4.7.5's stub in `tools/check_build_without_qt`).
2. `fontsEngine->init()`.
3. registers the 27 font files, defaults and substitutions exactly like `engravingmodule.cpp:171-236` (that block is compiled out by `ENGRAVING_NO_INTERNAL`). Files are read with `std::ifstream` from `<resourceRoot>/fonts/...` (`:/x` -> `<root>/x`, same mapping as `scripts/gen-resources.py`) and handed over as `io::Buffer`, so no `IFileSystem` is needed.
4. The engine's own module code must still call `m_engravingfonts->addInternalFont(name, family, ":/fonts/...")`, `setFallbackFont("Bravura")`, `Smufl::init()` and `loadAllFonts()` (`engravingmodule.cpp:177-197,224-229,236`). `EngravingFont::ensureLoad` then calls `addSymbolFont(family, path)` (`engravingfont.cpp:104`), which the adapter dedupes (every database change drops all loaded faces).
5. Link `mscz_fonts` before/with the engraving; `MSCZ_FONTS_DEPS` can name the targets that provide `muse::global` headers/defines.

## 4. Unsure / needs a patch if it fails

1. **harfbuzz port with FreeType glue.** `fontfaceft.cpp:314` needs `hb_ft_font_create` and `<hb-ft.h>`. Emscripten's `-sUSE_HARFBUZZ=1` should include it (depends on the freetype port) but I did not verify. Fallback: build harfbuzz from `muse_deps`/source with `HAVE_FREETYPE`.
2. **4.7.5 headers vs 5.0 sources, unchecked by a compiler.** I verified by grep that all used headers/functions exist (`io::Dir::mkpath/scanFiles`, `File::exists/remove/writeFile`, `FileInfo::completeBaseName`, `Buffer(ByteArray&&)`, `registerExport`, `unregisterIfRegistered`, `String::toLower/toStdU32String`), but not every overload. Expect a few compile errors; most likely candidates: `strings::split` (5.0 has an extra defaulted param, fine), `IF_ASSERT_FAILED`/`UNUSED` in `log.h`, `RectX<long>` in `ifontface.h:30` (geometry identical in both trees).
3. **`muse_framework_config.h`**: the real generated one must not define `MUSE_MODULE_DRAW_USE_QTFONTMETRICS` or `..._FONTFACE_XT`; if the main build generates it with those on, pass `-U` or fix the options.
4. **Case folding.** 5.0 lower-cases family ids at construction; here ids keep their case and comparisons ignore case. Anything that formats `family().id()` (log lines only in the engine) sees original case. A map keyed by `FontDataKey` is consistent (prelude `operator<` lowers both sides) but slower than 5.0's.
5. **Memory/start-up.** `FontsDatabase::addFont(device)` with no `file_path` meta reads the whole file at registration; all 27 fonts (about 34 MB with all music fonts) are resident, and each loaded face copies its bytes again (`FontData` by value). `SetupOptions::registerAllFonts=false` registers only the essential set; other fonts are still added on demand by `addSymbolFont`. A real fix is a lazy `IODevice` plus an `IFileSystem` (then `file_path` meta can be set), or a small patch to `fontsdatabase.cpp`.
6. **Metrics parity with Qt is the 5.0 authors' claim, not verified here.** Its constants (`fontsengine.cpp:50-52`: loaded size 200 px, metrics DPI 1200) are baked in; compare bar counts/page counts against desktop 4.7.5 PDFs (M0 acceptance) before trusting.
7. **Behaviour of 4.7.5 engraving vs. 5.0 engine contract**: 5.0's `FontsEngine` treats `Font::Type::MusicSymbol` as symbol mode (`fontsengine.cpp:306`). 4.7.5's `EngravingFont::ensureLoad` sets `Font::Type::MusicSymbol` (`engravingfont.cpp:111`), so it should line up; 4.7.5 also sets `setNoFontMerging(true)` and hinting, which the 5.0 engine may ignore or treat differently.
8. **Threading:** `fontfaceft.cpp` has a process-global `FT_Library` without a lock; fine for the single-threaded WASM build only.
9. `FontProvider::addSymbolFont(family, path)` in 5.0 registers with the *default* key (regular/upright); the adapter does the same, so a symbol font that also needs bold/italic variants would have to be added with `addFontFile`.
