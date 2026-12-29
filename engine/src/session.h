// mscz::Session: engraving start-up (EngravingModule::onInit by hand) + desktop's score load sequence.
// See docs/load-sequence.md.
#pragma once

#include <memory>
#include <cstdint>
#include <string>
#include <vector>

#include "engraving/types/types.h"

namespace mu::engraving {
class EngravingProject;
class MasterScore;
class Note;
class PlaybackModel;
}

namespace mscz {
class Session
{
public:
    // Idempotent: returns the one Session. Runs the start-up on first call. Null if start-up failed.
    static Session* create(const std::string& resourceRoot = "/res");

    // Registers an extra font file (path in MEMFS) under a family name, e.g. Liberation Serif as
    // "Times New Roman". Call before loadScore. Returns false if the file can't be read/parsed.
    static bool addFont(const std::string& path, const std::string& family, bool bold, bool italic);

    // Loads an .mscz from the (MEMFS) path. Returns JSON, see docs/load-sequence.md.
    // The previous score is replaced.
    std::string loadScore(const std::string& path);

    // ---- a new score (create.cpp) ----
    // {"genres":[{"id","name"},...],"groups":[{"name","items":[{"id","name","genres":[id,...]},...]},...],"orders":[{"id","name","places":[one per item, all groups in a row]},...]}
    // An order puts an instrument with a lower place higher on the page, and decides which staves get brackets.
    std::string instruments();
    // Writes a new score as .mscz to a (MEMFS) path; load it from there. The previous score is gone, except when the options are wrong.
    // {"title"?,"composer"?,"instruments":[id,...] (from the top),"order"? (an order's id),"key"? (-7 to 7),"time":"4/4"|"C"|"cut","bars","bpm"?,"beat"? ("1/4")}
    std::string newScore(const std::string& options, const std::string& path);

    // The instruments of the open score: {"ok","parts":[{"id","name","instrument","drums","music" (has notes),"staves"},...],"order" (an order's id)}
    std::string partList();
    std::string partOf(const std::string& item);     // the id of the part this item is on, or ""

    // "♩ = 120" as MuseScore's text, and its tempo. False: no such beat or tempo.
    static bool metronomeMark(const std::string& beat, double bpm, muse::String& xml, mu::engraving::BeatsPerSecond& tempo);

    // Pages of the loaded score (0 if none); in the continuous view, the strips it is drawn in.
    int pageCount() const;

    // Continuous view (one endless line) or pages, for this session only: files and hashes are always made from pages. It stays
    // for the next score. {"ok":true,"line":b,"pages":n,"width":w,"height":h}; in the continuous view w and h are of the whole line.
    std::string setView(bool line);
    std::string viewSize() const;

    // Draws page `index` (0-based) as MuseScore's own draw recording, in page-local coordinates:
    // {"page":i,"width":w,"height":h,"units":"...","draw":<DrawData JSON>}. Error: {"ok":false,"error":...}.
    // Units are 1/1200 inch (mu::engraving::DPI): points = u * 0.06, CSS px at 96 dpi = u * 0.08.
    std::string renderPage(int index);

    // "tempos": [ms, quarters a minute as written], where it changes.
    // Playback timeline with repeats unrolled (desktop's expanded RepeatList + TempoMap, so fermata and
    // breath pauses and tempo changes are included):
    // {"ok":true,"totalMs":d,"measuresInScore":n,"entries":[{"utick":u,"tick":t,"ms":x,"no":m},...]}
    // One entry per measure played, in play order; "no" is the 0-based measure index (Measure::no()).
    std::string timeline() const;

    // Desktop's playback cursor (playbackcursor.cpp) for an unrolled tick:
    // {"page":p,"x":x,"y":y,"w":w,"h":h} in engraving units, page-local (same system as renderPage);
    // {"ok":false,...} if the tick is outside the score.
    std::string cursorAt(int utick) const;

    // The same cursor, precomputed so the frontend can interpolate without calling in every frame.
    // {"ok":true,"spans":[[u0,u1,a,d,e,page,x0,x1,y,h,w],...]} sorted by u0 (play order). A span is one
    // chord/rest segment played once: the cursor reaches x0 at time a (ms), waits there until d (a<d
    // only if a pause follows), then moves linearly to x1, reached at e. Next span's a >= e.
    std::string cursorTable() const;

    // Page point (engraving units, page-local) -> position:
    // {"ok":true,"tick":t,"utick":u,"measureTick":mt,"measureUtick":mu,"measureIndex":i,"staff":s}
    // tick = segment under/left of x, utick = its first play-through. {"ok":false} if not on a system.
    std::string hitTest(int page, double x, double y) const;

    // Debug: per real measure {no,tick,utick,page,x,y,w,h}: the drawn measure (a multi-measure rest
    // for measures inside one) as a page-local box. Used by engine/test/cursor-check.mjs.
    std::string debugMeasures() const;

    // The singleton created by create() (null before). For other engine services (audio).
    static Session* instance();

    // The loaded score (null if none).
    mu::engraving::MasterScore* masterScore() const;
    const mu::engraving::Note* noteOf(const std::string& id) const;      // null: no such note in the score

    // desktop's PlaybackModel for the loaded score (repeats expanded, chord symbols on, metronome off: the
    // desktop defaults), built on first use after each loadScore. Null if there is no score.
    mu::engraving::PlaybackModel* playbackModel();

    // Length of the score in seconds with repeats unrolled (no tail).
    double totalSecs() const;
    // audiosettings.json of the .mscz: how desktop's mixer was set. Empty: none.
    std::string audioSettings() const;
    // For listening only, 1 = as written: all times change, nothing in the score does. Stays when a score is loaded again.
    void setSpeed(double speed);

    // JSON array of {family,bold,italic,path} for every font file registered with the engine.
    static std::string fontFiles();

    // ---- editing (edit.cpp; PLAN.md "Sync protocol") ----

    // Writes the score as .mscz to a (MEMFS) path. Assigns ids to every element that has none.
    std::string save(const std::string& path);

    // The score's content as MuseScore XML (master, then parts), ids and style included.
    std::string contentXml();
    // Hash of contentXml(): equal on two engines when their scores are equal.
    std::string contentHash();
    std::string musicHash();

    // Notes and rests with their ids: {"ok":true,"items":[{"id","type","measure","tick","staff","voice","length","pitch"?,"tied"?},...]}
    // "length" is the real length as a fraction of a whole note (tuplets included).
    std::string listNotes();

    // The note or rest drawn at a page point (as hitTest), or nearly so. {"ok":false} if there is none, else {"ok":true,
    // "id","type":"note"|"rest","pitch" (-1: rest),"bar" (from 1),"staff","voice" (from 0),"tick","base" (written length
    // without dots),"dots","grace","accidental" (as drawn: see setAccidental),"staffKind","page","x","y","w","h"}
    std::string noteAt(int page, double x, double y);
    // The same for a known id: where it is now. For a chord, its top note.
    std::string noteInfo(const std::string& id);
    // The id of the element that a command (by its id) creates first. Its side effects differ only behind the "_".
    std::string commandId(const std::string& id);

    // ---- note entry. A place is what starts "offset" (a fraction, may be negative) after a note, chord or rest,
    // in the same voice, or in `voice` (0 to 3; -1: the target's). ----
    // {"ok":true,"id","offset" (from target),"type":"chord"|"rest"|"empty" (nothing in that voice yet; the id is another voice's),"tick","track","bar" (from 1),
    //  "staffKind":"notes"|"drums"|"tab","room" (to the end of the score),"page","x","y","w","h"}
    // `move`: -1 or 1 for the neighbour in that voice. {"ok":false,"end":true} right behind the last bar.
    std::string placeInfo(const std::string& target, const std::string& offset, int move, int voice);
    // The same for what sounds at a tick.
    std::string placeAt(int tick, int track);
    // A typed letter (0 = C … 6 = B) at a place: {"ok":true,"pitch","tpc"}. The octave nearest to the note before
    // (`above`: the next one above the chord there), with key signature and earlier accidentals, as written,
    // unless `accidental` isn't "none".
    std::string pitchFor(const std::string& target, const std::string& offset, int step, bool above, int voice,
                         const std::string& accidental);

    // ---- a range: everything between two corners (ids of notes, chords or rests), on all staves from one to the other ----
    // {"ok":true,"a","b","start" (what sounds at the range's start on its top staff),"offset" (from start to the range),"length","room" (to
    // the end of the score),"lastBar" (its length),"bars":[first,last] (from 1),"barIds","tick","staff","staves","boxes":[{"page","x","y","w","h"},...]}
    std::string rangeInfo(const std::string& a, const std::string& b);
    // One bar of one staff.
    std::string barRange(int tick, int staff);
    // All staves of these bars, by the bars' ids.
    std::string wholeBars(const std::string& first, const std::string& last);
    // With corner b moved: "left", "right", "barLeft", "barRight", "up", "down" (a staff). "all": the whole score.
    std::string rangeStep(const std::string& a, const std::string& b, const std::string& how);
    // The music in it as desktop's clipboard format, for "paste"; or {"ok":false,"error":...}.
    std::string copyRange(const std::string& a, const std::string& b);

    // For the same notes as addTie: {"ok":true,"notes","can" (can be tied to a next one),"tied"}
    std::string markInfo(const std::string& target, const std::string& last);
    std::string lineInfo(const std::string& target, const std::string& last);
    // Staff, system and expression texts and rehearsal marks: {"ok","id","style","text","tick","bar","page","x","y","w","h","base","points",
    // "family","bold"?,"italic"?}, by id or at a point of a page. newText: where one at this note or rest would be, id "", with the
    // next letter for a rehearsal mark; or the mark that is there.
    std::string textInfo(const std::string& id);
    std::string newText(const std::string& target, const std::string& style);
    std::string textAtPoint(int page, double x, double y);
    std::string listTexts();
    std::string signAt(int page, double x, double y);
    std::string signInfo(const std::string& key);
    std::string listSigns();
    std::string symbolInfo(const std::string& target, const std::string& last);
    std::string timeProblem(const std::string& target, const std::string& time);
    std::string drumInfo(const std::string& target);
    std::string headInfo(const std::string& target, const std::string& last, const std::string& name);
    std::string tieInfo(const std::string& target, const std::string& last, bool wholeChord);
    // Where a syllable is or would go: at a note, chord or rest (by 0) or at the next or previous place for one (1, -1).
    // {"ok":true,"ids" (of the chord and its notes),"verse","verses" (how many are here),"text","bar","tick","page",x,y,h}; x is its middle.
    std::string lyricInfo(const std::string& target, int verse, int by);
    std::string lyricHit(int page, double x, double y);

    // Read-only check that bars and their contents line up, in the score and its parts: bars follow each other
    // without gaps, every element lies in the bar that holds it, voices don't overlap or run past the bar,
    // voice 1 fills it exactly, and bar lines sit on bar ends.
    // {"ok":true,"problems":[text,...],"bars":[[id,tick,length,timesig,end bar line type or 0 if automatic],...]} (bars: main score).
    std::string checkBars();

    // Applies one command, addressed by element id and independent of any selection or input state:
    //   {"id":c,"type":"setNote","target":note,"pitch":p}
    //   {"id":c,"type":"addNote","target":chord or rest,"pitch":p}                 joins the chord / fills the rest
    //   {"id":c,"type":"addNote","target":chord or rest,"pitch":p,"duration":"3/8"}  overwrites from there on
    //     both: "offset":"1/4"  the place that far after the target, which may then also be a note (see placeInfo)
    //           "tpc":14        spelling at concert pitch; must fit the pitch
    //           "voice":1       another voice of the target's staff (0 to 3), which may be empty there
    //     A note written over another keeps its lyrics.
    //   {"id":c,"type":"addRest","target":note, chord or rest,"offset":"0/1","duration":"1/4"}   overwrites likewise
    //   {"id":c,"type":"deleteNote","target":note, or a rest in voices 2 to 4}   creates the rest left behind
    //   {"id":c,"type":"setAccidental","target":note,"accidental":"none"|"natural"|"sharp"|"flat"|"sharp2"|"flat2"}
    //   {"id":c,"type":"setVoice","target":note,"voice":1}      the note gets a new id ("created")
    //   {"id":c,"type":"setDuration","target":note, chord or rest,"duration":"1/4"}
    //   {"id":c,"type":"addTuplet","target":chord or rest,"ratio":"3/2"}
    //   {"id":c,"type":"addTie" or "removeTie","target":note}   with "chord":true all notes of its chord; with "last" a range,
    //     whose notes are tied to the next ones of their pitch, where there are any
    //   {"id":c,"type":"setLyric","target":note or chord,"verse":0,"text":"la","join":"space"}   text: absent = as it is, "" = none;
    //     join: "space", "hyphen", "hold" (the syllable before is held up to here) or absent
    //   {"id":c,"type":"addTied","target":note,"duration":"1/4"}   writes it (with "chord":true its chord) again behind itself, tied
    //   {"id":c,"type":"insertBar","target":bar to insert before, or "" for the end,"count"? (1)}   "created" and "last": the first and last new one
    //   {"id":c,"type":"deleteBar","target":bar,"last":bar}     "last" is optional: up to that one
    //   {"id":c,"type":"deleteRange","target":corner,"last":other corner}
    //   {"id":c,"type":"paste","target":note, chord or rest,"offset":"0/1","data":what copyRange() gave}
    //     both: "created" and "last" are the corners of what is there now; an unconfirmed command may be followed by one on either.
    // Notes that cross a bar line are split and tied, as desktop does.
    // Every command may have "ids":2: new notes, chords and rests get ids by their place, see assignPlacedIds(). Older logs don't.
    // 4: accidentals too, as layout decides which there are.
    // 3: by their part instead of the number of their staff, so that they stay the same when instruments come and go.
    // New elements get ids derived from the command id. {"ok":true,"created":id?,"length":fraction?} (how
    // far an entered note or rest reaches) or, when it can't
    // apply, {"ok":false,"skipped":true,"error":reason} with the score untouched.
    // A command that would break a bar (MuseScore's own commands sometimes do) is refused the same way, with
    // "dirty":true: it had to be rolled back, which isn't always exact, so the caller should rebuild the score.
    std::string applyCommand(const std::string& json);

    // Lays the whole score out again, as after loading. Editing lays out only what changed.
    void relayout();

    // Takes back the last applied command (pending edits only; there is no redo).
    std::string undoLast();

    // Test only: leave the ids of undone elements registered, as MuseScore does.
    static void debugKeepUndoneIds(bool keep);
    // Test only: shifts one segment inside its bar, so checkBars() must complain.
    bool debugMisplaceSegment();

private:
    struct KeptBeam;
    struct KeptOrder;
    struct KeptVerses;
    struct KeptLooks;
    struct Applied { uint64_t idHash = 0; uint64_t idCount = 0; std::vector<uint64_t> placed; std::shared_ptr<std::vector<KeptBeam> > beams; std::shared_ptr<std::vector<KeptOrder> > texts;
                     std::shared_ptr<std::vector<KeptVerses> > verses; std::shared_ptr<KeptLooks> looks; };
    std::vector<KeptBeam> handSetBeams() const;
    void restoreBeams(const std::vector<KeptBeam>& kept);
    std::vector<KeptOrder> textOrder() const;
    void restoreTextOrder(const std::vector<KeptOrder>& kept);
    static void sortLines(mu::engraving::MasterScore* ms);
    std::vector<KeptVerses> verseOrder() const;
    void restoreVerseOrder(const std::vector<KeptVerses>& kept);
    KeptLooks looks() const;
    void restoreLooks(const KeptLooks& kept);

    struct ExtraFiles;

    void afterLoad(std::shared_ptr<ExtraFiles> extra);
    Session() = default;
    bool startup(const std::string& resourceRoot);

    std::shared_ptr<mu::engraving::EngravingProject> m_project;
    std::shared_ptr<mu::engraving::PlaybackModel> m_playback;
    double m_speed = 1.0;
    std::vector<Applied> m_applied;
    int m_barProblems = 0;     // already in the loaded file
    std::shared_ptr<ExtraFiles> m_extra;
    bool m_line = false;    // continuous view
};
}
