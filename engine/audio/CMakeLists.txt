# MuseAudio.js: MuseScore 4.7.5's Qt-free audio engine (EngineController, mixer, FluidSynth) as one
# SINGLE_FILE Emscripten module for an AudioWorklet. Same sources as third_party/musescore/src/web/audioengine,
# but with our own paths, link order and output dir (the submodule's CMakeLists writes into its tree).
cmake_minimum_required(VERSION 3.16)
project(mscz_audio LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_INCLUDE_CURRENT_DIR ON)
if(NOT CMAKE_BUILD_TYPE)
    set(CMAKE_BUILD_TYPE Release)
endif()

get_filename_component(MSCZ_ROOT ${CMAKE_CURRENT_LIST_DIR}/../.. ABSOLUTE)
set(MU_ROOT ${MSCZ_ROOT}/third_party/musescore)
set(MUSE_FRAMEWORK_PATH ${MU_ROOT})
set(AUDIO_ROOT ${MU_ROOT}/src/framework/audio)
set(WEB_ENGINE_SRC ${MU_ROOT}/src/web/audioengine)

set(CMAKE_MODULE_PATH ${MU_ROOT}/buildscripts ${MU_ROOT}/buildscripts/cmake
    ${MU_ROOT}/src/framework/cmake ${CMAKE_MODULE_PATH})

set(OS_IS_WASM ON)
set(PLATFORM_DETECTED ON)
include(SetupBuildEnvironment)
include(GetPlatformInfo)

set(MUSE_QT_SUPPORT OFF)
set(MUSE_THREADS_SUPPORT OFF)
set(MUSE_CONFIGURATION_IS_WEB ON)
set(MUSE_MODULE_AUDIO_WORKMODE 2)     # DriverMode: the engine runs inside the audio callback
set(MUSE_MODULE_AUDIO_WORKER OFF)
set(MUSE_COMPILE_USE_PCH OFF)
set(MUSE_ENABLE_UNIT_TESTS OFF)

add_compile_options(-sUSE_ZLIB=1)
add_link_options(-sUSE_ZLIB=1)
add_compile_definitions(NO_QT_SUPPORT Q_OS_WASM)

include(${MU_ROOT}/src/framework/cmake/MuseSetupConfiguration.cmake)

set(GLOBAL_NO_INTERNAL ON)
add_subdirectory(${MU_ROOT}/src/framework/global global)

add_subdirectory(${AUDIO_ROOT}/common common)
# workmode.cpp only persists the work mode through Qt-backed Settings; the engine side never calls it.
get_target_property(_common_srcs muse_audio_common SOURCES)
list(FILTER _common_srcs EXCLUDE REGEX "workmode\\.cpp$")
set_property(TARGET muse_audio_common PROPERTY SOURCES ${_common_srcs})

set(WEBENGINE_FACADE_MODE OFF)
add_subdirectory(${AUDIO_ROOT}/engine engine)

add_executable(MuseAudio
    ${CMAKE_CURRENT_LIST_DIR}/src/engine_export.cpp
    ${CMAKE_CURRENT_LIST_DIR}/src/webaudioengine.cpp
    ${AUDIO_ROOT}/driver/platform/web/webaudiochannel.cpp
)
set_target_properties(MuseAudio PROPERTIES OUTPUT_NAME MuseAudio SUFFIX ".js"
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR})
target_include_directories(MuseAudio PRIVATE
    ${CMAKE_BINARY_DIR}
    ${MU_ROOT}/src ${MU_ROOT}/src/framework ${MU_ROOT}/src/framework/global ${MU_ROOT}/src/framework/audio
    ${MU_ROOT})
target_link_libraries(MuseAudio PRIVATE muse_audio_engine muse_audio_common muse::global embind)

target_link_options(MuseAudio PRIVATE
    -Os
    -sEXPORT_NAME=MuseAudio_entry
    -sMODULARIZE=1
    -sFETCH=1
    -sINITIAL_MEMORY=50MB
    -sALLOW_MEMORY_GROWTH=1
    -sEXPORTED_RUNTIME_METHODS=ccall,cwrap,HEAPU8,HEAPF32,FS     # FS: the worklet writes the sounds itself
    -sFORCE_FILESYSTEM=1
    -sEXPORTED_FUNCTIONS=_main,_malloc,_free,_Init,_process
    -sENVIRONMENT=shell
    -sBINARYEN_ASYNC_COMPILATION=0
    -sSINGLE_FILE=1)

# MuseAudioPack: main-side wire format (RpcPacker) for the JS client, plus desktop's main-side Playback/Player
# compiled Qt-free as a build proof that they can move into the score engine in step 3.
add_executable(MuseAudioPack
    ${CMAKE_CURRENT_LIST_DIR}/src/pack.cpp
    ${AUDIO_ROOT}/main/internal/playback.cpp
    ${AUDIO_ROOT}/main/internal/player.cpp)
set_target_properties(MuseAudioPack PROPERTIES OUTPUT_NAME MuseAudioPack SUFFIX ".js"
    RUNTIME_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR})
target_include_directories(MuseAudioPack PRIVATE
    ${CMAKE_BINARY_DIR}
    ${MU_ROOT}/src ${MU_ROOT}/src/framework ${MU_ROOT}/src/framework/global ${MU_ROOT}/src/framework/audio
    ${MU_ROOT})
target_link_libraries(MuseAudioPack PRIVATE muse_audio_common muse::global embind)
target_link_options(MuseAudioPack PRIVATE
    -Os
    -sEXPORT_NAME=MuseAudioPack_entry
    -sMODULARIZE=1
    -sINITIAL_MEMORY=16MB
    -sALLOW_MEMORY_GROWTH=1
    -sEXPORTED_RUNTIME_METHODS=HEAPU8
    -sEXPORTED_FUNCTIONS=_malloc,_free,_pk_buf,_pk_frame_msg,_pk_frame_stream,_pk_unframe,_pk_p_callId,_pk_p_method,_pk_p_type,_pk_p_streamName,_pk_p_streamId,_pk_p_dataLen,_pk_p_data,_pk_u_int,_pk_u_secs,_pk_u_status,_pk_u_pos_response,_pk_u_status_response,_pk_u_add_track_response,_pk_engine_init,_pk_soundfont_data,_pk_i,_pk_seq_secs,_pk_seek,_pk_set_duration,_pk_add_track,_pk_sound_id_piano,_pk_events_clear,_pk_events_add_note,_pk_events_pack
    -sENVIRONMENT=web,worker,node
    -sSINGLE_FILE=1)
