// A new score from scratch, with desktop's steps: NotationProject::createNew(), NotationParts::setParts(),
// MasterNotation::applyOptions(). The instruments to choose from, and adding, removing, moving and replacing them later.
#include "session.h"
#include "instruments.h"
#include "extrafiles.h"

#include <algorithm>
#include <cstdio>
#include <functional>
#include <map>
#include <set>

#include "global/modularity/ioc.h"
#include "global/serialization/json.h"

#include "engraving/dom/box.h"
#include "engraving/dom/excerpt.h"
#include "engraving/dom/factory.h"
#include "engraving/dom/instrtemplate.h"
#include "engraving/dom/instrument.h"
#include "engraving/dom/key.h"
#include "engraving/dom/keylist.h"
#include "engraving/dom/masterscore.h"
#include "engraving/dom/measure.h"
#include "engraving/dom/measurebase.h"
#include "engraving/dom/part.h"
#include "engraving/dom/scoreorder.h"
#include "engraving/dom/segment.h"
#include "engraving/dom/sig.h"
#include "engraving/dom/staff.h"
#include "engraving/dom/stafftype.h"
#include "engraving/dom/tempotext.h"
#include "engraving/dom/text.h"
#include "engraving/dom/timesig.h"
#include "engraving/dom/utils.h"
#include "engraving/editing/editexcerpt.h"
#include "engraving/editing/editpart.h"
#include "engraving/editing/editstaff.h"
#include "engraving/editing/transpose.h"
#include "engraving/editing/undo.h"
#include "engraving/engravingproject.h"
#include "engraving/infrastructure/localfileinfoprovider.h"

using namespace mu::engraving;
using namespace muse;

namespace mscz {
static std::string failJson(const std::string& why) { return "{\"ok\":false,\"error\":\"" + why + "\"}"; }

/// Desktop's names in the list ("Horn in F", "D Tin Whistle") and on the page.
static String listName(const InstrumentTemplate& t)
{
    switch (t.trait.type) {
    case TraitType::Tuning: return t.trait.name + u" " + t.trackName;
    case TraitType::Transposition: return t.trackName + u" in " + t.trait.name;
    case TraitType::Course: return t.trackName + u" (" + t.trait.name + u")";
    case TraitType::Unknown: break;
    }
    return t.trackName;
}

static String pageName(const StaffNameList& names, const Trait& trait, int number)
{
    String s = names.empty() ? String() : names.front().name();
    if (trait.type == TraitType::Transposition && !trait.isHiddenOnScore) {
        s += u" in " + trait.name;
    }
    return number ? s + u" " + String::number(number) : s;
}

static bool canChoose(const InstrumentTemplate* t) { return !t->trackName.isEmpty() && !t->longNames.empty(); }

static const InstrumentTemplate* findInstrument(const String& id)
{
    const InstrumentTemplate* found = nullptr;
    for (const InstrumentGroup* g : instrumentGroups) {
        for (const InstrumentTemplate* t : g->instrumentTemplates) {
            if (t->id == id && canChoose(t)) {
                found = t;     // desktop's map keeps the last one too
            }
        }
    }
    return found;
}

std::string Session::instruments()
{
    JsonArray genres, groups, orders;
    for (const InstrumentGenre* g : instrumentGenres) {
        JsonObject o;
        o["id"] = g->id;
        o["name"] = g->name;
        genres.append(o);
    }
    std::vector<String> ids;
    for (const InstrumentGroup* g : instrumentGroups) {
        JsonArray items;
        for (const InstrumentTemplate* t : g->instrumentTemplates) {
            if (!canChoose(t)) {
                continue;
            }
            JsonObject o;
            o["id"] = t->id;
            o["name"] = listName(*t);
            JsonArray in;
            for (const InstrumentGenre* genre : t->genres) {
                in.append(genre->id);
            }
            o["genres"] = in;
            if (t->useDrumset) {
                o["drums"] = true;
            }
            if (t->staffGroup == StaffGroup::TAB) {
                o["tab"] = true;
            }
            items.append(o);
            ids.push_back(t->id);
        }
        JsonObject o;
        o["name"] = g->name;
        o["items"] = items;
        groups.append(o);
    }
    for (const ScoreOrder& order : instrumentOrders) {
        JsonArray places;     // where each instrument goes, in the order of the list above
        for (const String& id : ids) {
            places.append(order.instrumentSortingIndex(id, false));
        }
        JsonObject o;
        o["id"] = order.id;
        o["name"] = order.getName().str;
        o["places"] = places;
        orders.append(o);
    }
    JsonObject o;
    o["genres"] = genres;
    o["groups"] = groups;
    o["orders"] = orders;
    const ByteArray json = JsonDocument(o).toJson(JsonDocument::Format::Compact);
    return std::string(json.constChar(), json.size());
}

// NotationParts::insertNewParts(), appendStaves() and initStaff()
static StaffType staffType(const InstrumentTemplate& t, staff_idx_t i)
{
    StaffType type = t.staffTypePreset ? *t.staffTypePreset : *StaffType::preset(StaffTypes::STANDARD);
    type.setSmall(i < MAX_STAVES && t.smallStaff[i]);
    if (i < MAX_STAVES) {
        type.setLines(t.staffLines[i]);
    }
    return type;
}

/// `id` 0: MuseScore counts on from the highest one.
static Part* addPart(MasterScore* ms, const InstrumentTemplate& t, int number, size_t index, const KeyList& keys, uint64_t id = 0)
{
    Instrument instrument = Instrument::fromTemplate(&t);
    instrument.updateInstrumentId();        // as opening the file does
    Part* part = new Part(ms);
    part->setInstrument(instrument);
    const String name = pageName(instrument.longNames(), instrument.trait(), number);
    part->setPartName(name);
    part->setLongName(name);
    part->setShortName(pageName(instrument.shortNames(), instrument.trait(), number));
    if (id) {
        part->setId(ID(id));
    }
    ms->undoInsertPart(part, index);

    for (staff_idx_t i = 0; i < t.staffCount; ++i) {
        Staff* staff = Factory::createStaff(part);
        staff->setStaffType(Fraction(0, 1), staffType(t, i));
        if (i < MAX_STAVES) {
            staff->setBracketType(0, t.bracket[i]);
            staff->setBracketSpan(0, t.bracketSpan[i]);
            staff->setBarLineSpan(t.barlineSpan[i]);
        }
        staff->setDefaultClefType(t.clefType(i));
        ms->undoInsertStaff(staff, i);
    }
    if (part->nstaves()) {
        const staff_idx_t first = part->staff(0)->idx();
        ms->adjustKeySigs(first, first + part->nstaves(), keys);
    }
    return part;
}

std::string Session::newScore(const std::string& options, const std::string& path)
{
    try {
        std::string err;
        const JsonObject o = JsonDocument::fromJson(ByteArray(options.data(), options.size()), &err).rootObject();
        if (!err.empty()) {
            return failJson("bad options");
        }
        const JsonArray wanted = o.value("instruments").toArray();
        std::vector<const InstrumentTemplate*> chosen;
        for (size_t i = 0; i < wanted.size(); ++i) {
            const InstrumentTemplate* t = findInstrument(wanted.at(i).toString());
            if (!t) {
                return failJson("no such instrument");
            }
            chosen.push_back(t);
        }
        const int bars = o.value("bars").toInt(), key = o.contains("key") ? o.value("key").toInt() : 0;
        const std::string time = o.value("time").toStdString();
        const double bpm = o.contains("bpm") ? o.value("bpm").toDouble() : 0;
        TimeSigType timeType = TimeSigType::NORMAL;
        Fraction sig(4, 4);
        if (time == "C") {
            timeType = TimeSigType::FOUR_FOUR;
        } else if (time == "cut") {
            timeType = TimeSigType::ALLA_BREVE;
            sig = Fraction(2, 2);
        } else {
            int n = 0, d = 0;
            if (std::sscanf(time.c_str(), "%d/%d", &n, &d) != 2 || n < 1 || n > 32 || d < 1 || d > 32 || (d & (d - 1))) {
                return failJson("bad time signature");
            }
            sig = Fraction(n, d);
        }
        String mark;
        BeatsPerSecond tempo;
        if (chosen.empty() || chosen.size() > 100 || bars < 1 || bars > 999 || key < -7 || key > 7
            || (bpm != 0 && !metronomeMark(o.contains("beat") ? o.value("beat").toStdString() : "1/4", bpm, mark, tempo))) {
            return failJson("bad options");
        }

        m_playback.reset();     // holds a pointer into the score
        m_project.reset();
        auto project = EngravingProject::create(modularity::globalCtx());
        project->setFileInfoProvider(std::make_shared<LocalFileInfoProvider>(io::path_t(path)));
        MasterScore* ms = project->masterScore();
        const std::pair<const char*, String> texts[] { { "title", u"workTitle" }, { "composer", u"composer" } };
        for (const auto& [name, tag] : texts) {
            if (const String text = o.contains(name) ? o.value(name).toString() : String(); !text.isEmpty()) {
                ms->setMetaTag(tag, text);
            }
        }
        ms->undoStack()->setLocked(true);     // nothing of this can be undone

        ScoreOrder order;
        order.id = u"custom";
        for (const ScoreOrder& so : instrumentOrders) {
            if (o.contains("order") && so.id == o.value("order").toString()) {
                order = so;
            }
        }
        std::map<String, int> total, seen;
        std::vector<int> places;
        for (const InstrumentTemplate* t : chosen) {
            ++total[t->id];
            places.push_back(order.instrumentSortingIndex(t->id, false));
        }
        order.customized = !order.isCustom() && !order.isScoreOrder(places);     // moved by hand
        EditPart::setScoreOrder(ms, order);
        for (size_t i = 0; i < chosen.size(); ++i) {
            const String& id = chosen[i]->id;
            addPart(ms, *chosen[i], total[id] > 1 ? ++seen[id] : 0, i, ms->keyList());
        }
        ms->setBracketsAndBarlines();
        ms->checkChordList();
        ms->updateSwing();
        ms->updateCapo();

        // MasterNotation::createMeasures()
        ms->sigmap()->add(0, sig);
        KeySigEvent keySig;
        keySig.setConcertKey(Key(key));
        for (Staff* s : ms->staves()) {
            s->keyList()->clear();
        }
        for (int i = 0; i < bars; ++i) {
            Measure* m = toMeasure(ms->insertMeasure());
            m->setTimesig(sig);
            m->setTicks(sig);
            if (i) {
                continue;
            }
            m->adjustToLen(sig);
            TimeSig* ts = Factory::createTimeSig(ms->dummy()->segment());
            ts->setSig(sig, timeType);
            ms->cmdAddTimeSig(m, 0, ts, false);
            for (Staff* s : ms->staves()) {
                ms->undoChangeKeySig(s, m->tick(), keySig);
            }
        }

        // the frame above the music
        VBox* box = nullptr;
        for (const auto& [tag, style] : { std::pair { u"workTitle", TextStyleType::TITLE }, std::pair { u"composer", TextStyleType::COMPOSER } }) {
            const String text = ms->metaTag(tag);
            if (text.isEmpty()) {
                continue;
            }
            if (!box) {
                box = Factory::createTitleVBox(ms->dummy()->system());
                box->setTick(Fraction(0, 1));
                box->setNext(ms->measures()->first());
                ms->measures()->add(box);
            }
            TextBase* item = ms->getText(style);
            if (!item) {
                item = ms->addText(style);
            }
            if (item) {
                item->setPlainText(text);
            }
        }
        if (box) {
            box->manageExclusionFromParts(false);
        }

        if (bpm != 0) {
            Segment* seg = ms->firstMeasure()->first(SegmentType::ChordRest);
            TempoText* t = Factory::createTempoText(seg);
            t->setXmlText(mark);
            t->setTempo(tempo);
            t->setFollowText(true);
            t->setTrack(0);
            seg->add(t);
        }
        ms->setUpTempoMap();
        ms->autoUpdateSpatium();
        {
            ScoreLoad loading;
            ms->doLayout();
        }
        ms->undoStack()->setLocked(false);

        m_project = project;
        afterLoad(nullptr);
        return save(path);
    } catch (const std::exception&) {
        return failJson("exception");
    }
}

// ---- the instruments of an open score ----

static String partId(const Part* p) { return String::fromStdString(p->id().toStdString()); }

static Part* findPart(const Score* s, const String& id)
{
    for (Part* p : s->parts()) {
        if (partId(p) == id) {
            return p;
        }
    }
    return nullptr;
}

static bool hasMusic(const Part* part)
{
    const Score* s = part->score();
    for (const Segment* seg = s->firstSegment(SegmentType::ChordRest); seg; seg = seg->next1(SegmentType::ChordRest)) {
        for (track_idx_t t = part->startTrack(); t < part->endTrack(); ++t) {
            if (const EngravingItem* e = seg->element(t); e && e->isChord()) {
                return true;
            }
        }
    }
    return false;
}

std::string Session::partList()
{
    const MasterScore* ms = masterScore();
    if (!ms) {
        return failJson("no score");
    }
    JsonArray parts;
    for (const Part* p : ms->parts()) {
        JsonObject o;
        o["id"] = partId(p);
        // as printed at the staff: every voice of a choir can have the piano's sound, and its name
        const String printed = p->longName().simplified();
        o["name"] = printed.isEmpty() || printed.contains(u'<') || printed.contains(u'&') ? p->partName() : printed;
        o["instrument"] = p->instrument()->id();
        o["drums"] = p->instrument()->useDrumset();
        o["music"] = hasMusic(p);
        o["staves"] = int(p->nstaves());
        parts.append(o);
    }
    JsonObject o;
    o["ok"] = true;
    o["parts"] = parts;
    o["order"] = ms->scoreOrder().id;
    const ByteArray json = JsonDocument(o).toJson(JsonDocument::Format::Compact);
    return std::string(json.constChar(), json.size());
}

/// The part this item is on, "" if there is none.
std::string Session::partOf(const std::string& item)
{
    const EngravingItem* e = nullptr;
    if (masterScore()) {
        const EngravingObject* o = masterScore()->eidRegister()->itemFromEID(EID::fromStdString(item));
        e = o && o->isEngravingItem() ? toEngravingItem(o) : nullptr;
    }
    return e && e->part() ? std::to_string(e->part()->id().toUint64()) : "";
}

/// NotationParts::resolveNewInstrumentNumber(): "Violin", but "Violin 2" beside another one. The names that are there stay.
static int nextNumber(const Score* s, const String& instrument, const std::set<const Part*>& gone, int coming)
{
    int count = 0;
    for (const Part* p : s->parts()) {
        count += !gone.count(p) && p->instrument()->id() == instrument;
    }
    return count ? count + 1 : coming > 1 ? 1 : 0;
}

/// MasterNotationParts::replaceInstrument(). The notes keep their sound; their written pitch and the keys follow the instrument.
static void replaceInstrument(MasterScore* ms, Part* part, const InstrumentTemplate& t, int number)
{
    Instrument instrument = Instrument::fromTemplate(&t);
    instrument.updateInstrumentId();
    // desktop leaves out "in F" and the number here, but not when it adds an instrument
    const String name = pageName(instrument.longNames(), instrument.trait(), number);
    instrument.setLongName(name);
    instrument.setShortName(pageName(instrument.shortNames(), instrument.trait(), number));
    const Interval before = part->instrument()->transpose();

    std::vector<std::pair<Score*, Part*> > all { { ms, part } };
    for (Excerpt* e : ms->excerpts()) {
        if (Score* s = e->excerptScore()) {
            if (Part* p = findPart(s, partId(part))) {
                all.push_back({ s, p });
            }
        }
    }
    for (const auto& [s, p] : all) {
        EditPart::replacePartInstrument(s, p, instrument, nullptr, name);
        for (staff_idx_t i = 0; i < p->nstaves(); ++i) {
            s->undo(new ChangeStaffType(p->staff(i), staffType(t, i)));
        }
    }
    Transpose::transpositionChanged(ms, part, Part::MAIN_INSTRUMENT_TICK, before);

    StringList names;
    Excerpt* own = nullptr;
    for (Excerpt* e : ms->excerpts()) {
        names.push_back(e->name().toLower());
        own = e->initialPartId() == part->id() && e->excerptScore() ? e : own;
    }
    if (own) {
        own->excerptScore()->undo(new ChangeExcerptTitle(own, formatUniqueExcerptName(name, names)));
    }
}

// MasterNotationParts::setParts(), except that the command says what changes and not what the list should be: somebody else may
// have changed it too. New parts come before old ones go, so that there is always a staff to take the signatures from.
std::string changeInstruments(MasterScore* ms, const JsonObject& c, const std::function<uint32_t(size_t)>& newId, EngravingObject*& created)
{
    struct New { const InstrumentTemplate* t; String after; };
    struct Other { Part* part; const InstrumentTemplate* t; };
    std::vector<New> add;
    std::vector<Other> replace;
    std::set<const Part*> gone;
    std::vector<Part*> remove;
    auto array = [&](const char* key) { return c.contains(key) ? c.value(key).toArray() : JsonArray(); };

    const JsonArray removeIds = array("remove"), others = array("replace"), news = array("add"), order = array("order");
    for (size_t i = 0; i < removeIds.size(); ++i) {
        Part* p = findPart(ms, removeIds.at(i).toString());
        if (p && gone.insert(p).second) {       // else somebody else removed it as well
            remove.push_back(p);
        }
    }
    std::map<String, int> coming;
    for (size_t i = 0; i < news.size(); ++i) {
        const JsonObject o = news.at(i).toObject();
        const InstrumentTemplate* t = findInstrument(o.value("instrument").toString());
        if (!t) {
            return "no such instrument";
        }
        add.push_back({ t, o.value("after").toString() });
        ++coming[t->id];
    }
    for (size_t i = 0; i < others.size(); ++i) {
        const JsonObject o = others.at(i).toObject();
        Part* p = findPart(ms, o.value("part").toString());
        const InstrumentTemplate* t = findInstrument(o.value("instrument").toString());
        if (!t) {
            return "no such instrument";
        }
        if (!p || gone.count(p)) {
            return "target not found";
        }
        if (p->instrument()->useDrumset() != t->useDrumset) {
            return "drums and other instruments can't replace each other";
        }
        // Its marks and strings come out differently when the file is opened, and nobody can write on such a staff here yet.
        if (t->staffGroup == StaffGroup::TAB || (p->nstaves() && p->staff(0)->isTabStaff(Fraction(0, 1)))) {
            return "not possible with tablature";
        }
        if (p->instrument()->id() != t->id) {
            replace.push_back({ p, t });
        }
    }
    if (ms->parts().size() - gone.size() + add.size() < 1) {
        return "no instruments left";
    }
    if (ms->parts().size() - gone.size() + add.size() > 100) {
        return "too many instruments";
    }

    // the wanted order; parts it doesn't know stay behind the one they follow now
    std::vector<Part*> sorted;
    for (size_t i = 0; i < order.size(); ++i) {
        Part* p = findPart(ms, order.at(i).toString());
        if (p && std::find(sorted.begin(), sorted.end(), p) == sorted.end()) {
            sorted.push_back(p);
        }
    }
    Part* before = nullptr;
    for (Part* p : ms->parts()) {
        if (std::find(sorted.begin(), sorted.end(), p) == sorted.end()) {
            sorted.insert(before ? std::find(sorted.begin(), sorted.end(), before) + 1 : sorted.begin(), p);
        }
        before = p;
    }
    const bool moved = sorted != ms->parts();
    if (remove.empty() && add.empty() && replace.empty() && !moved) {
        return "no change";
    }

    for (const Other& o : replace) {
        std::set<const Part*> without = gone;
        without.insert(o.part);
        replaceInstrument(ms, o.part, *o.t, nextNumber(ms, o.t->id, without, 0));
    }
    if (moved) {
        std::vector<staff_idx_t> staves;
        for (const Part* p : sorted) {
            for (const Staff* s : p->staves()) {
                staves.push_back(s->idx());
            }
        }
        ms->undo(new SortStaves(ms, staves));
    }
    if (!add.empty()) {
        const KeyList keys = ms->keyList();
        std::vector<Part*> made;
        for (const New& n : add) {
            // "+0": the first new one; "": on top
            Part* after = n.after.startsWith(u'+') ? (size_t(n.after.mid(1).toInt()) < made.size() ? made[n.after.mid(1).toInt()] : nullptr)
                          : findPart(ms, n.after);
            const size_t index = n.after.isEmpty() ? 0 : after ? muse::indexOf(ms->parts(), after) + 1 : ms->parts().size();
            uint32_t id = newId(made.size());
            while (!id || findPart(ms, String::fromStdString(std::to_string(id)))) {
                ++id;
            }
            made.push_back(addPart(ms, *n.t, nextNumber(ms, n.t->id, gone, coming[n.t->id]), index, keys, id));
        }
        if (const Segment* seg = ms->firstSegment(SegmentType::ChordRest)) {
            created = seg->element(made.front()->startTrack());
        }
    }
    if (!remove.empty()) {
        std::vector<ID> ids;
        for (const Part* p : remove) {
            ids.push_back(p->id());
        }
        EditPart::removeParts(ms, remove);
        const std::vector<Excerpt*> excerpts = ms->excerpts();
        for (Excerpt* e : excerpts) {
            Score* s = e->excerptScore();
            if (!s) {
                continue;
            }
            std::vector<Part*> there;
            for (Part* p : s->parts()) {
                if (muse::contains(ids, p->id())) {
                    there.push_back(p);
                }
            }
            if (muse::contains(ids, e->initialPartId()) || (!there.empty() && there.size() == s->parts().size())) {
                ms->deleteExcerpt(e);
            } else {
                EditPart::removeParts(s, there);
            }
        }
    }
    ScoreOrder o = ms->scoreOrder();
    o.customized = !o.isCustom() && !o.isScoreOrder(ms);
    o.updateInstruments(ms);        // it is written with every instrument there has been when the score was saved
    EditPart::setScoreOrder(ms, o);
    ms->setBracketsAndBarlines();
    for (Part* p : ms->parts()) {       // as opening the file does: with 7 signs in a key it isn't left to MuseScore any more
        if (p->preferSharpFlat() != PreferSharpFlat::AUTO || ms->style().styleB(Sid::concertPitch)) {
            continue;
        }
        for (Staff* s : p->staves()) {
            for (const auto& [tick, key] : *s->keyList()) {
                if (std::abs(int(key.key())) > 6 && !p->instrument(Fraction::fromTicks(tick))->transpose().isZero()) {
                    p->setPreferSharpFlat(PreferSharpFlat::NONE);
                }
            }
        }
    }
    return "";
}
}
