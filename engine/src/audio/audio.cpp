#include "audio.h"

#include <emscripten.h>

#include <algorithm>
#include <functional>
#include <set>
#include <cstdio>

#include <emscripten/bind.h>

#include "global/async/processevents.h"
#include "global/modularity/ioc.h"
#include "audio/common/rpc/rpcpacker.h"
#include "audio/common/rpc/platform/web/webrpcchannel.h"
#include "audio/common/soundfonttypes.h"
#include "audio/engine/internal/synthesizers/fluidsynth/soundmapping.h"
#include "audio/main/istartaudiocontroller.h"
#include "mpe/events.h"
#include "mpe/iarticulationprofilesrepository.h"
#include "mpe/playbacksetupdata.h"
#include "playback/qml/MuseScore/Playback/msbasicpresetscategories.h"

#include "engraving/dom/masterscore.h"
#include "engraving/dom/note.h"
#include "engraving/dom/part.h"
#include "engraving/playback/playbackcontext.h"
#include "engraving/playback/playbackeventsrenderer.h"
#include "engraving/playback/playbackmodel.h"

#include "../session.h"

using namespace muse;
using namespace muse::audio;
using namespace muse::audio::rpc;

namespace mscz {
namespace {
constexpr double TAIL_SECS = 3;   // NotationPlayback: PLAYBACK_TAIL_SECS
const char* SOUNDFONT_NAME = "MS Basic";

// IStartAudioController without a driver: the engine is "started" once EngineInit was answered.
class StartAudioController : public IStartAudioController
{
public:
    void startAudioProcessing(const IApplication::RunMode&) override {}
    void stopAudioProcessing() override {}
    bool isAudioStarted() const override { return m_started; }
    async::Channel<bool> isAudioStartedChanged() const override { return m_changed; }

    void setStarted(bool s)
    {
        if (m_started != s) {
            m_started = s;
            m_changed.send(s);
        }
    }

private:
    bool m_started = false;
    async::Channel<bool> m_changed;
};

std::shared_ptr<WebRpcChannel> s_channel;
std::shared_ptr<StartAudioController> s_start;
Audio* s_audio = nullptr;

std::string num(double v)
{
    char b[48];
    std::snprintf(b, sizeof b, "%.4f", v);
    return b;
}

std::string startsJson(const std::vector<double>& v)
{
    std::string o = "[";
    for (size_t i = 0; i < v.size(); ++i) {
        o += (i ? "," : "") + num(v[i]);
    }
    return o + "]";
}

std::string jstr(const std::string& s)
{
    std::string o = "\"";
    for (unsigned char c : s) {
        if (c == '"' || c == '\\') {
            o += '\\';
            o += char(c);
        } else if (c < 0x20) {
            char b[8];
            std::snprintf(b, sizeof b, "\\u%04x", c);
            o += b;
        } else {
            o += char(c);
        }
    }
    return o + "\"";
}
}

Audio* Audio::create()
{
    if (s_audio) {
        return s_audio;
    }
    s_channel = std::make_shared<WebRpcChannel>();
    s_start = std::make_shared<StartAudioController>();
    modularity::ModulesIoC* ioc = modularity::globalIoc();
    ioc->registerExport<IRpcChannel>("mscz-audio", s_channel);
    ioc->registerExport<IStartAudioController>("mscz-audio", s_start);
    s_channel->setupOnMain();

    s_audio = new Audio();
    s_audio->m_playback = std::make_shared<Playback>(nullptr);
    s_audio->m_playback->init();
    return s_audio;
}

void Audio::setCallback(emscripten::val cb) { m_cb = cb; }

void Audio::emit(const std::string& json)
{
    if (!m_cb.isNull() && !m_cb.isUndefined()) {
        m_cb(json);
    }
}

void Audio::start(int sampleRate)
{
    reset(false);   // a new engine instance: nothing to tell the old one
    m_ready = m_soundsAsked = false;
    s_start->setStarted(false);
    s_channel->onMethod(Method::EngineRunning, [this, sampleRate](const Msg&) {
        OutputSpec spec;
        spec.sampleRate = sampleRate;
        spec.samplesPerChannel = 128;
        spec.audioChannelCount = 2;
        AudioEngineConfig conf;
        conf.useSoundFontLowPassFilter = false;
        Msg req = make_request(Method::EngineInit, RpcPacker::pack(spec, conf));
        s_channel->send(req, [this](const Msg&) {
            m_ready = true;
            s_start->setStarted(true);
            emit("{\"type\":\"engine\",\"ready\":true}");
        });
    });
    m_started = true;
}

void Audio::pump() { async::processMessages(); }

void Audio::receive(emscripten::val bytes)
{
    emscripten::val::module_property("main_worker_rpcListen")(bytes);
    pump();
}

void Audio::reset(bool engineAlive)
{
    ++m_generation;
    if (engineAlive && m_seq >= 0 && m_playback) {
        m_playback->removeSequence(m_seq);
    }
    m_seq = -1;
    m_player.reset();
    m_tracks.clear();
    m_pending = 0;
    m_posSecs = 0;
    m_wantPlay = m_oldPos = false;
    m_status = PlaybackStatus::Stopped;
}

std::string Audio::tracksJson() const
{
    std::string o = "[";
    for (size_t i = 0; i < m_tracks.size(); ++i) {
        const Track& t = m_tracks[i];
        o += (i ? "," : "");
        o += "{\"index\":" + std::to_string(i) + ",\"key\":" + jstr(t.key()) + ",\"staff\":" + std::to_string(t.staff) + ",\"staves\":" + std::to_string(t.staves) + ",\"name\":" + jstr(t.name) + ",\"instrument\":"
             + jstr(t.id.instrumentId.toStdString()) + ",\"sound\":" + jstr(t.sound) + ",\"category\":"
             + std::to_string(t.category) + ",\"events\":" + std::to_string(t.events) + ",\"notes\":" + std::to_string(t.notes)
             + ",\"payloadBytes\":" + std::to_string(t.payloadBytes) + ",\"exprMin\":" + num(t.notes ? t.exprMin : 0)
             + ",\"exprMax\":" + num(t.exprMax) + ",\"dynMin\":" + num(t.notes ? t.dynMin : 0) + ",\"dynMax\":" + num(t.dynMax)
             + ",\"firstMs\":" + num(t.notes ? t.firstMs : 0) + ",\"lastMs\":" + num(t.lastMs) + ",\"pitchMin\":"
             + std::to_string(t.pitchMin) + ",\"pitchMax\":" + std::to_string(t.pitchMax) + ",\"starts\":" + startsJson(t.starts) + ",\"metronome\":" + (t.metronome ? "true" : "false") + ",\"audioId\":" + std::to_string(t.audioId) + "}";
    }
    return o + "]";
}

std::string Audio::statsJson() const
{
    size_t ev = 0, notes = 0, bytes = 0;
    for (const Track& t : m_tracks) {
        ev += t.events;
        notes += t.notes;
        bytes += t.payloadBytes;
    }
    return "{\"tracks\":" + std::to_string(m_tracks.size()) + ",\"events\":" + std::to_string(ev) + ",\"notes\":"
           + std::to_string(notes) + ",\"payloadBytes\":" + std::to_string(bytes) + "}";
}

// As desktop's mixer names them: "MS Basic" chooses by the instrument, "MS Basic\\0\\40" is one preset.
static AudioInputParams inputFor(const std::string& sound)
{
    AudioInputParams in;
    AudioResourceMeta& m = in.resourceMeta;
    m.id = SOUNDFONT_NAME;
    m.vendor = "Fluid";
    m.type = AudioResourceType::FluidSoundfont;
    m.attributes = {
        { PLAYBACK_SETUP_DATA_ATTRIBUTE, mpe::GENERIC_SETUP_DATA_STRING },
        { synth::SOUNDFONT_NAME_ATTRIBUTE, String::fromUtf8(SOUNDFONT_NAME) },
    };
    if (const size_t slash = sound.find('/'); slash != std::string::npos) {
        const std::string bank = sound.substr(0, slash), program = sound.substr(slash + 1);
        m.id += "\\" + bank + "\\" + program;
        m.attributes[synth::PRESET_BANK_ATTRIBUTE] = String::fromStdString(bank);
        m.attributes[synth::PRESET_PROGRAM_ATTRIBUTE] = String::fromStdString(program);
    }
    return in;
}

std::string Audio::prepare(int onlyTrack)
{
    reset(m_ready);
    sendMaster();
    Session* session = Session::create();
    mu::engraving::PlaybackModel* model = session ? session->playbackModel() : nullptr;
    if (!model) {
        emit("{\"type\":\"error\",\"message\":\"prepare: no score\"}");
        return "[]";
    }
    mu::engraving::MasterScore* score = session->masterScore();
    const uint64_t gen = m_generation;

    // Tracks in a stable order: part order in the score, then instrument id; the metronome, which has no part, last.
    std::vector<mu::engraving::InstrumentTrackId> ids;
    for (const auto& id : model->existingTrackIdSet()) {
        ids.push_back(id);
    }
    auto partIndex = [&](const mu::engraving::InstrumentTrackId& id) {
        const mu::engraving::Part* p = score->partById(id.partId);
        return p ? int(p->startTrack()) : (1 << 30);
    };
    std::sort(ids.begin(), ids.end(), [&](const auto& a, const auto& b) {
        const int pa = partIndex(a), pb = partIndex(b);
        if (pa != pb) {
            return pa < pb;
        }
        return a.instrumentId < b.instrumentId;
    });

    std::vector<mpe::PlaybackData> datas;
    for (size_t i = 0; i < ids.size(); ++i) {
        if (onlyTrack >= 0 && int(i) != onlyTrack) {
            // keep the index space stable
            Track t;
            t.id = ids[i];
            t.name = "(skipped)";
            m_tracks.push_back(t);
            datas.emplace_back();
            continue;
        }
        const auto& id = ids[i];
        Track t;
        t.id = id;
        const mu::engraving::Part* part = score->partById(id.partId);
        t.metronome = id == model->metronomeTrackId();
        if (part) {
            t.staff = int(part->startTrack() / mu::engraving::VOICES);
            t.staves = int(part->nstaves());
        }
        if (t.metronome) {
            t.name = "Metronome";
        } else if (model->isChordSymbolsTrack(id)) {
            t.name = std::string("Chords.") + (part ? part->partName().toStdString() : "");
        } else if (part && id.instrumentId == part->instrument()->id()) {
            t.name = part->partName().toStdString();
        } else if (part && part->instrumentById(id.instrumentId)) {
            t.name = "(" + part->instrumentById(id.instrumentId)->trackName().toStdString() + ")";
        } else {
            t.name = id.instrumentId.toStdString();
        }
        mpe::PlaybackData pd = model->resolveTrackPlaybackData(id);
        t.sound = pd.setupData.id.toStdString();
        t.category = static_cast<int>(pd.setupData.category);
        t.count(pd);
        t.payloadBytes = RpcPacker::pack(pd).size();
        t.streams.setupData = pd.setupData;
        t.streams.mainStream = pd.mainStream;
        t.streams.offStream = pd.offStream;
        m_tracks.push_back(std::move(t));
        datas.push_back(std::move(pd));
    }

    m_durationMs = (session->totalSecs() + TAIL_SECS) * 1000.0;
    const std::string list = tracksJson();

    m_playback->addSequence().onResolve(this, [this, gen, onlyTrack, datas = std::move(datas)](TrackSequenceId seq) mutable {
        if (gen != m_generation) {
            return;
        }
        m_seq = seq;
        m_player = m_playback->player(seq);
        m_player->playbackPositionChanged().onReceive(this, [this](secs_t pos) {
            if (m_oldPos) {
                return;
            }
            m_posSecs = pos.raw();
            m_posAt = emscripten_get_now();
            char b[96];
            std::snprintf(b, sizeof b, "{\"type\":\"pos\",\"ms\":%.1f}", m_posSecs * 1000.0);
            emit(b);
        });
        m_player->playbackStatusChanged().onReceive(this, [this](PlaybackStatus st) {
            m_status = st;
            m_oldPos = false;
            emit("{\"type\":\"status\",\"status\":" + std::to_string(static_cast<int>(st)) + "}");
        });
        m_player->setDuration(static_cast<int64_t>(m_durationMs));

        for (size_t i = 0; i < datas.size(); ++i) {
            if (onlyTrack >= 0 && int(i) != onlyTrack) {
                continue;
            }
            ++m_pending;
            AudioParams params;
            m_tracks[i].preset = soundOf(m_tracks[i]);
            params.in = inputFor(m_tracks[i].preset);
            applyLevel(m_tracks[i], params.out);
            m_playback->addTrack(seq, m_tracks[i].name, datas[i], std::move(params))
            .onResolve(this, [this, gen, i](const TrackId id, const AudioParams& applied) {
                if (gen != m_generation) {
                    return;
                }
                onTrackAdded(i, id, applied);
            })
            .onReject(this, [this, gen](int code, const std::string& msg) {
                if (gen != m_generation) {
                    return;
                }
                emit("{\"type\":\"error\",\"message\":" + jstr("addTrack failed: " + std::to_string(code) + " " + msg) + "}");
                if (--m_pending == 0) {
                    emit("{\"type\":\"prepared\"}");
                }
            });
        }
        if (m_pending == 0) {
            emit("{\"type\":\"prepared\"}");
        }
    });
    pump();
    return list;
}

void Audio::Track::count(const mpe::PlaybackData& pd)
{
    events = notes = 0;
    exprMin = dynMin = 1e9;
    exprMax = dynMax = 0;
    firstMs = 1e12;
    lastMs = 0;
    pitchMin = 999;
    pitchMax = -1;
    starts.clear();
    for (const auto& e : pd.originEvents) {
        events += e.second.size();
        for (const auto& ev : e.second) {
            if (const auto* n = std::get_if<mpe::NoteEvent>(&ev)) {
                ++notes;
                const double ex = double(n->expressionCtx().expressionCurve.maxAmplitudeLevel()) / mpe::MAX_DYNAMIC_LEVEL;
                const double dy = double(n->expressionCtx().nominalDynamicLevel) / mpe::MAX_DYNAMIC_LEVEL;
                exprMin = std::min(exprMin, ex);
                exprMax = std::max(exprMax, ex);
                dynMin = std::min(dynMin, dy);
                dynMax = std::max(dynMax, dy);
                const double ms = double(n->arrangementCtx().actualTimestamp) / 1000.0;
                if (starts.size() < 48) {
                    starts.push_back(ms);
                }
                firstMs = std::min(firstMs, ms);
                lastMs = std::max(lastMs, ms);
                const int midi = int(n->pitchCtx().nominalPitchLevel / mpe::PITCH_LEVEL_STEP) + mpe::ZERO_PITCH_LEVEL_MIDI_EQUIVALENT;
                pitchMin = std::min(pitchMin, midi);
                pitchMax = std::max(pitchMax, midi);
            }
        }
    }
}

bool Audio::refresh(double scale)
{
    Session* session = Session::create();
    mu::engraving::PlaybackModel* model = session ? session->playbackModel() : nullptr;      // the slow part; the sound goes on meanwhile
    if (!model || !m_ready || !m_player || m_pending > 0 || m_tracks.empty() || model->existingTrackIdSet().size() != m_tracks.size()) {
        return false;
    }
    const auto ids = model->existingTrackIdSet();
    std::vector<const mpe::PlaybackData*> datas;
    for (const Track& t : m_tracks) {
        if (!t.added || ids.find(t.id) == ids.end()) {
            return false;
        }
        datas.push_back(&model->resolveTrackPlaybackData(t.id));
        if (!(datas.back()->setupData == t.streams.setupData)) {
            return false;
        }
    }
    const bool playing = m_wantPlay && m_status == PlaybackStatus::Running;
    if (playing) {
        m_player->pause();
    }
    for (size_t i = 0; i < m_tracks.size(); ++i) {
        m_tracks[i].streams.mainStream.send(datas[i]->originEvents, datas[i]->dynamics);
        m_tracks[i].count(*datas[i]);
    }
    m_durationMs = (session->totalSecs() + TAIL_SECS) * 1000.0;
    m_player->setDuration(static_cast<int64_t>(m_durationMs));
    if (playing) {
        const double pos = (m_posSecs + (emscripten_get_now() - m_posAt) / 1000.0) * scale;
        m_oldPos = true;
        m_player->seek(secs_t(pos), true);
        m_player->resume();
    }
    pump();
    return true;
}

void Audio::onTrackAdded(size_t idx, TrackId id, const AudioParams& applied)
{
    Track& t = m_tracks[idx];
    t.audioId = id;
    t.out = applied.out;
    t.added = true;
    applyLevel(t, t.out);                                 // changed while the tracks were made
    if (!(t.out == applied.out)) {
        m_playback->setOutputParams(m_seq, t.audioId, t.out);
    }
    applySound(t);
    if (--m_pending == 0) {
        askSounds();
        emit("{\"type\":\"prepared\",\"tracks\":" + tracksJson() + "}");
    }
}

void Audio::play()
{
    if (!m_player) {
        return;
    }
    m_wantPlay = true;
    if (m_status == PlaybackStatus::Paused) {
        m_player->resume();
    } else {
        m_player->play();
    }
    pump();
}

void Audio::pause()
{
    m_wantPlay = false;
    if (m_player) {
        m_player->pause();
    }
}

void Audio::stop()
{
    m_wantPlay = false;
    if (m_player) {
        m_player->stop();
    }
}

void Audio::seek(double ms)
{
    if (m_player) {
        m_player->seek(secs_t(ms / 1000.0), true);
    }
}

// The presets that a track plays these notes with, as ChannelMap (soundmapping.h) will choose them: the instrument's own, and those of techniques
// like pizzicato. The own one always, also if the mixer chose another: the mixer can go back to it.
static void addSounds(std::set<std::string>& out, const mpe::PlaybackSetupData& setup, const mpe::PlaybackEventsMap& events)
{
    auto add = [&](const midi::Program& p) { out.insert(std::to_string(p.bank) + "/" + std::to_string(p.program)); };
    const midi::Programs& own = synth::findPrograms(setup);
    if (!own.empty()) {
        add(own.front());
    }
    const synth::ArticulationMapping& techniques = synth::articulationSounds(setup);
    if (techniques.empty()) {
        return;
    }
    for (const auto& at : events) {
        for (const mpe::PlaybackEvent& e : at.second) {
            if (const auto* note = std::get_if<mpe::NoteEvent>(&e)) {
                for (const auto& a : note->expressionCtx().articulations) {
                    if (const auto it = techniques.find(a.first); it != techniques.end()) {
                        add(it->second);
                    }
                }
            }
        }
    }
}

static std::string listOf(const std::set<std::string>& sounds)
{
    std::string s;
    for (const std::string& x : sounds) {
        s += (s.empty() ? "" : ",") + jstr(x);
    }
    return "[" + s + "]";
}

std::string Audio::sounds() const
{
    std::set<std::string> out;
    Session* session = Session::create();
    mu::engraving::PlaybackModel* model = session ? session->playbackModel() : nullptr;
    if (model) {
        for (const auto& id : model->existingTrackIdSet()) {
            const mpe::PlaybackData& pd = model->resolveTrackPlaybackData(id);
            addSounds(out, pd.setupData, pd.originEvents);
        }
    }
    for (const auto& level : m_levels) {
        if (!level.second.sound.empty()) {
            out.insert(level.second.sound);
        }
    }
    return listOf(out);
}

std::string Audio::soundsOf(const std::string& noteId)
{
    std::set<std::string> out;
    mpe::PlaybackEventsMap events;
    if (Track* t = eventsOf(noteId, events)) {
        addSounds(out, t->streams.setupData, events);
    }
    return listOf(out);
}

Audio::Track* Audio::eventsOf(const std::string& noteId, mpe::PlaybackEventsMap& events)
{
    static constexpr mpe::duration_t DURATION = 500000;     // microseconds; desktop's default
    Session* session = Session::create();
    const mu::engraving::Note* note = session ? session->noteOf(noteId) : nullptr;
    if (!note || !m_player || m_status == PlaybackStatus::Running) {
        return nullptr;
    }
    const mu::engraving::InstrumentTrackId id { note->part()->id(), note->part()->instrumentId(note->tick()) };
    const auto t = std::find_if(m_tracks.begin(), m_tracks.end(), [&](const Track& x) { return x.added && x.id == id; });
    if (t == m_tracks.end()) {
        return nullptr;
    }
    const auto profiles = modularity::globalIoc()->resolve<mpe::IArticulationProfilesRepository>("mscz-audio");
    const mpe::ArticulationsProfilePtr profile = profiles ? profiles->defaultProfile(t->streams.setupData.category) : nullptr;
    if (!profile) {
        return nullptr;
    }
    mu::engraving::PlaybackEventsRenderer().render(note, mpe::timestamp_t(0), DURATION, mpe::dynamicLevelFromType(mpe::DynamicType::Natural),
                                                   std::make_shared<mu::engraving::PlaybackContext>(), profile, events);
    return &*t;
}

bool Audio::ring(const std::string& noteId)
{
    mpe::PlaybackEventsMap events;
    Track* t = eventsOf(noteId, events);
    if (!t) {
        return false;
    }
    t->streams.offStream.send(events, mpe::DynamicLevelLayers(), true);     // true: the last one stops
    pump();
    return true;
}

std::string Audio::soundOf(const Track& t) const
{
    const auto it = m_levels.find(t.key());
    return it != m_levels.end() && !t.metronome ? it->second.sound : "";
}

// The engine makes a new synthesizer for the track, at the same place in the music, also while it plays.
void Audio::applySound(Track& t)
{
    const std::string sound = soundOf(t);
    if (sound != t.preset) {
        t.preset = sound;
        m_playback->setInputParams(m_seq, t.audioId, inputFor(sound));
    }
}

// Once: the presets of the SoundFont, in the groups of desktop's mixer.
void Audio::askSounds()
{
    if (m_soundsAsked) {
        return;
    }
    m_soundsAsked = true;
    m_playback->availableInputResources().onResolve(this, [this](const AudioResourceMetaList& list) {
        std::map<std::string, std::string> names;
        for (const AudioResourceMeta& m : list) {
            const String& bank = m.attributeVal(synth::PRESET_BANK_ATTRIBUTE);
            if (!bank.empty() && m.attributeVal(synth::SOUNDFONT_NAME_ATTRIBUTE) == String::fromUtf8(SOUNDFONT_NAME)) {
                names[bank.toStdString() + "/" + m.attributeVal(synth::PRESET_PROGRAM_ATTRIBUTE).toStdString()]
                    = m.attributeVal(synth::PRESET_NAME_ATTRIBUTE).toStdString();
            }
        }
        std::string groups;
        std::function<void(const mu::playback::MsBasicItem&, const std::string&)> add = [&](const mu::playback::MsBasicItem& group,
                                                                                            const std::string& above) {
            const std::string title = above + group.title.toStdString();
            std::string items;
            for (const mu::playback::MsBasicItem& item : group.subItems) {
                const std::string id = std::to_string(item.preset.bank) + "/" + std::to_string(item.preset.program);
                const auto it = item.subItems.empty() ? names.find(id) : names.end();
                if (it != names.end() && it->second.find("Expr.") == std::string::npos) {      // as desktop leaves them out
                    items += std::string(items.empty() ? "" : ",") + "{\"id\":" + jstr(id) + ",\"name\":" + jstr(it->second) + "}";
                }
            }
            if (!items.empty()) {
                groups += std::string(groups.empty() ? "" : ",") + "{\"name\":" + jstr(title) + ",\"sounds\":[" + items + "]}";
            }
            for (const mu::playback::MsBasicItem& item : group.subItems) {
                if (!item.subItems.empty()) {
                    add(item, title + ": ");
                }
            }
        };
        for (const mu::playback::MsBasicItem& group : mu::playback::MS_BASIC_PRESET_CATEGORIES) {
            add(group, "");
        }
        emit("{\"type\":\"sounds\",\"groups\":[" + groups + "]}");
    });
}

void Audio::applyLevel(const Track& t, AudioOutputParams& out) const
{
    const auto it = m_levels.find(t.key());
    const Level level = it != m_levels.end() ? it->second : Level();
    out.volume = static_cast<float>(level.db);
    out.muted = t.metronome ? !m_metronome : level.muted;
}

void Audio::setMetronome(bool on)
{
    m_metronome = on;
    for (Track& t : m_tracks) {
        if (t.metronome && t.added) {
            applyLevel(t, t.out);
            m_playback->setOutputParams(m_seq, t.audioId, t.out);
        }
    }
}

void Audio::clearLevels()
{
    m_levels.clear();
}

void Audio::setLevel(const std::string& key, double db, bool muted, const std::string& sound)
{
    m_levels[key] = { db, muted, sound };
    for (Track& t : m_tracks) {
        if (t.added && t.key() == key) {
            const AudioOutputParams before = t.out;
            applyLevel(t, t.out);
            if (!(t.out == before)) {
                m_playback->setOutputParams(m_seq, t.audioId, t.out);
            }
            applySound(t);
        }
    }
}

void Audio::setMasterLevel(double db)
{
    if (m_masterDb != db) {
        m_masterDb = db;
        sendMaster();
    }
}

void Audio::sendMaster()
{
    if (m_ready && m_playback) {
        AudioOutputParams out;
        out.volume = static_cast<float>(m_masterDb);
        m_playback->setMasterOutputParams(out);
    }
}
}

EMSCRIPTEN_BINDINGS(mscz_audio) {
    emscripten::class_<mscz::Audio>("Audio")
    .class_function("create", &mscz::Audio::create, emscripten::allow_raw_pointers())
    .function("setCallback", &mscz::Audio::setCallback)
    .function("start", &mscz::Audio::start)
    .function("pump", &mscz::Audio::pump)
    .function("receive", &mscz::Audio::receive)
    .function("isReady", &mscz::Audio::isReady)
    .function("prepare", &mscz::Audio::prepare)
    .function("refresh", &mscz::Audio::refresh)
    .function("tracksJson", &mscz::Audio::tracksJson)
    .function("statsJson", &mscz::Audio::statsJson)
    .function("play", &mscz::Audio::play)
    .function("pause", &mscz::Audio::pause)
    .function("stop", &mscz::Audio::stop)
    .function("seek", &mscz::Audio::seek)
    .function("ring", &mscz::Audio::ring)
    .function("sounds", &mscz::Audio::sounds)
    .function("soundsOf", &mscz::Audio::soundsOf)
    .function("setMetronome", &mscz::Audio::setMetronome)
    .function("clearLevels", &mscz::Audio::clearLevels)
    .function("setLevel", &mscz::Audio::setLevel)
    .function("setMasterLevel", &mscz::Audio::setMasterLevel)
    .function("positionMs", &mscz::Audio::positionMs)
    .function("status", &mscz::Audio::status);
}
