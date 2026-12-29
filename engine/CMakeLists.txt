# mscz-player engine: MuseScore 4.7.5's engraving (no Qt) compiled to WebAssembly.
# Mirrors third_party/musescore/tools/check_build_without_qt/CMakeLists.txt, plus our own
# services (src/services), font engine (src/fonts) and the two engraving files that
# ENGRAVING_NO_INTERNAL drops.
cmake_minimum_required(VERSION 3.16)
project(mscz_engine LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_INCLUDE_CURRENT_DIR ON)

if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

get_filename_component(MSCZ_ROOT ${CMAKE_CURRENT_LIST_DIR}/.. ABSOLUTE)
set(MSCZ_MUSESCORE_DIR ${MSCZ_ROOT}/third_party/musescore)
set(MSCZ_MUSE_FRAMEWORK_DIR ${MSCZ_ROOT}/third_party/muse_framework)

set(MU_ROOT ${MSCZ_MUSESCORE_DIR})
set(MUSE_FRAMEWORK_PATH ${MU_ROOT})
set(THIRDPARTY_DIR ${MU_ROOT}/thirdparty)

set(CMAKE_MODULE_PATH
    ${MU_ROOT}/buildscripts
    ${MU_ROOT}/buildscripts/cmake
    ${MU_ROOT}/src/framework/cmake
    ${CMAKE_MODULE_PATH}
)

# Platform: set by hand so that GetPlatformInfo does not need to detect em++ (fails on a Windows host).
set(OS_IS_WASM ON)
set(PLATFORM_DETECTED ON)
include(SetupBuildEnvironment)
include(GetPlatformInfo)

# Options that MuseScore's top-level CMake declares (MuseDeclareOptions.cmake) and our reduced build needs.
set(MUSE_QT_SUPPORT OFF)
set(MUSE_THREADS_SUPPORT OFF)
set(MUSE_CONFIGURATION_IS_WEB ON)
set(MUSE_MODULE_AUDIO_WORKMODE 2)
set(MUSE_MODULE_DRAW_USE_QTFONTMETRICS OFF)
set(MUSE_COMPILE_USE_PCH OFF)
set(MUSE_ENABLE_UNIT_TESTS OFF)

# Third party libs come from Emscripten ports.
add_compile_options(-sUSE_ZLIB=1 -sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1)
add_link_options(-sUSE_ZLIB=1 -sUSE_FREETYPE=1 -sUSE_HARFBUZZ=1)
add_compile_definitions(Q_OS_WASM)

include_directories(${MU_ROOT}/thirdparty/dtl)

include(${MU_ROOT}/src/framework/cmake/MuseSetupConfiguration.cmake)

set(GLOBAL_NO_INTERNAL ON)
add_subdirectory(${MU_ROOT}/src/framework/global global)

set(DRAW_NO_INTERNAL ON)
add_subdirectory(${MU_ROOT}/src/framework/draw draw)

# Engraving playback (score -> mpe events); its profiles come from our own repository (src/services).
set(MUE_BUILD_ENGRAVING_PLAYBACK ON)
set(ENGRAVING_NO_INTERNAL ON)
set(ENGRAVING_NO_ACCESSIBILITY ON)
add_subdirectory(${MU_ROOT}/src/engraving engraving)

# The two files ENGRAVING_NO_INTERNAL drops, compiled into the engraving target (same includes/defines).
target_sources(engraving PRIVATE
    ${MU_ROOT}/src/engraving/internal/engravingfont.cpp
    ${MU_ROOT}/src/engraving/internal/engravingfont.h
    ${MU_ROOT}/src/engraving/internal/engravingfontsprovider.cpp
    ${MU_ROOT}/src/engraving/internal/engravingfontsprovider.h
)

# Audio main side: desktop's Playback/Player and the web RPC channel (src/framework/audio/{main,common}).
# Same trims as engine/audio/CMakeLists.txt: workmode.cpp persists settings through Qt.
add_subdirectory(${MU_ROOT}/src/framework/audio/common audio_common)
get_target_property(_common_srcs muse_audio_common SOURCES)
list(FILTER _common_srcs EXCLUDE REGEX "workmode\\.cpp$")
set_property(TARGET muse_audio_common PROPERTY SOURCES ${_common_srcs})
target_sources(muse_audio_common PRIVATE
    ${MU_ROOT}/src/framework/audio/main/internal/playback.cpp
    ${MU_ROOT}/src/framework/audio/main/internal/player.cpp)

# Font engine (5.0) + adapter.
set(MSCZ_FONTS_EXTRA_INCLUDE_DIRS ${CMAKE_BINARY_DIR})   # generated muse_framework_config.h
include(${CMAKE_CURRENT_LIST_DIR}/src/fonts/fonts.cmake)

add_executable(score
    src/main.cpp
    src/session.cpp
    src/edit.cpp
    src/create.cpp
    src/bindings.cpp
    src/audio/audio.cpp
    src/services/services.cpp
    src/services/filesystem.cpp
    src/services/engravingconfiguration.cpp
    src/services/stubs.cpp
    src/services/articulationprofiles.cpp
)
# MuseScore's SetupBuildEnvironment redirects runtime output into the submodule; keep it in our build dir.
set_target_properties(score PROPERTIES OUTPUT_NAME score SUFFIX ".js"
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR})

target_include_directories(score PRIVATE
    ${CMAKE_CURRENT_LIST_DIR}/src
    ${CMAKE_CURRENT_LIST_DIR}/src/services
    ${MU_ROOT}/src
    ${MU_ROOT}/src/framework
    ${MU_ROOT}/src/framework/global
    ${MU_ROOT}/src/framework/audio
    ${MU_ROOT}
    ${MU_ROOT}/src/engraving
    ${CMAKE_BINARY_DIR}
)

# -DMSCZ_LINK_ALL=ON links every engraving/draw/global object (whole archive) to surface unresolved symbols;
# normally the linker drops everything main does not reference.
option(MSCZ_LINK_ALL "Link whole archives (link-completeness check)" OFF)
if(MSCZ_LINK_ALL)
    target_link_libraries(score PRIVATE mscz_fonts
        "-Wl,--whole-archive" engraving muse_draw muse_global muse_audio_common "-Wl,--no-whole-archive")
else()
    target_link_libraries(score PRIVATE mscz_fonts engraving muse::draw muse::global muse_audio_common)
endif()

target_compile_options(score PRIVATE -O2 -g2)
target_link_options(score PRIVATE
    -O2 -g2
    -lembind
    -lnodefs.js
    -sMODULARIZE=1
    -sEXPORT_ES6=1
    -sEXPORT_NAME=createScoreModule
    -sENVIRONMENT=web,worker,node
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=128MB
    -sSTACK_SIZE=4MB
    -sFORCE_FILESYSTEM=1
    -sEXPORTED_RUNTIME_METHODS=FS
    --profiling-funcs
)
