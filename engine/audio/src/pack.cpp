// MuseAudioPack: the main side's wire format, as a tiny WASM module that the web client calls from JS.
//
// MuseAudio.js (the engine) and the main side exchange msgpack frames built by MuseScore's own RpcPacker
// (src/framework/audio/common/rpc/rpcpacker.h). Rather than re-implementing 60 pack_custom() overloads in
// JS (the unpacker is strict about integer/float widths), this module links the very same header and
// exposes the handful of messages we need as plain C functions. Each builder fills one static buffer and
// returns its length; JS reads it through pk_buf(). This is the seed of the C++ main-side client the score
// engine will use in M2 step 3 (there the same code runs in-process, with the real mpe::PlaybackData).
#include <cstdint>
#include <cstring>
#include <string>
#include <vector>

#include "audio/common/rpc/irpcchannel.h"
#include "audio/common/rpc/rpcpacker.h"
#include "audio/common/soundfonttypes.h"
#include "mpe/events.h"

using namespace muse;
using namespace muse::audio;
using namespace muse::audio::rpc;

namespace {
constexpr int MSG_ID = 1;
constexpr int STREAM_ID = 2;

std::vector<uint8_t> g_out;    // result of the last builder
ByteArray g_data;              // last payload (for framing)
mpe::PlaybackEventsMap g_events;
mpe::DynamicLevelLayers g_dynamics;

int finish(const ByteArray& data)
{
    g_out.assign(data.constData(), data.constData() + data.size());
    return static_cast<int>(g_out.size());
}

// Last unframed message
struct Parsed {
    int kind = 0;               // 1 = Msg, 2 = Stream
    uint64_t callId = 0;
    int method = 0, type = 0;
    int streamName = 0;
    uint32_t streamId = 0;
    std::vector<uint8_t> data;
} g_parsed;
}

extern "C" {

const uint8_t* pk_buf() { return g_out.data(); }

// ---- framing (WebRpcChannel::send / sendStream) ----
int pk_frame_msg(double callId, int method, int type, const uint8_t* data, int len)
{
    std::vector<uint8_t> payload(data, data + len);
    std::vector<uint8_t> buf;
    muse::msgpack::pack(buf, MSG_ID, static_cast<uint64_t>(callId), method, type, payload);
    g_out = std::move(buf);
    return static_cast<int>(g_out.size());
}

int pk_frame_stream(int name, uint32_t streamId, const uint8_t* data, int len)
{
    std::vector<uint8_t> payload(data, data + len);
    std::vector<uint8_t> buf;
    muse::msgpack::pack(buf, STREAM_ID, name, streamId, payload);
    g_out = std::move(buf);
    return static_cast<int>(g_out.size());
}

// Parse a frame from the engine; returns kind (1 msg, 2 stream, 0 error). Read fields with pk_p_*.
int pk_unframe(const uint8_t* data, int len)
{
    g_parsed = Parsed();
    muse::msgpack::Cursor cursor(data, static_cast<size_t>(len));
    int id = 0;
    msgpack::unpack(cursor, id);
    if (id == MSG_ID) {
        msgpack::unpack(cursor, g_parsed.callId, g_parsed.method, g_parsed.type, g_parsed.data);
    } else if (id == STREAM_ID) {
        msgpack::unpack(cursor, g_parsed.streamName, g_parsed.streamId, g_parsed.data);
    } else {
        return 0;
    }
    g_parsed.kind = id;
    return id;
}
double pk_p_callId() { return static_cast<double>(g_parsed.callId); }
int pk_p_method() { return g_parsed.method; }
int pk_p_type() { return g_parsed.type; }
int pk_p_streamName() { return g_parsed.streamName; }
uint32_t pk_p_streamId() { return g_parsed.streamId; }
int pk_p_dataLen() { return static_cast<int>(g_parsed.data.size()); }
const uint8_t* pk_p_data() { return g_parsed.data.data(); }

// Decode payloads of the responses/streams we use (operate on the last parsed message's data).
int pk_u_int()    // AddSequence response: TrackSequenceId
{
    int v = -1;
    msgpack::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), v);
    return v;
}
double pk_u_secs()   // PlaybackPositionStream: secs_t
{
    secs_t v = 0;
    msgpack::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), v);
    return v.raw();
}
int pk_u_status()    // PlaybackStatusStream: PlaybackStatus
{
    PlaybackStatus v = PlaybackStatus::Stopped;
    RpcPacker::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), v);
    return static_cast<int>(v);
}
// GetPlaybackPosition / GetPlaybackStatus response: (value, streamId)
double pk_u_pos_response(uint32_t* streamId)
{
    secs_t pos = 0;
    uint32_t id = 0;
    RpcPacker::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), pos, id);
    *streamId = id;
    return pos.raw();
}
int pk_u_status_response(uint32_t* streamId)
{
    PlaybackStatus st = PlaybackStatus::Stopped;
    uint32_t id = 0;
    RpcPacker::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), st, id);
    *streamId = id;
    return static_cast<int>(st);
}
// AddTrackWithPlaybackData response: RetVal2<TrackId, AudioParams>; returns ret code, track id via out param
int pk_u_add_track_response(int* trackId)
{
    RetVal2<TrackId, AudioParams> ret;
    RpcPacker::unpack(ByteArray(g_parsed.data.data(), g_parsed.data.size()), ret);
    *trackId = static_cast<int>(ret.val1);
    return ret.ret.code();
}

// ---- payloads ----
int pk_engine_init(int sampleRate, int samplesPerChannel, int channels, int lowPass)
{
    OutputSpec spec;
    spec.sampleRate = sampleRate;
    spec.samplesPerChannel = samplesPerChannel;
    spec.audioChannelCount = channels;
    AudioEngineConfig conf;
    conf.useSoundFontLowPassFilter = lowPass != 0;
    return finish(RpcPacker::pack(spec, conf));
}

// uri e.g. "file:///MS Basic.sf3": the engine writes the bytes to its MEMFS under the file name and parses it.
int pk_soundfont_data(const char* uri, const uint8_t* data, int len)
{
    ByteArray ba(data, static_cast<size_t>(len));
    return finish(RpcPacker::pack(Uri(uri), ba));
}

int pk_i(int a) { return finish(RpcPacker::pack(a)); }                                  // AddSequence response/Stop/Pause/PrepareToPlay...
int pk_seq_secs(int seq, double secs) { return finish(RpcPacker::pack(seq, secs_t(secs))); }   // Play(delay) / Resume(delay)
int pk_seek(int seq, double secs, int flush) { return finish(RpcPacker::pack(seq, secs_t(secs), flush != 0)); }
int pk_set_duration(int seq, double msecs) { return finish(RpcPacker::pack(seq, msecs_t(static_cast<int64_t>(msecs)))); }

// AddTrackWithPlaybackData: one FluidSynth track playing `soundfontName` with the GM program the engine derives
// from the sound id (SoundId::Piano -> program 0 etc., see fluidsynth/soundmapping.h).
int pk_add_track(int seqId, const char* trackName, int soundId, const char* soundfontName, uint32_t mainStreamId,
                 uint32_t offStreamId)
{
    mpe::PlaybackData pd;
    pd.setupData = mpe::PlaybackSetupData(static_cast<mpe::SoundId>(soundId), mpe::SoundCategory::Keyboards);
    // events travel over the main stream, not through originEvents

    AudioParams params;
    params.in.resourceMeta.id = soundfontName;
    params.in.resourceMeta.vendor = "Fluid";
    params.in.resourceMeta.type = AudioResourceType::FluidSoundfont;
    params.in.resourceMeta.attributes = {
        { synth::SOUNDFONT_NAME_ATTRIBUTE, String::fromUtf8(soundfontName) },
    };
    return finish(RpcPacker::pack(seqId, std::string(trackName), pd, params, mainStreamId, offStreamId));
}

int pk_sound_id_piano() { return static_cast<int>(mpe::SoundId::Piano); }

// ---- the mpe event stream ----
void pk_events_clear()
{
    g_events.clear();
    g_dynamics.clear();
}

// One note: start/duration in microseconds, MIDI pitch, velocity as a fraction 0..1.
void pk_events_add_note(double startUs, double durUs, int midiPitch, double dynamic01)
{
    const int octave = midiPitch / 12 - 1;
    const auto pitchClass = static_cast<mpe::PitchClass>(midiPitch % 12);

    mpe::ArticulationMap articulations;   // empty: plain note, durations/curves stay nominal
    mpe::NoteEvent note(static_cast<mpe::timestamp_t>(startUs), static_cast<mpe::duration_t>(durUs),
                        0, 0, mpe::pitchLevel(pitchClass, octave),
                        static_cast<mpe::dynamic_level_t>(dynamic01 * mpe::MAX_DYNAMIC_LEVEL),
                        articulations, 0.0, static_cast<float>(dynamic01));   // velocityOverride: the engine reads the
    // loudness from the expression curve, which PlaybackModel fills from articulation profiles (empty here)
    g_events[static_cast<mpe::timestamp_t>(startUs)].emplace_back(std::move(note));
}

// Payload of a PlaybackDataMainStream message: (PlaybackEventsMap, DynamicLevelLayers)
int pk_events_pack() { return finish(RpcPacker::pack(g_events, g_dynamics)); }
}
