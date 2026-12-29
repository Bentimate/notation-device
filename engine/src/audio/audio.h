// mscz::Audio: the main side of MuseScore's audio RPC, in the score worker.
// Uses desktop's own muse::audio::Playback / Player (src/framework/audio/main/internal) over a WebRpcChannel whose
// two JS hooks (Module.main_worker_rpcSend, Module.main_worker_rpcListen) talk to a MessagePort that leads to
// the audio worklet (MuseAudio.js). See docs/audio-rpc.md and docs/audio-playback.md.
#pragma once

#include <map>
#include <memory>
#include <string>
#include <vector>

#include <emscripten/val.h>

#include "global/async/asyncable.h"
#include "audio/common/audiotypes.h"
#include "audio/main/iplayback.h"
#include "audio/main/iplayer.h"
#include "audio/main/internal/playback.h"
#include "engraving/types/types.h"

namespace mscz {
class Audio : public muse::async::Asyncable
{
public:
    // Singleton. Registers the RPC channel and a stub IStartAudioController in the global IoC on first call.
    static Audio* create();

    // Events as JSON strings: {"type":"engine"|"prepared"|"status"|"pos"|"error",...}. Called from inside
    // receive()/pump(), i.e. from the port's onmessage handler.
    void setCallback(emscripten::val cb);

    // Waits for the engine's EngineRunning notification, answers with EngineInit (sample rate, 128-frame quanta,
    // stereo), then reports {"type":"engine","ready":true}. Call before the port's onmessage is set.
    void start(int sampleRate);

    // Delivers queued async results (promises) of the audio main thread; receive() calls it.
    void pump();

    // Frame from the worklet (what main_worker_rpcListen takes), then pump().
    void receive(emscripten::val bytes);

    bool isReady() const { return m_ready; }

    // Adds a sequence and one FluidSynth track per PlaybackModel track of the loaded score (all, or only the
    // track with index `onlyTrack`; track indexes are those of tracksJson()). Returns the track list as JSON;
    // {"type":"prepared"} follows when the engine has answered for every track.
    std::string prepare(int onlyTrack);
    std::string tracksJson() const;
    // After an edit or a change of speed: new notes for the tracks that are there, much faster than prepare(). While it
    // plays, it goes on at the same place in the music, whose time is now `scale` times what it was. False: the tracks
    // themselves are others now (or not there yet), and prepare() is needed.
    bool refresh(double scale);

    void play();
    void pause();
    void stop();
    void seek(double ms);
    // One note by itself, now, with the sound of its track. Works from the score, not from the playback model, which is
    // out of date after an edit and slow to make. False: not a note, no sound yet, or the score is playing.
    bool ring(const std::string& noteId);
    // The presets of the SoundFont, as ["bank/program", ...], that the loaded score needs with the levels as they are, or that ring() needs for
    // this note. Their recordings must be in the engine before it gets the tracks or notes: a preset without them stays silent for good.
    std::string sounds() const;
    std::string soundsOf(const std::string& noteId);
    void setMetronome(bool on);
    // The mixer. Levels are kept by part and instrument ("1/piano"), so they also hold for tracks made later.
    // `sound`: a preset of the SoundFont as "bank/program", or "" for the instrument's own.
    void clearLevels();
    void setLevel(const std::string& key, double db, bool muted, const std::string& sound);
    void setMasterLevel(double db);

    double positionMs() const { return m_posSecs * 1000.0; }
    int status() const { return static_cast<int>(m_status); }

    // Estimated size of what the engine got with the tracks: events and bytes of the AddTrack payloads.
    std::string statsJson() const;

private:
    Audio() = default;
    void emit(const std::string& json);
    void reset(bool engineAlive);
    void onTrackAdded(size_t idx, muse::audio::TrackId id, const muse::audio::AudioParams& applied);

    struct Level {
        double db = 0;
        bool muted = false;
        std::string sound;
    };
    struct Track;
    std::string soundOf(const Track& t) const;
    void applySound(Track& t);
    Track* eventsOf(const std::string& noteId, muse::mpe::PlaybackEventsMap& events);
    void askSounds();
    void applyLevel(const Track& t, muse::audio::AudioOutputParams& out) const;
    void sendMaster();

    struct Track {
        std::string key() const { return std::to_string(id.partId.toUint64()) + "/" + id.instrumentId.toStdString(); }

        mu::engraving::InstrumentTrackId id;
        std::string name;
        std::string sound;
        std::string preset;                     // what it plays with now, as Level::sound
        int staff = -1, staves = 0;             // of its part; -1: the metronome
        int category = 0;
        size_t events = 0;
        size_t notes = 0;
        double exprMin = 1e9, exprMax = 0;      // note expression curve peak (what FluidSynth turns into velocity), 0..1
        double dynMin = 1e9, dynMax = 0;        // nominal dynamic level, 0..1
        double firstMs = 1e12, lastMs = 0;      // note start times (ms)
        int pitchMin = 999, pitchMax = -1;      // MIDI
        std::vector<double> starts;             // first 48 note start times (ms, actual timestamps, play order)
        size_t payloadBytes = 0;
        muse::audio::TrackId audioId = -1;
        muse::audio::AudioOutputParams out;
        muse::mpe::PlaybackData streams;        // only for its off-stream, which the engine listens to
        void count(const muse::mpe::PlaybackData& pd);
        bool added = false;
        bool metronome = false;
    };

    std::vector<Track> m_tracks;
    std::map<std::string, Level> m_levels;
    double m_masterDb = 0;
    muse::audio::TrackSequenceId m_seq = -1;
    muse::audio::IPlayerPtr m_player;
    std::shared_ptr<muse::audio::Playback> m_playback;
    emscripten::val m_cb = emscripten::val::null();
    bool m_started = false;
    bool m_metronome = false;
    bool m_ready = false;
    bool m_soundsAsked = false;
    int m_pending = 0;
    uint64_t m_generation = 0;
    double m_durationMs = 0;
    double m_posSecs = 0;
    double m_posAt = 0;              // when that was reported (emscripten_get_now)
    bool m_wantPlay = false;         // what we asked for last; m_status follows later
    bool m_oldPos = false;           // positions still on their way are from before refresh()
    muse::audio::PlaybackStatus m_status = muse::audio::PlaybackStatus::Stopped;
};
}
