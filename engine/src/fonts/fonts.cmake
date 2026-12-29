# mscz_fonts: MuseScore 5.0's font engine + adapter for 4.7.5's muse::draw::IFontProvider.
# See docs/fonts-port.md for the reasoning. Include from engine/CMakeLists.txt:
#
#   set(MSCZ_MUSE_FRAMEWORK_DIR ${CMAKE_SOURCE_DIR}/../third_party/muse_framework)   # required
#   set(MSCZ_MUSESCORE_DIR      ${CMAKE_SOURCE_DIR}/../third_party/musescore)        # required
#   include(src/fonts/fonts.cmake)
#   target_link_libraries(<engine> PRIVATE mscz_fonts)
#
# Optional variables:
#   MSCZ_FONTS_EXTRA_INCLUDE_DIRS  dirs that hold the generated muse_framework_config.h (and any other
#                                  generated headers the engine's own build puts in front of the 4.7.5 tree)
#   MSCZ_FONTS_DEPS                targets providing 4.7.5's muse::global headers/defs (e.g. muse_global);
#                                  linked PUBLIC if set
#
# Do NOT add 5.0's framework/ directory or 4.7.5's src/framework/draw/internal to any include path.

if(NOT MSCZ_MUSE_FRAMEWORK_DIR OR NOT MSCZ_MUSESCORE_DIR)
    message(FATAL_ERROR "fonts.cmake: set MSCZ_MUSE_FRAMEWORK_DIR and MSCZ_MUSESCORE_DIR first")
endif()

set(_F50       ${MSCZ_MUSE_FRAMEWORK_DIR}/framework/draw)        # MuseScore 5.0 draw module
set(_F475      ${MSCZ_MUSESCORE_DIR}/src/framework)              # MuseScore 4.7.5 framework
set(_FONTS_DIR ${CMAKE_CURRENT_LIST_DIR})
set(_FONTS_GEN ${CMAKE_CURRENT_BINARY_DIR}/mscz_fonts_gen)

# Absolute path of 5.0's fontstypes.h, baked into the force-included prelude.
set(MSCZ_FONTSTYPES50_HEADER ${_F50}/types/fontstypes.h)
configure_file(${_FONTS_DIR}/fonts_prelude.h.in ${_FONTS_GEN}/fonts_prelude.h @ONLY)

add_library(mscz_fonts STATIC
    # 5.0 sources, used in place from the submodule (not copied)
    ${_F50}/internal/fontsengine.cpp
    ${_F50}/internal/fontsdatabase.cpp
    ${_F50}/internal/fontfaceft.cpp
    ${_F50}/internal/fontfacedu.cpp
    ${_F50}/internal/fontrendercache.cpp
    # ours
    ${_FONTS_DIR}/fontprovideradapter.cpp
    ${_FONTS_DIR}/fontprovideradapter.h
)
# NOT compiled: fontengineft.* (Qt: QHash/QRectF, unused by 5.0 either), fontfacext.* (needs lodepng,
# XT backend), fontprovider.* (replaced by our adapter), qfontprovider.*, qpainter*, qimage*.

target_include_directories(mscz_fonts
    PUBLIC
        ${_FONTS_DIR}                       # fontprovideradapter.h (only 4.7.5 types + forward decls)
    PRIVATE
        ${MSCZ_FONTS_EXTRA_INCLUDE_DIRS}
        ${_F475}                            # "global/...", "draw/..."  (4.7.5)
        ${_F475}/draw                       # "types/font.h", "types/geometry.h" (4.7.5)
        ${_F475}/global                     # "log.h"
        ${_F50}/internal                    # bare "ifontsengine.h", "fontsengine.h", ... (5.0)
        ${_FONTS_DIR}/shim                  # last: muse_framework_config.h fallback
)

target_compile_definitions(mscz_fonts PRIVATE
    NO_QT_SUPPORT
    MUSE_MODULE_DRAW_USE_FONTFACE_FT        # fontsengine.cpp: use FontFaceFT
    MUSE_MODULE_DRAW_USE_QTTEXTDRAW         # compiles msdfgen/SDF code out (see docs): no glyph bitmaps, metrics unchanged
)
# Must stay undefined: MUSE_MODULE_DRAW_USE_FONTFACE_XT, MUSE_MODULE_DRAW_USE_QTFONTMETRICS
# (a generated muse_framework_config.h must not define them either).

target_compile_options(mscz_fonts PRIVATE
    "SHELL:-include ${_FONTS_GEN}/fonts_prelude.h"
)

if(MSCZ_FONTS_DEPS)
    target_link_libraries(mscz_fonts PUBLIC ${MSCZ_FONTS_DEPS})
endif()

if(EMSCRIPTEN)
    # Ports: the flag is needed at compile time (include paths) and at final link time (libs),
    # so the link flags are PUBLIC and propagate to the executable that links mscz_fonts.
    target_compile_options(mscz_fonts PRIVATE -sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1)
    target_link_options(mscz_fonts PUBLIC -sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1)
else()
    # Host builds (syntax checks, unit tests): system libraries.
    find_package(Freetype REQUIRED)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(HARFBUZZ REQUIRED harfbuzz)
    target_link_libraries(mscz_fonts PUBLIC Freetype::Freetype ${HARFBUZZ_LIBRARIES})
    target_include_directories(mscz_fonts PRIVATE ${HARFBUZZ_INCLUDE_DIRS})
endif()

# 5.0's code is C++17-clean except std::erase (shimmed in the prelude). Do not force C++20 here.
set_target_properties(mscz_fonts PROPERTIES CXX_STANDARD 17 CXX_STANDARD_REQUIRED ON POSITION_INDEPENDENT_CODE ON)
