// Editing: save, content hash, and commands addressed by element id. See PLAN.md "Sync protocol".
#include "session.h"
#include "instruments.h"
#include "extrafiles.h"

#include <cstdio>
#include <cstring>
#include <algorithm>
#include <exception>
#include <functional>
#include <map>
#include <numeric>
#include <set>
#include <tuple>

#include "global/io/buffer.h"
#include "global/modularity/ioc.h"
#include "global/serialization/json.h"

#include "engraving/dom/accidental.h"
#include "engraving/dom/articulation.h"
#include "engraving/dom/barline.h"
#include "engraving/dom/beam.h"
#include "engraving/dom/system.h"
#include "engraving/dom/page.h"
#include "engraving/dom/clef.h"
#include "engraving/dom/drumset.h"
#include "engraving/dom/dynamic.h"
#include "engraving/dom/part.h"
#include "engraving/dom/pitchspelling.h"
#include "engraving/dom/stafftype.h"
#include "engraving/dom/chord.h"
#include "engraving/dom/excerpt.h"
#include "engraving/dom/factory.h"
#include "engraving/dom/input.h"
#include "engraving/dom/lyrics.h"
#include "engraving/dom/masterscore.h"
#include "engraving/dom/measure.h"
#include "engraving/dom/navigate.h"
#include "engraving/dom/note.h"
#include "engraving/dom/noteval.h"
#include "engraving/dom/rest.h"
#include "engraving/dom/segment.h"
#include "engraving/dom/select.h"
#include "engraving/dom/arpeggio.h"
#include "engraving/dom/glissando.h"
#include "engraving/dom/tremolosinglechord.h"
#include "engraving/dom/hairpin.h"
#include "engraving/dom/expression.h"
#include "engraving/dom/jump.h"
#include "engraving/dom/keysig.h"
#include "engraving/dom/marker.h"
#include "engraving/dom/rehearsalmark.h"
#include "engraving/dom/stafftext.h"
#include "engraving/dom/systemtext.h"
#include "engraving/dom/tempotext.h"
#include "engraving/dom/timesig.h"
#include "engraving/dom/volta.h"
#include "engraving/dom/slur.h"
#include "engraving/dom/spanner.h"
#include "engraving/dom/staff.h"
#include "engraving/dom/tie.h"
#include "engraving/dom/tuplet.h"
#include "engraving/dom/utils.h"
#include "engraving/editing/editproperty.h"
#include "engraving/editing/undo.h"
#include "engraving/editing/editspanner.h"
#include "engraving/engravingproject.h"
#include "engraving/infrastructure/eid.h"
#include "engraving/infrastructure/eidregister.h"
#include "engraving/infrastructure/mscwriter.h"
#include "engraving/rendering/score/paint.h"
#include "draw/bufferedpaintprovider.h"
#include "draw/painter.h"
#include "draw/utils/drawdatajson.h"
#include "engraving/rw/inoutdata.h"
#include "engraving/rw/rwregister.h"
#include "engraving/rw/write/measurewrite.h"
#include "engraving/rw/write/writecontext.h"
#include "engraving/rw/xmlreader.h"
#include "engraving/rw/xmlwriter.h"
#include "engraving/types/typesconv.h"

using namespace mu::engraving;
using namespace muse;

namespace mscz {
static bool s_keepUndoneIds = false;
static int findBarProblems(MasterScore* ms, bool barLines, std::string* problemsOut = nullptr, std::string* barsOut = nullptr);

static uint64_t fnv(const char* p, size_t n, uint64_t h)
{
    for (size_t i = 0; i < n; ++i) {
        h = (h ^ uint8_t(p[i])) * 0x100000001b3ULL;
    }
    return h;
}

// First half of the ids a command creates. FNV alone mixes short strings poorly, so finish with splitmix64.
static uint64_t commandHash(const std::string& id)
{
    uint64_t h = fnv(id.data(), id.size(), 0xcbf29ce484222325ULL);
    h = (h ^ (h >> 30)) * 0xbf58476d1ce4e5b9ULL;
    h = (h ^ (h >> 27)) * 0x94d049bb133111ebULL;
    h ^= h >> 31;
    return h ? h : 1;
}

static std::string okJson(const std::string& more = "") { return "{\"ok\":true" + more + "}"; }

// Messages and ids here are plain ASCII without quotes.
static std::string skippedJson(const std::string& why)
{
    return "{\"ok\":false,\"skipped\":true,\"error\":\"" + why + "\"}";
}

static std::string failJson(const std::string& why) { return "{\"ok\":false,\"error\":\"" + why + "\"}"; }

// The sequence is global, so always put it back to random ids.
struct IdSequence {
    IdSequence(uint64_t first, uint64_t next) { EID::setSequence(first, next); }
    ~IdSequence() { EID::setSequence(0, 0); }
};

// Is this chord or rest still in the score? Deleted elements stay registered while the undo stack holds them.
static bool inScore(const ChordRest* cr)
{
    if (cr->isChord() && toChord(cr)->isGrace()) {
        const EngravingObject* parent = cr->explicitParent();
        if (!parent || !parent->isChord()) {
            return false;
        }
        for (const Chord* g : toChord(parent)->graceNotes()) {
            if (g == cr) {
                return inScore(toChord(parent));
            }
        }
        return false;
    }
    const EngravingObject* parent = cr->explicitParent();
    if (!parent || !parent->isSegment()) {
        return false;
    }
    const Segment* seg = toSegment(parent);
    if (seg->element(cr->track()) != cr || !seg->explicitParent() || !seg->explicitParent()->isMeasure()) {
        return false;
    }
    const Measure* m = seg->measure();
    for (const Segment* s = m->first(); s; s = s->next()) {
        if (s == seg) {
            return cr->score()->tick2measure(m->tick()) == m;
        }
    }
    return false;
}

static bool inScore(const Note* note)
{
    const EngravingObject* parent = note->explicitParent();
    if (!parent || !parent->isChord()) {
        return false;
    }
    for (const Note* n : toChord(parent)->notes()) {
        if (n == note) {
            return inScore(toChord(parent));
        }
    }
    return false;
}

static bool hasPitch(const Chord* chord, int pitch, const Note* except = nullptr)
{
    for (const Note* n : chord->notes()) {
        if (n != except && n->pitch() == pitch) {
            return true;
        }
    }
    return false;
}

// itemFromEID() asserts on unknown ids, which are normal here.
static EngravingObject* findItem(MasterScore* ms, const std::string& id)
{
    // EID::fromStdString doesn't validate: "x_y" in MuseScore's base64 alphabet
    size_t sep = 0;
    for (char c : id) {
        if (c == '_') {
            ++sep;
        } else if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/')) {
            return nullptr;
        }
    }
    if (sep != 1) {
        return nullptr;
    }
    const EID eid = EID::fromStdString(id);
    return eid.isValid() ? ms->eidRegister()->itemFromEID(eid) : nullptr;
}

static std::string idOf(const EngravingObject* o)
{
    const EID eid = o->eid();
    return eid.isValid() ? eid.toStdString() : std::string();
}

bool Session::debugMisplaceSegment()
{
    MasterScore* ms = masterScore();
    for (Measure* m = ms ? ms->firstMeasure() : nullptr; m; m = m->nextMeasure()) {
        for (Segment* s = m->first(SegmentType::ChordRest); s; s = s->next(SegmentType::ChordRest)) {
            if (s->rtick() > Fraction(0, 1) && s->element(0)) {
                s->setRtick(s->rtick() + Fraction(1, 128));
                return true;
            }
        }
    }
    return false;
}

void Session::debugKeepUndoneIds(bool keep) { s_keepUndoneIds = keep; }

void Session::afterLoad(std::shared_ptr<ExtraFiles> extra)
{
    m_extra = extra;
    m_applied.clear();
    m_barProblems = findBarProblems(masterScore(), true);
}

// Beam objects belong to layout: it drops and recreates them, and undo doesn't bring back one that came from
// the file. One that only holds an id says nothing about the music, so it isn't content.
static std::string withoutEmptyBeams(const std::string& xml)
{
    static const std::string open = "<Beam>", close = "</Beam>";
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    for (size_t b; (b = xml.find(open, pos)) != std::string::npos;) {
        size_t p = b + open.size();
        const size_t e = xml.find(close, p);
        if (e == std::string::npos) {
            break;
        }
        bool empty = true;
        while (empty && (p = xml.find('<', p)) < e) {
            empty = xml.compare(p, 5, "<eid>") == 0 || xml.compare(p, 10, "<linkedTo>") == 0;
            p = xml.find('>', xml.find("</", p)) + 1;
        }
        const size_t end = e + close.size();
        if (empty) {
            size_t lineStart = xml.find_last_not_of(" \t", b - 1) + 1;
            out.append(xml, pos, lineStart - pos);
            pos = end < xml.size() && xml[end] == '\n' ? end + 1 : end;
        } else {
            out.append(xml, pos, end - pos);
            pos = end;
        }
    }
    return out.append(xml, pos, std::string::npos);
}

// The same length can be written 6/4 or 3/2, depending on how it was computed.
static std::string withReducedFractions(const std::string& xml)
{
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    while (true) {
        const size_t a = std::min(xml.find("<ticks_f>", pos), xml.find("<fractions>", pos));
        if (a == std::string::npos) {
            return out.append(xml, pos, std::string::npos);
        }
        const size_t v = xml.find('>', a) + 1, e = xml.find('<', v);
        out.append(xml, pos, v - pos);
        int n = 0, d = 0;
        if (std::sscanf(xml.c_str() + v, "%d/%d", &n, &d) == 2 && d > 0) {
            const int g = std::max(1, std::gcd(n, d));
            out += std::to_string(n / g) + "/" + std::to_string(d / g);
        } else {
            out.append(xml, v, e - v);
        }
        pos = e;
    }
}

// Every layout deletes some signs and makes them again with a random id, e.g. the natural at a tied f that shares its
// chord with an f sharp. No command names a sign by its id (setAccidental names the note), so these ids don't count.
static std::string withoutAccidentalIds(const std::string& xml)
{
    static const std::string open = "<Accidental>", close = "</Accidental>";
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    while (true) {
        const size_t a = xml.find(open, pos), b = a == std::string::npos ? a : xml.find(close, a);
        if (b == std::string::npos) {
            return out.append(xml, pos, std::string::npos);
        }
        while (pos < b) {
            const size_t end = std::min(xml.find('\n', pos), b - 1) + 1;
            const size_t id = pos < a ? std::string::npos : xml.find("<eid>", pos);
            if (id >= end) {
                out.append(xml, pos, end - pos);
            }
            pos = end;
        }
    }
}

// Lines are saved with a length of their own when there is no note or rest at their end. That depends on empty segments
// that earlier edits left; where the line ends is saved apart from it. (In figured bass <ticks> is the only length.)
static std::string withoutLineTicks(const std::string& xml)
{
    static const std::string open = "<ticks>", close = "</ticks>";
    const bool figuredBass = xml.find("<FiguredBass>") != std::string::npos;
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    while (true) {
        const size_t a = xml.find(open, pos), b = a == std::string::npos ? a : xml.find(close, a);
        if (b == std::string::npos) {
            return out.append(xml, pos, std::string::npos);
        }
        const size_t fb = figuredBass ? xml.rfind("<FiguredBass>", a) : std::string::npos, fbEnd = figuredBass ? xml.rfind("</FiguredBass>", a) : fb;
        if (fb != std::string::npos && (fbEnd == std::string::npos || fbEnd < fb)) {
            out.append(xml, pos, b + close.size() - pos);
            pos = b + close.size();
        } else {
            const size_t line = xml.rfind('\n', a);
            out.append(xml, pos, (line == std::string::npos || line < pos ? a : line) - pos);
            pos = b + close.size();
        }
    }
}

// The pieces of a line, one per system, with their offsets: layout sometimes keeps a piece that an earlier layout needed.
// They are saved, but no command changes them, so they don't count when scores are compared.
static std::string withoutLinePieces(const std::string& xml)
{
    static const std::string open = "<Segment>", close = "</Segment>";
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    for (size_t a = xml.find(open); a != std::string::npos; a = xml.find(open, pos)) {
        out.append(xml, pos, a - pos);
        pos = xml.find(close, a) + close.size();
        pos = std::min(xml.find('<', pos), xml.size());
    }
    return out.append(xml, pos, std::string::npos);
}

// The reader turns around marks of one kind on one chord (two staccatos, say) each time, so their order means nothing.
static std::string withSortedArticulations(const std::string& xml)
{
    static const std::string open = "<Articulation>", close = "</Articulation>";
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    for (size_t a = xml.find(open); a != std::string::npos; a = xml.find(open, pos)) {
        out.append(xml, pos, a - pos);
        std::vector<std::string> marks;
        std::string gap;
        for (;;) {
            const size_t e = xml.find(close, a) + close.size();
            marks.push_back(xml.substr(a, e - a));
            pos = e;
            const size_t next = xml.find_first_not_of(" \n", e);
            if (next == std::string::npos || xml.compare(next, open.size(), open) != 0) {
                break;
            }
            gap = xml.substr(e, next - e);
            a = next;
        }
        auto kind = [](const std::string& m) {
            const size_t k = m.find("<subtype>");
            return k == std::string::npos ? std::string() : m.substr(k, m.find("</subtype>") - k);
        };
        for (size_t i = 0; i < marks.size();) {
            size_t j = i + 1;
            while (j < marks.size() && kind(marks[j]) == kind(marks[i])) {
                ++j;
            }
            std::sort(marks.begin() + i, marks.begin() + j);
            i = j;
        }
        for (size_t i = 0; i < marks.size(); ++i) {
            out += (i ? gap : "") + marks[i];
        }
    }
    return out.append(xml, pos, std::string::npos);
}

// Slurs and lines that start at the same tick are written, laid out and played in the order they were added, and that is
// another one after an undo or after opening the file. So every copy keeps them in the same order.
void Session::sortLines(MasterScore* ms)
{
    for (Score* s : ms->scoreList()) {
        std::vector<std::pair<std::string, Spanner*> > lines;
        for (const auto& entry : s->spanner()) {
            lines.push_back({ entry.second->eid().isValid() ? entry.second->eid().toStdString() : "", entry.second });
        }
        auto key = [](const std::pair<std::string, Spanner*>& l) {
            const Spanner* sp = l.second;
            return std::make_tuple(sp->tick(), sp->track(), sp->tick2(), sp->effectiveTrack2(), int(sp->type()), l.first);
        };
        auto before = [&](const auto& a, const auto& b) { return key(a) < key(b); };
        if (std::is_sorted(lines.begin(), lines.end(), before)) {
            continue;
        }
        std::stable_sort(lines.begin(), lines.end(), before);
        SpannerMap& map = s->spannerMap();
        map.clear();
        for (const auto& l : lines) {
            map.addSpanner(l.second);
        }
    }
}

// Gives every new element in the bars from t0 to t1 its id, in file order, by writing those bars to nowhere.
// An element missed here gets a random id at the next save, which the replay tests catch.
static void assignIds(MasterScore* ms, const Fraction& t0, const Fraction& t1)
{
    ByteArray data;
    io::Buffer buf(&data);
    buf.open(io::IODevice::ReadWrite);
    XmlWriter xml(&buf);
    auto add = [&](Score* s) {
        // Slurs and lines can reach far beyond these bars, and deleting a bar replaces the slurs over it.
        std::vector<Spanner*> spanners;
        for (const auto& entry : s->spanner()) {
            if (!entry.second->generated() && !entry.second->eid().isValid()) {
                spanners.push_back(entry.second);
            }
        }
        std::sort(spanners.begin(), spanners.end(), [](const Spanner* a, const Spanner* b) {
            return std::make_tuple(a->tick(), a->track(), a->tick2(), a->track2(), int(a->type()))
                   < std::make_tuple(b->tick(), b->track(), b->tick2(), b->track2(), int(b->type()));
        });
        for (const Spanner* sp : spanners) {
            sp->assignNewEID();
        }
        write::WriteContext ctx(s);
        for (staff_idx_t staff = 0; staff < s->nstaves(); ++staff) {
            const Measure* from = s->tick2measure(std::min(t0, s->lastMeasure()->tick()));
            const Measure* to = s->tick2measure(std::min(t1, s->lastMeasure()->tick()));
            // a bar of slack on both sides: signatures, ties and bar lines may have changed next door
            from = from->prevMeasure() ? from->prevMeasure() : from;
            to = to->nextMeasure() ? to->nextMeasure() : to;
            for (const Measure* m = from; m && m->tick() <= to->tick(); m = m->nextMeasure()) {
                write::MeasureWrite::writeMeasure(m, xml, ctx, staff, staff == 0, false);
            }
            // Layout makes and drops the bars that stand for multi-measure rests, anywhere in the score.
            if (s->style().styleB(Sid::createMultiMeasureRests)) {
                for (const Measure* m = s->firstMeasure(); m; m = m->nextMeasure()) {
                    if (const Measure* mm = m->mmRest()) {
                        write::MeasureWrite::writeMeasure(mm, xml, ctx, staff, staff == 0, false);
                    }
                }
            }
        }
    };
    add(ms);
    for (Excerpt* e : ms->excerpts()) {
        if (Score* s = e->excerptScore(); s && s != ms) {
            add(s);
        }
    }
}

// Formatting without text is written as <i></i> or <i/>, depending on whether the text was laid out before it was read.
static std::string withShortEmptyTags(const std::string& xml)
{
    std::string out;
    out.reserve(xml.size());
    size_t pos = 0;
    for (size_t at = xml.find("></"); at != std::string::npos; at = xml.find("></", at + 1)) {
        const size_t open = xml.rfind('<', at), end = xml.find('>', at + 3);
        if (open == std::string::npos || open < pos || end == std::string::npos) {
            continue;
        }
        const std::string tag = xml.substr(at + 3, end - at - 3);
        const char next = xml[open + 1 + tag.size()];
        if (xml[at - 1] != '/' && xml.compare(open + 1, tag.size(), tag) == 0 && (next == '>' || next == ' ')) {
            out.append(xml, pos, at - pos).append("/>");
            pos = end + 1;
        }
    }
    return out.append(xml, pos, std::string::npos);
}

namespace {
// Files and hashes are made from pages, whatever view is on: MuseScore writes the view into the score, and the pieces of lines
// depend on the systems. The caller lays the score out; afterwards it is laid out for the view again.
struct InPages {
    Session* session; MasterScore* ms; bool line, layout;
    InPages(Session* s, MasterScore* m, bool l = true) : session(s), ms(m), line(m->lineMode()), layout(l)
    {
        if (line) {
            ms->setLayoutMode(LayoutMode::PAGE);
        }
    }
    ~InPages()
    {
        if (line) {
            ms->setLayoutMode(LayoutMode::LINE);
            if (layout) {
                session->relayout();
            }
        }
    }
};
}

std::string Session::contentXml()
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return "";
    }
    const InPages pages(this, ms);
    sortLines(masterScore());
    relayout();     // the pieces of lines are content, but depend on how the score was laid out before
    std::string out;
    rw::WriteInOutData io(ms);
    auto add = [&](Score* s) {
        for (bool style : { true, false }) {
            ByteArray data;
            io::Buffer buf(&data);
            buf.open(io::IODevice::ReadWrite);
            if (style) {
                s->style().write(&buf);
            } else {
                rw::RWRegister::writer(s->iocContext())->writeScore(s, &buf, &io);
            }
            out.append(data.constChar(), data.size());
        }
    };
    add(ms);
    for (Excerpt* e : ms->excerpts()) {
        if (Score* s = e->excerptScore(); s && s != ms) {
            add(s);
        }
    }
    return withShortEmptyTags(withSortedArticulations(withReducedFractions(withoutEmptyBeams(withoutLinePieces(withoutLineTicks(withoutAccidentalIds(out)))))));
}

std::string Session::contentHash()
{
    const std::string xml = contentXml();
    const uint64_t a = fnv(xml.data(), xml.size(), 0xcbf29ce484222325ULL);
    const uint64_t b = fnv(xml.data(), xml.size(), 0x84222325cbf29ce4ULL);
    char s[33];
    std::snprintf(s, sizeof s, "%016llx%016llx", (unsigned long long)a, (unsigned long long)b);
    return s;
}

// The same for two scores with the same music, whichever edits made it: without ids, and without the order in which things in
// one bar are written. Only to be compared, by undo. Leaves out what is slow and says nothing more: parts (they follow
// the score), the style, and a fresh layout (it only matters for the pieces of lines).
std::string Session::musicHash()
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return "";
    }
    const InPages pages(this, ms, false);
    ByteArray data;
    {
        io::Buffer buf(&data);
        buf.open(io::IODevice::ReadWrite);
        rw::WriteInOutData io(ms);
        rw::RWRegister::writer(ms->iocContext())->writeScore(ms, &buf, &io);
    }
    const std::string xml = withReducedFractions(withoutEmptyBeams(withoutLinePieces(withoutLineTicks(withoutAccidentalIds(std::string(data.constChar(), data.size()))))));
    uint64_t sum = 0, place = 0, bar = 0, staff = 0;
    for (size_t pos = 0; pos < xml.size();) {
        size_t end = xml.find('\n', pos);
        end = end == std::string::npos ? xml.size() : end;
        size_t a = pos;
        while (a < end && xml[a] == ' ') {
            ++a;
        }
        pos = end + 1;
        auto is = [&](const char* tag) { return xml.compare(a, std::strlen(tag), tag) == 0; };
        if (is("<eid>") || is("<linkedTo>")) {
            continue;
        }
        if (is("<Staff ") || is("<Staff>")) {
            ++staff;
            bar = 0;
        } else if (is("<Measure ") || is("<Measure>")) {
            ++bar;
        }
        place = (staff << 32 | bar) * 0x9e3779b97f4a7c15ULL;
        sum += fnv(xml.data() + a, end - a, 0xcbf29ce484222325ULL ^ place);
    }
    char s[17];
    std::snprintf(s, sizeof s, "%016llx", (unsigned long long)sum);
    return s;
}

std::string Session::save(const std::string& path)
{
    try {
        if (!masterScore()) {
            return failJson("save: no score");
        }
        const InPages pages(this, masterScore());
        sortLines(masterScore());
        relayout();     // as contentXml()
        ByteArray data;
        io::Buffer buf(&data);
        MscWriter::Params p;
        p.device = &buf;
        p.filePath = io::path_t(path);
        p.mainFileName = u"score.mscx";
        p.mode = MscIoMode::Zip;
        {
            MscWriter writer(p);
            if (Ret r = writer.open(); !r) {
                return failJson("save: cannot open writer");
            }
            if (!m_project->writeMscz(writer, false)) {
                return failJson("save: writing failed");
            }
            if (m_extra) {
                if (!m_extra->audioSettings.empty()) {
                    writer.writeAudioSettingsJsonFile(m_extra->audioSettings);
                }
                if (!m_extra->viewSettings.empty()) {
                    writer.writeViewSettingsJsonFile(m_extra->viewSettings);
                }
                if (!m_extra->thumbnail.empty()) {
                    writer.writeThumbnailFile(m_extra->thumbnail);
                }
            }
            writer.close();
            if (writer.hasError()) {
                return failJson("save: writer error");
            }
        }
        std::FILE* f = std::fopen(path.c_str(), "wb");
        if (!f) {
            return failJson("save: cannot create file");
        }
        const size_t n = std::fwrite(data.constData(), 1, data.size(), f);
        if (std::fclose(f) != 0 || n != data.size()) {
            return failJson("save: short write");
        }
        return okJson(",\"bytes\":" + std::to_string(n));
    } catch (const std::exception& e) {
        return failJson("save: exception");
    }
}

std::string Session::listNotes()
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return failJson("listNotes: no score");
    }
    std::string o = ",\"items\":[";
    bool first = true;
    auto add = [&](const EngravingItem* e, const char* type, const Measure* m, const Segment* s, int pitch) {
        o += first ? "" : ",";
        first = false;
        o += "{\"id\":\"" + idOf(e) + "\",\"type\":\"" + type + "\",\"measure\":" + std::to_string(m->no())
             + ",\"tick\":" + std::to_string(s->tick().ticks()) + ",\"staff\":" + std::to_string(e->track() / VOICES)
             + ",\"voice\":" + std::to_string(e->track() % VOICES);
        const ChordRest* cr = e->isNote() ? toNote(e)->chord() : toChordRest(e);
        o += ",\"length\":\"" + cr->actualTicks().reduced().toString().toStdString() + "\"";
        if (pitch >= 0) {
            o += ",\"pitch\":" + std::to_string(pitch);
            if (toNote(e)->tieFor()) {
                o += ",\"tied\":true";
                const Note* end = toNote(e)->tieFor()->endNote();
                if (end && end->chord()->isGrace()) {
                    o += ",\"tiedToGrace\":true";      // grace notes are not listed
                }
            }
        }
        o += "}";
    };
    for (const Measure* m = ms->firstMeasure(); m; m = m->nextMeasure()) {
        for (const Segment* s = m->first(SegmentType::ChordRest); s; s = s->next(SegmentType::ChordRest)) {
            for (track_idx_t t = 0; t < ms->ntracks(); ++t) {
                const EngravingItem* e = s->element(t);
                if (e && e->isRest() && toRest(e)->isGap()) {
                    continue;   // filler: neither drawn nor saved, so it has no id
                }
                if (e && e->isRest()) {
                    add(e, "rest", m, s, -1);
                } else if (e && e->isChord()) {
                    add(e, "chord", m, s, -1);
                    for (const Note* n : toChord(e)->notes()) {
                        add(n, "note", m, s, n->pitch());
                    }
                }
            }
        }
    }
    return okJson(o + "]");
}

static const char* staffKind(const Staff* staff, const Fraction& tick)
{
    return staff->staffType(tick)->group() == StaffGroup::TAB ? "tab"
           : staff->part()->instrument(tick)->useDrumset() ? "drums" : "notes";
}

static const std::map<std::string, AccidentalType> ACCIDENTALS = {
    { "none", AccidentalType::NONE }, { "natural", AccidentalType::NATURAL }, { "sharp", AccidentalType::SHARP },
    { "flat", AccidentalType::FLAT }, { "sharp2", AccidentalType::SHARP2 }, { "flat2", AccidentalType::FLAT2 },
};

// A note or rest as the editor needs it: where it is drawn (page-local, engraving units) and what it is.
// The marks that have a key on desktop. Any other articulation is left as it is.
struct Mark { const char* name; SymId sym; bool (Articulation::* is)() const; };
static const Mark MARKS[] = {
    { "staccato", SymId::articStaccatoAbove, &Articulation::isStaccato },
    { "tenuto", SymId::articTenutoAbove, &Articulation::isTenuto },
    { "marcato", SymId::articMarcatoAbove, &Articulation::isMarcato },
    { "accent", SymId::articAccentAbove, &Articulation::isAccent },
};

static bool hasMark(const Chord* c, const Mark& mark)
{
    for (const Articulation* a : c->articulations()) {
        if ((a->*mark.is)()) {
            return true;
        }
    }
    return false;
}

static std::string quotedMarks(const std::function<bool(const Mark&)>& has)
{
    std::string out;
    for (const Mark& m : MARKS) {
        if (has(m)) {
            out += (out.empty() ? "\"" : ",\"") + std::string(m.name) + "\"";
        }
    }
    return "[" + out + "]";
}

static Dynamic* dynamicAt(const ChordRest* cr, bool hidden);

static std::string noteJson(const MasterScore* ms, const EngravingItem* e)
{
    const Note* n = e->isNote() ? toNote(e) : nullptr;
    const ChordRest* cr = n ? n->chord() : toChordRest(e);
    const EngravingObject* page = e->findAncestor(ElementType::PAGE);
    int no = -1;
    for (size_t i = 0; i < ms->pages().size(); ++i) {
        if (static_cast<const EngravingObject*>(ms->pages().at(i)) == page) {
            no = int(i);
        }
    }
    if (no < 0) {
        return failJson("not on a page");
    }
    std::string accidental = "none";
    for (const auto& a : ACCIDENTALS) {
        if (n && n->accidental() && n->accidental()->accidentalType() == a.second) {
            accidental = a.first;
        }
    }
    const RectF r = e->pageBoundingRect();
    char box[160];
    std::snprintf(box, sizeof(box), ",\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f", r.x(), r.y(), r.width(), r.height());
    // the written length, without dots; a whole-bar rest counts as the length of its bar
    TDuration d = cr->durationType();
    if (d.isMeasure()) {
        d = TDuration(cr->ticks());
    }
    const int dots = d.dots();
    d.setDots(0);
    const Dynamic* dyn = dynamicAt(cr, false);
    const std::string marks = (n ? ",\"marks\":" + quotedMarks([&](const Mark& m) { return hasMark(n->chord(), m); }) : std::string())
                              + (dyn ? std::string(",\"dynamic\":\"") + TConv::toXml(dyn->dynamicType()).ascii() + "\"" : std::string());
    return okJson(marks + ",\"id\":\"" + idOf(e) + "\",\"type\":\"" + (n ? "note" : "rest") + "\",\"pitch\":" + std::to_string(n ? n->pitch() : -1)
                  + ",\"bar\":" + std::to_string(cr->measure()->no() + 1) + ",\"staff\":" + std::to_string(cr->staffIdx())
                  + ",\"voice\":" + std::to_string(cr->voice()) + ",\"tick\":" + std::to_string(cr->tick().ticks())
                  + ",\"base\":\"" + d.ticks().toString().toStdString() + "\",\"dots\":" + std::to_string(dots)
                  + (cr->durationType().isMeasure() ? ",\"wholeBar\":true" : "") + ",\"grace\":" + (cr->isGrace() ? "true" : "false") + ",\"accidental\":\"" + accidental
                  + "\",\"staffKind\":\"" + staffKind(cr->staff(), cr->tick()) + "\",\"page\":" + std::to_string(no) + (n && n->tieFor() ? ",\"tied\":true" : "") + box);
}

std::string Session::noteInfo(const std::string& id)
{
    MasterScore* ms = masterScore();
    const EngravingObject* o = ms ? findItem(ms, id) : nullptr;
    if (o && o->isNote() && inScore(toNote(o))) {
        return noteJson(ms, toNote(o));
    }
    if (o && o->isChord() && inScore(toChord(o))) {
        return noteJson(ms, toChord(o)->upNote());
    }
    if (o && o->isRest() && !toRest(o)->isGap() && inScore(toRest(o))) {
        return noteJson(ms, toRest(o));
    }
    return failJson("no such note");
}

std::string Session::commandId(const std::string& id)
{
    IdSequence seq(commandHash(id), 0);
    return EID::newUnique().toStdString();
}

std::string Session::noteAt(int page, double x, double y)
{
    MasterScore* ms = masterScore();
    if (!ms || page < 0 || page >= int(ms->npages())) {
        return failJson("noteAt: no such page");
    }
    const double reach = 0.4 * ms->style().spatium();     // around the note head
    const EngravingItem* best = nullptr;
    double bestD = 1e18;
    auto look = [&](const EngravingItem* n) {
        if (!n->visible()) {
            return;
        }
        const RectF r = n->pageBoundingRect();
        if (x < r.left() - reach || x > r.right() + reach || y < r.top() - reach || y > r.bottom() + reach) {
            return;
        }
        const double dx = x - (r.left() + r.right()) / 2, dy = y - (r.top() + r.bottom()) / 2;
        if (dx * dx + dy * dy < bestD) {
            bestD = dx * dx + dy * dy;
            best = n;
        }
    };
    auto consider = [&](const Chord* c) {
        for (const Note* n : c->notes()) {
            look(n);
        }
    };
    for (const System* sys : ms->pages().at(page)->systems()) {
        for (const MeasureBase* mb : sys->measures()) {
            if (!mb->isMeasure()) {
                continue;
            }
            for (const Segment* s = toMeasure(mb)->first(SegmentType::ChordRest); s; s = s->next(SegmentType::ChordRest)) {
                for (track_idx_t t = 0; t < ms->ntracks(); ++t) {
                    const EngravingItem* e = s->element(t);
                    if (e && e->isRest() && !toRest(e)->isGap() && ms->staff(t / VOICES)->show()) {
                        look(e);
                    }
                    if (!e || !e->isChord() || !ms->staff(t / VOICES)->show()) {
                        continue;
                    }
                    consider(toChord(e));
                    for (const Chord* g : toChord(e)->graceNotes()) {
                        consider(g);
                    }
                }
            }
        }
    }
    return best ? noteJson(ms, best) : failJson("no note here");
}

static Fraction parseOffset(const std::string& s)
{
    int n = 0, d = 0;
    return std::sscanf(s.c_str(), "%d/%d", &n, &d) == 2 && d > 0 ? Fraction(n, d) : Fraction(0, 1);
}

// A place in one voice where a note or rest can start.
struct Place {
    Segment* seg = nullptr;
    track_idx_t track = 0;
    ChordRest* cr = nullptr;    // what starts there; null: nothing yet, in voices 2 to 4
    explicit operator bool() const { return seg; }
};

// The place in this voice at a segment. None if something from before still sounds there, or if voice 1 has nothing.
static Place placeIn(Segment* seg, track_idx_t track)
{
    Place p;
    if (!seg) {
        return p;
    }
    EngravingItem* e = seg->element(track);
    if (e && !(e->isRest() && toRest(e)->isGap())) {
        p.cr = toChordRest(e);
    } else if (track % VOICES == 0) {
        return p;
    } else {
        for (Segment* s = seg->prev(SegmentType::ChordRest); s; s = s->prev(SegmentType::ChordRest)) {
            EngravingItem* before = s->element(track);
            if (before && !(before->isRest() && toRest(before)->isGap())) {
                if (toChordRest(before)->endTick() > seg->tick()) {
                    return p;
                }
                break;
            }
        }
    }
    p.seg = seg;
    p.track = track;
    return p;
}

// What starts `offset` (may be negative) after the start of `target`, a note, chord or rest, in its voice or another.
// Typing goes faster than the server's answers, and of the ids an unconfirmed command creates only the first is a safe
// target. So the next note is addressed as "this far after the note I just entered".
static Place findPlace(MasterScore* ms, const std::string& target, const Fraction& offset, int voice)
{
    EngravingObject* o = findItem(ms, target);
    ChordRest* cr = nullptr;
    if (o && o->isNote()) {
        cr = inScore(toNote(o)) ? toNote(o)->chord() : nullptr;
    } else if (o && (o->isChord() || (o->isRest() && !toRest(o)->isGap())) && inScore(toChordRest(o))) {
        cr = toChordRest(o);
    }
    if (!cr) {
        return {};
    }
    const track_idx_t track = voice < 0 ? cr->track() : track2staff(cr->track()) * VOICES + voice;
    if (offset.isZero() && track == cr->track()) {
        Place p;                                     // also a grace note, which its segment doesn't list
        p.seg = cr->segment();
        p.track = track;
        p.cr = cr;
        return p;
    }
    const Fraction tick = cr->tick() + offset;
    return placeIn(tick < Fraction(0, 1) ? nullptr : ms->tick2segment(tick, true, SegmentType::ChordRest), track);
}

// Where the entry cursor stands: a box over the staff (page-local), and what is there.
static std::string placeJson(const MasterScore* ms, const Place& p, const Fraction& offset)
{
    const staff_idx_t st = track2staff(p.track);
    const ChordRest* at = p.cr;       // the element that names the place: with an empty voice, one of another voice
    for (track_idx_t t = st * VOICES; !at && t < (st + 1) * VOICES; ++t) {
        const EngravingItem* e = p.seg->element(t);
        at = e && !(e->isRest() && toRest(e)->isGap()) ? toChordRest(e) : nullptr;
    }
    if (!at) {
        return failJson("no such place");
    }
    const Fraction tick = p.seg->tick();
    // the room up to the end of the score, in written lengths: those of a tuplet last less long
    Fraction room = ms->lastMeasure()->endTick() - tick;
    if (const Tuplet* t = p.cr ? p.cr->tuplet() : nullptr) {
        while (t->tuplet()) {
            t = t->tuplet();
        }
        const Fraction inside = t->tick() + t->ticks() - tick;
        room += inside * (p.cr->ticks() / p.cr->actualTicks()) - inside;
    }
    const Measure* m = p.seg->measure();
    const System* sys = m->system();
    int page = -1;
    for (size_t i = 0; i < ms->pages().size(); ++i) {
        page = sys && ms->pages().at(i) == sys->page() ? int(i) : page;
    }
    char box[200] = "";
    if (page >= 0 && st < sys->staves().size()) {
        const double sp = ms->style().spatium();
        const double x = p.seg->pagePos().x(), y = sys->staffYpage(st), h = sys->staff(st)->bbox().height();
        std::snprintf(box, sizeof(box), ",\"page\":%d,\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f", page, x - 0.3 * sp, y - sp, 1.8 * sp, h + 2 * sp);
    }
    return okJson(",\"id\":\"" + idOf(at) + "\",\"offset\":\"" + offset.reduced().toString().toStdString()
                  + "\",\"type\":\"" + (!p.cr ? "empty" : p.cr->isRest() ? "rest" : "chord") + "\",\"tick\":" + std::to_string(tick.ticks())
                  + ",\"track\":" + std::to_string(p.track) + ",\"bar\":" + std::to_string(m->no() + 1)
                  + ",\"staffKind\":\"" + staffKind(ms->staff(st), tick) + "\",\"room\":\""
                  + room.reduced().toString().toStdString() + "\"" + box);
}

std::string Session::placeInfo(const std::string& target, const std::string& offset, int move, int voice)
{
    MasterScore* ms = masterScore();
    if (!ms || voice >= int(VOICES)) {
        return failJson("no such place");
    }
    const Fraction off = parseOffset(offset);
    Place p = findPlace(ms, target, off, voice);
    if (!p) {
        const Place from = findPlace(ms, target, Fraction(0, 1), -1);
        const bool atEnd = from && from.seg->tick() + off >= ms->lastMeasure()->endTick();
        if (atEnd && move < 0) {    // back from behind the last note
            const track_idx_t track = voice < 0 ? from.track : track2staff(from.track) * VOICES + voice;
            Place last;
            for (Segment* s = ms->lastSegment(); s && !last; s = s->prev1(SegmentType::ChordRest)) {
                last = s->isChordRestType() ? placeIn(s, track) : Place();
            }
            if (last) {
                return placeJson(ms, last, last.seg->tick() - from.seg->tick());
            }
        }
        return atEnd ? "{\"ok\":false,\"end\":true}" : failJson("no such place");
    }
    const Fraction start = p.seg->tick() - off;
    if (move) {
        Place next;
        for (Segment* s = p.seg; s && !next;) {
            s = move > 0 ? s->next1(SegmentType::ChordRest) : s->prev1(SegmentType::ChordRest);
            next = placeIn(s, p.track);
            // an empty voice steps along with the staff's other voices
            if (next && !next.cr) {
                bool any = false;
                for (track_idx_t t = track2staff(p.track) * VOICES; t < (track2staff(p.track) + 1) * VOICES; ++t) {
                    const EngravingItem* e = s->element(t);
                    any |= e && !(e->isRest() && toRest(e)->isGap());
                }
                next = any ? next : Place();
            }
        }
        if (!next) {
            return "{\"ok\":false,\"edge\":true}";
        }
        p = next;
    }
    return placeJson(ms, p, p.seg->tick() - start);
}

std::string Session::placeAt(int tick, int track)
{
    MasterScore* ms = masterScore();
    if (!ms || tick < 0 || track < 0 || track >= int(ms->ntracks())) {
        return failJson("no such place");
    }
    Place best;     // starts there, or sounds there
    Measure* m = ms->tick2measure(Fraction::fromTicks(tick));
    for (Segment* s = m ? m->first(SegmentType::ChordRest) : nullptr; s; s = s->next(SegmentType::ChordRest)) {
        const Place p = placeIn(s, track);
        if (p && (p.cr || s->tick().ticks() == tick) && (!best || s->tick().ticks() <= tick)) {
            best = p;
        }
    }
    return best ? placeJson(ms, best, Fraction(0, 1)) : failJson("no such place");
}

std::string Session::pitchFor(const std::string& target, const std::string& offset, int step, bool above, int voice, const std::string& accidental)
{
    MasterScore* ms = masterScore();
    const Place place = ms && voice < int(VOICES) ? findPlace(ms, target, parseOffset(offset), voice) : Place();
    const auto acc = ACCIDENTALS.find(accidental);
    if (!place || step < 0 || step > 6 || acc == ACCIDENTALS.end()) {
        return failJson("no such place");
    }
    const ChordRest* cr = place.cr;
    const Staff* staff = ms->staff(track2staff(place.track));
    const Fraction tick = place.seg->tick();
    if (std::string(staffKind(staff, tick)) != "notes") {
        return failJson("only for pitched notes on a normal staff");
    }
    // Steps count staff positions from C-1, as written. Start from the note before, else the one here, else the middle line.
    auto stepOf = [](const Note* n) { return absStep(n->line(), n->staff()->clef(n->chord()->tick())); };
    const ClefType clef = staff->clef(tick);
    int near = absStep(4, clef);
    const Chord* ref = above && cr && cr->isChord() ? toChord(cr) : nullptr;
    for (const Segment* s = place.seg->prev1(SegmentType::ChordRest); s && !ref; s = s->prev1(SegmentType::ChordRest)) {
        const EngravingItem* e = s->element(place.track);
        ref = e && e->isChord() ? toChord(e) : nullptr;
    }
    if (!ref && cr && cr->isChord()) {
        ref = toChord(cr);
    }
    if (ref) {
        near = stepOf(ref->upNote());
    }
    int abs = near - ((near - step) % 7 + 7) % 7;      // at or below
    if (above ? abs <= near : near - abs > 3) {
        abs += 7;
    }
    Position pos;
    pos.segment = place.seg;
    pos.staffIdx = track2staff(place.track);
    pos.line = relStep(abs, clef);
    bool error = false;
    const NoteVal v = ms->noteValForPosition(pos, acc->second, error);    // key signature and earlier accidentals
    if (error || !pitchIsValid(v.pitch)) {
        return failJson("out of range");
    }
    return okJson(",\"pitch\":" + std::to_string(v.pitch) + ",\"tpc\":" + std::to_string(v.tpc1));
}

// Shared by checkBars() and the guard in applyCommand(). `barLines`: also check bar lines, which layout places,
// so they can lag behind in the middle of a command.
static int findBarProblems(MasterScore* ms, bool barLines, std::string* problemsOut, std::string* barsOut)
{
    std::string problems, bars;
    int count = 0;
    auto str = [](const Fraction& f) { return f.toString().toStdString(); };
    size_t scoreNo = 0;
    for (Score* s : ms->scoreList()) {
        auto bad = [&](const Measure* m, const std::string& what) {
            if (++count <= 20) {
                problems += std::string(problems.empty() ? "" : ",") + "\"score " + std::to_string(scoreNo) + " bar "
                            + std::to_string(m->no() + 1) + ": " + what + "\"";
            }
        };
        Fraction expected(0, 1);
        for (const MeasureBase* mb = s->first(); mb; mb = mb->next()) {
            if (!mb->isMeasure()) {
                continue;
            }
            const Measure* m = toMeasure(mb);
            const Fraction len = m->ticks(), end = m->endTick();
            if (m->tick() != expected) {
                bad(m, "starts at " + str(m->tick()) + ", previous bar ends at " + str(expected));
            }
            if (s->tick2measure(m->tick()) != m) {
                bad(m, "not found at its own tick");
            }
            expected = end;

            std::vector<Fraction> filled(s->ntracks(), m->tick());
            Fraction prev = m->tick();
            int endBarLine = -1;
            for (const Segment* seg = m->first(); seg; seg = seg->next()) {
                const Fraction t = seg->tick();
                if (seg->measure() != m || t < m->tick() || t > end) {
                    bad(m, "segment at " + str(t) + " is outside the bar");
                }
                if (t < prev) {
                    bad(m, "segments out of order at " + str(t));
                }
                prev = t;
                if (barLines && seg->isEndBarLineType()) {
                    if (t != end) {
                        bad(m, "bar line at " + str(t) + ", bar ends at " + str(end));
                    }
                    if (const EngravingItem* e = seg->element(0); e && e->isBarLine()) {
                        // 0: automatic. Layout picks those, e.g. double before a key change that starts a new system.
                        endBarLine = e->generated() ? 0 : int(toBarLine(e)->barLineType());
                    }
                }
                if (!seg->isChordRestType()) {
                    continue;
                }
                for (track_idx_t tr = 0; tr < s->ntracks(); ++tr) {
                    const EngravingItem* e = seg->element(tr);
                    if (!e || !e->isChordRest()) {
                        continue;
                    }
                    const ChordRest* cr = toChordRest(e);
                    const std::string where = " in staff " + std::to_string(tr / VOICES + 1) + " voice "
                                              + std::to_string(tr % VOICES + 1) + " at " + str(t);
                    if (cr->measure() != m || cr->track() != tr) {
                        bad(m, "element belongs elsewhere" + where);
                    }
                    if (t < filled[tr]) {
                        bad(m, "overlap" + where);
                    } else if (t > filled[tr] && tr % VOICES == 0) {
                        bad(m, "gap" + where);
                    }
                    filled[tr] = t + cr->actualTicks();
                    if (filled[tr] > end) {
                        bad(m, "runs past the bar" + where);
                    }
                }
            }
            for (track_idx_t tr = 0; tr < s->ntracks(); tr += VOICES) {
                if (filled[tr] != end) {
                    bad(m, "staff " + std::to_string(tr / VOICES + 1) + " is filled to " + str(filled[tr]) + ", bar ends at " + str(end));
                }
            }
            if (barsOut && s == ms) {
                bars += std::string(bars.empty() ? "" : ",") + "[\"" + idOf(m) + "\"," + std::to_string(m->tick().ticks()) + ",\"" + str(len)
                        + "\",\"" + str(m->timesig()) + "\"," + std::to_string(endBarLine) + "]";
            }
        }
        ++scoreNo;
    }
    if (problemsOut) {
        *problemsOut = problems;
    }
    if (barsOut) {
        *barsOut = bars;
    }
    return count;
}

std::string Session::checkBars()
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return failJson("checkBars: no score");
    }
    std::string problems, bars;
    const int count = findBarProblems(ms, true, &problems, &bars);
    return okJson(",\"count\":" + std::to_string(count) + ",\"problems\":[" + problems + "],\"bars\":[" + bars + "]");
}

// The hyphens and lines behind syllables are made by layout and belong to their syllable. When its note is replaced, the
// line stays behind, unseen, and pushes the staves further apart with every layout. Layout makes new ones where needed.
// A line also points at the chords at its ends, and those at the line. A chord of an undone command is freed, so this must
// run after every command and every undo while the old chords still exist: a line may never point outside the score.
enum class LyricLines { All, Stale, StaleOrFlagged };
static void dropLyricLines(MasterScore* ms, LyricLines which)
{
    auto gone = [](const EngravingItem* e) { return e && e->isChordRest() && !inScore(toChordRest(e)); };
    for (Score* s : ms->scoreList()) {
        const std::set<Spanner*> lines = s->unmanagedSpanners();
        for (Spanner* sp : lines) {
            if (!sp->isLyricsLine() || toLyricsLine(sp)->isPartialLyricsLine()) {
                continue;
            }
            Lyrics* l = toLyricsLine(sp)->lyrics();
            const ChordRest* cr = l && l->explicitParent() && l->explicitParent()->isChordRest() ? l->chordRest() : nullptr;
            const bool alone = !cr || !inScore(cr) || std::find(cr->lyrics().begin(), cr->lyrics().end(), l) == cr->lyrics().end();
            const Lyrics* next = toLyricsLine(sp)->nextLyrics();
            const ChordRest* nextCr = next && next->explicitParent() && next->explicitParent()->isChordRest() ? next->chordRest() : nullptr;
            const bool nextGone = next && (!nextCr || !inScore(nextCr)
                                           || std::find(nextCr->lyrics().begin(), nextCr->lyrics().end(), next) == nextCr->lyrics().end());
            if (which != LyricLines::All && !alone && !nextGone && !gone(sp->startElement()) && !gone(sp->endElement())
                && !(which == LyricLines::StaleOrFlagged && l->needRemoveInvalidSegments())) {
                continue;
            }
            if (!alone) {
                l->triggerLayout();
            }
            // The system and the chords at both ends keep pointing at it otherwise.
            sp->eraseSpannerSegments();
            if (sp->startElement() && sp->startElement()->isChord()) {
                toChord(sp->startElement())->removeStartingSpanner(sp);
            }
            if (sp->endElement() && sp->endElement()->isChord()) {
                toChord(sp->endElement())->removeEndingSpanner(sp);
            }
            sp->removeUnmanaged();
            delete sp;
        }
    }
}

void Session::relayout()
{
    if (MasterScore* ms = masterScore()) {
        // Layout hands out the pieces of lines again where they have no system; one left over from an earlier layout
        // would stay.
        for (Score* s : ms->scoreList()) {
            for (const auto& entry : s->spanner()) {
                for (SpannerSegment* seg : entry.second->spannerSegments()) {
                    seg->setSystem(nullptr);
                }
            }
        }
        dropLyricLines(ms, LyricLines::All);
        ms->setLayoutAll();
        ms->update();
    }
}

// Each returns "" or the reason to skip, decided before anything is changed. Every client must reach the
// same decision, so the reasons may depend only on the score and the command.
struct Range {
    Fraction from = Fraction(-1, 1), to = Fraction(-1, 1);
    void add(const Fraction& t)
    {
        from = from < Fraction(0, 1) ? t : std::min(from, t);
        to = std::max(to, t);
    }
    void add(const Note* n)     // and the notes tied to it
    {
        for (const Note* t : n->tiedNotes()) {
            add(t->chord()->tick());
        }
    }
};

static std::string setNote(MasterScore* ms, const std::string& target, int pitch, Range& range)
{
    EngravingObject* o = findItem(ms, target);
    if (!o || !o->isNote() || !inScore(toNote(o))) {
        return "target not found";
    }
    // a tied chain is one sounding note: desktop changes all of it too
    const std::vector<Note*> notes = toNote(o)->tiedNotes();
    for (const Note* n : notes) {
        if (hasPitch(n->chord(), pitch, n)) {
            return "pitch already in chord";
        }
    }
    range.add(toNote(o));
    for (Note* n : notes) {
        const int tpc1 = n->tpc1default(pitch);
        const int tpc2 = n->tpc2default(pitch);
        ms->undoChangePitch(n, pitch, tpc1, tpc2);
    }
    return "";
}

static ChordRest* findChordRest(MasterScore* ms, const std::string& target)
{
    EngravingObject* o = findItem(ms, target);
    const bool ok = o && (o->isChord() || (o->isRest() && !toRest(o)->isGap())) && inScore(toChordRest(o));
    return ok ? toChordRest(o) : nullptr;
}

static Measure* findBar(MasterScore* ms, const std::string& target)
{
    EngravingObject* o = findItem(ms, target);
    for (Measure* m = o && o->isMeasure() ? ms->firstMeasure() : nullptr; m; m = m->nextMeasure()) {
        if (m == o) {
            return m;
        }
    }
    return nullptr;
}

static void forEachChordRest(MasterScore* ms, const std::function<void(ChordRest*)>& f)
{
    for (Score* s : ms->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::ChordRest); seg; seg = seg->next1(SegmentType::ChordRest)) {
            for (track_idx_t t = 0; t < s->ntracks(); ++t) {
                EngravingItem* e = seg->element(t);
                if (!e) {
                    continue;
                }
                f(toChordRest(e));
                if (e->isChord()) {
                    for (Chord* g : toChord(e)->graceNotes()) {
                        f(g);
                    }
                }
            }
        }
    }
}

// A syllable held over several notes stores where its last note starts. If that note goes away, layout shortens the
// syllable: whenever it next lays out that place, and outside the undo stack. That would differ between browsers, so
// do it as part of the command, by the same rule. Syllables that were off before the command stay as they are.
static std::set<const Lyrics*> s_offBefore;

static void eachOffMelisma(MasterScore* ms, const std::function<void(Lyrics*, const Fraction& ticks)>& f)
{
    forEachChordRest(ms, [&](ChordRest* cr) {
        for (Lyrics* l : cr->lyrics()) {
            if (l->ticks().isZero() || l->ticks() == Lyrics::TEMP_MELISMA_TICKS || cr->isGrace()) {
                continue;
            }
            const Fraction start = cr->tick(), end = start + l->ticks();
            Fraction last = start;
            for (const Segment* s = cr->segment(); s && s->tick() <= end; s = s->next1(SegmentType::ChordRest)) {
                const EngravingItem* e = s->element(l->track());
                last = e && e->isChord() ? s->tick() : last;
            }
            if (last != end) {
                f(l, last - start);
            }
        }
    });
}

static void fixMelismas(MasterScore* ms, bool undoable)
{
    eachOffMelisma(ms, [&](Lyrics* l, const Fraction& ticks) {
        if (s_offBefore.count(l)) {
            return;
        }
        if (undoable) {
            l->undoChangeProperty(Pid::LYRIC_TICKS, ticks);
        } else {
            l->setProperty(Pid::LYRIC_TICKS, ticks);
        }
    });
}

static std::vector<Lyrics*> copyLyrics(const ChordRest* cr)
{
    std::vector<Lyrics*> copies;
    for (const Lyrics* l : cr->lyrics()) {
        copies.push_back(Factory::copyLyrics(*l));
        if (s_offBefore.count(l)) {
            s_offBefore.insert(copies.back());
        }
    }
    return copies;
}

// Gives a chord these syllables, except for verses that it has already.
static void addLyrics(MasterScore* ms, ChordRest* cr, const std::vector<Lyrics*>& lyrics)
{
    std::vector<Lyrics*> add;
    for (Lyrics* l : lyrics) {
        if (cr && cr->isChord() && !cr->lyrics(l->verse(), l->placement())) {
            add.push_back(l);
        } else {
            delete l;
        }
    }
    for (Lyrics* l : add) {
        l->setParent(cr);
        l->setTrack(cr->track());
        ms->undoAddElement(l);
    }
}

// As on desktop, a typed sign is drawn even if the key or an earlier note already gives it. Decided when the note is in,
// as other edits of the bar may have come first. Not with setNoteRest()'s own option, which takes the spelling from the
// half of NoteVal that a command doesn't carry.
static void forceAccidental(MasterScore* ms, EngravingObject* o, AccidentalType type)
{
    if (type == AccidentalType::NONE || !o || !o->isNote()) {
        return;
    }
    Note* note = toNote(o);
    if (note->accidental() || tpc2alter(note->tpc()) != Accidental::subtype2value(type)
        || std::string(staffKind(note->staff(), note->tick())) != "notes"
        || note->chord()->measure()->findAccidental(note) != Accidental::subtype2value(type)) {    // layout draws it
        return;
    }
    Accidental* a = Factory::createAccidental(note);
    a->setAccidentalType(type);
    a->setRole(AccidentalRole::USER);
    a->setParent(note);
    a->setTrack(note->track());
    ms->undoAddElement(a);
}

// `pitch` < 0 enters a rest. `length`: how far the entry reaches, in real time (tuplets, end of the score).
// The second half of the ids of new notes, chords and rests, from where they are: staff, voice, distance from where the
// command acts, pitch. Counting instead would shift them when an earlier edit is undone, and somebody's later note, written
// into "rest 3 of that edit", would land on another staff.
static std::vector<uint64_t> assignPlacedIds(MasterScore* ms, uint64_t idHash, const Fraction& base, const Fraction& t0, const Fraction& t1, int ids)
{
    const bool byPart = ids >= 3;
    std::vector<uint64_t> numbers;
    std::set<uint64_t> used;
    const uint64_t next = EID::sequenceNext();
    int score = 0;
    auto give = [&](EngravingObject* o, const std::string& place) {
        if (o->eid().isValid()) {
            return;
        }
        uint64_t n = (commandHash(place) >> 16) | (uint64_t(1) << 47);      // far above what counting reaches
        while (!used.insert(n).second) {
            ++n;
        }
        EID::setSequence(idHash, n);
        o->assignNewEID();
        numbers.push_back(n);
    };
    auto where = [&](const ChordRest* cr) {
        const Part* p = cr->part();
        return byPart ? std::to_string(p->id().toUint64()) + "/" + std::to_string(cr->track() - p->startTrack()) : std::to_string(cr->track());
    };
    auto chordRest = [&](ChordRest* cr, int grace) {
        const std::string place = std::to_string(score) + " " + where(cr) + " " + (cr->tick() - base).reduced().toString().toStdString()
                                  + " " + std::to_string(grace);
        give(cr, place + (cr->isChord() ? " chord" : " rest"));
        if (cr->isChord()) {
            for (Note* n : toChord(cr)->notes()) {
                give(n, place + " " + std::to_string(n->pitch()));
                // A tied note shows its sign again at the start of a line, and everyone's lines may break elsewhere: counted, it
                // would shift the numbers of what comes behind it.
                if (ids >= 4 && n->accidental()) {
                    give(n->accidental(), place + " " + std::to_string(n->pitch()) + " sign");
                }
            }
        }
    };
    for (Score* s : ms->scoreList()) {
        for (Staff* staff : s->staves()) {
            give(staff, std::to_string(score) + " " + std::to_string(staff->part()->id().toUint64()) + " staff " + std::to_string(staff->rstaff()));
        }
        const Measure* from = s->tick2measure(std::min(t0, s->lastMeasure()->tick()));
        from = from->prevMeasure() ? from->prevMeasure() : from;
        const Measure* to = s->tick2measure(std::min(t1, s->lastMeasure()->tick()));
        const Fraction end = (to->nextMeasure() ? to->nextMeasure() : to)->endTick();
        for (Segment* seg = from->first(SegmentType::ChordRest); seg && seg->tick() < end; seg = seg->next1(SegmentType::ChordRest)) {
            for (track_idx_t t = 0; t < s->ntracks(); ++t) {
                EngravingItem* e = seg->element(t);
                if (!e) {
                    continue;
                }
                chordRest(toChordRest(e), -1);
                int i = 0;
                for (Chord* g : e->isChord() ? toChord(e)->graceNotes() : std::vector<Chord*>()) {
                    chordRest(g, i++);
                }
            }
        }
        ++score;
    }
    EID::setSequence(idHash, next);
    return numbers;
}

static std::string enterNote(MasterScore* ms, const Place& place, int pitch, int tpc, Fraction duration,
                             EngravingObject*& created, Range& range, Fraction& length, const Drumset* drums = nullptr)
{
    if (!place) {
        return "target not found";
    }
    ChordRest* cr = place.cr;
    const Fraction tick = place.seg->tick();
    const track_idx_t track = place.track;
    range.add(tick);
    NoteVal nval(pitch);
    if (tpc != Tpc::TPC_INVALID) {
        nval.tpc1 = tpc;
    }
    if (drums) {
        nval.headGroup = drums->noteHead(pitch);
    }
    if (pitch >= 0 && cr && cr->isChord() && duration.isZero()) {
        Chord* chord = toChord(cr);
        if (hasPitch(chord, pitch)) {
            return "pitch already in chord";
        }
        Note* note = Factory::createNote(chord);
        note->setParent(chord);
        note->setTrack(chord->track());
        note->setNval(nval, chord->tick());
        if (tpc == Tpc::TPC_INVALID) {
            note->setTpcFromPitch();
        }
        ms->undoAddElement(note);
        created = note;
        return "";
    }
    if (cr && cr->isGrace()) {
        return "not possible on a grace note";
    }
    if (duration.isZero()) {
        if (!cr) {
            return "bad duration";
        }
        duration = cr->ticks();
    }
    // another note on the same syllable: the words stay
    std::vector<Lyrics*> lyrics;
    if (pitch >= 0 && cr && cr->isChord()) {
        lyrics = copyLyrics(cr);
    }
    if (!cr) {
        ms->expandVoice(place.seg, track);
    }
    if (pitch >= 0 && tpc == Tpc::TPC_INVALID) {
        nval.tpc1 = pitch2tpc(pitch, ms->staff(track2staff(track))->concertKey(tick), Prefer::NEAREST);
    }
    range.add(tick + duration);
    InputState is;   // not the score's own: commands must not depend on local state
    ms->setNoteRest(place.seg, track, nval, duration, drums ? drums->stemDirection(pitch) : DirectionV::AUTO, false, {}, false, &is);

    auto at = [&](const Fraction& t) {
        const Segment* seg = ms->tick2segment(t, true, SegmentType::ChordRest);
        return seg ? toChordRest(seg->element(track)) : nullptr;
    };
    ChordRest* first = at(tick);
    if (first && first->isChord()) {
        created = toChord(first)->upNote();
    } else {
        created = first;
    }
    addLyrics(ms, first, lyrics);
    Fraction end = tick, left = duration;
    for (const ChordRest* c = first; c && left > Fraction(0, 1); c = at(end)) {
        left -= c->ticks();
        end += c->actualTicks();
    }
    length = end - tick;
    return "";
}

// ---- drum staves ----

static ChordRest* soundingAt(MasterScore* ms, const Fraction& tick, track_idx_t track);

static std::string quoted(const std::string& s)
{
    std::string out = "\"";
    for (const char c : s) {
        if (c == '\n') {
            out += "\\n";
            continue;
        }
        if (c == '"' || c == '\\') {
            out += '\\';
        }
        out += static_cast<unsigned char>(c) < 0x20 ? ' ' : c;
    }
    return out + "\"";
}

// The drums of the staff that this note, chord or rest is on; null if it is another kind of staff.
static const Drumset* drumsOf(const ChordRest* cr)
{
    return cr && std::string(staffKind(cr->staff(), cr->tick())) == "drums" ? cr->part()->instrument(cr->tick())->drumset() : nullptr;
}

// Each drum has its own voice. If a longer rest covers this place there, the rest is split.
static Place drumPlace(MasterScore* ms, Segment* seg, track_idx_t track, Range& range)
{
    const Place p = placeIn(seg, track);
    const Fraction tick = seg->tick();
    ChordRest* over = p ? nullptr : soundingAt(ms, tick, track);
    if (!over || !over->isRest() || over->tuplet() || over->tick() >= tick || over->measure() != seg->measure()) {
        return p;
    }
    const Fraction from = over->tick(), to = over->endTick(), stretch = ms->staff(track2staff(track))->timeStretch(from);
    range.add(from);
    range.add(to);
    ms->undoRemoveElement(over);
    ms->setRest(from, track, (tick - from) * stretch, false, nullptr);
    ms->setRest(tick, track, (to - tick) * stretch, false, nullptr);
    return placeIn(ms->tick2segment(tick, true, SegmentType::ChordRest), track);
}

// A drum at a place in any voice of its staff. Without a length it sounds together with what is there, and as long.
static std::string enterDrum(MasterScore* ms, const Place& at, int pitch, Fraction duration, EngravingObject*& created, Range& range, Fraction& length)
{
    if (!at) {
        return "target not found";
    }
    const ChordRest* named = at.cr;
    for (track_idx_t t = trackZeroVoice(at.track); !named && t < trackZeroVoice(at.track) + VOICES; ++t) {
        const EngravingItem* e = at.seg->element(t);
        named = e && e->isChordRest() ? toChordRest(e) : nullptr;
    }
    const Drumset* drums = drumsOf(named);
    if (!drums || !drums->isValid(pitch)) {
        return "no such drum";
    }
    if (at.cr && at.cr->isGrace()) {
        return "not possible on a grace note";
    }
    const track_idx_t track = trackZeroVoice(at.track) + std::clamp(drums->voice(pitch), 0, int(VOICES) - 1);
    if (duration.isZero()) {
        if (!at.cr || !at.cr->isChord()) {
            return "no note here";
        }
        const EngravingItem* there = at.seg->element(track);
        if (!there || !there->isChord()) {
            if (at.cr->tuplet()) {
                return "not possible in a tuplet";
            }
            duration = at.cr->ticks();
        }
    }
    const Place place = drumPlace(ms, at.seg, track, range);
    if (!place) {
        return "another note of that voice still sounds here";
    }
    return enterNote(ms, place, pitch, pitch2tpc(pitch, Key::C, Prefer::NEAREST), duration, created, range, length, drums);
}

static std::string setDrum(MasterScore* ms, const std::string& target, int pitch, Range& range)
{
    EngravingObject* o = findItem(ms, target);
    if (!o || !o->isNote() || !inScore(toNote(o))) {
        return "target not found";
    }
    const Drumset* drums = drumsOf(toNote(o)->chord());
    if (!drums || !drums->isValid(pitch)) {
        return "no such drum";
    }
    const std::vector<Note*> notes = toNote(o)->tiedNotes();
    for (const Note* n : notes) {
        if (hasPitch(n->chord(), pitch, n)) {
            return "pitch already in chord";
        }
    }
    const int tpc = pitch2tpc(pitch, Key::C, Prefer::NEAREST);
    for (Note* n : notes) {
        range.add(n);
        ms->undoChangePitch(n, pitch, tpc, tpc);
        n->undoChangeProperty(Pid::HEAD_GROUP, drums->noteHead(pitch));
    }
    return "";
}

// The drums that can be written on this staff, with desktop's keys.
std::string Session::drumInfo(const std::string& target)
{
    MasterScore* ms = masterScore();
    const Drumset* drums = ms ? drumsOf(findPlace(ms, target, Fraction(0, 1), -1).cr) : nullptr;
    if (!drums) {
        return failJson("not a drum staff");
    }
    std::string out;
    for (int pitch = 0; pitch < DRUM_INSTRUMENTS; ++pitch) {
        if (drums->isValid(pitch)) {
            out += std::string(out.empty() ? "" : ",") + "{\"pitch\":" + std::to_string(pitch) + ",\"name\":" + quoted(drums->name(pitch).toStdString())
                   + ",\"key\":" + quoted(drums->shortcut(pitch).toStdString()) + ",\"voice\":" + std::to_string(drums->voice(pitch)) + "}";
        }
    }
    return okJson(",\"drums\":[" + out + "]");
}

static void changeLength(MasterScore* ms, ChordRest* cr, const Fraction& duration, Range& range);

static std::string setDuration(MasterScore* ms, const std::string& target, const Fraction& duration, Range& range)
{
    ChordRest* cr = findPlace(ms, target, Fraction(0, 1), -1).cr;    // a note stands for its chord
    if (!cr) {
        return "target not found";
    }
    if (cr->isGrace()) {
        return "not possible on a grace note";
    }
    changeLength(ms, cr, duration, range);
    return "";
}

static void changeLength(MasterScore* ms, ChordRest* cr, const Fraction& duration, Range& range)
{
    range.add(cr->tick());
    range.add(cr->tick() + std::max(duration, cr->ticks()));
    if (cr->isChord()) {
        for (const Note* n : toChord(cr)->notes()) {
            range.add(n);
        }
    }
    // A longer note covers the note it was tied to. In its own voice MuseScore removes that one with the tie; a tie to
    // another voice stays, gets replaced by a new tie, and is lost when this is undone.
    if (cr->isChord() && duration > cr->ticks()) {
        for (Note* n : toChord(cr)->notes()) {
            if (Tie* t = n->tieFor(); t && t->endNote()
                && (t->endNote()->track() != cr->track() || t->endNote()->chord()->tick() != cr->endTick())) {
                ms->undoRemoveElement(t);
            }
        }
    }
    ms->changeCRlen(cr, duration);
}

// Desktop's Ctrl+2 to Ctrl+9: `count` notes in the time of a whole number of plain ones. With a length (while writing) the
// place first gets that length. What was there becomes the first note, and unlike on desktop keeps its words and heads.
static std::string addTuplet(MasterScore* ms, const Place& place, Fraction ratio, int count, const Fraction& duration,
                             EngravingObject*& created, Range& range)
{
    if (!place || (!place.cr && duration.isZero())) {
        return "target not found";
    }
    ChordRest* cr = place.cr;
    const Fraction tick = place.seg->tick();
    const track_idx_t track = place.track;
    const Fraction ticks = duration.isZero() ? cr->ticks().reduced() : duration;
    if (cr && cr->isGrace()) {
        return "not possible on a grace note";
    }
    if (count) {
        ratio = Fraction(count, Tuplet::computeTupletDenominator(count, ticks));
        if (ratio.numerator() == ratio.denominator()) {
            return "no such tuplet for this length";
        }
    }
    // the checks of Score::addTuplet, which reports failure in a message box
    if (!TDuration::isValid(ticks * Fraction(1, ratio.denominator()))
        || (cr && cr->durationType() < TDuration(DurationType::V_512TH) && !cr->durationType().isMeasure())) {
        return "no such tuplet for this length";
    }
    const bool resize = !cr || ticks != cr->ticks().reduced();
    if (resize && (cr && cr->tuplet() ? ticks > cr->ticks() : tick + ticks > place.seg->measure()->endTick())) {
        return "no room for it";
    }
    auto at = [&]() {
        const Segment* seg = ms->tick2segment(tick, true, SegmentType::ChordRest);
        return seg ? toChordRest(seg->element(track)) : nullptr;
    };
    range.add(tick);
    if (!cr) {
        ms->expandVoice(place.seg, track);
        cr = at();
    }
    if (cr && ticks != cr->ticks().reduced()) {
        changeLength(ms, cr, ticks, range);
        cr = at();
    }
    if (!cr) {
        return "no room for it";
    }
    range.add(tick + cr->ticks());
    std::map<int, NoteHeadGroup> heads;
    if (cr->isChord()) {
        for (const Note* n : toChord(cr)->notes()) {
            range.add(n);
            heads[n->pitch()] = n->headGroup();
        }
    }
    const std::vector<Lyrics*> lyrics = copyLyrics(cr);
    const bool ok = ms->addTuplet(cr, ratio, TupletNumberType::SHOW_NUMBER, TupletBracketType::AUTO_BRACKET);
    ChordRest* first = ok ? at() : nullptr;
    addLyrics(ms, first, lyrics);
    if (!first) {
        return "no such tuplet for this length";
    }
    if (first->isChord()) {
        for (Note* n : toChord(first)->notes()) {
            if (const auto h = heads.find(n->pitch()); h != heads.end() && h->second != n->headGroup()) {
                n->undoChangeProperty(Pid::HEAD_GROUP, h->second);
            }
        }
        created = toChord(first)->upNote();
    } else {
        created = first;
    }
    return "";
}

// The notes a tie command is about: one, its whole chord, or all in a range.
static std::vector<Note*> tieNotes(MasterScore* ms, const std::string& target, const std::string& last, bool wholeChord, Range* range = nullptr);

static void addTie(MasterScore* ms, Note* note, Note* next)
{
    Tie* tie = Factory::createTie(note);
    tie->setStartNote(note);
    tie->setEndNote(next);
    tie->setTrack(note->track());
    tie->setTick(note->chord()->tick());
    tie->setTicks(next->chord()->tick() - note->chord()->tick());
    ms->undoAddElement(tie);
}

static Note* canTieTo(const Note* note)
{
    Note* next = note->tieFor() ? nullptr : searchTieNote(note);
    return next && !next->tieBack() ? next : nullptr;
}

static std::string changeTie(MasterScore* ms, const std::string& target, const std::string& last, bool wholeChord, bool add,
                             EngravingObject*& created, Range& range)
{
    const std::vector<Note*> notes = tieNotes(ms, target, last, wholeChord, &range);
    if (notes.empty()) {
        return "target not found";
    }
    bool any = false;
    for (Note* note : notes) {
        Note* next = add ? canTieTo(note) : nullptr;     // asked one by one: two notes may reach for the same one
        if (add ? !next : !note->tieFor()) {
            continue;
        }
        any = true;
        range.add(note);
        if (add) {
            range.add(next);
            addTie(ms, note, next);
            if (notes.size() == 1) {
                created = note->tieFor();
            }
        } else {
            ms->undoRemoveElement(note->tieFor());
        }
    }
    return any ? "" : add ? "nothing to tie to" : "no tie";
}

// Writes the note (or its whole chord) again behind itself, tied.
static std::string addTied(MasterScore* ms, const std::string& target, bool wholeChord, const Fraction& duration,
                           EngravingObject*& created, Range& range, Fraction& length)
{
    const std::vector<Note*> notes = tieNotes(ms, target, "", wholeChord, &range);
    if (notes.empty()) {
        return "target not found";
    }
    Chord* chord = notes.front()->chord();
    if (chord->isGrace()) {
        return "not possible on a grace note";
    }
    const Fraction tick = chord->endTick();
    const track_idx_t track = chord->track();
    Segment* seg = ms->tick2segment(tick, true, SegmentType::ChordRest);
    const Place place = placeIn(seg, track);
    if (!place || duration.isZero()) {
        return "no room behind it";
    }
    // what they were tied to is written over
    for (Note* n : notes) {
        if (n->tieFor()) {
            range.add(n);
            ms->undoRemoveElement(n->tieFor());
        }
    }
    const std::string why = enterNote(ms, place, notes.front()->pitch(), notes.front()->tpc1(), duration, created, range, length);
    if (!why.empty()) {
        return why;
    }
    // over a bar line it has become several chords, tied already: the other notes follow it through all of them
    std::vector<Note*> ends = notes;
    for (Segment* s = ms->tick2segment(tick, true, SegmentType::ChordRest); s && s->tick() < tick + length; s = s->next1(SegmentType::ChordRest)) {
        EngravingItem* e = s->element(track);
        if (!e || !e->isChord()) {
            continue;
        }
        Chord* c = toChord(e);
        for (size_t i = 0; i < notes.size(); ++i) {
            Note* n = i == 0 ? c->findNote(notes[0]->pitch()) : nullptr;
            if (i > 0) {
                n = Factory::createNote(c);
                n->setParent(c);
                n->setTrack(track);
                n->setNval(notes[i]->noteVal(), c->tick());
                ms->undoAddElement(n);
            }
            if (n && !n->tieBack() && !ends[i]->tieFor()) {
                addTie(ms, ends[i], n);
            }
            ends[i] = n ? n : ends[i];
        }
        if (s->tick() == tick) {
            created = c->upNote();
        }
    }
    return "";
}

// So many in one go; `created` and `last` are the first and the last of them.
static std::string insertBars(MasterScore* ms, const std::string& target, int count, EngravingObject*& created, EngravingObject*& last, Range& range)
{
    if (count < 1 || count > 999) {
        return "bad number of bars";
    }
    Measure* before = target.empty() ? nullptr : findBar(ms, target);
    if (!target.empty() && !before) {
        return "target not found";
    }
    if (before) {
        // A tie can't reach over the new bar: later edits there don't undo exactly.
        std::vector<Tie*> cut;
        const Fraction t = before->tick();
        forEachChordRest(ms, [&](ChordRest* cr) {
            for (Note* n : cr->isChord() && cr->tick() < t ? toChord(cr)->notes() : std::vector<Note*>()) {
                if (Tie* tie = n->tieFor(); tie && tie->endNote() && tie->endNote()->chord()->tick() >= t) {
                    cut.push_back(tie);
                }
            }
        });
        std::set<EngravingObject*> gone;
        for (Tie* tie : cut) {
            if (!gone.count(tie)) {
                for (EngravingObject* o : tie->linkList()) {
                    gone.insert(o);
                }
                ms->undoRemoveElement(tie);
            }
        }
    }
    // MuseScore moves the ends of lyric lines along, and changes the syllables' lengths wrongly through them.
    dropLyricLines(ms, LyricLines::All);
    ms->setLayoutAll();
    for (int i = 0; i < count; ++i) {
        MeasureBase* mb = ms->insertMeasure(before);
        if (!mb) {
            return "not possible here";
        }
        range.add(mb->tick());
        range.add(mb->endTick());
        created = i ? created : mb;
        last = mb;
    }
    return "";
}


// A lyric's line (melisma or dashes) into a bar that goes away would keep pointing at its deleted notes, and layout
// crashes on that: it finds the end again only in the system where the line starts. So shorten the lyric first and drop
// the line; layout makes a new one.
static void freeLyricLines(MasterScore* ms, const Measure* bar)
{
    const Fraction t0 = bar->tick(), t1 = bar->endTick();
    std::vector<Lyrics*> reach, inside;
    forEachChordRest(ms, [&](ChordRest* cr) {
        for (Lyrics* l : cr->lyrics()) {
            const Fraction to = std::max(cr->tick() + l->ticks(), l->separator() ? l->separator()->tick2() : cr->tick());
            if (cr->tick() < t0 && to >= t0) {
                reach.push_back(l);
            } else if (cr->tick() >= t0 && cr->tick() < t1) {
                inside.push_back(l);
            }
        }
    });
    for (Lyrics* l : reach) {
        const Fraction start = l->chordRest()->tick(), end = start + l->ticks();
        if (l->ticks().isNotZero() && end >= t1) {
            l->undoChangeProperty(Pid::LYRIC_TICKS, l->ticks() - (t1 - t0));
        } else if (l->ticks().isNotZero() && end >= t0) {
            Fraction last = start;      // the last chord before the bar
            for (const Segment* s = l->chordRest()->segment(); s && s->tick() < t0; s = s->next1(SegmentType::ChordRest)) {
                const EngravingItem* e = s->element(l->track());
                last = e && e->isChord() ? s->tick() : last;
            }
            l->undoChangeProperty(Pid::LYRIC_TICKS, last - start);
        }
        l->triggerLayout();
        inside.push_back(l);
    }
    for (Lyrics* l : inside) {
        if (LyricsLine* line = l->separator()) {     // as layout does when a syllable has no line any more
            line->removeUnmanaged();
            delete line;
            l->setSeparator(nullptr);
        }
    }
}

// `last`: delete all bars up to this one; "" for only `target`.
static std::string deleteBar(MasterScore* ms, const std::string& target, const std::string& last, Range& range)
{
    Measure* m = findBar(ms, target);
    Measure* to = last.empty() ? m : findBar(ms, last);
    if (!m || !to || to->tick() < m->tick()) {
        return "target not found";
    }
    if (!m->prevMeasure() && !to->nextMeasure()) {
        return "the only bar";
    }
    range.add(m->tick());
    for (Measure* b = m; b; b = b == to ? nullptr : b->nextMeasure()) {
        freeLyricLines(ms, b);
    }
    ms->deleteMeasures(m, to);
    return "";
}

static std::string deleteNote(MasterScore* ms, const std::string& target, EngravingObject*& created, Range& range)
{
    EngravingObject* o = findItem(ms, target);
    if (o && o->isRest() && !toRest(o)->isGap() && inScore(toRest(o))) {
        Rest* rest = toRest(o);
        if (rest->voice() == 0 || rest->tuplet()) {
            return "a rest can only be deleted in voices 2 to 4";
        }
        range.add(rest->tick());
        ms->deleteItem(rest);
        return "";
    }
    if (!o || !o->isNote() || !inScore(toNote(o))) {
        return "target not found";
    }
    const Chord* chord = toNote(o)->chord();
    Segment* seg = chord->notes().size() == 1 && !chord->isGrace() ? chord->segment() : nullptr;
    const track_idx_t track = chord->track();
    range.add(toNote(o));
    ms->deleteItem(toNote(o));
    EngravingItem* left = seg ? seg->element(track) : nullptr;
    created = left && left->isRest() && !toRest(left)->isGap() ? left : nullptr;     // the rest in its place
    return "";
}

// ---- a range of music: everything between two corners, over all staves from one to the other ----
// The corners are notes, chords or rests, by id, so the range stays on its music when others insert or delete bars.
struct Block {
    Segment* first = nullptr;
    Segment* behind = nullptr;      // null: to the end of the score
    Fraction from, to;
    staff_idx_t top = 0, bottom = 0;
    explicit operator bool() const { return first; }
};

// What sounds in a voice at a tick.
static ChordRest* soundingAt(MasterScore* ms, const Fraction& tick, track_idx_t track)
{
    const Measure* m = ms->tick2measure(tick);
    ChordRest* found = nullptr;
    for (Segment* s = m ? m->first(SegmentType::ChordRest) : nullptr; s && s->tick() <= tick; s = s->next(SegmentType::ChordRest)) {
        const Place p = placeIn(s, track);
        found = p.cr ? p.cr : found;
    }
    return found;
}

// A note, chord or rest by id; a grace note stands for the chord it belongs to.
static ChordRest* cornerOf(MasterScore* ms, const std::string& id)
{
    ChordRest* cr = findPlace(ms, id, Fraction(0, 1), -1).cr;
    return cr && cr->isGrace() ? toChordRest(cr->explicitParent()) : cr;
}

static Block findBlock(MasterScore* ms, const std::string& a, const std::string& b)
{
    const ChordRest* x = cornerOf(ms, a);
    const ChordRest* y = cornerOf(ms, b);
    Block k;
    if (!x || !y) {
        return k;
    }
    const ChordRest* last = x->endTick() > y->endTick() ? x : y;
    k.from = std::min(x->tick(), y->tick());
    k.to = last->endTick();
    k.top = std::min(x->staffIdx(), y->staffIdx());
    k.bottom = std::max(x->staffIdx(), y->staffIdx());
    k.first = ms->tick2segment(k.from, true, SegmentType::ChordRest);
    // as desktop: up to the bar line or a clef change, so that the next bar's signatures don't come along
    for (Segment* s = last->segment(); s && !k.behind; s = s->next1()) {
        if (s->tick() >= k.to && (s->isChordRestType() || s->isEndBarLineType() || s->isClefType())) {
            k.behind = s;
        }
    }
    return k;
}

// The first or last thing in voice 1 of a staff between two ticks: a corner to select a range by.
static EngravingObject* cornerIn(MasterScore* ms, staff_idx_t staff, const Fraction& from, const Fraction& to, bool last)
{
    ChordRest* cr = soundingAt(ms, last ? to - Fraction::eps() : from, staff2track(staff));
    return cr && cr->isChord() ? static_cast<EngravingObject*>(toChord(cr)->upNote()) : cr;
}

static std::vector<Note*> tieNotes(MasterScore* ms, const std::string& target, const std::string& last, bool wholeChord, Range* range)
{
    std::vector<Note*> notes;
    if (!last.empty()) {
        const Block k = findBlock(ms, target, last);
        for (Segment* s = k.first; s && s->tick() < k.to; s = s->next1(SegmentType::ChordRest)) {
            for (track_idx_t t = staff2track(k.top); t < staff2track(k.bottom + 1); ++t) {
                if (EngravingItem* e = s->element(t); e && e->isChord()) {
                    notes.insert(notes.end(), toChord(e)->notes().begin(), toChord(e)->notes().end());
                }
            }
        }
        if (range && k) {
            range->add(k.from);
        }
        return notes;
    }
    EngravingObject* o = findItem(ms, target);
    Chord* c = o && o->isChord() ? toChord(o) : o && o->isNote() ? toNote(o)->chord() : nullptr;
    if (!c || !inScore(c)) {
        return notes;
    }
    if (range) {
        range->add(c->tick());
    }
    return wholeChord || !o->isNote() ? c->notes() : std::vector<Note*> { toNote(o) };
}

std::string Session::tieInfo(const std::string& target, const std::string& last, bool wholeChord)
{
    MasterScore* ms = masterScore();
    int all = 0, can = 0, tied = 0;
    for (const Note* n : ms ? tieNotes(ms, target, last, wholeChord) : std::vector<Note*>()) {
        ++all;
        can += canTieTo(n) != nullptr;
        tied += n->tieFor() != nullptr;
    }
    return okJson(",\"notes\":" + std::to_string(all) + ",\"can\":" + std::to_string(can) + ",\"tied\":" + std::to_string(tied));
}

// ---- lyrics: `verse` counts from 0 ----
static ChordRest* lyricPlace(MasterScore* ms, const std::string& target)
{
    EngravingObject* o = findItem(ms, target);
    if (o && o->isNote()) {
        return inScore(toNote(o)) ? toNote(o)->chord() : nullptr;
    }
    return findChordRest(ms, target);
}

static Lyrics* lyricAt(const ChordRest* cr, int verse)
{
    for (Lyrics* l : cr->lyrics()) {
        if (l->verse() == verse) {
            return l;
        }
    }
    return nullptr;
}

// As desktop's space key: the next chord of the voice, or a rest that has a syllable. by: 1 or -1.
static ChordRest* nextLyricPlace(const ChordRest* cr, int verse, int by)
{
    for (Segment* s = cr->segment(); (s = by > 0 ? s->next1(SegmentType::ChordRest) : s->prev1(SegmentType::ChordRest));) {
        EngravingItem* e = s->element(cr->track());
        if (e && (e->isChord() || (e->isRest() && lyricAt(toChordRest(e), verse)))) {
            return toChordRest(e);
        }
    }
    return nullptr;
}

// The nearest syllable before (or behind) this place; `held`: only if no rest lies between.
static Lyrics* nearLyric(const ChordRest* cr, int verse, int by, bool held = false)
{
    for (Segment* s = cr->segment(); (s = by > 0 ? s->next1(SegmentType::ChordRest) : s->prev1(SegmentType::ChordRest));) {
        EngravingItem* e = s->element(cr->track());
        if (!e) {
            continue;
        }
        if (Lyrics* l = lyricAt(toChordRest(e), verse)) {
            return l;
        }
        if (held && !e->isChord()) {
            return nullptr;
        }
    }
    return nullptr;
}

static bool hyphenAfter(const Lyrics* l) { return l->syllabic() == LyricsSyllabic::BEGIN || l->syllabic() == LyricsSyllabic::MIDDLE; }
static bool hyphenBefore(const Lyrics* l) { return l->syllabic() == LyricsSyllabic::END || l->syllabic() == LyricsSyllabic::MIDDLE; }

static void setHyphens(Lyrics* l, bool before, bool after)
{
    const LyricsSyllabic s = before ? (after ? LyricsSyllabic::MIDDLE : LyricsSyllabic::END) : (after ? LyricsSyllabic::BEGIN : LyricsSyllabic::SINGLE);
    if (s != l->syllabic()) {
        l->undoChangeProperty(Pid::SYLLABIC, int(s));
        l->triggerLayout();
    }
}

// Ends a held syllable at the last chord before `tick`; next to it, the hold has only just begun.
static void holdUntil(Lyrics* l, const Fraction& tick)
{
    const Fraction start = l->chordRest()->tick();
    Fraction to = start;
    for (const Segment* s = l->chordRest()->segment(); s && s->tick() < tick; s = s->next1(SegmentType::ChordRest)) {
        const EngravingItem* e = s->element(l->track());
        to = e && e->isChord() ? s->tick() : to;
    }
    const Fraction ticks = to > start ? to - start : Lyrics::TEMP_MELISMA_TICKS;
    if (ticks != l->ticks()) {
        l->undoChangeProperty(Pid::LYRIC_TICKS, ticks);
    }
}

// One key while typing lyrics: the text of this syllable (nullptr: as it is, empty: none), then how the word goes on.
// join: "space" (a new word), "hyphen" (the same word), "hold" (the syllable before is held up to here), "none" (no hyphen or hold from the note before), "" (nothing).
// Without a syllable here, `join` is about the one before, as on desktop when a word is stretched with several hyphens.
static std::string setLyric(MasterScore* ms, const std::string& target, int verse, const String* text, const std::string& join,
                            EngravingObject*& created, Range& range)
{
    ChordRest* cr = lyricPlace(ms, target);
    if (!cr) {
        return "target not found";
    }
    if (cr->isGrace()) {
        return "not possible on a grace note";
    }
    if (verse < 0 || verse > 31 || (text && text->size() > 500)) {
        return "bad lyric";
    }
    range.add(cr->tick());
    Lyrics* here = lyricAt(cr, verse);
    if (text && text->isEmpty() && here) {
        // the first or last part of a word takes its hyphen along
        Lyrics* prev = nearLyric(cr, verse, -1), * next = nearLyric(cr, verse, 1);
        if (prev && hyphenBefore(here) && !hyphenAfter(here)) {
            range.add(prev->chordRest()->tick());
            setHyphens(prev, hyphenBefore(prev), false);
        }
        if (next && hyphenAfter(here) && !hyphenBefore(here)) {
            range.add(next->chordRest()->tick());
            setHyphens(next, false, hyphenAfter(next));
        }
        if (prev) {
            prev->triggerLayout();
        }
        ms->undoRemoveElement(here);
        here = nullptr;
    } else if (text && !text->isEmpty() && here) {
        if (here->plainText() != *text) {
            here->undoChangeProperty(Pid::TEXT, TextBase::plainToXmlText(*text));
        }
    } else if (text && !text->isEmpty()) {
        if (!cr->isChord()) {
            return "not possible on a rest";
        }
        Lyrics* prev = nearLyric(cr, verse, -1), * next = nearLyric(cr, verse, 1);
        const Lyrics* like = prev ? prev : next;
        here = Factory::createLyrics(cr);
        here->setTrack(cr->track());
        here->setParent(cr);
        here->setVerse(verse);
        here->setTextStyleType(here->isEven() ? TextStyleType::LYRICS_EVEN : TextStyleType::LYRICS_ODD);
        if (like) {
            here->setPlacement(like->placement());
            here->setPropertyFlags(Pid::PLACEMENT, like->propertyFlags(Pid::PLACEMENT));
        }
        here->setPlainText(*text);
        const bool before = prev && hyphenAfter(prev), after = before && next && hyphenBefore(next);
        here->setSyllabic(before ? (after ? LyricsSyllabic::MIDDLE : LyricsSyllabic::END) : LyricsSyllabic::SINGLE);
        ms->undoAddElement(here);
        created = here;
        if (prev) {
            // a syllable held over this note now ends before it
            const Fraction start = prev->chordRest()->tick();
            if (prev->ticks().isNotZero() && start + prev->ticks() >= cr->tick()) {
                holdUntil(prev, cr->tick());
            }
            prev->triggerLayout();
        }
    }
    if (join.empty()) {
        return "";
    }
    if (join == "none") {
        // Backspace in front of the text: nothing joins this note to the one before any more
        Lyrics* prev = nearLyric(cr, verse, -1), * next = here ? here : nearLyric(cr, verse, 1);
        if (next && hyphenBefore(next)) {
            range.add(next->chordRest()->tick());
            setHyphens(next, false, hyphenAfter(next));
        }
        if (!prev) {
            return "";
        }
        range.add(prev->chordRest()->tick());
        setHyphens(prev, hyphenBefore(prev), false);
        const ChordRest* back = nextLyricPlace(cr, verse, -1);
        const Fraction start = prev->chordRest()->tick();
        if (back && prev->ticks().isNotZero() && start + prev->ticks() >= back->tick()) {
            if (back == prev->chordRest()) {
                prev->undoChangeProperty(Pid::LYRIC_TICKS, Fraction(0, 1));
            } else {
                holdUntil(prev, back->tick());
            }
        }
        prev->triggerLayout();
        return "";
    }
    if (join != "space" && join != "hyphen" && join != "hold") {
        return "bad lyric";
    }
    Lyrics* from = here ? here : nearLyric(cr, verse, -1, join == "hold");
    const ChordRest* nextCr = nextLyricPlace(cr, verse, 1);
    Lyrics* next = nextCr ? lyricAt(nextCr, verse) : nullptr;
    const bool hyphen = join == "hyphen";
    if (from) {
        range.add(from->chordRest()->tick());
        setHyphens(from, hyphenBefore(from), hyphen);
        if (hyphen && from->ticks().isNotZero()) {
            from->undoChangeProperty(Pid::LYRIC_TICKS, Fraction(0, 1));
        } else if (join == "hold" && cr->isChord() && (from != here || nextCr)) {
            const Fraction ticks = from == here ? Lyrics::TEMP_MELISMA_TICKS : cr->tick() - from->chordRest()->tick();
            if (ticks != from->ticks()) {
                from->undoChangeProperty(Pid::LYRIC_TICKS, ticks);
            }
        }
        from->triggerLayout();
    }
    if (next && from) {
        range.add(nextCr->tick());
        setHyphens(next, hyphen, hyphenAfter(next));
    }
    return "";
}

static std::string jsonText(const std::string& s)
{
    std::string o;
    for (char c : s) {
        if (c == '"' || c == '\\') {
            o += '\\';
            o += c;
        } else if (static_cast<unsigned char>(c) < 0x20) {
            o += ' ';
        } else {
            o += c;
        }
    }
    return o;
}

static std::string lyricJson(const MasterScore* ms, const ChordRest* cr, int verse)
{
    const System* sys = cr->measure()->system();
    const EngravingObject* page = cr->findAncestor(ElementType::PAGE);
    int no = -1;
    for (size_t i = 0; i < ms->pages().size(); ++i) {
        if (static_cast<const EngravingObject*>(ms->pages().at(i)) == page) {
            no = int(i);
        }
    }
    if (!sys || no < 0) {
        return failJson("not on a page");
    }
    const Lyrics* l = lyricAt(cr, verse);
    // where a new one will be: level with this verse elsewhere in the system, or else under the staff
    const Lyrics* level = l;
    for (int by : { -1, 1 }) {
        const Lyrics* near = level ? nullptr : nearLyric(cr, verse, by);
        level = near && near->chordRest()->measure()->system() == sys ? near : level;
    }
    const double sp = ms->style().spatium();
    const EngravingItem* head = cr->isChord() ? static_cast<const EngravingItem*>(toChord(cr)->upNote()) : cr;
    const RectF h = head->pageBoundingRect();
    double y = 0, height = 2.2 * sp, x = h.x() + h.width() / 2, width = 0;
    // as it is drawn: font, size in points, and where its letters stand
    const auto font = level ? level->font() : muse::draw::Font(ms->style().styleSt(Sid::lyricsOddFontFace), muse::draw::Font::Type::Text);
    const double points = level ? font.pointSizeF() : ms->style().styleD(Sid::lyricsOddFontSize) * sp / ms->style().defaultSpatium();
    double base = 0;
    if (level) {
        const RectF r = level->pageBoundingRect();
        y = r.y();
        height = r.height();
        base = level->pagePos().y() + (level->ldata()->blocks.empty() ? 0 : level->ldata()->blocks.front().y());
    } else {
        y = sys->staffYpage(cr->staffIdx()) + cr->staff()->staffHeight(cr->tick()) + (2 + 2.4 * verse) * sp;
        base = y + 1.6 * sp;
    }
    if (l) {
        const RectF r = l->pageBoundingRect();
        x = r.x() + r.width() / 2;
        width = r.width();
    }
    int verses = 0;
    for (const Lyrics* v : cr->lyrics()) {
        verses = std::max(verses, v->verse() + 1);
    }
    // a hyphen comes up to here, but there is nothing for it to join
    const Lyrics* before = l ? nullptr : nearLyric(cr, verse, -1);
    const Lyrics* after = before ? nearLyric(cr, verse, 1) : nullptr;
    const bool loose = before && hyphenAfter(before) && !(after && hyphenBefore(after));
    std::string ids = "\"" + idOf(cr) + "\"";
    for (const Note* n : cr->isChord() ? toChord(cr)->notes() : std::vector<Note*>()) {
        ids += ",\"" + idOf(n) + "\"";
    }
    char box[200];
    std::snprintf(box, sizeof(box), ",\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f,\"base\":%.1f,\"points\":%.3f", x, y, width, height, base, points);
    return okJson(",\"ids\":[" + ids + "],\"verse\":" + std::to_string(verse) + ",\"verses\":" + std::to_string(verses)
                  + ",\"text\":\"" + (l ? jsonText(l->plainText().toStdString()) : "") + "\",\"bar\":" + std::to_string(cr->measure()->no() + 1)
                  + ",\"tick\":" + std::to_string(cr->tick().ticks()) + ",\"page\":" + std::to_string(no)
                  + ",\"family\":\"" + jsonText(font.family().id().toStdString()) + "\"" + (loose ? ",\"loose\":true" : "") + (font.bold() ? ",\"bold\":true" : "") + (font.italic() ? ",\"italic\":true" : "") + box);
}

std::string Session::lyricInfo(const std::string& target, int verse, int by)
{
    MasterScore* ms = masterScore();
    const ChordRest* cr = ms ? lyricPlace(ms, target) : nullptr;
    if (!cr || cr->isGrace()) {
        return failJson("target not found");
    }
    if (by) {
        cr = nextLyricPlace(cr, verse, by);
    } else if (!cr->isChord() && !lyricAt(cr, verse)) {
        cr = nullptr;
    }
    return cr ? lyricJson(ms, cr, verse) : failJson("no note there");
}

std::string Session::lyricHit(int page, double x, double y)
{
    MasterScore* ms = masterScore();
    if (!ms || page < 0 || page >= int(ms->npages())) {
        return failJson("no such page");
    }
    const double reach = 0.3 * ms->style().spatium();
    for (const System* sys : ms->pages().at(page)->systems()) {
        for (const MeasureBase* mb : sys->measures()) {
            for (const Segment* s = mb->isMeasure() ? toMeasure(mb)->first(SegmentType::ChordRest) : nullptr; s; s = s->next(SegmentType::ChordRest)) {
                for (track_idx_t t = 0; t < ms->ntracks(); ++t) {
                    const EngravingItem* e = s->element(t);
                    if (!e || !ms->staff(t / VOICES)->show()) {
                        continue;
                    }
                    for (const Lyrics* l : toChordRest(e)->lyrics()) {
                        if (l->visible() && l->pageBoundingRect().adjusted(-reach, -reach, reach, reach).contains(PointF(x, y))) {
                            return lyricJson(ms, toChordRest(e), l->verse());
                        }
                    }
                }
            }
        }
    }
    return failJson("no lyric there");
}

static std::string deleteRange(MasterScore* ms, const Block& k, Range& range)
{
    if (!k) {
        return "target not found";
    }
    range.add(k.from);
    range.add(k.to);
    // Score::deleteRange() asks each rest whether it is selected. Not left to the score's selection: that is local state.
    std::vector<ChordRest*> marked;
    for (Segment* s = k.first; s && s->tick() < k.to; s = s->next1(SegmentType::ChordRest)) {
        for (track_idx_t t = staff2track(k.top); t < staff2track(k.bottom + 1); ++t) {
            EngravingItem* e = s->element(t);
            if (e && !(e->isRest() && toRest(e)->isGap())) {
                e->setSelected(true);
                marked.push_back(toChordRest(e));
            }
        }
    }
    ms->deleteRange(k.first, k.behind, staff2track(k.top), staff2track(k.bottom + 1), SelectionFilter(), true);
    for (ChordRest* cr : marked) {      // removed ones are still there, for undo
        cr->setSelected(false);
    }
    ms->deselectAll();
    return "";
}

// Is this place behind the start of a tuplet of that voice, and before its end?
static bool insideTuplet(const MasterScore* ms, const Fraction& tick, track_idx_t track)
{
    const Measure* m = ms->tick2measure(tick);
    const Tuplet* last = nullptr;
    for (const Segment* seg = m ? m->first(SegmentType::ChordRest) : nullptr; seg && seg->tick() < tick; seg = seg->next(SegmentType::ChordRest)) {
        if (const EngravingItem* e = seg->element(track); e && e->isChordRest()) {
            last = toChordRest(e)->topTuplet();
        }
    }
    return last && tick < last->tick() + last->actualTicks();
}

// `data` is what copyRange() gave, maybe in another score. Everything is checked before anything changes.
// `grow`: bars that are missing at the end are added, as on desktop.
static std::string pasteRange(MasterScore* ms, const std::string& target, const Fraction& offset, const std::string& data, bool grow,
                              Block& pasted, Range& range)
{
    const ChordRest* cr = cornerOf(ms, target);
    const Fraction tick = cr ? cr->tick() + offset : Fraction(-1, 1);
    Segment* seg = tick < Fraction(0, 1) ? nullptr : ms->tick2segment(tick, true, SegmentType::ChordRest);
    if (!seg) {
        return "target not found";
    }
    const ByteArray bytes(data.data(), data.size());
    XmlReader head(bytes);
    if (!head.readNextStartElement() || head.name() != "StaffList" || head.attribute("version") != Constants::MSC_VERSION_STR) {
        return "this can't be pasted";
    }
    const Fraction length = Fraction::fromString(head.attribute("len"));
    const int staves = head.intAttribute("staves", 0);
    if (!length.isValid() || length <= Fraction(0, 1) || staves <= 0) {
        return "this can't be pasted";
    }
    const staff_idx_t top = cr->staffIdx(), bottom = std::min(top + staves, ms->nstaves()) - 1;
    const Fraction to = tick + length;
    if (!grow && to > ms->lastMeasure()->endTick()) {
        return "not enough bars";
    }
    for (staff_idx_t st = top; st <= bottom; ++st) {
        if (seg->isInsideTupletOnStaff(st)) {
            return "that is inside a tuplet";
        }
        for (const Measure* m = seg->measure(); m && m->tick() < to; m = m->nextMeasure()) {
            if (ms->staff(st)->timeStretch(m->tick()) != Fraction(1, 1)) {
                return "a staff has its own time signature there";
            }
        }
    }
    range.add(tick);
    range.add(to);
    // Ties to or from notes that will be replaced: MuseScore cuts some of them outside the undo stack, so cut them first.
    // The other voices keep their notes, and their ties.
    std::set<track_idx_t> replaced;
    const int firstStaff = head.intAttribute("staff", 0);
    while (head.readNextStartElement()) {
        const int st = head.name() == "Staff" ? int(top) + head.intAttribute("id", 0) - firstStaff : -1;
        while (head.readNextStartElement()) {
            if (head.name() != "voiceOffset") {
                head.skipCurrentElement();
                continue;
            }
            while (head.readNextStartElement()) {
                const int voice = head.intAttribute("id", -1);
                if (st >= int(top) && st <= int(bottom) && voice >= 0 && voice < int(VOICES)) {
                    replaced.insert(st * VOICES + voice);
                    // MuseScore only looks where the range starts, but a voice in it can start later
                    if (insideTuplet(ms, tick + Fraction::fromTicks(head.readInt()), st * VOICES + voice)) {
                        return "that is inside a tuplet";
                    }
                } else {
                    head.skipCurrentElement();
                }
            }
        }
    }
    while (ms->lastMeasure()->endTick() < to) {
        EngravingObject* first = nullptr, * last = nullptr;
        if (const std::string why = insertBars(ms, "", 1, first, last, range); !why.empty()) {
            return why;
        }
    }
    std::vector<Tie*> cut;
    for (Segment* s = ms->firstSegment(SegmentType::ChordRest); s && s->tick() < to; s = s->next1(SegmentType::ChordRest)) {
        for (track_idx_t t : replaced) {
            EngravingItem* e = s->element(t);
            if (!e || !e->isChord()) {
                continue;
            }
            for (const Note* n : toChord(e)->notes()) {
                if (Tie* tie = n->tieFor(); tie && tie->endNote() && tie->endNote()->chord()->tick() >= tick) {
                    cut.push_back(tie);
                }
            }
        }
    }
    for (Tie* tie : cut) {
        ms->undoRemoveElement(tie);
    }
    XmlReader reader(bytes);
    const bool ok = ms->pasteStaff(reader, seg, top);
    ms->deselectAll();
    if (!ok) {
        return "it doesn't fit there";
    }
    pasted.from = tick;
    pasted.to = to;
    pasted.top = top;
    pasted.bottom = bottom;
    return "";
}

static std::string rangeJson(MasterScore* ms, const std::string& a, const std::string& b)
{
    const Block k = findBlock(ms, a, b);
    if (!k) {
        return failJson("no such range");
    }
    const double sp = ms->style().spatium();
    std::string boxes;
    const System* sys = nullptr;
    double x0 = 0, x1 = 0;
    auto finish = [&]() {
        staff_idx_t top = k.top, bottom = k.bottom;
        while (sys && top < bottom && !sys->staff(top)->show()) {
            ++top;
        }
        while (sys && bottom > top && !sys->staff(bottom)->show()) {
            --bottom;
        }
        int page = -1;
        for (size_t i = 0; sys && i < ms->pages().size(); ++i) {
            page = ms->pages().at(i) == sys->page() ? int(i) : page;
        }
        if (page >= 0) {
            const double y0 = sys->staffYpage(top) - sp, y1 = sys->staffYpage(bottom) + sys->staff(bottom)->bbox().height() + sp;
            char box[200];
            std::snprintf(box, sizeof(box), "%s{\"page\":%d,\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f}", boxes.empty() ? "" : ",",
                          page, x0, y0, x1 - x0, y1 - y0);
            boxes += box;
        }
    };
    for (Measure* real = k.first->measure(); real && real->tick() < k.to; real = real->nextMeasure()) {
        const Measure* m = real->coveringMMRestOrThis();
        if (m->system() != sys) {
            finish();
            sys = m->system();
            x0 = m->pagePos().x();
            if (m == real && k.from > m->tick()) {
                x0 = k.first->pagePos().x() - 0.3 * sp;
            }
        }
        x1 = m->pagePos().x() + m->width();
        if (m == real && k.to < m->endTick()) {
            const Segment* s = ms->tick2segment(k.to, true, SegmentType::ChordRest);
            x1 = s ? s->pagePos().x() - 0.3 * sp : x1;
        }
    }
    finish();
    const ChordRest* start = soundingAt(ms, k.from, staff2track(k.top));
    const Measure* lastBar = ms->lastMeasure();
    auto text = [](const Fraction& f) { return "\"" + f.reduced().toString().toStdString() + "\""; };
    return okJson(",\"a\":\"" + a + "\",\"b\":\"" + b + "\",\"start\":\"" + idOf(start) + "\",\"offset\":" + text(k.from - start->tick())
                  + ",\"length\":" + text(k.to - k.from) + ",\"room\":" + text(lastBar->endTick() - k.from) + ",\"lastBar\":" + text(lastBar->ticks())
                  + ",\"bars\":[" + std::to_string(k.first->measure()->no() + 1) + "," + std::to_string(ms->tick2measure(k.to - Fraction::eps())->no() + 1)
                  + "],\"barIds\":[\"" + idOf(k.first->measure()) + "\",\"" + idOf(ms->tick2measure(k.to - Fraction::eps())) + "\"],\"tick\":" + std::to_string(k.from.ticks()) + ",\"staff\":" + std::to_string(k.top) + ",\"staves\":" + std::to_string(k.bottom - k.top + 1)
                  + ",\"boxes\":[" + boxes + "]");
}

std::string Session::rangeInfo(const std::string& a, const std::string& b)
{
    MasterScore* ms = masterScore();
    return ms ? rangeJson(ms, a, b) : failJson("no such range");
}

std::string Session::barRange(int tick, int staff)
{
    MasterScore* ms = masterScore();
    const Measure* m = ms && tick >= 0 && staff >= 0 && staff < int(ms->nstaves()) ? ms->tick2measure(Fraction::fromTicks(tick)) : nullptr;
    const EngravingObject* a = m ? cornerIn(ms, staff, m->tick(), m->endTick(), false) : nullptr;
    const EngravingObject* b = m ? cornerIn(ms, staff, m->tick(), m->endTick(), true) : nullptr;
    return a && b ? rangeJson(ms, idOf(a), idOf(b)) : failJson("no such range");
}

std::string Session::wholeBars(const std::string& first, const std::string& last)
{
    MasterScore* ms = masterScore();
    const Measure* a = ms ? findBar(ms, first) : nullptr;
    const Measure* b = ms ? findBar(ms, last) : nullptr;
    if (!a || !b || b->tick() < a->tick()) {
        return failJson("no such range");
    }
    return rangeJson(ms, idOf(cornerIn(ms, 0, a->tick(), b->endTick(), false)), idOf(cornerIn(ms, ms->nstaves() - 1, a->tick(), b->endTick(), true)));
}

std::string Session::rangeStep(const std::string& a, const std::string& b, const std::string& how)
{
    MasterScore* ms = masterScore();
    const ChordRest* cr = ms ? cornerOf(ms, b) : nullptr;
    if (!ms || (!cr && how != "all")) {
        return failJson("no such range");
    }
    if (how == "all") {
        const Fraction end = ms->lastMeasure()->endTick();
        return rangeJson(ms, idOf(cornerIn(ms, 0, Fraction(0, 1), end, false)), idOf(cornerIn(ms, ms->nstaves() - 1, Fraction(0, 1), end, true)));
    }
    const EngravingObject* to = nullptr;
    const staff_idx_t staff = cr->staffIdx();
    if (how == "left" || how == "right") {
        const bool right = how == "right";
        for (Segment* s = cr->segment(); s && !to;) {
            s = right ? s->next1(SegmentType::ChordRest) : s->prev1(SegmentType::ChordRest);
            to = placeIn(s, cr->track()).cr;
        }
    } else if (how == "barRight") {
        const Measure* m = cr->measure();
        m = cr->endTick() >= m->endTick() && m->nextMeasure() ? m->nextMeasure() : m;
        to = cornerIn(ms, staff, m->tick(), m->endTick(), true);
    } else if (how == "barLeft") {
        const Measure* m = cr->measure();
        m = cr->tick() == m->tick() && m->prevMeasure() ? m->prevMeasure() : m;
        to = cornerIn(ms, staff, m->tick(), m->endTick(), false);
    } else if (how == "up" || how == "down") {
        const int by = how == "up" ? -1 : 1;
        int st = int(staff) + by;
        while (st >= 0 && st < int(ms->nstaves()) && !ms->staff(st)->show()) {
            st += by;
        }
        to = st >= 0 && st < int(ms->nstaves()) ? soundingAt(ms, cr->tick(), staff2track(st)) : nullptr;
    }
    return rangeJson(ms, a, to ? idOf(to) : b);
}

std::string Session::copyRange(const std::string& a, const std::string& b)
{
    MasterScore* ms = masterScore();
    const Block k = ms ? findBlock(ms, a, b) : Block();
    if (!k) {
        return failJson("no such range");
    }
    Selection& sel = ms->selection();
    sel.setRange(k.first, k.behind, k.top, k.bottom + 1);
    const bool can = sel.canCopy();
    std::string out;
    if (can) {
        const ByteArray data = sel.mimeData();
        out.assign(data.constChar(), data.size());
    }
    ms->deselectAll();
    return can ? out : failJson("it starts or ends inside a tuplet, a tremolo or a repeated bar");
}

static std::string setAccidental(MasterScore* ms, const std::string& target, const std::string& name, Range& range)
{
    EngravingObject* o = findItem(ms, target);
    const auto a = ACCIDENTALS.find(name);
    if (!o || !o->isNote() || !inScore(toNote(o))) {
        return "target not found";
    }
    if (a == ACCIDENTALS.end()) {
        return "unknown accidental";
    }
    Note* note = toNote(o);
    if (std::string(staffKind(note->staff(), note->tick())) != "notes") {
        return "only for pitched notes on a normal staff";
    }
    // The letter stays, so the pitch moves by as much as the accidental does.
    const AccidentalVal now = tpc2alter(note->tpc());
    const AccidentalVal then = a->second == AccidentalType::NONE ? note->chord()->measure()->findAccidental(note)
                               : Accidental::subtype2value(a->second);
    const int pitch = note->pitch() + int(then) - int(now);
    if (!pitchIsValid(pitch)) {
        return "pitch out of range";
    }
    for (const Note* n : note->tiedNotes()) {
        if (hasPitch(n->chord(), pitch, n)) {
            return "pitch already in chord";
        }
    }
    range.add(note);
    ms->changeAccidental(note, a->second);
    return "";
}

static std::string setVoice(MasterScore* ms, const std::string& target, int voice, EngravingObject*& created, Range& range)
{
    EngravingObject* o = findItem(ms, target);
    if (!o || !o->isNote() || !inScore(toNote(o))) {
        return "target not found";
    }
    Note* note = toNote(o);
    if (voice < 0 || voice >= int(VOICES)) {
        return "no such voice";
    }
    if (int(note->voice()) == voice) {
        return "already in that voice";
    }
    if (note->chord()->isGrace()) {
        return "not possible on a grace note";
    }
    range.add(note);
    range.add(note->chord()->endTick());
    // MuseScore would skip some verses, so the syllables are ours to move. They stay where notes stay behind.
    Chord* chord = note->chord();
    const bool alone = chord->notes().size() == 1;
    const std::vector<Lyrics*> lyrics = copyLyrics(chord), old = chord->lyrics();
    for (auto l = old.rbegin(); l != old.rend(); ++l) {
        ms->undoRemoveElement(*l);
    }
    // MuseScore does this to the selection; ours is always empty between commands
    ms->deselectAll();
    ms->select(note, SelectType::SINGLE);
    ms->changeSelectedElementsVoice(voice_idx_t(voice));
    for (EngravingItem* e : ms->selection().elements()) {
        if (e->isNote() && e != note) {
            created = e;
        }
    }
    ms->deselectAll();
    addLyrics(ms, created && alone ? toNote(created)->chord() : chord, lyrics);
    return created ? "" : "that voice has other notes here";
}

// MuseScore's commands can leave a slur with an end on a removed note, or (after inserting a bar) with a stored
// position that no longer matches its end note. It looks fine in memory, but the reader drops it, so someone
// who joins later would have a different score. Attach a loose end to the note now at its position or remove
// the slur, and make the positions follow the notes.
static void fixSlurs(MasterScore* ms)
{
    // a rest deleted in voices 2 to 4 stays as a gap, which isn't saved
    auto real = [](const EngravingItem* e) { return e && e->isChordRest() && !(e->isRest() && toRest(e)->isGap()); };
    auto attached = [&](const EngravingItem* e) { return real(e) && inScore(toChordRest(e)); };
    auto at = [&](const Score* s, const Fraction& tick, track_idx_t track) -> EngravingItem* {
        const Segment* seg = s->tick2segment(tick, true, SegmentType::ChordRest);
        EngravingItem* e = seg && track != muse::nidx ? seg->element(track) : nullptr;
        return real(e) ? e : nullptr;
    };
    for (Score* s : ms->scoreList()) {
        std::vector<Spanner*> loose;
        for (const auto& entry : s->spanner()) {
            Spanner* sp = entry.second;
            if (sp->isSlur() && !(attached(sp->startElement()) && attached(sp->endElement()))) {
                loose.push_back(sp);
            }
        }
        for (Spanner* sp : loose) {
            EngravingItem* a = attached(sp->startElement()) ? sp->startElement() : at(s, sp->tick(), sp->track());
            EngravingItem* b = attached(sp->endElement()) ? sp->endElement() : at(s, sp->tick2(), sp->effectiveTrack2());
            if (a && b && a != b) {
                s->undo(new ChangeSpannerElements(sp, a, b));
            } else {
                s->undoRemoveElement(sp, false);
            }
        }
        std::vector<Spanner*> moved;
        for (const auto& entry : s->spanner()) {
            Spanner* sp = entry.second;
            if (sp->isSlur() && sp->startElement() && sp->endElement()
                && (sp->tick() != sp->startElement()->tick() || sp->tick2() != sp->endElement()->tick()
                    || sp->track() != sp->startElement()->track() || sp->effectiveTrack2() != sp->endElement()->track())) {
                moved.push_back(sp);
            }
        }
        for (Spanner* sp : moved) {
            EngravingItem* a = sp->startElement();
            EngravingItem* b = sp->endElement();
            const Fraction t0 = a->tick(), t1 = b->tick();
            // the reader takes the voices from the end notes; changing them makes the slur forget its notes
            if (sp->track() != a->track() || sp->effectiveTrack2() != b->track()) {
                s->undo(new ChangeProperty(sp, Pid::TRACK, a->track()));
                s->undo(new ChangeProperty(sp, Pid::SPANNER_TRACK2, b->track()));
                s->undo(new ChangeSpannerElements(sp, a, b));
            }
            if (t0 != sp->tick()) {
                s->undo(new ChangeProperty(sp, Pid::SPANNER_TICK, t0));
            }
            if (t1 - t0 != sp->ticks()) {
                s->undo(new ChangeProperty(sp, Pid::SPANNER_TICKS, t1 - t0));
            }
        }
    }
}

// Detaches one end of a tie from its note, undoably. The tie object itself is left to the score.
class DetachTie : public UndoCommand
{
public:
    DetachTie(Note* note, bool back)
        : m_note(note), m_back(back) {}
    const char* name() const override { return "DetachTie"; }
    std::vector<EngravingObject*> objectItems() const override { return { m_note }; }

private:
    void flip(EditData*) override
    {
        Tie* now = m_back ? m_note->tieBack() : m_note->tieFor();
        if (m_back) {
            m_note->setTieBack(m_tie);
        } else {
            m_note->setTieFor(m_tie);
        }
        m_tie = now;
        m_note->triggerLayout();
    }

    Note* m_note = nullptr;
    Tie* m_tie = nullptr;
    bool m_back = false;
};

// Lengthening a tied note gives it a new tie but leaves the old one on the far note, where the reader drops it.
// Keep only ties that both notes agree on.
static void fixTies(MasterScore* ms)
{
    auto check = [](Score* s, Note* n) {
        if (Tie* t = n->tieBack(); t && t->startNote() && (t->startNote()->tieFor() != t || !inScore(t->startNote()))) {
            s->undo(new DetachTie(n, true));
        }
        if (Tie* t = n->tieFor(); t && t->endNote() && (t->endNote()->tieBack() != t || !inScore(t->endNote()))) {
            s->undo(new DetachTie(n, false));
        }
    };
    for (Score* s : ms->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::ChordRest); seg; seg = seg->next1(SegmentType::ChordRest)) {
            for (track_idx_t t = 0; t < s->ntracks(); ++t) {
                EngravingItem* e = seg->element(t);
                if (!e || !e->isChord()) {
                    continue;
                }
                for (Note* n : toChord(e)->notes()) {
                    check(s, n);
                }
                for (Chord* g : toChord(e)->graceNotes()) {
                    for (Note* n : g->notes()) {
                        check(s, n);
                    }
                }
            }
        }
    }
}

// Layout deletes hand-adjusted beams when the grouping changes, behind the undo stack's back. So remember them before
// a command and put them back when it is undone.
struct Session::KeptBeam {
    std::vector<ChordRest*> notes;
    EID eid = EID::invalid();
    track_idx_t track = 0;
    std::vector<std::pair<Pid, PropertyValue> > properties;
};

// Chords list the lines that start on them, and deleting a chord deletes its listed slurs. The list is right after
// loading, but not after slurs were reattached, so make it right before every command. Also before the layout of an undo: a chord
// that comes back may list slurs that were deleted while it was out of the score. Hence nothing here looks into a listed line.
static void refreshStartingSpanners(MasterScore* ms)
{
    std::map<const EngravingItem*, std::vector<Spanner*> > starts;
    std::set<std::pair<const EngravingItem*, Spanner*> > ends;
    for (Score* s : ms->scoreList()) {
        for (Spanner* sp : s->unmanagedSpanners()) {
            ends.insert({ sp->endElement(), sp });
        }
        for (const auto& entry : s->spanner()) {
            ends.insert({ entry.second->endElement(), entry.second });
            if (entry.second->startElement()) {
                starts[entry.second->startElement()].push_back(entry.second);
            }
        }
    }
    forEachChordRest(ms, [&](ChordRest* cr) {
        if (!cr->isChord()) {
            return;
        }
        Chord* chord = toChord(cr);
        const std::vector<Spanner*>& now = starts[chord];
        const std::set<Spanner*> had = chord->startingSpanners();
        for (Spanner* sp : had) {
            if (std::find(now.begin(), now.end(), sp) == now.end()) {
                chord->removeStartingSpanner(sp);
            }
        }
        for (Spanner* sp : now) {
            chord->addStartingSpanner(sp);
        }
        const std::set<Spanner*> ending = chord->endingSpanners();       // layout adds the missing ones
        for (Spanner* sp : ending) {
            if (!ends.count({ chord, sp })) {
                chord->removeEndingSpanner(sp);
            }
        }
    });
}

std::vector<Session::KeptBeam> Session::handSetBeams() const
{
    std::vector<KeptBeam> out;
    forEachChordRest(masterScore(), [&](ChordRest* cr) {
        const Beam* b = cr->beam();
        if (!b || b->generated() || b->elements().empty() || b->elements().front() != cr) {
            return;
        }
        KeptBeam k;
        k.notes = b->elements();
        k.eid = b->eid();
        k.track = b->track();
        for (Pid id : { Pid::STEM_DIRECTION, Pid::GROW_LEFT, Pid::GROW_RIGHT, Pid::BEAM_NO_SLOPE, Pid::BEAM_CROSS_STAFF_MOVE,
                        Pid::USER_MODIFIED, Pid::COLOR, Pid::VISIBLE }) {
            k.properties.emplace_back(id, b->getProperty(id));
        }
        if (b->userModified()) {
            k.properties.emplace_back(Pid::BEAM_POS, b->getProperty(Pid::BEAM_POS));
        }
        out.push_back(k);
    });
    return out;
}

void Session::restoreBeams(const std::vector<KeptBeam>& kept)
{
    if (kept.empty()) {
        return;
    }
    MasterScore* ms = masterScore();
    std::set<const ChordRest*> live;
    forEachChordRest(ms, [&](ChordRest* cr) { live.insert(cr); });
    bool changed = false;
    for (const KeptBeam& k : kept) {
        const Beam* now = live.count(k.notes.front()) ? k.notes.front()->beam() : nullptr;
        if (now && !now->generated() && now->eid() == k.eid && now->elements() == k.notes) {
            continue;
        }
        if (!std::all_of(k.notes.begin(), k.notes.end(), [&](const ChordRest* cr) { return live.count(cr) > 0; })) {
            continue;
        }
        for (ChordRest* cr : k.notes) {
            if (Beam* old = cr->beam()) {
                const std::vector<ChordRest*> had = old->elements();
                for (ChordRest* c : had) {
                    old->remove(c);
                }
                if (old->generated()) {
                    delete old;
                }
            }
        }
        Score* s = k.notes.front()->score();
        if (EngravingObject* o = k.eid.isValid() ? ms->eidRegister()->itemFromEID(k.eid) : nullptr) {
            ms->eidRegister()->removeItem(o);
        }
        Beam* b = Factory::createBeam(s->dummy()->system());
        b->setGenerated(false);
        b->setTrack(k.track);
        for (const auto& p : k.properties) {     // before it has notes: a beam's direction is handed on to them
            b->setProperty(p.first, p.second);
        }
        for (ChordRest* cr : k.notes) {
            b->add(cr);
        }
        if (k.eid.isValid()) {
            b->setEID(k.eid);
        }
        s->setLayout(k.notes.front()->tick(), k.notes.back()->tick(), 0, s->nstaves() - 1);
        changed = true;
    }
    if (changed) {
        ms->update();
    }
}

// In voices 2 to 4 MuseScore fills empty space with hidden rests. They aren't saved: the reader makes its own, split in
// another way. The next command could then turn out differently for someone who loaded the score later. So after every
// command, fill the bars it changed as the reader does. (That also hides the fillers in linked staves, which MuseScore
// forgets.)
// Do notes of one voice overlap in this bar?
static bool overfull(const Measure* m, staff_idx_t staff)
{
    for (track_idx_t t = staff * VOICES; t < (staff + 1) * VOICES; ++t) {
        Fraction filled = m->tick();
        for (const Segment* seg = m->first(SegmentType::ChordRest); seg; seg = seg->next(SegmentType::ChordRest)) {
            if (const EngravingItem* e = seg->element(t); e && e->isChordRest()) {
                if (seg->tick() < filled) {
                    return true;
                }
                filled = seg->tick() + toChordRest(e)->actualTicks();
            }
        }
    }
    return false;
}

static void refill(MasterScore* ms, const Range& also = {})
{
    std::set<Fraction> bars;
    for (const Measure* m = ms->firstMeasure(); m && also.to > also.from; m = m->nextMeasure()) {
        if (m->tick() >= also.from && m->tick() < also.to) {
            bars.insert(m->tick());
        }
    }
    for (const auto& changed : ms->undoStack()->activeCommand()->changesInfo().changedObjects) {
        const EngravingObject* o = changed.first;
        if (o && o->isEngravingItem() && !o->isSpanner()) {
            const Fraction t = toEngravingItem(o)->tick();
            if (const Measure* m = t >= Fraction(0, 1) ? ms->tick2measure(t) : nullptr) {
                bars.insert(m->tick());
            }
        }
    }
    auto isFiller = [](const EngravingItem* e) { return e && e->isRest() && toRest(e)->isGap() && e->voice() != 0 && !toRest(e)->tuplet(); };
    for (const Fraction& tick : bars) {
        for (Score* s : ms->scoreList()) {
            Measure* m = s->tick2measure(tick);
            std::vector<Rest*> fillers;
            for (Segment* seg = m ? m->first(SegmentType::ChordRest) : nullptr; seg; seg = seg->next(SegmentType::ChordRest)) {
                for (track_idx_t t = 0; t < s->ntracks(); ++t) {
                    EngravingItem* e = seg->element(t);
                    bool filler = isFiller(e);
                    for (EngravingObject* o : e && e->isRest() && e->voice() != 0 ? e->linkList() : std::list<EngravingObject*>()) {
                        filler |= isFiller(toEngravingItem(o));
                    }
                    if (filler) {
                        fillers.push_back(toRest(e));
                    }
                }
            }
            for (Rest* r : fillers) {
                s->undoRemoveElement(r, false);
            }
        }
        for (Score* s : ms->scoreList()) {
            Measure* m = s->tick2measure(tick);
            for (staff_idx_t staff = 0; m && staff < s->nstaves(); ++staff) {
                if (!overfull(m, staff)) {      // it would write rests over what is there; the guard refuses such an edit
                    m->checkMeasure(staff);
                }
            }
        }
    }
}

// Undoing puts dynamics and texts back behind the others at the same spot. Their order is part of the file, and side
// effects are numbered in file order, so every copy must have the same.
// The chords of a range, with their grace notes, or the one chord that is or holds `target`.
static std::vector<Chord*> chordsIn(MasterScore* ms, const std::string& target, const std::string& last)
{
    std::vector<Chord*> chords;
    for (const Note* n : tieNotes(ms, target, last, true)) {
        Chord* c = n->chord();
        if (!chords.empty() && chords.back() == c) {
            continue;
        }
        if (!last.empty()) {
            chords.insert(chords.end(), c->graceNotes().begin(), c->graceNotes().end());
        }
        chords.push_back(c);
    }
    return chords;
}

static const Mark* findMark(const std::string& name)
{
    for (const Mark& m : MARKS) {
        if (name == m.name) {
            return &m;
        }
    }
    return nullptr;
}

static void mark(Chord* c, const Mark& m, bool on)
{
    if (on) {
        if (!hasMark(c, m)) {
            c->updateArticulations({ m.sym }, ArticulationsUpdateMode::Insert);
        }
        return;
    }
    // a score can hold the same mark twice, and MuseScore takes away one at a time
    for (size_t left = c->articulations().size() * 2; left > 0 && hasMark(c, m); --left) {
        c->updateArticulations({ m.sym }, ArticulationsUpdateMode::Remove);
    }
}

// Says on or off, not "the other way round": two people marking a note at once both get their mark.
static std::string setMark(MasterScore* ms, const std::string& target, const std::string& last, const std::string& name, bool on,
                           Range& range)
{
    const Mark* m = findMark(name);
    if (!m) {
        return "unknown mark";
    }
    const std::vector<Chord*> chords = chordsIn(ms, target, last);
    if (chords.empty()) {
        return "target not found";
    }
    for (Chord* c : chords) {
        if (hasMark(c, *m) != on) {
            range.add(c->tick());
            mark(c, *m, on);
        }
    }
    return "";
}

// The dynamic that a note shows, if any: its own voice's, or one for the whole staff.
static Dynamic* dynamicAt(const ChordRest* cr, bool hidden)
{
    if (cr->isGrace()) {
        cr = toChordRest(cr->explicitParent());
    }
    Dynamic* found = nullptr;
    for (EngravingItem* e : cr->segment()->annotations()) {
        if (!e->isDynamic() || e->staffIdx() != cr->staffIdx() || !(e->visible() || hidden)) {
            continue;
        }
        const bool own = e->track() == cr->track();
        if (own || (!found && toDynamic(e)->voiceAssignment() != VoiceAssignment::CURRENT_VOICE_ONLY)) {
            found = toDynamic(e);
        }
        if (own) {
            break;
        }
    }
    return found;
}

// At a note or rest, or on every staff at the start of a range, as desktop's palette does.
static std::string setDynamic(MasterScore* ms, const std::string& target, const std::string& last, const std::string& text,
                              EngravingObject*& created, Range& range)
{
    Dynamic wanted(ms->dummy()->segment());
    if (text.size() > 6 || text.find_first_not_of("fmnprsz") != std::string::npos) {
        return "unknown dynamic";
    }
    if (!text.empty()) {
        wanted.setDynamicType(String::fromStdString(text));
        if (wanted.dynamicType() == DynamicType::OTHER) {
            return "unknown dynamic";
        }
    }
    std::vector<ChordRest*> places;
    if (last.empty()) {
        if (ChordRest* cr = cornerOf(ms, target)) {
            places.push_back(cr);
        }
    } else {
        const Block k = findBlock(ms, target, last);
        for (staff_idx_t staff = k.top; k && staff <= k.bottom; ++staff) {
            ChordRest* first = nullptr;
            for (Segment* s = k.first; s && s->tick() < k.to && !first; s = s->next1(SegmentType::ChordRest)) {
                for (track_idx_t t = staff2track(staff); t < staff2track(staff + 1) && !first; ++t) {
                    EngravingItem* e = s->element(t);
                    first = e && e->isChordRest() && !(e->isRest() && toRest(e)->isGap()) ? toChordRest(e) : nullptr;
                }
            }
            if (first) {
                places.push_back(first);
            }
        }
    }
    if (places.empty()) {
        return "target not found";
    }
    for (ChordRest* cr : places) {
        Dynamic* there = dynamicAt(cr, !text.empty());
        if (text.empty()) {
            if (there) {
                range.add(cr->tick());
                ms->undoRemoveElement(there);
            }
        } else if (there && there->dynamicType() != DynamicType::OTHER) {
            if (there->dynamicType() == wanted.dynamicType() && there->visible()) {
                continue;
            }
            range.add(cr->tick());
            there->undoChangeProperty(Pid::VELOCITY, -1);      // first, for undo: the one of its type. A file holds the old type's number.
            there->undoChangeProperty(Pid::DYNAMIC_TYPE, wanted.dynamicType());
            there->undoChangeProperty(Pid::TEXT, wanted.xmlText());
            there->undoChangeProperty(Pid::VISIBLE, true);
        } else {
            range.add(cr->tick());
            if (there) {        // some text of its own: with it go its font and style
                ms->undoRemoveElement(there);
            }
            Dynamic* d = Factory::createDynamic(ms->dummy()->segment());
            d->setDynamicType(String::fromStdString(text));
            cr->undoAddAnnotation(d);
            // Reading a file puts fermatas behind the texts at their note, so do the same here: a copy that was saved
            // and opened must not differ. An undo puts back the order that was (restoreTextOrder).
            for (EngravingObject* o : d->linkList()) {
                auto& items = const_cast<std::vector<EngravingItem*>&>(toDynamic(o)->segment()->annotations());
                std::stable_partition(items.begin(), items.end(), [](const EngravingItem* i) { return !i->isFermata(); });
            }
            if (places.size() == 1) {
                created = d;
            }
        }
    }
    return "";
}

const Note* Session::noteOf(const std::string& id) const
{
    MasterScore* ms = masterScore();
    EngravingObject* o = ms ? findItem(ms, id) : nullptr;
    return o && o->isNote() && inScore(toNote(o)) ? toNote(o) : nullptr;
}

std::string Session::audioSettings() const
{
    if (!m_extra || m_extra->audioSettings.empty()) {
        return {};
    }
    return std::string(reinterpret_cast<const char*>(m_extra->audioSettings.constData()), m_extra->audioSettings.size());
}

// ---- moving a range ----

// Every pitched note between the corners, by half steps; an octave keeps the spelling. A tied chain is one sounding note, so
// it moves as a whole, also beyond the range. Drum and tab staves stay.
// Or only these notes, if there is no other corner.
static std::string movePitch(MasterScore* ms, const std::vector<std::string>& targets, const std::string& last, int by, Range& range)
{
    std::vector<Note*> chosen = last.empty() ? std::vector<Note*>() : tieNotes(ms, targets.front(), last, true);
    std::set<const Chord*> chords;
    for (size_t i = 0, n = chosen.size(); i < n; ++i) {
        if (const Chord* c = chosen[i]->chord(); chords.insert(c).second) {
            for (const Chord* g : c->graceNotes()) {
                chosen.insert(chosen.end(), g->notes().begin(), g->notes().end());
            }
        }
    }
    for (const std::string& id : targets) {
        if (EngravingObject* o = last.empty() ? findItem(ms, id) : nullptr; o && o->isNote() && inScore(toNote(o))) {
            chosen.push_back(toNote(o));
        }
    }
    std::vector<Note*> notes;
    std::set<const Note*> moving;
    for (const Note* c : chosen) {
        for (Note* n : c->tiedNotes()) {
            if (std::string(staffKind(n->staff(), n->tick())) == "notes" && moving.insert(n).second) {
                notes.push_back(n);
            }
        }
    }
    if (notes.empty()) {
        return "no notes here";
    }
    for (const Note* n : notes) {
        if (!pitchIsValid(n->pitch() + by)) {
            return "pitch out of range";
        }
        for (const Note* other : n->chord()->notes()) {
            if (other->pitch() == n->pitch() + by && !moving.count(other)) {
                return "pitch already in chord";
            }
        }
    }
    for (Note* n : notes) {
        range.add(n);
        const int pitch = n->pitch() + by;
        const bool octave = by % 12 == 0;
        ms->undoChangePitch(n, pitch, octave ? n->tpc1() : n->tpc1default(pitch), octave ? n->tpc2() : n->tpc2default(pitch));
    }
    return "";
}

// ---- noteheads ----

static const std::map<std::string, NoteHeadGroup> HEADS = {
    { "normal", NoteHeadGroup::HEAD_NORMAL }, { "cross", NoteHeadGroup::HEAD_CROSS }, { "diamond", NoteHeadGroup::HEAD_DIAMOND },
    { "slash", NoteHeadGroup::HEAD_SLASH },
};

// Of one note, or of all in a range. "normal" on a drum staff is the head that the drum has.
static std::string setHead(MasterScore* ms, const std::string& target, const std::string& last, const std::string& name, Range& range)
{
    const auto head = HEADS.find(name);
    if (head == HEADS.end()) {
        return "unknown notehead";
    }
    std::vector<Note*> notes;
    if (last.empty()) {
        EngravingObject* o = findItem(ms, target);
        if (o && o->isNote() && inScore(toNote(o))) {
            notes = toNote(o)->tiedNotes();
        }
    } else {
        notes = tieNotes(ms, target, last, true);
    }
    if (notes.empty()) {
        return "target not found";
    }
    for (Note* n : notes) {
        const Drumset* drums = head->second == NoteHeadGroup::HEAD_NORMAL ? drumsOf(n->chord()) : nullptr;
        const NoteHeadGroup wanted = drums && drums->isValid(n->pitch()) ? drums->noteHead(n->pitch()) : head->second;
        if (n->headGroup() != wanted) {
            range.add(n);
            n->undoChangeProperty(Pid::HEAD_GROUP, wanted);
        }
    }
    return "";
}

// Do all these notes have it?
std::string Session::headInfo(const std::string& target, const std::string& last, const std::string& name)
{
    MasterScore* ms = masterScore();
    const auto head = HEADS.find(name);
    std::vector<Note*> notes;
    if (ms && !last.empty()) {
        notes = tieNotes(ms, target, last, true);
    } else if (EngravingObject* o = ms ? findItem(ms, target) : nullptr; o && o->isNote() && inScore(toNote(o))) {
        notes.push_back(toNote(o));
    }
    const bool all = head != HEADS.end() && std::all_of(notes.begin(), notes.end(), [&](const Note* n) { return n->headGroup() == head->second; });
    return okJson(",\"notes\":" + std::to_string(notes.size()) + ",\"all\":" + (all ? "true" : "false"));
}

// ---- slurs, hairpins, cresc. and dim. lines ----

static bool isGap(const ChordRest* cr) { return cr->isRest() && toRest(cr)->isGap(); }

// Where a slur from one note goes, as Score::addSlur() does it: to the next note, past notes that are only held on.
static ChordRest* slurEnd(ChordRest* first)
{
    ChordRestNavigateOptions options;
    options.disableOverRepeats = true;
    auto held = [](const ChordRest* cr) { return cr->isChord() && toChord(cr)->allNotesTiedToNext(); };
    auto far = [](const ChordRest* cr) { return toChord(cr)->upNote()->tieFor()->endNote()->chord(); };
    ChordRest* second = nextChordRest(first, options);
    if (second && second->isChord()) {
        const bool tied = held(first) && far(first) == second;
        if (tied || !first->isGrace()) {
            while (held(second)) {
                second = far(second);
            }
        }
        if (tied) {
            second = nextChordRest(second, options);
        }
    }
    return second && second != first && !isGap(second) ? second : nullptr;
}

struct SlurPlace {
    ChordRest* first = nullptr;
    ChordRest* last = nullptr;      // null: there is no next note
};

// One note: to the next one. A range: in every voice from its first note to its last.
static std::vector<SlurPlace> slurPlaces(MasterScore* ms, const std::string& target, const std::string& last)
{
    std::vector<SlurPlace> places;
    if (last.empty()) {
        ChordRest* cr = findPlace(ms, target, Fraction(0, 1), -1).cr;
        if (cr && cr->isChord()) {
            places.push_back({ cr, slurEnd(cr) });
        }
        return places;
    }
    const Block k = findBlock(ms, target, last);
    for (track_idx_t t = staff2track(k.top); k && t < staff2track(k.bottom + 1); ++t) {
        SlurPlace p;
        for (Segment* s = k.first; s && s->tick() < k.to; s = s->next1(SegmentType::ChordRest)) {
            if (EngravingItem* e = s->element(t); e && e->isChord()) {
                p.last = toChordRest(e);
                p.first = p.first ? p.first : p.last;
            }
        }
        if (p.first != p.last) {
            places.push_back(p);
        }
    }
    return places;
}

// The slurs that are there already: from one note to anywhere, or from the first to the last of a range.
static std::vector<Spanner*> slursAt(MasterScore* ms, const SlurPlace& p, bool anyEnd)
{
    std::vector<Spanner*> found;
    for (const auto& entry : ms->spanner()) {
        Spanner* sp = entry.second;
        if (sp->isSlur() && sp->startElement() == p.first && (anyEnd || sp->endElement() == p.last)) {
            found.push_back(sp);
        }
    }
    return found;
}

static std::string setSlur(MasterScore* ms, const std::string& target, const std::string& last, bool on, Range& range)
{
    const std::vector<SlurPlace> places = slurPlaces(ms, target, last);
    if (places.empty()) {
        return "no notes to slur";
    }
    bool any = false;
    for (const SlurPlace& p : places) {
        const std::vector<Spanner*> there = slursAt(ms, p, last.empty());
        any |= p.last || !there.empty();
        if (on && there.empty() && p.last) {
            range.add(p.first->tick());
            range.add(p.last->tick());
            ms->addSlur(p.first, p.last, nullptr);
        } else if (!on) {
            for (Spanner* sp : there) {
                range.add(sp->tick());
                range.add(sp->tick2());
                ms->undoRemoveElement(sp);
            }
        }
    }
    return any ? "" : "no next note";
}

struct LineKind {
    const char* name;
    HairpinType type;
    const char16_t* text;
    const char16_t* textAgain;      // on the next system
};
static const LineKind LINES[] = {
    { "cresc", HairpinType::CRESC_HAIRPIN, nullptr, nullptr },
    { "dim", HairpinType::DIM_HAIRPIN, nullptr, nullptr },
    { "crescText", HairpinType::CRESC_LINE, u"cresc.", u"(cresc.)" },
    { "dimText", HairpinType::DIM_LINE, u"dim.", u"(dim.)" },
};

struct LinePlace {
    staff_idx_t staff = 0;
    Fraction from, to;
    bool one = false;               // a single note or rest, not a range
};

// Over a range on every staff; at one note as long as it is held, up to the next dynamic, as on desktop.
static std::vector<LinePlace> linePlaces(MasterScore* ms, const std::string& target, const std::string& last)
{
    std::vector<LinePlace> places;
    if (!last.empty()) {
        const Block k = findBlock(ms, target, last);
        for (staff_idx_t staff = k.top; k && staff <= k.bottom; ++staff) {
            places.push_back({ staff, k.from, k.to, false });
        }
        return places;
    }
    if (const ChordRest* cr = cornerOf(ms, target)) {
        LinePlace p { cr->staffIdx(), cr->tick(), cr->isChord() ? toChord(cr)->endTickIncludingTied() : cr->endTick(), true };
        for (const Segment* s = cr->segment()->next1(Segment::CHORD_REST_OR_TIME_TICK_TYPE); s && s->tick() < p.to;
             s = s->next1(Segment::CHORD_REST_OR_TIME_TICK_TYPE)) {
            if (s->findAnnotation(ElementType::DYNAMIC, staff2track(p.staff), staff2track(p.staff + 1) - 1)) {
                p.to = s->tick();
            }
        }
        places.push_back(p);
    }
    return places;
}

// What the key takes away: at one note the line over it, in a range the lines that lie in it.
static std::vector<Hairpin*> linesAt(MasterScore* ms, const LinePlace& p, HairpinType type)
{
    std::vector<Hairpin*> found;
    for (const auto& entry : ms->spanner()) {
        Spanner* sp = entry.second;
        if (sp->isHairpin() && sp->staffIdx() == p.staff && toHairpin(sp)->hairpinType() == type
            && (p.one ? sp->tick() <= p.from && sp->tick2() > p.from : sp->tick() >= p.from && sp->tick2() <= p.to)) {
            found.push_back(toHairpin(sp));
        }
    }
    return found;
}

static std::string setLine(MasterScore* ms, const std::string& target, const std::string& last, const std::string& name, bool on, Range& range)
{
    const LineKind* kind = std::find_if(std::begin(LINES), std::end(LINES), [&](const LineKind& k) { return name == k.name; });
    if (kind == std::end(LINES)) {
        return "unknown line";
    }
    const std::vector<LinePlace> places = linePlaces(ms, target, last);
    if (places.empty()) {
        return "target not found";
    }
    auto remove = [&](Hairpin* h) {
        range.add(h->tick());
        range.add(h->tick2());
        ms->undoRemoveElement(h);
    };
    for (const LinePlace& p : places) {
        if (!on) {
            for (Hairpin* h : linesAt(ms, p, kind->type)) {
                remove(h);
            }
            continue;
        }
        bool there = false;
        std::vector<Hairpin*> others;       // of another kind at exactly this place: the new one takes theirs
        for (const auto& entry : ms->spanner()) {
            Spanner* sp = entry.second;
            if (sp->isHairpin() && sp->staffIdx() == p.staff && sp->tick() == p.from && sp->tick2() == p.to) {
                if (toHairpin(sp)->hairpinType() == kind->type) {
                    there = true;
                } else {
                    others.push_back(toHairpin(sp));
                }
            }
        }
        if (there || p.to <= p.from) {
            continue;
        }
        for (Hairpin* h : others) {
            remove(h);
        }
        Hairpin* h = Factory::createHairpin(ms->dummy()->segment());
        h->setHairpinType(kind->type);
        if (kind->text) {
            h->setBeginText(String(kind->text));
            h->setContinueText(String(kind->textAgain));
        }
        h->setInitialTrackAndVoiceAssignment(staff2track(p.staff), false);
        h->setTrack2(h->track());
        h->setTick(p.from);
        h->setTick2(p.to);
        ms->undoAddElement(h);
        range.add(p.from);
        range.add(p.to);
    }
    return "";
}

// What is there, everywhere in this place: does the key put it on or take it away? `canSlur`: is there anything to slur?
std::string Session::lineInfo(const std::string& target, const std::string& last)
{
    MasterScore* ms = masterScore();
    const std::vector<SlurPlace> slurs = ms ? slurPlaces(ms, target, last) : std::vector<SlurPlace>();
    const std::vector<LinePlace> places = ms ? linePlaces(ms, target, last) : std::vector<LinePlace>();
    const bool slur = !slurs.empty() && std::all_of(slurs.begin(), slurs.end(), [&](const SlurPlace& p) { return !slursAt(ms, p, last.empty()).empty(); });
    const bool can = std::any_of(slurs.begin(), slurs.end(), [](const SlurPlace& p) { return p.last; });
    std::string lines;
    for (const LineKind& k : LINES) {
        if (!places.empty() && std::all_of(places.begin(), places.end(), [&](const LinePlace& p) { return !linesAt(ms, p, k.type).empty(); })) {
            lines += std::string(lines.empty() ? "" : ",") + "\"" + k.name + "\"";
        }
    }
    return okJson(std::string(",\"slur\":") + (slur ? "true" : "false") + ",\"canSlur\":" + (can ? "true" : "false") + ",\"lines\":[" + lines + "]");
}

// Which marks all these chords have, and how many chords there are: does the key put the mark on or take it away?
std::string Session::markInfo(const std::string& target, const std::string& last)
{
    MasterScore* ms = masterScore();
    const std::vector<Chord*> chords = ms ? chordsIn(ms, target, last) : std::vector<Chord*>();
    return okJson(",\"chords\":" + std::to_string(chords.size()) + ",\"marks\":" + quotedMarks([&](const Mark& m) {
        return !chords.empty() && std::all_of(chords.begin(), chords.end(), [&](const Chord* c) { return hasMark(c, m); });
    }));
}

struct Session::KeptOrder {
    Segment* seg = nullptr;
    std::vector<EngravingItem*> items;
    MeasureBase* frame = nullptr;       // instead of the segment: title and so on
};

// The same for the verses of one note.
struct Session::KeptVerses {
    ChordRest* cr = nullptr;
    std::vector<Lyrics*> lyrics;
};

std::vector<Session::KeptVerses> Session::verseOrder() const
{
    std::vector<KeptVerses> kept;
    forEachChordRest(masterScore(), [&](ChordRest* cr) {
        if (cr->lyrics().size() > 1) {
            kept.push_back({ cr, cr->lyrics() });
        }
    });
    return kept;
}

void Session::restoreVerseOrder(const std::vector<KeptVerses>& kept)
{
    std::map<const ChordRest*, const std::vector<Lyrics*>*> was;
    for (const KeptVerses& k : kept) {
        was[k.cr] = &k.lyrics;
    }
    forEachChordRest(masterScore(), [&](ChordRest* cr) {
        const auto k = was.find(cr);
        if (k != was.end() && cr->lyrics() != *k->second
            && std::is_permutation(cr->lyrics().begin(), cr->lyrics().end(), k->second->begin(), k->second->end())) {
            cr->lyrics() = *k->second;
        }
    });
}

std::vector<Session::KeptOrder> Session::textOrder() const
{
    std::vector<KeptOrder> kept;
    for (Score* s : masterScore()->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::All); seg; seg = seg->next1()) {
            if (seg->annotations().size() > 1) {
                kept.push_back({ seg, seg->annotations() });
            }
        }
        for (MeasureBase* mb = s->first(); mb; mb = mb->next()) {
            if (mb->isVBox() && mb->el().size() > 1) {
                kept.push_back({ nullptr, { mb->el().begin(), mb->el().end() }, mb });
            }
        }
    }
    return kept;
}

void Session::restoreTextOrder(const std::vector<KeptOrder>& kept)
{
    // by going through the score, not the list: a segment in it might be gone
    std::map<const Segment*, const std::vector<EngravingItem*>*> was;
    std::map<const MeasureBase*, const std::vector<EngravingItem*>*> frames;
    for (const KeptOrder& k : kept) {
        if (k.frame) {
            frames[k.frame] = &k.items;
        } else {
            was[k.seg] = &k.items;
        }
    }
    for (Score* s : masterScore()->scoreList()) {
        for (MeasureBase* mb = s->first(); mb; mb = mb->next()) {
            const auto k = frames.find(mb);
            if (k != frames.end() && std::is_permutation(mb->el().begin(), mb->el().end(), k->second->begin(), k->second->end())) {
                std::copy(k->second->begin(), k->second->end(), mb->el().begin());
            }
        }
    }
    for (Score* s : masterScore()->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::All); seg; seg = seg->next1()) {
            const auto k = was.find(seg);
            auto& now = const_cast<std::vector<EngravingItem*>&>(seg->annotations());
            if (k != was.end() && now != *k->second && std::is_permutation(now.begin(), now.end(), k->second->begin(), k->second->end())) {
                now = *k->second;
            }
        }
    }
}

// A file is read with each fermata behind the other marks at its place, so keep them there: copies that load a snapshot
// and copies that edited all along must stay the same.
static void fermatasLast(MasterScore* ms)
{
    for (Score* s : ms->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::All); seg; seg = seg->next1()) {
            if (seg->annotations().size() > 1) {
                auto& items = const_cast<std::vector<EngravingItem*>&>(seg->annotations());
                std::stable_partition(items.begin(), items.end(), [](const EngravingItem* e) { return !e->isFermata(); });
            }
        }
    }
}

// A file is read staff by staff, so texts at one place are in the order of their staves; in an edited score those of different staves
// are in any order. It counts as soon as the staves aren't different ones any more (a tempo stays when the top staff goes).
static void textsByStaff(MasterScore* ms)
{
    auto byStaff = [](const EngravingItem* a, const EngravingItem* b) { return a->staffIdx() < b->staffIdx(); };
    for (Score* s : ms->scoreList()) {
        for (Segment* seg = s->firstSegment(SegmentType::All); seg; seg = seg->next1()) {
            auto& items = const_cast<std::vector<EngravingItem*>&>(seg->annotations());
            std::stable_sort(items.begin(), items.end(), byStaff);
        }
        for (MeasureBase* m = s->first(); m; m = m->next()) {
            if (m->isMeasure()) {
                std::stable_sort(m->el().begin(), m->el().end(), byStaff);
            }
        }
    }
}

// ---- key and time signatures, tempo, texts, bar lines, repeats, grace notes: the palette ----

// The bar of a bar, note, chord or rest.
static Measure* barOf(MasterScore* ms, const std::string& target)
{
    if (Measure* m = findBar(ms, target)) {
        return m;
    }
    const ChordRest* cr = cornerOf(ms, target);
    return cr ? cr->measure() : nullptr;
}

struct Bars {
    Measure* first = nullptr;
    Measure* last = nullptr;
    explicit operator bool() const { return first && last; }
};
static Bars barsOf(MasterScore* ms, const std::string& target, const std::string& last)
{
    if (last.empty()) {
        Measure* m = barOf(ms, target);
        return { m, m };
    }
    if (Measure* a = findBar(ms, target)) {
        Measure* b = findBar(ms, last);
        return b && b->tick() < a->tick() ? Bars { b, a } : Bars { a, b };
    }
    const Block k = findBlock(ms, target, last);
    return k ? Bars { ms->tick2measure(k.from), ms->tick2measure(k.to - Fraction::eps()) } : Bars();
}

// Not one that layout repeats at the start of a system; after an undo that can stand there beside the real one.
static EngravingItem* signatureAt(const Measure* m, SegmentType type, staff_idx_t staff)
{
    for (const Segment* s = m->first(); s && s->tick() == m->tick(); s = s->next()) {
        EngravingItem* e = s->segmentType() == type ? s->element(staff2track(staff)) : nullptr;
        if (e && !e->generated()) {
            return e;
        }
    }
    return nullptr;
}
static KeySig* keySigAt(const Measure* m, staff_idx_t staff) { return toKeySig(signatureAt(m, SegmentType::KeySig, staff)); }

// From the start of a bar, on all staves; `key`: flats are negative; null takes the signature away.
static std::string setKey(MasterScore* ms, const std::string& target, const int* key, Range& range)
{
    const Measure* m = barOf(ms, target);
    if (!m) {
        return "target not found";
    }
    range.add(m->tick());
    range.add(m->endTick());
    for (Staff* staff : ms->staves()) {
        KeySig* there = keySigAt(m, staff->idx());
        if (!key) {
            if (there) {
                ms->undoRemoveElement(there);
            }
        } else if (!there || there->keySigEvent().custom() || there->keySigEvent().isAtonal() || there->concertKey() != Key(*key)) {
            if (there && m->findSegment(SegmentType::KeySig, m->tick()) != there->segment()) {
                ms->undoRemoveElement(there);
            }
            KeySigEvent k;
            k.setConcertKey(Key(*key));
            k.setKey(Key(*key));
            ms->undoChangeKeySig(staff, m->tick(), k);
            // It may have gone into a segment left over from when this bar began a system, which layout has switched off:
            // then it is neither drawn nor saved.
            for (Staff* linked : staff->staffList()) {
                if (KeySig* added = keySigAt(linked->score()->tick2measure(m->tick()), linked->idx())) {
                    added->segment()->setEnabled(true);
                    added->segment()->setHeader(false);
                    // As TRead::read(KeySig*) does: else those who open the score later have another setting than we do.
                    Part* part = linked->part();
                    if (std::abs(int(added->key())) > 6 && part->preferSharpFlat() == PreferSharpFlat::AUTO
                        && !added->concertPitch() && !part->instrument(added->tick())->transpose().isZero()) {
                        part->undoChangeProperty(Pid::PREFER_SHARP_FLAT, int(PreferSharpFlat::NONE));
                    }
                }
            }
        }
    }
    return "";
}

static TimeSig* timeSigAt(const Measure* m)
{
    return toTimeSig(signatureAt(m, SegmentType::TimeSig, 0));
}

static const std::map<std::string, std::pair<Fraction, TimeSigType> > TIME_SIGNS {
    { "C", { Fraction(4, 4), TimeSigType::FOUR_FOUR } }, { "cut", { Fraction(2, 2), TimeSigType::ALLA_BREVE } }
};

// From a bar up to the next time signature, on all staves: the music there is divided into new bars. `time` empty: takes the
// signature away, and the one before goes on.
// Tuplets that don't have the length that their ratio says, filled exactly by their notes, all in one bar. The file only has the ratio.
static int oddTuplets(MasterScore* ms)
{
    int odd = 0;
    std::set<const Tuplet*> seen;
    forEachChordRest(ms, [&](ChordRest* cr) {
        for (const Tuplet* t = cr->tuplet(); t && seen.insert(t).second; t = t->tuplet()) {
            bool whole = true;
            const Fraction unit = t->baseLen().fraction();
            Fraction sum;
            for (const DurationElement* e : t->elements()) {
                sum += e->ticks();
                whole &= !e->isChordRest() || !t->elements().front()->isChordRest() || e->measure() == t->elements().front()->measure();
            }
            whole &= t->ticks() == unit * Fraction(t->ratio().denominator(), 1) && sum == unit * Fraction(t->ratio().numerator(), 1);
            odd += !whole;
        }
    });
    return odd;
}

// Tuplets that a new time signature at this bar would cut in two. MuseScore halves those cut exactly in their middle (and breaks the bar
// if their last note is cut or begins there), and refuses all others.
static std::string tupletsAcross(Measure* from, const Fraction& sig)
{
    std::string first;
    int more = 0;
    // a pickup bar stays as it is
    if (!from->prevMeasure() && from->nextMeasure() && from->ticks() != from->timesig()) {
        from = from->nextMeasure();
        if (timeSigAt(from)) {
            return first;
        }
    }
    std::set<const Tuplet*> seen;
    Fraction origin(-1, 1);     // where the new bars are counted from: again after every frame
    for (MeasureBase* mb = from; mb; mb = mb->next()) {
        if (!mb->isMeasure()) {
            origin = Fraction(-1, 1);
            continue;
        }
        const Measure* m = toMeasure(mb);
        if (m != from && timeSigAt(m)) {
            break;
        }
        if (origin < Fraction(0, 1)) {
            origin = m->tick();
        }
        for (Segment* seg = m->first(SegmentType::ChordRest); seg; seg = seg->next(SegmentType::ChordRest)) {
            for (track_idx_t t = 0; t < m->score()->ntracks(); ++t) {
                const ChordRest* cr = seg->element(t) ? toChordRest(seg->element(t)) : nullptr;
                const Tuplet* tuplet = cr ? cr->topTuplet() : nullptr;
                if (!tuplet || !seen.insert(tuplet).second) {
                    continue;
                }
                const Fraction start = tuplet->tick() - origin;
                const Fraction bar = sig * Fraction(start.ticks() / sig.ticks() + 1, 1), room = bar - start;
                if (tuplet->ticks() <= room) {
                    continue;
                }
                if (!first.empty()) {
                    ++more;
                    continue;
                }
                std::string part = cr->part()->partName().toStdString();
                part.erase(std::remove_if(part.begin(), part.end(), [](char c) { return c == '"' || c == '\\' || uint8_t(c) < 32; }), part.end());
                first = "bar " + std::to_string(m->no() + 1) + ", " + part + ": a tuplet would cross a bar line";
            }
        }
        if (m->sectionBreak()) {
            break;
        }
    }
    return first.empty() ? "" : first + (more ? " (and " + std::to_string(more) + " more)" : "");
}

// What a time signature command asks for at a bar. Not empty: why it can't be.
static std::string wantedTime(MasterScore* ms, Measure* m, const std::string& time, Fraction& sig, TimeSigType& kind)
{
    kind = TimeSigType::NORMAL;
    if (const auto sign = TIME_SIGNS.find(time); sign != TIME_SIGNS.end()) {
        sig = sign->second.first;
        kind = sign->second.second;
    } else if (!time.empty()) {
        int n = 0, d = 0;
        char more = 0;
        if (std::sscanf(time.c_str(), "%d/%d%c", &n, &d, &more) != 2 || n < 1 || n > 32 || d < 1 || d > 32 || (d & (d - 1))) {
            return "bad time signature";
        }
        sig = Fraction(n, d);
    } else if (!m->prevMeasure()) {
        return "the first bar";
    } else {
        const TimeSig* before = ms->staff(0)->timeSig(m->tick() - Fraction::eps());
        sig = before ? before->sig() : Fraction(4, 4);
    }
    return "";
}

// Why nobody should give this time signature, or nothing. Changes nothing, and is quick. The same as the command with `whole`; without, it halves some tuplets,
// and desktop joins the halves again at the next time signature, but what they were isn't in the file.
std::string Session::timeProblem(const std::string& target, const std::string& time)
{
    MasterScore* ms = masterScore();
    Measure* m = ms ? barOf(ms, target) : nullptr;
    Fraction sig;
    TimeSigType kind;
    if (!m || !wantedTime(ms, m, time, sig, kind).empty() || (time.empty() && !timeSigAt(m))) {
        return "";      // the command says so itself
    }
    return tupletsAcross(m, sig);
}

// `across`: what to say if a tuplet is in the way. `whole`: then refuse, before anything is touched.
static std::string setTime(MasterScore* ms, const std::string& target, const std::string& time, bool whole, std::string& across, Range& range)
{
    Measure* m = barOf(ms, target);
    if (!m) {
        return "target not found";
    }
    TimeSig* there = timeSigAt(m);
    if (time.empty() && !there) {
        return "";
    }
    Fraction sig;
    TimeSigType kind;
    if (const std::string bad = wantedTime(ms, m, time, sig, kind); !bad.empty()) {
        return bad;
    }
    across = tupletsAcross(m, sig);
    if (whole && !across.empty()) {
        return across;
    }
    range.add(m->tick());
    const TimeSig* next = ms->staff(0)->nextTimeSig(m->tick() + Fraction::eps());
    range.add(next ? next->tick() : ms->lastMeasure()->endTick());
    // MuseScore moves the ends of lyric lines along (see insertBars).
    dropLyricLines(ms, LyricLines::All);
    ms->setLayoutAll();
    const Fraction from = m->tick();
    if (time.empty()) {
        ms->cmdRemoveTimeSig(there);
    } else {
        TimeSig* ts = Factory::createTimeSig(ms->dummy()->segment());
        ts->setSig(sig, kind);
        ms->cmdAddTimeSig(m, 0, ts, false);
    }
    // Endings go over whole bars.
    for (Score* s : ms->scoreList()) {
        std::vector<Spanner*> endings;
        for (const auto& entry : s->spanner()) {
            if (entry.second->isVolta()) {
                endings.push_back(entry.second);
            }
        }
        for (Spanner* sp : endings) {
            const Fraction start = s->tick2measure(sp->tick())->tick(), end = s->tick2measure(sp->tick2() - Fraction::eps())->endTick();
            if (start != sp->tick()) {
                sp->undoChangeProperty(Pid::SPANNER_TICK, start);
            }
            if (end != sp->tick2()) {
                sp->undoChangeProperty(Pid::SPANNER_TICKS, end - start);
            }
        }
    }
    // Notes split over a bar line get ties marked as made by layout, which undo would not bring back.
    forEachChordRest(ms, [](ChordRest* cr) {
        for (Note* n : cr->isChord() ? toChord(cr)->notes() : std::vector<Note*>()) {
            if (n->tieFor()) {
                n->tieFor()->setGenerated(false);
            }
        }
    });
    // the last new bar may reach further than the old ones did
    next = ms->staff(0)->nextTimeSig(from + Fraction::eps());
    range.add(next ? next->tick() : ms->lastMeasure()->endTick());
    return "";
}

// Text at a note or rest. Tempos and rehearsal marks belong to the whole score, wherever they are put.
struct TextKind {
    const char* name;
    ElementType type;
    bool system;
};
static const TextKind TEXTS[] = {
    { "staff", ElementType::STAFF_TEXT, false },
    { "expression", ElementType::EXPRESSION, false },
    { "system", ElementType::SYSTEM_TEXT, true },
    { "rehearsal", ElementType::REHEARSAL_MARK, true },
    { "tempo", ElementType::TEMPO_TEXT, true },
};
static const TextKind* findText(const std::string& name)
{
    const TextKind* k = std::find_if(std::begin(TEXTS), std::end(TEXTS), [&](const TextKind& t) { return name == t.name; });
    return k == std::end(TEXTS) ? nullptr : k;
}

static TextBase* textAt(const ChordRest* cr, const TextKind& kind)
{
    for (EngravingItem* e : cr->segment()->annotations()) {
        if (e->type() == kind.type && (kind.system || e->staffIdx() == cr->staffIdx())) {
            return toTextBase(e);
        }
    }
    return nullptr;
}

// As after reading the file: see setDynamic.
static void fermatasLast(EngravingItem* added)
{
    for (EngravingObject* o : added->linkList()) {
        auto& items = const_cast<std::vector<EngravingItem*>&>(toSegment(o->explicitParent())->annotations());
        std::stable_partition(items.begin(), items.end(), [](const EngravingItem* i) { return !i->isFermata(); });
    }
}

// Texts in the frame at the top, which belong to no note.
struct FrameTextKind {
    const char* name;
    TextStyleType style;
};
static const FrameTextKind FRAME_TEXTS[] = {
    { "title", TextStyleType::TITLE }, { "subtitle", TextStyleType::SUBTITLE }, { "composer", TextStyleType::COMPOSER }, { "lyricist", TextStyleType::LYRICIST },
};
static const FrameTextKind* findFrameText(const std::string& name)
{
    const FrameTextKind* k = std::find_if(std::begin(FRAME_TEXTS), std::end(FRAME_TEXTS), [&](const FrameTextKind& t) { return name == t.name; });
    return k == std::end(FRAME_TEXTS) ? nullptr : k;
}
static bool inFrame(const EngravingObject* o)
{
    return o && o->isText() && o->explicitParent() && o->explicitParent()->isVBox();
}
static TextBase* textInTopFrame(MasterScore* ms, const FrameTextKind& kind)
{
    MeasureBase* mb = ms->first();
    for (EngravingItem* e : mb && mb->isVBox() ? mb->el() : ElementList()) {
        if (e->isText() && toText(e)->textStyleType() == kind.style) {
            return toText(e);
        }
    }
    return nullptr;
}

// A text by its id (not a tempo), if it is in the score.
static TextBase* findText(MasterScore* ms, const std::string& id)
{
    EngravingObject* o = findItem(ms, id);
    if (inFrame(o)) {
        for (MeasureBase* mb = ms->first(); mb; mb = mb->next()) {
            if (mb == o->explicitParent() && std::find(mb->el().begin(), mb->el().end(), o) != mb->el().end()) {
                return toTextBase(o);
            }
        }
        return nullptr;
    }
    const bool known = o && std::any_of(std::begin(TEXTS), std::end(TEXTS), [&](const TextKind& k) { return k.type == o->type() && k.type != ElementType::TEMPO_TEXT; });
    if (!known || !o->explicitParent() || !o->explicitParent()->isSegment()) {
        return nullptr;
    }
    const Segment* seg = toSegment(o->explicitParent());
    const auto& items = seg->annotations();
    const bool there = std::find(items.begin(), items.end(), o) != items.end() && seg->measure() && ms->tick2measure(seg->tick()) == seg->measure();
    return there ? toTextBase(o) : nullptr;
}

// Formatting around the whole of it stays.
static void changeText(TextBase* t, const String& text)
{
    if (t->plainText() == text) {
        return;
    }
    const String old = t->xmlText();
    size_t from = 0, to = old.size();
    while (from < to && old.at(from) == u'<' && old.indexOf(u'>', from) != muse::nidx && old.mid(from, 5) != u"<sym>") {
        from = old.indexOf(u'>', from) + 1;
    }
    while (to > from && old.at(to - 1) == u'>') {
        const size_t tag = old.left(to).lastIndexOf(u'<');
        if (tag == muse::nidx || tag < from || old.at(tag + 1) != u'/' || old.mid(tag, 6) == u"</sym>") {
            break;
        }
        to = tag;
    }
    const bool plain = !old.mid(from, to - from).contains(u'<');
    t->undoChangeProperty(Pid::TEXT, plain ? old.left(from) + text.toXmlEscaped() + old.mid(to) : text.toXmlEscaped());
}

// `target`: a text to change, or the note or rest for one. `text`: '' = none; null = the next letter or number (rehearsal marks).
// `another`: beside those that are there, but a place has one rehearsal mark at most.
static std::string setText(MasterScore* ms, const std::string& target, const std::string& style, const String* text, bool another, EngravingObject*& created, Range& range)
{
    if (TextBase* t = findText(ms, target)) {
        if (!text) {
            return "unknown text";
        }
        if (text->size() > 500) {
            return "text too long";
        }
        range.add(t->tick());
        if (text->isEmpty()) {
            ms->undoRemoveElement(t);
        } else {
            changeText(t, *text);
        }
        return "";
    }
    if (const FrameTextKind* frame = findFrameText(style)) {        // one of each
        if (!text) {
            return "unknown text";
        }
        if (text->size() > 500) {
            return "text too long";
        }
        range.add(Fraction(0, 1));
        TextBase* there = textInTopFrame(ms, *frame);
        if (there && text->isEmpty()) {
            ms->undoRemoveElement(there);
        } else if (there) {
            changeText(there, *text);
        } else if (!text->isEmpty()) {
            TextBase* t = ms->addText(frame->style);
            t->undoChangeProperty(Pid::TEXT, text->toXmlEscaped());
            created = t;
        }
        return "";
    }
    const TextKind* kind = findText(style);
    ChordRest* cr = cornerOf(ms, target);
    if (!kind || kind->type == ElementType::TEMPO_TEXT || (!text && kind->type != ElementType::REHEARSAL_MARK)) {
        return "unknown text";
    }
    if (!cr) {
        return "target not found";
    }
    if (text && text->size() > 500) {
        return "text too long";
    }
    TextBase* there = another && kind->type != ElementType::REHEARSAL_MARK ? nullptr : textAt(cr, *kind);
    range.add(cr->tick());
    if (text && text->isEmpty()) {
        if (there) {
            ms->undoRemoveElement(there);
        }
        return "";
    }
    if (there) {
        if (text) {
            changeText(there, *text);
        }
        return "";
    }
    Segment* seg = ms->dummy()->segment();
    TextBase* t = nullptr;
    switch (kind->type) {
    case ElementType::STAFF_TEXT: t = Factory::createStaffText(seg);
        break;
    case ElementType::EXPRESSION: t = Factory::createExpression(seg);
        break;
    case ElementType::SYSTEM_TEXT: t = Factory::createSystemText(seg);
        break;
    default: t = Factory::createRehearsalMark(seg);
        break;
    }
    if (text) {
        t->setXmlText(text->toXmlEscaped());
    } else {
        t->setParent(cr->segment());
        t->setTrack(0);
        const String next = ms->createRehearsalMarkText(toRehearsalMark(t));
        t->setXmlText(next.isEmpty() ? String(u"A") : next);        // empty: the one before is a name, say "Chorus"
    }
    cr->undoAddAnnotation(t);
    fermatasLast(t);
    created = t;
    return "";
}

static const std::map<std::string, const char*> BEATS {
    { "1/2", "<sym>metNoteHalfUp</sym>" }, { "3/4", "<sym>metNoteHalfUp</sym><sym>space</sym><sym>metAugmentationDot</sym>" },
    { "1/4", "<sym>metNoteQuarterUp</sym>" }, { "3/8", "<sym>metNoteQuarterUp</sym><sym>space</sym><sym>metAugmentationDot</sym>" },
    { "1/8", "<sym>metNote8thUp</sym>" }, { "3/16", "<sym>metNote8thUp</sym><sym>space</sym><sym>metAugmentationDot</sym>" },
};
// Beats per minute that desktop's palette gives these words.
static const std::map<std::string, double> TEMPO_WORDS {
    { "grave", 35 }, { "largo", 50 }, { "lento", 52.5 }, { "larghetto", 63 }, { "adagio", 71 }, { "andante", 92 }, { "andantino", 94 },
    { "moderato", 114 }, { "allegretto", 116 }, { "allegro", 144 }, { "vivace", 172 }, { "presto", 187 }, { "prestissimo", 200 },
};

bool Session::metronomeMark(const std::string& beat, double bpm, String& xml, BeatsPerSecond& tempo)
{
    const auto note = BEATS.find(beat);
    if (note == BEATS.end() || !(bpm >= 5 && bpm <= 999)) {
        return false;
    }
    int n = 1, d = 4;
    std::sscanf(note->first.c_str(), "%d/%d", &n, &d);
    tempo = BeatsPerSecond(bpm / 60 * 4 * n / d);
    char number[16];
    std::snprintf(number, sizeof number, "%g", bpm);
    xml = String::fromUtf8(note->second) + u" = " + String::fromUtf8(number);
    return true;
}

// Words, a metronome mark (so many `beat`s a minute), or both; neither: takes the tempo away. Words that say no tempo leave it as it was.
static std::string setTempo(MasterScore* ms, const std::string& target, const String& words, double bpm, const std::string& beat,
                            EngravingObject*& created, Range& range)
{
    ChordRest* cr = cornerOf(ms, target);
    if (!cr) {
        return "target not found";
    }
    String mark;
    BeatsPerSecond tempo = ms->tempo(cr->tick());
    if ((bpm != 0 && !Session::metronomeMark(beat.empty() ? "1/4" : beat, bpm, mark, tempo)) || words.size() > 200) {
        return "bad tempo";
    }
    const TextKind& kind = *findText("tempo");
    TempoText* there = toTempoText(textAt(cr, kind));
    range.add(cr->tick());
    if (words.isEmpty() && bpm == 0) {
        if (there) {
            ms->undoRemoveElement(there);
        }
        return "";
    }
    String xml = words.toXmlEscaped();
    if (bpm != 0) {
        xml += (xml.isEmpty() ? u"" : u" ") + mark;
    } else if (const auto w = TEMPO_WORDS.find(words.toLower().toStdString()); w != TEMPO_WORDS.end()) {
        tempo = BeatsPerSecond(w->second / 60);
    }
    if (there) {
        if (there->xmlText() == xml && std::abs(there->tempo().val - tempo.val) < 1e-4) {
            return "";
        }
        EngravingObject* t = there;     // TempoText hides it
        t->undoChangeProperty(Pid::TEMPO_FOLLOW_TEXT, false);
        t->undoChangeProperty(Pid::TEXT, xml);
        t->undoChangeProperty(Pid::TEMPO, tempo);
        t->undoChangeProperty(Pid::TEMPO_FOLLOW_TEXT, bpm != 0);
        return "";
    }
    TempoText* t = Factory::createTempoText(ms->dummy()->segment());
    t->setXmlText(xml);
    t->setTempo(tempo);
    t->setFollowText(bpm != 0);
    cr->undoAddAnnotation(t);
    fermatasLast(t);
    created = t;
    return "";
}

static const std::map<std::string, BarLineType> BAR_LINES {
    { "normal", BarLineType::NORMAL }, { "double", BarLineType::DOUBLE }, { "final", BarLineType::END },
    { "dashed", BarLineType::BROKEN }, { "dotted", BarLineType::DOTTED },
};

// The bar line behind the (last) bar, or repeat signs at the start of the first and the end of the last bar.
static std::string setBarLine(MasterScore* ms, const std::string& target, const std::string& last, const std::string& line, bool on, Range& range)
{
    const Bars bars = barsOf(ms, target, last);
    if (!bars) {
        return "target not found";
    }
    const bool start = line == "startRepeat", end = line == "endRepeat", both = line == "repeat";
    if (start || end || both) {
        for (Score* s : ms->scoreList()) {
            if (!end) {
                s->tick2measure(bars.first->tick())->undoChangeProperty(Pid::REPEAT_START, on);
            }
            if (!start) {
                s->tick2measure(bars.last->tick())->undoChangeProperty(Pid::REPEAT_END, on);
            }
        }
        if (!start) {
            ms->undoUpdatePlayCountText(bars.last);
        }
    } else {
        const auto type = BAR_LINES.find(line);
        if (type == BAR_LINES.end()) {
            return "unknown bar line";
        }
        const BarLine* bl = bars.last->endBarLine();
        bl = bl ? bl : bars.last->coveringMMRestOrThis()->endBarLine();
        if (!bl) {
            return "not possible here";
        }
        if (bars.last->repeatEnd()) {
            for (Score* s : ms->scoreList()) {
                s->tick2measure(bars.last->tick())->undoChangeProperty(Pid::REPEAT_END, false);
            }
            ms->undoUpdatePlayCountText(bars.last);
        }
        const bool nextStarts = bars.last->nextMeasure() && bars.last->nextMeasure()->repeatStart();
        // One that nobody chose is as layout last drew it: double if a key change follows on the next line, say. Everyone's lines
        // may break elsewhere (the continuous view has none), so start from the plain one.
        for (Score* s : ms->scoreList()) {
            for (Measure* m : { s->tick2measure(bars.last->tick()), s->tick2measureMM(bars.last->tick()) }) {
                const Segment* seg = m ? m->last(SegmentType::EndBarLine) : nullptr;
                for (EngravingItem* e : seg ? seg->elist() : std::vector<EngravingItem*>()) {
                    if (e && e->generated() && e->isBarLine()) {
                        toBarLine(e)->setBarLineType(m->nextMeasure() ? BarLineType::NORMAL : BarLineType::END);
                    }
                }
            }
        }
        ms->undoChangeBarLineType(const_cast<BarLine*>(bl), type->second, true);
        if (nextStarts) {       // a sign of its own, to be taken away by itself
            for (Score* s : ms->scoreList()) {
                s->tick2measure(bars.last->endTick())->undoChangeProperty(Pid::REPEAT_START, true);
            }
        }
    }
    range.add(bars.first->tick());
    range.add(bars.last->endTick());
    return "";
}

static const std::map<std::string, MarkerType> MARKERS {
    { "segno", MarkerType::SEGNO }, { "coda", MarkerType::CODA }, { "fine", MarkerType::FINE }, { "toCoda", MarkerType::TOCODA },
};
static const std::map<std::string, JumpType> JUMPS {
    { "DC", JumpType::DC }, { "DCalFine", JumpType::DC_AL_FINE }, { "DCalCoda", JumpType::DC_AL_CODA },
    { "DS", JumpType::DS }, { "DSalFine", JumpType::DS_AL_FINE }, { "DSalCoda", JumpType::DS_AL_CODA },
};

static bool isJump(const EngravingItem* e, const std::string& name)
{
    const auto m = MARKERS.find(name);
    const auto j = JUMPS.find(name);
    return (m != MARKERS.end() && e->isMarker() && toMarker(e)->markerType() == m->second)
           || (j != JUMPS.end() && e->isJump() && toJump(e)->jumpType() == j->second);
}

// Segno, coda, D.S. and so on. A bar has one jump at most: another one takes its place.
static std::string setJump(MasterScore* ms, const std::string& target, const std::string& name, bool on, EngravingObject*& created, Range& range)
{
    Measure* m = barOf(ms, target);
    const auto marker = MARKERS.find(name);
    const auto jump = JUMPS.find(name);
    if (marker == MARKERS.end() && jump == JUMPS.end()) {
        return "unknown sign";
    }
    if (!m) {
        return "target not found";
    }
    range.add(m->tick());
    std::vector<EngravingItem*> gone;
    std::set<EngravingObject*> seen;
    for (EngravingItem* e : m->el()) {
        const bool same = isJump(e, name);
        if (same && on) {
            return "";
        }
        // on several staves there are several, linked: taking away one takes away all
        if ((same || (on && jump != JUMPS.end() && e->isJump())) && !seen.count(e)) {
            for (EngravingObject* o : e->linkList()) {
                seen.insert(o);
            }
            gone.push_back(e);
        }
    }
    for (EngravingItem* e : gone) {
        ms->undoRemoveElement(e);
    }
    if (!on) {
        return "";
    }
    EngravingItem* e = nullptr;
    if (marker != MARKERS.end()) {
        Marker* k = Factory::createMarker(ms->dummy());
        k->setMarkerType(marker->second);
        k->styleChanged();
        e = k;
    } else {
        Jump* j = Factory::createJump(ms->dummy()->measure());
        j->setJumpType(jump->second);
        e = j;
    }
    e->setParent(m);
    e->setTrack(0);
    ms->undoAddElement(e);
    created = e;
    return "";
}

static std::vector<Volta*> endingsIn(const MasterScore* ms, const Bars& bars)
{
    std::vector<Volta*> found;
    std::set<EngravingObject*> seen;
    for (const auto& entry : ms->spanner()) {
        Spanner* sp = entry.second;
        if (sp->isVolta() && sp->tick() < bars.last->endTick() && sp->tick2() > bars.first->tick() && !seen.count(sp)) {
            for (EngravingObject* o : sp->linkList()) {
                seen.insert(o);
            }
            found.push_back(toVolta(sp));
        }
    }
    return found;
}

// First, second, … ending over whole bars. `number` 0: takes away the ones there.
static std::string setEnding(MasterScore* ms, const std::string& target, const std::string& last, int number, bool open, Range& range)
{
    const Bars bars = barsOf(ms, target, last);
    if (!bars) {
        return "target not found";
    }
    if (number < 0 || number > 9) {
        return "bad number";
    }
    const std::vector<Volta*> there = endingsIn(ms, bars);
    const Volta::Type type = open ? Volta::Type::OPEN : Volta::Type::CLOSED;
    if (number && there.size() == 1 && there[0]->tick() == bars.first->tick() && there[0]->tick2() == bars.last->endTick()
        && there[0]->endings() == std::vector<int> { number } && there[0]->voltaType() == type) {
        return "";
    }
    for (Volta* v : there) {
        range.add(v->tick());
        range.add(v->tick2());
        ms->undoRemoveElement(v);
    }
    if (number) {
        Volta* v = Factory::createVolta(ms->dummy());
        v->setVoltaType(type);
        v->setText(String::number(number) + u".");
        v->setEndings({ number });
        v->setTrack(0);
        v->setTrack2(0);
        v->setTick(bars.first->tick());
        v->setTick2(bars.last->endTick());
        ms->undoAddElement(v);
        range.add(v->tick());
        range.add(v->tick2());
    }
    return "";
}

struct GraceKind {
    const char* name;
    NoteType type;
    int length;
};
static const GraceKind GRACES[] = {
    { "acciaccatura", NoteType::ACCIACCATURA, Constants::DIVISION / 2 },
    { "appoggiatura", NoteType::APPOGGIATURA, Constants::DIVISION / 2 },
    { "grace4", NoteType::GRACE4, Constants::DIVISION },
    { "grace16", NoteType::GRACE16, Constants::DIVISION / 4 },
    { "grace32", NoteType::GRACE32, Constants::DIVISION / 8 },
    { "after8", NoteType::GRACE8_AFTER, Constants::DIVISION / 2 },
    { "after16", NoteType::GRACE16_AFTER, Constants::DIVISION / 4 },
    { "after32", NoteType::GRACE32_AFTER, Constants::DIVISION / 8 },
};

// Before or after a note, at its pitch, as desktop does it.
static std::string addGrace(MasterScore* ms, const std::string& target, const std::string& name, EngravingObject*& created, Range& range)
{
    const GraceKind* kind = std::find_if(std::begin(GRACES), std::end(GRACES), [&](const GraceKind& g) { return name == g.name; });
    if (kind == std::end(GRACES)) {
        return "unknown grace note";
    }
    ChordRest* cr = findPlace(ms, target, Fraction(0, 1), -1).cr;
    if (!cr) {
        return "target not found";
    }
    if (!cr->isChord()) {
        return "not a note";
    }
    EngravingObject* o = findItem(ms, target);
    const Note* n = o && o->isNote() ? toNote(o) : toChord(cr)->upNote();
    created = ms->setGraceNote(toChord(cr), n->pitch(), kind->type, kind->length);
    range.add(cr->tick());
    return "";
}

// What the palette shows for a selection. `keyHere`, `timeHere`: there is a signature at this bar, not only one before it.
// Where a text is drawn and how: its box, the line its first letters stand on, font.
// `seg`: null for a text in a frame.
static std::string textJson(const MasterScore* ms, const TextBase* t, const std::string& id, const std::string& style, const std::string& text, const Segment* seg,
                            const System* sys, const RectF& r, double base)
{
    size_t no = 0;
    while (no < ms->pages().size() && (!sys || ms->pages().at(no) != sys->page())) {
        ++no;
    }
    if (no == ms->pages().size()) {
        return failJson("not on a page");
    }
    const auto font = t->font();
    char box[200];
    std::snprintf(box, sizeof(box), ",\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f,\"base\":%.1f,\"points\":%.3f", r.x(), r.y(), r.width(), r.height(), base, font.pointSizeF());
    return okJson(",\"id\":\"" + id + "\",\"style\":\"" + style + "\",\"text\":" + mscz::quoted(text) + ",\"tick\":" + std::to_string(seg ? seg->tick().ticks() : 0)
                  + ",\"bar\":" + std::to_string(seg ? seg->measure()->no() + 1 : 0) + ",\"align\":\""
                  + (t->align() == AlignH::HCENTER ? "center" : t->align() == AlignH::RIGHT ? "right" : "left") + "\"" + ",\"page\":" + std::to_string(no) + ",\"family\":" + mscz::quoted(font.family().id().toStdString())
                  + (font.bold() ? ",\"bold\":true" : "") + (font.italic() ? ",\"italic\":true" : "") + box);
}

static std::string textJson(const MasterScore* ms, const TextBase* t)
{
    std::string style = "text";
    for (const TextKind& k : TEXTS) {
        style = k.type == t->type() ? k.name : style;
    }
    for (const FrameTextKind& k : FRAME_TEXTS) {
        style = inFrame(t) && k.style == t->textStyleType() ? k.name : style;
    }
    const Segment* seg = inFrame(t) ? nullptr : toSegment(t->explicitParent());
    const System* sys = seg ? seg->measure()->system() : toMeasureBase(t->explicitParent())->system();
    const double first = t->ldata()->blocks.empty() ? 0 : t->ldata()->blocks.front().y();
    return textJson(ms, t, idOf(t), style, t->plainText().toStdString(), seg, sys, t->pageBoundingRect(), t->pagePos().y() + first);
}

std::string Session::textInfo(const std::string& id)
{
    MasterScore* ms = masterScore();
    const TextBase* t = ms ? findText(ms, id) : nullptr;
    return t ? textJson(ms, t) : failJson("no such text");
}

std::string Session::newText(const std::string& target, const std::string& style)
{
    MasterScore* ms = masterScore();
    if (const FrameTextKind* frame = ms ? findFrameText(style) : nullptr) {
        if (const TextBase* there = textInTopFrame(ms, *frame)) {
            return textJson(ms, there);
        }
        MeasureBase* mb = ms->first();
        const System* sys = mb ? mb->system() : nullptr;
        if (!sys) {
            return failJson("no such place");
        }
        const bool box = mb->isVBox();
        std::unique_ptr<TextBase> t(Factory::createText(box ? static_cast<EngravingItem*>(mb) : ms->dummy(), frame->style));
        // the frame's edges and the text's place in them; without a frame, above the music
        const RectF in = box ? mb->pageBoundingRect() : RectF(sys->pagePos().x(), sys->pagePos().y(), sys->width(), 0);
        const double size = t->font().pointSizeF() * DPI / 72;
        const AlignH h = t->align().horizontal;
        const double x = h == AlignH::HCENTER ? in.x() + in.width() / 2 : h == AlignH::RIGHT ? in.right() : in.x();
        const AlignV v = t->align().vertical;
        const PointF off = t->offset();
        const double base = !box ? in.y() - size : v == AlignV::BOTTOM ? in.bottom() + off.y() - 0.3 * size : in.y() + off.y() + size;
        return textJson(ms, t.get(), "", style, "", nullptr, sys, RectF(x, base - size, 0, size * 1.3), base);
    }
    const ChordRest* cr = ms ? cornerOf(ms, target) : nullptr;
    const TextKind* kind = findText(style);
    if (!cr || !kind || kind->type == ElementType::TEMPO_TEXT || !cr->measure()->system()) {
        return failJson("no such place");
    }
    if (const TextBase* there = kind->type == ElementType::REHEARSAL_MARK ? textAt(cr, *kind) : nullptr) {
        return textJson(ms, there);
    }
    Segment* seg = ms->dummy()->segment();
    std::unique_ptr<TextBase> t;
    switch (kind->type) {
    case ElementType::STAFF_TEXT: t.reset(Factory::createStaffText(seg));
        break;
    case ElementType::EXPRESSION: t.reset(Factory::createExpression(seg));
        break;
    case ElementType::SYSTEM_TEXT: t.reset(Factory::createSystemText(seg));
        break;
    default: t.reset(Factory::createRehearsalMark(seg));
        break;
    }
    const staff_idx_t staff = kind->system ? 0 : cr->staffIdx();
    t->setTrack(staff2track(staff));
    String text;
    if (kind->type == ElementType::REHEARSAL_MARK) {
        t->setParent(cr->segment());
        text = ms->createRehearsalMarkText(toRehearsalMark(t.get()));
        text = text.isEmpty() ? String(u"A") : text;
    }
    const double sp = ms->style().spatium(), top = cr->measure()->system()->staffYpage(staff), size = t->font().pointSizeF() * DPI / 72;
    const double base = t->placeAbove() ? top - 1.6 * sp : top + ms->staff(staff)->staffHeight(cr->tick()) + 2 * sp + size;
    return textJson(ms, t.get(), "", style, text.toStdString(), cr->segment(), cr->measure()->system(), RectF(cr->pagePos().x(), base - size, 0, size * 1.3), base);
}

std::string Session::textAtPoint(int page, double x, double y)
{
    MasterScore* ms = masterScore();
    if (!ms || page < 0 || page >= int(ms->npages())) {
        return failJson("no such page");
    }
    const double reach = 0.3 * ms->style().spatium();
    const TextBase* best = nullptr;             // they can overlap: the one whose middle is nearest
    double bestD = 0;
    for (EngravingItem* e : ms->pages().at(page)->items(RectF(x - reach, y - reach, 2 * reach, 2 * reach))) {
        const RectF r = e->pageBoundingRect();
        if (!e->visible() || !e->isTextBase() || !r.adjusted(-reach, -reach, reach, reach).contains(PointF(x, y)) || findText(ms, idOf(e)) != e) {
            continue;
        }
        const double dx = x - r.center().x(), dy = y - r.center().y(), d = dx * dx + dy * dy;
        if (!best || d < bestD) {
            best = toTextBase(e);
            bestD = d;
        }
    }
    if (best) {
        return textJson(ms, best);
    }
    return failJson("no text there");
}

std::string Session::listTexts()
{
    MasterScore* ms = masterScore();
    std::string out;
    for (MeasureBase* mb = ms ? ms->first() : nullptr; mb; mb = mb->next()) {
        for (const EngravingItem* e : mb->isVBox() ? mb->el() : ElementList()) {
            if (e->isText()) {
                std::string style = "text";
                for (const FrameTextKind& k : FRAME_TEXTS) {
                    style = k.style == toText(e)->textStyleType() ? k.name : style;
                }
                out += std::string(out.empty() ? "" : ",") + "{\"id\":\"" + idOf(e) + "\",\"style\":\"" + style + "\",\"measure\":0,\"tick\":0,\"text\":"
                       + mscz::quoted(toTextBase(e)->plainText().toStdString()) + "}";
            }
        }
    }
    for (Segment* s = ms ? ms->firstSegment(SegmentType::ChordRest | SegmentType::TimeTick) : nullptr; s; s = s->next1(SegmentType::ChordRest | SegmentType::TimeTick)) {
        for (const EngravingItem* e : s->annotations()) {
            for (const TextKind& k : TEXTS) {
                if (k.type == e->type() && k.type != ElementType::TEMPO_TEXT) {
                    out += std::string(out.empty() ? "" : ",") + "{\"id\":\"" + idOf(e) + "\",\"style\":\"" + k.name + "\",\"measure\":" + std::to_string(s->measure()->no())
                           + ",\"tick\":" + std::to_string(s->tick().ticks()) + ",\"text\":" + mscz::quoted(toTextBase(e)->plainText().toStdString()) + "}";
                }
            }
        }
    }
    return "[" + out + "]";
}

std::string Session::symbolInfo(const std::string& target, const std::string& last)
{
    MasterScore* ms = masterScore();
    const Bars bars = ms ? barsOf(ms, target, last) : Bars();
    if (!bars) {
        return failJson("target not found");
    }
    const Measure* m = bars.first;
    auto flag = [](const char* name, bool on) { return std::string(",\"") + name + "\":" + (on ? "true" : "false"); };
    auto value = [](const char* name, const std::string& v) { return std::string(",\"") + name + "\":" + mscz::quoted(v); };
    bool keyHere = false;
    int key = 0;
    for (const Staff* s : ms->staves()) {       // drums have no key
        if (!s->isDrumStaff(m->tick())) {
            key = int(s->concertKey(m->tick()));
            keyHere = keySigAt(m, s->idx());
            break;
        }
    }
    const TimeSig* ts = ms->staff(0)->timeSig(m->tick());
    std::string time = m->timesig().toString().toStdString();
    for (const auto& sign : TIME_SIGNS) {
        time = ts && ts->timeSigType() == sign.second.second ? sign.first : time;
    }
    std::string line, jumps, texts;
    if (const BarLine* bl = bars.last->coveringMMRestOrThis()->endBarLine()) {
        for (const auto& b : BAR_LINES) {
            line = bl->barLineType() == b.second ? b.first : line;
        }
    }
    auto have = [&](const std::string& name) {
        if (std::any_of(m->el().begin(), m->el().end(), [&](const EngravingItem* e) { return isJump(e, name); })) {
            jumps += std::string(jumps.empty() ? "" : ",") + mscz::quoted(name);
        }
    };
    for (const auto& k : MARKERS) {
        have(k.first);
    }
    for (const auto& k : JUMPS) {
        have(k.first);
    }
    const std::vector<Volta*> endings = endingsIn(ms, bars);
    // A bar stands for its first note or rest.
    const ChordRest* cr = findBar(ms, target) ? soundingAt(ms, m->tick(), 0) : last.empty() ? cornerOf(ms, target)
                          : soundingAt(ms, findBlock(ms, target, last).from, staff2track(findBlock(ms, target, last).top));
    std::string tempo = "null";
    for (const TextKind& k : TEXTS) {
        const TextBase* t = cr ? textAt(cr, k) : nullptr;
        if (!t) {
            continue;
        }
        if (k.type != ElementType::TEMPO_TEXT) {
            texts += std::string(texts.empty() ? "" : ",") + mscz::quoted(std::string(k.name)) + ":" + mscz::quoted(t->plainText().toStdString());
            continue;
        }
        // The words before the metronome mark, and the mark. From the plain text: files write the mark as a symbol or as a character
        // in a music font, with any formatting around it.
        const String plain = t->plainText();
        size_t mark = 0;
        while (mark < plain.size() && !(plain.at(mark).unicode() >= 0xECA0 && plain.at(mark).unicode() <= 0xECB6)) {
            ++mark;
        }
        std::string beat, words = plain.left(mark).toStdString();
        if (mark < plain.size()) {
            size_t dot = mark + 1;
            while (dot < plain.size() && plain.at(dot).isSpace()) {
                ++dot;
            }
            const bool dotted = dot < plain.size() && plain.at(dot).unicode() == 0xECB7;
            switch (plain.at(mark).unicode()) {
            case 0xECA3: beat = dotted ? "3/4" : "1/2"; break;
            case 0xECA5: beat = dotted ? "3/8" : "1/4"; break;
            case 0xECA7: beat = dotted ? "3/16" : "1/8"; break;
            }
        }
        while (!words.empty() && (words.back() == ' ' || words.back() == '(' || words.back() == '\n')) {
            words.pop_back();
        }
        char bpm[24];
        std::snprintf(bpm, sizeof bpm, "%g", beat.empty() ? 0.0 : toTempoText(t)->tempoBpm());
        tempo = std::string("{\"words\":") + mscz::quoted(words) + ",\"bpm\":" + bpm + ",\"beat\":" + mscz::quoted(beat) + "}";
    }
    return okJson(",\"key\":" + std::to_string(key) + flag("keyHere", keyHere) + value("time", time) + flag("timeHere", timeSigAt(m))
                  + flag("firstBar", !m->prevMeasure()) + flag("startRepeat", m->repeatStart()) + flag("endRepeat", bars.last->repeatEnd())
                  + value("barLine", line) + ",\"jumps\":[" + jumps + "]"
                  + ",\"ending\":" + std::to_string(endings.empty() ? 0 : endings[0]->firstEnding()) + ",\"tempo\":" + tempo + ",\"texts\":{" + texts + "}"
                  + ",\"at\":" + mscz::quoted(cr ? idOf(cr->isChord() ? static_cast<const EngravingObject*>(toChord(cr)->upNote()) : cr) : "")
                  + flag("note", cr && cr->isChord()));
}

// What undoing a palette command doesn't put back: whether a key signature or bar line was made by layout (setting that property
// back clears the flag again), the type and length of a bar line that layout changed for a repeat sign, the strokes through beamed grace
// notes, the order of the signs in a bar, and whether a key signature's segment is in use (off: not drawn, not saved).
struct Session::KeptLooks {
    std::map<const EngravingItem*, std::pair<bool, int> > flags;
    std::map<const EngravingItem*, std::array<int, 3> > spans;        // of bar lines: staves, from, to
    std::map<const EngravingItem*, bool> strokes;
    std::map<const MeasureBase*, ElementList> signs;
    std::map<const Segment*, std::pair<bool, bool> > segments;      // enabled, header
};

// ---- signs: anything drawn at the notes that can be clicked and deleted by itself ----
// `key` names one: "sign:<id>", or for what other commands take away, the note or bar that it is at: "tie:<note>", "accidental:<note>",
// "lyric:<note>:<verse>", "key:<bar>", "time:<bar>", "barline:<bar>", "startRepeat:<bar>".
struct Sign {
    std::vector<const EngravingItem*> parts;    // as drawn: on every system, or on every staff if it goes from all of them
    EngravingItem* item = nullptr;              // to be removed by deleteSign
    std::string command;                        // what deletes it, as JSON fields
};
static bool isLoneSign(const EngravingItem* e)
{
    static const std::set<ElementType> TYPES {
        ElementType::DYNAMIC, ElementType::TEMPO_TEXT, ElementType::FERMATA, ElementType::HARMONY, ElementType::STICKING, ElementType::PLAYTECH_ANNOTATION,
        ElementType::ARTICULATION, ElementType::ORNAMENT, ElementType::ARPEGGIO, ElementType::TREMOLO_SINGLECHORD, ElementType::CHORDLINE, ElementType::BREATH,
        ElementType::MARKER, ElementType::JUMP,
        ElementType::SLUR, ElementType::HAIRPIN, ElementType::VOLTA, ElementType::OTTAVA, ElementType::PEDAL, ElementType::TRILL, ElementType::VIBRATO,
        ElementType::TEXTLINE, ElementType::GRADUAL_TEMPO_CHANGE, ElementType::LET_RING, ElementType::PALM_MUTE, ElementType::GLISSANDO
    };
    return TYPES.count(e->type()) > 0;
}

// Is this sign in the score? Its id is still known after it was deleted.
static bool signThere(MasterScore* ms, const EngravingItem* e)
{
    auto barThere = [&](const Measure* m) { return m && ms->tick2measure(m->tick()) == m; };
    if (e->isSpanner()) {
        if (e->isGlissando()) {
            const EngravingItem* from = toGlissando(e)->startElement();
            return from && from->isNote() && inScore(toNote(from)) && muse::contains(toNote(from)->spannerFor(), static_cast<Spanner*>(const_cast<EngravingItem*>(e)));
        }
        return std::any_of(ms->spanner().begin(), ms->spanner().end(), [&](const auto& entry) { return entry.second == e; });
    }
    const EngravingObject* p = e->explicitParent();
    if (p && p->isChord()) {
        const Chord* c = toChord(p);
        return inScore(c) && (c->arpeggio() == e || c->tremoloSingleChord() == e || muse::contains(c->el(), const_cast<EngravingItem*>(e))
                              || std::any_of(c->articulations().begin(), c->articulations().end(), [&](const Articulation* a) { return a == e; }));
    }
    if (p && p->isMeasure()) {
        const auto& el = toMeasure(p)->el();
        return barThere(toMeasure(p)) && std::find(el.begin(), el.end(), e) != el.end();
    }
    if (!p || !p->isSegment() || !barThere(toSegment(p)->measure())) {
        return false;
    }
    const Segment* seg = toSegment(p);
    const Segment* s = seg->measure()->first();
    while (s && s != seg) {
        s = s->next();
    }
    return s && (seg->element(e->track()) == e || muse::contains(seg->annotations(), const_cast<EngravingItem*>(e)));
}

static Sign findSign(MasterScore* ms, const std::string& key)
{
    Sign s;
    const size_t colon = key.find(':'), second = key.find(':', colon + 1);
    if (colon == std::string::npos) {
        return s;
    }
    const std::string kind = key.substr(0, colon), id = key.substr(colon + 1, second == std::string::npos ? second : second - colon - 1);
    EngravingObject* o = findItem(ms, id);
    auto draws = [&](const EngravingItem* e) {
        if (e && e->visible() && !e->ldata()->isSkipDraw() && !e->pageBoundingRect().isEmpty() && (e->staffIdx() == muse::nidx || ms->staff(e->staffIdx())->show())) {
            s.parts.push_back(e);
        }
    };
    auto drawsLine = [&](const Spanner* line) {
        for (const SpannerSegment* seg : line->spannerSegments()) {
            if (seg->system() && seg->system()->page()) {
                draws(seg);
            }
        }
    };
    auto drawsAll = [&](const Segment* seg) {
        for (const EngravingItem* e : seg->elist()) {
            draws(e);
        }
    };
    auto command = [&](const std::string& type, const std::string& more = "") { s.command = "{\"type\":\"" + type + "\",\"target\":\"" + id + "\"" + more + "}"; };
    if (!o) {
        return s;
    }
    if (kind == "sign") {
        if (!o->isEngravingItem() || !isLoneSign(toEngravingItem(o)) || !signThere(ms, toEngravingItem(o))) {
            return s;
        }
        s.item = toEngravingItem(o);
        if (s.item->isSpanner()) {
            drawsLine(toSpanner(s.item));
        } else {
            draws(s.item);
        }
        command("deleteSign");
    } else if (kind == "tie" || kind == "accidental") {
        const Note* n = o->isNote() && inScore(toNote(o)) ? toNote(o) : nullptr;
        if (n && kind == "tie" && n->tieFor() && n->tieFor()->isTie()) {
            drawsLine(n->tieFor());
            command("removeTie");
        } else if (n && kind == "accidental") {
            draws(n->accidental());
            command("setAccidental", ",\"accidental\":\"none\"");
        }
    } else if (kind == "lyric") {
        const ChordRest* cr = lyricPlace(ms, id);
        const int verse = second == std::string::npos ? 0 : std::atoi(key.c_str() + second + 1);
        draws(cr ? lyricAt(cr, verse) : nullptr);
        command("setLyric", ",\"verse\":" + std::to_string(verse) + ",\"text\":\"\"");
    } else if (const Measure* m = findBar(ms, id)) {
        if (kind == "key" || kind == "time") {
            const SegmentType type = kind == "key" ? SegmentType::KeySig : SegmentType::TimeSig;
            for (staff_idx_t staff = 0; staff < ms->nstaves(); ++staff) {
                draws(signatureAt(m, type, staff));
            }
            command(kind == "key" ? "setKey" : "setTime", kind == "time" ? ",\"whole\":true" : "");
        } else if (kind == "startRepeat") {
            const Segment* seg = m->repeatStart() ? m->findSegment(SegmentType::StartRepeatBarLine, m->tick()) : nullptr;
            if (seg) {
                drawsAll(seg);
            }
            command("setBarLine", ",\"line\":\"startRepeat\",\"on\":false");
        } else if (kind == "barline") {
            const BarLine* bl = m->endBarLine();
            // one that nobody chose is drawn by layout: a plain one, the last one, a double one at a new key
            if (bl && (m->repeatEnd() || (!bl->generated() && bl->barLineType() != BarLineType::NORMAL))) {
                drawsAll(bl->segment());
            }
            command("setBarLine", m->repeatEnd() ? ",\"line\":\"endRepeat\",\"on\":false" : ",\"line\":\"normal\",\"on\":true");
        }
    }
    return s;
}

// The name of what is drawn here, or nothing.
static std::string signKey(MasterScore* ms, const EngravingItem* e)
{
    std::string key;
    const EngravingItem* line = e->isSpannerSegment() ? toSpannerSegment(e)->spanner() : nullptr;
    const EngravingObject* p = e->explicitParent();
    if (line && line->isTie()) {
        const Note* n = toTie(line)->startNote();
        key = n ? "tie:" + idOf(n) : "";
    } else if (e->isAccidental() && p && p->isNote()) {
        key = "accidental:" + idOf(p);
    } else if (e->isLyrics() && p && p->isChordRest()) {
        key = "lyric:" + idOf(p->isChord() ? static_cast<const EngravingObject*>(toChord(p)->upNote()) : p) + ":" + std::to_string(toLyrics(e)->verse());
    } else if ((e->isKeySig() || e->isTimeSig()) && !e->generated()) {
        key = (e->isKeySig() ? "key:" : "time:") + idOf(toSegment(p)->measure());
    } else if (e->isBarLine()) {
        const BarLine* bl = toBarLine(e);
        key = (bl->segment()->isStartRepeatBarLineType() ? "startRepeat:" : "barline:") + idOf(bl->segment()->measure());
    } else if (isLoneSign(line ? line : e) && !(line ? line : e)->generated()) {
        key = "sign:" + idOf(line ? line : e);
    }
    const std::vector<const EngravingItem*> parts = key.empty() ? std::vector<const EngravingItem*>() : findSign(ms, key).parts;
    return std::find(parts.begin(), parts.end(), e) != parts.end() ? key : "";
}

static std::string signJson(MasterScore* ms, const std::string& key)
{
    const Sign s = findSign(ms, key);
    std::string parts;
    for (const EngravingItem* e : s.parts) {
        const EngravingObject* page = e->findAncestor(ElementType::PAGE);
        size_t no = 0;
        while (no < ms->pages().size() && static_cast<const EngravingObject*>(ms->pages().at(no)) != page) {
            ++no;
        }
        if (no == ms->pages().size()) {
            continue;
        }
        auto provider = std::make_shared<muse::draw::BufferedPaintProvider>();
        {
            muse::draw::Painter painter(provider, "sign");
            rendering::PaintOptions opt;
            opt.isPrinting = true;
            rendering::score::Paint::paintItem(painter, e, opt);
        }
        const ByteArray draw = muse::draw::DrawDataJson::toJson(provider->drawData(), false);
        const RectF r = e->pageBoundingRect();
        char box[160];
        std::snprintf(box, sizeof(box), "{\"page\":%d,\"x\":%.1f,\"y\":%.1f,\"w\":%.1f,\"h\":%.1f,\"draw\":", int(no), r.x(), r.y(), r.width(), r.height());
        parts += (parts.empty() ? "" : ",") + std::string(box) + std::string(draw.constChar(), draw.size()) + "}";
    }
    if (parts.empty()) {
        return failJson("no such sign");
    }
    const EngravingItem* first = s.item ? s.item : s.parts.front();
    if (first->isSpannerSegment()) {
        first = toSpannerSegment(first)->spanner();
    }
    std::string name = first->typeUserName().str.toStdString();
    if (const size_t plural = name.find("(s)"); plural != std::string::npos) {
        name.erase(plural, 3);
    }
    // a bar line is at the end of its bar, and belongs to it
    const Measure* m = first->isBarLine() ? toBarLine(first)->segment()->measure() : ms->tick2measure(first->tick());
    return okJson(",\"key\":\"" + key + "\",\"name\":" + mscz::quoted(name) + ",\"bar\":" + std::to_string(m ? m->no() + 1 : 0)
                  + ",\"tick\":" + std::to_string(first->isBarLine() && m ? m->tick().ticks() : first->tick().ticks())
                  + ",\"command\":" + s.command + ",\"parts\":[" + parts + "]");
}

std::string Session::signInfo(const std::string& key)
{
    MasterScore* ms = masterScore();
    return ms ? signJson(ms, key) : failJson("no score");
}

// The sign at this point, unless a note, rest or text is a better match. As on desktop what is drawn there comes first, then what is near.
std::string Session::signAt(int page, double x, double y)
{
    MasterScore* ms = masterScore();
    if (!ms || page < 0 || page >= int(ms->npages())) {
        return failJson("no such page");
    }
    const double reach = 0.3 * ms->style().spatium();
    const PointF p(x, y);
    const RectF near(x - reach, y - reach, 2 * reach, 2 * reach);
    const std::vector<EngravingItem*> items = ms->pages().at(page)->items(near);
    auto away = [&](const EngravingItem* e) {
        const PointF c = e->pageBoundingRect().center();
        return (c.x() - x) * (c.x() - x) + (c.y() - y) * (c.y() - y);
    };
    double nearestText = -1;
    for (const EngravingItem* e : items) {
        if (e->visible() && (e->isNote() || (e->isRest() && !toRest(e)->isGap())) && e->pageBoundingRect().contains(p)) {
            return failJson("a note is there");
        }
        if (e->visible() && e->isTextBase() && e->pageBoundingRect().contains(p) && findText(ms, idOf(e)) == e) {
            nearestText = nearestText < 0 ? away(e) : std::min(nearestText, away(e));
        }
    }
    for (const bool exact : { true, false }) {
        if (!exact && (nearestText >= 0 || noteAt(page, x, y).compare(0, 11, "{\"ok\":true,") == 0 || textAtPoint(page, x, y).compare(0, 11, "{\"ok\":true,") == 0)) {
            break;
        }
        std::string best;
        double bestD = nearestText;
        for (const EngravingItem* e : items) {
            if (!e->visible() || !(exact ? e->hitShapeContains(p) : e->hitShapeIntersects(near)) || (bestD >= 0 && away(e) >= bestD)) {
                continue;
            }
            if (const std::string key = signKey(ms, e); !key.empty()) {
                best = key;
                bestD = away(e);
            }
        }
        if (!best.empty()) {
            return signJson(ms, best);
        }
    }
    return failJson("no sign there");
}

// For the tests: every one that can be clicked, as drawn now.
std::string Session::listSigns()
{
    MasterScore* ms = masterScore();
    std::set<std::string> seen;
    std::string out;
    for (Page* page : ms ? ms->pages() : std::vector<Page*>()) {
        for (const EngravingItem* e : page->items(page->ldata()->bbox())) {
            const std::string key = e->visible() ? signKey(ms, e) : "";
            if (!key.empty() && seen.insert(key).second) {
                const Measure* m = e->findMeasure();
                const EngravingItem* at = e->isSpannerSegment() ? toSpannerSegment(e)->spanner() : e;
                m = m ? m : ms->tick2measure(at->tick());
                out += std::string(out.empty() ? "" : ",") + "{\"key\":\"" + key + "\",\"type\":\"" + at->typeName() + "\",\"measure\":" + std::to_string(m ? m->no() : 0) + "}";
            }
        }
    }
    return "[" + out + "]";
}

static std::string deleteSign(MasterScore* ms, const std::string& target, Range& range)
{
    EngravingItem* e = findSign(ms, "sign:" + target).item;
    if (!e) {
        return "target not found";
    }
    range.add(e->tick());
    if (e->isSpanner()) {
        range.add(toSpanner(e)->tick2());
    }
    ms->undoRemoveElement(e);
    return "";
}

static void eachLook(MasterScore* ms, const std::function<void(EngravingItem*)>& flag, const std::function<void(Chord*)>& grace,
                     const std::function<void(MeasureBase*)>& bar)
{
    for (Score* s : ms->scoreList()) {
        for (MeasureBase* m = s->first(); m; m = m->next()) {
            bar(m);
        }
        for (Segment* seg = s->firstSegment(SegmentType::All); seg; seg = seg->next1()) {
            const bool look = seg->isKeySigType() || seg->isType(SegmentType::BarLineType);
            if (!look && !seg->isChordRestType()) {
                continue;
            }
            for (EngravingItem* e : seg->elist()) {
                if (e && look) {
                    flag(e);
                } else if (e && e->isChord()) {
                    for (Chord* g : toChord(e)->graceNotes()) {
                        grace(g);
                    }
                }
            }
        }
    }
}

Session::KeptLooks Session::looks() const
{
    KeptLooks kept;
    eachLook(masterScore(), [&](EngravingItem* e) { 
                 kept.flags[e] = { e->generated(), e->isBarLine() ? int(toBarLine(e)->barLineType()) : 0 };
                 if (e->isBarLine()) {
                     const BarLine* line = toBarLine(e);
                     kept.spans[e] = { line->spanStaff(), line->spanFrom(), line->spanTo() };
                 }
                 if (e->isKeySig()) {
                     const Segment* seg = toKeySig(e)->segment();
                     kept.segments[seg] = { seg->enabled(), seg->header() };
                 }
             },
             [&](Chord* g) { kept.strokes[g] = g->showStemSlash(); },
             [&](MeasureBase* m) { if (m->el().size() > 1) { kept.signs[m] = m->el(); } });
    return kept;
}

void Session::restoreLooks(const KeptLooks& kept)
{
    eachLook(masterScore(), [&](EngravingItem* e) {
        if (const auto k = kept.flags.find(e); k != kept.flags.end()) {
            if (e->isBarLine()) {
                BarLine* line = toBarLine(e);
                line->setBarLineType(BarLineType(k->second.second));
                const auto& span = kept.spans.at(e);
                line->setSpanStaff(span[0]);
                line->setSpanFrom(span[1]);
                line->setSpanTo(span[2]);
            }
            e->setGenerated(k->second.first);
        }
        if (e->isKeySig()) {
            Segment* seg = toKeySig(e)->segment();
            if (const auto k = kept.segments.find(seg); k != kept.segments.end()) {
                seg->setEnabled(k->second.first);
                seg->setHeader(k->second.second);
            }
        }
    }, [&](Chord* g) {
        if (const auto k = kept.strokes.find(g); k != kept.strokes.end()) {
            g->setShowStemSlash(k->second);
        }
    }, [&](MeasureBase* m) {
        const auto k = kept.signs.find(m);
        if (k != kept.signs.end() && std::is_permutation(m->el().begin(), m->el().end(), k->second.begin(), k->second.end())) {
            m->el() = k->second;
        }
    });
}

// These change where bars begin, or the staves, and don't undo exactly: clients apply them once they are numbered, and never undo them.
static bool changesBars(const std::string& type) { return type == "insertBar" || type == "deleteBar" || type == "setTime" || type == "setInstruments"; }

std::string Session::applyCommand(const std::string& text)
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return failJson("applyCommand: no score");
    }
    std::string err;
    const JsonDocument doc = JsonDocument::fromJson(ByteArray(text.data(), text.size()), &err);
    if (!err.empty() || !doc.isObject()) {
        return failJson("applyCommand: bad json");
    }
    const JsonObject c = doc.rootObject();
    const std::string id = c.value("id").toStdString();
    const std::string type = c.value("type").toStdString();
    const std::string target = c.value("target").toStdString();
    auto fraction = [&](const char* key) {
        int n = 0, d = 0;
        if (!c.contains(key) || std::sscanf(c.value(key).toStdString().c_str(), "%d/%d", &n, &d) != 2 || n <= 0 || d <= 0) {
            return Fraction(0, 1);
        }
        return Fraction(n, d);
    };
    const Fraction duration = fraction("duration"), ratio = fraction("ratio");
    const Fraction offset = parseOffset(c.contains("offset") ? c.value("offset").toStdString() : "");
    const int tpc = c.contains("tpc") ? c.value("tpc").toInt() : int(Tpc::TPC_INVALID);
    const int voice = c.contains("voice") ? c.value("voice").toInt() : -1;
    const int count = c.contains("count") ? c.value("count").toInt() : 0, by = c.contains("by") ? c.value("by").toInt() : 0;
    const bool needsPitch = type == "setNote" || type == "addNote";
    const int pitch = needsPitch && c.contains("pitch") ? c.value("pitch").toInt() : -1;
    if (id.empty()) {
        return failJson("applyCommand: no command id");
    }
    // Several notes picked one by one. Those that are gone or can't do this are left out.
    static const std::set<std::string> SEVERAL { "setDuration", "setAccidental", "setMark", "setHead", "setVoice", "setDynamic", "deleteNote", "movePitch" };
    std::vector<std::string> targets { target };
    if (c.contains("also")) {
        const JsonArray also = c.value("also").toArray();
        if (!SEVERAL.count(type) || c.contains("last")) {
            return skippedJson("one note only");
        }
        for (size_t i = 0; i < also.size(); ++i) {
            targets.push_back(also.at(i).toStdString());
        }
    }
    const int dots = type == "setDuration" && c.contains("dots") ? c.value("dots").toInt() : -1;
    if (dots > 2) {
        return skippedJson("bad duration");
    }
    if (((type == "setDuration" && dots < 0) || c.contains("duration"))
        && (duration.isZero() || duration.denominator() > 128 || duration > Fraction(16, 1) || toDurationList(duration, true).empty())) {
        return skippedJson("bad duration");
    }
    if (type == "addTuplet" && !count && (ratio.isZero() || ratio.numerator() > 64 || ratio.denominator() > 64)) {
        return skippedJson("bad ratio");
    }
    if (type == "addTuplet" && c.contains("count") && (count < 2 || count > 9)) {
        return skippedJson("bad count");
    }
    if (type == "movePitch" && (by == 0 || by < -48 || by > 48)) {
        return skippedJson("bad distance");
    }
    if (c.contains("voice") && (voice < 0 || voice >= int(VOICES))) {
        return skippedJson("no such voice");
    }
    if (needsPitch && !pitchIsValid(pitch)) {
        return skippedJson("pitch out of range");
    }
    AccidentalType forced = AccidentalType::NONE;
    if (type == "addNote" && c.contains("accidental")) {
        const auto a = ACCIDENTALS.find(c.value("accidental").toStdString());
        if (a == ACCIDENTALS.end()) {
            return skippedJson("unknown accidental");
        }
        forced = a->second;
    }
    if (c.contains("tpc") && (!tpcIsValid(tpc) || (tpc2pitch(tpc) - pitch) % 12 != 0)) {
        return skippedJson("spelling doesn't fit the pitch");
    }

    m_playback.reset();   // built again on the next play

    Applied done;
    done.idHash = commandHash(id);
    // id 0 is the element the command is about; 1… are side effects (rests, chords, ties), numbered in file
    // order. After a reapply the side effects may be numbered differently, so only id 0 is a safe target
    // for a command sent before this one is confirmed.
    IdSequence seq(done.idHash, 0);
    EngravingObject* created = nullptr;
    Range range;
    std::string why, across;
    const int oddBefore = type == "setTime" ? oddTuplets(ms) : 0;
    Fraction length;
    Block block;

    const EngravingObject* about = findItem(ms, target);
    const Fraction aboutTick = about && about->isEngravingItem() ? toEngravingItem(about)->tick() : Fraction(0, 1);
    refreshStartingSpanners(ms);
    s_offBefore.clear();
    eachOffMelisma(ms, [](Lyrics* l, const Fraction&) { s_offBefore.insert(l); });
    done.beams = std::make_shared<std::vector<KeptBeam> >(handSetBeams());
    done.texts = std::make_shared<std::vector<KeptOrder> >(textOrder());
    done.verses = std::make_shared<std::vector<KeptVerses> >(verseOrder());
    static const std::set<std::string> CHANGES_LOOKS { "setKey", "setBarLine", "setJump", "setEnding", "addGrace", "deleteSign" };
    if (CHANGES_LOOKS.count(type)) {
        done.looks = std::make_shared<KeptLooks>(looks());
    }
    const size_t before = ms->undoStack()->currentIndex();
    EngravingObject* lastBar = nullptr;     // of several inserted ones
    const bool barCommand = changesBars(type);
    if (type == "setInstruments") {
        textsByStaff(ms);
    }
    ms->startCmd(TranslatableString::untranslatable("command"));
    try {
        if (type == "setNote") {
            why = c.contains("drum") ? setDrum(ms, target, pitch, range) : setNote(ms, target, pitch, range);
        } else if (type == "addNote") {
            const bool byDistance = c.contains("offset") || voice >= 0;
            Place place;
            if (byDistance || findChordRest(ms, target)) {
                place = findPlace(ms, target, offset, voice);
            }
            why = c.contains("drum") ? enterDrum(ms, place, pitch, duration, created, range, length)
                  : enterNote(ms, place, pitch, tpc, duration, created, range, length);
            if (why.empty()) {
                forceAccidental(ms, created, forced);
                // typed with marks: on every chord it became, as desktop does
                const String names = c.contains("marks") ? c.value("marks").toString() : String();
                for (const String& name : names.split(u',')) {
                    const Mark* m = findMark(name.toStdString());
                    if (!m || !created || !created->isNote()) {
                        continue;
                    }
                    Chord* chord = toNote(created)->chord();
                    mark(chord, *m, true);
                    const Fraction end = chord->tick() + length;
                    for (Segment* s = chord->segment()->next1(SegmentType::ChordRest); !chord->isGrace() && s && s->tick() < end; s = s->next1(SegmentType::ChordRest)) {
                        if (EngravingItem* e = s->element(chord->track()); e && e->isChord()) {
                            mark(toChord(e), *m, true);
                        }
                    }
                }
            }
        } else if (type == "addRest") {
            why = duration.isZero() ? "bad duration" : enterNote(ms, findPlace(ms, target, offset, voice), -1, Tpc::TPC_INVALID, duration, created, range, length);
        } else if (type != "movePitch" && (targets.size() > 1 || dots >= 0)) {
            bool some = false;
            for (const std::string& t : targets) {
                const size_t steps = ms->undoStack()->activeCommand()->childCount();
                EngravingObject* made = nullptr;
                std::string no;
                if (type == "setDuration") {
                    Fraction length = duration;
                    if (dots >= 0) {
                        const ChordRest* cr = findPlace(ms, t, Fraction(0, 1), -1).cr;
                        const TDuration d = cr ? cr->durationType() : TDuration();
                        length = d.isValid() && !d.isMeasure() ? TDuration(d.type()).fraction() * Fraction((2 << dots) - 1, 1 << dots) : Fraction(0, 1);
                    }
                    no = length.isZero() || length.denominator() > 128 ? "bad duration" : setDuration(ms, t, length, range);
                } else if (type == "setAccidental") {
                    no = setAccidental(ms, t, c.value("accidental").toStdString(), range);
                } else if (type == "setMark") {
                    no = setMark(ms, t, "", c.value("mark").toStdString(), c.value("on").toBool(), range);
                } else if (type == "setHead") {
                    no = setHead(ms, t, "", c.value("head").toStdString(), range);
                } else if (type == "setVoice") {
                    no = setVoice(ms, t, voice, made, range);
                } else if (type == "setDynamic") {
                    no = setDynamic(ms, t, "", c.value("text").toStdString(), made, range);
                } else {
                    no = deleteNote(ms, t, made, range);
                }
                created = created ? created : made;
                why = why.empty() ? no : why;
                some = some || no.empty();
                if (!no.empty() && ms->undoStack()->activeCommand()->childCount() != steps) {
                    some = false;       // stopped halfway: take everything back
                    why = no;
                    break;
                }
            }
            why = some ? "" : why;
            if (created && (created->isRest() ? !inScore(toRest(created)) : created->isNote() && !inScore(toNote(created)))) {
                created = nullptr;          // gone again with a later one
            }
        } else if (type == "deleteNote") {
            why = deleteNote(ms, target, created, range);
        } else if (type == "deleteRange") {
            block = findBlock(ms, target, c.value("last").toStdString());
            why = deleteRange(ms, block, range);
        } else if (type == "paste") {
            why = pasteRange(ms, target, offset, c.value("data").toStdString(), c.contains("grow"), block, range);
        } else if (type == "setAccidental") {
            why = setAccidental(ms, target, c.value("accidental").toStdString(), range);
        } else if (type == "setVoice") {
            why = setVoice(ms, target, voice, created, range);
        } else if (type == "setDuration") {
            why = setDuration(ms, target, duration, range);
        } else if (type == "addTuplet") {
            why = addTuplet(ms, findPlace(ms, target, offset, voice), ratio, count, duration, created, range);
        } else if (type == "addTie" || type == "removeTie") {
            why = changeTie(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.contains("chord"), type == "addTie", created, range);
        } else if (type == "addTied") {
            why = addTied(ms, target, c.contains("chord"), duration, created, range, length);
        } else if (type == "setLyric") {
            const String text = c.contains("text") ? c.value("text").toString() : String();
            why = setLyric(ms, target, c.contains("verse") ? c.value("verse").toInt() : 0, c.contains("text") ? &text : nullptr,
                           c.contains("join") ? c.value("join").toStdString() : "", created, range);
        } else if (type == "setMark") {
            why = setMark(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("mark").toStdString(), c.value("on").toBool(), range);
        } else if (type == "setDynamic") {
            why = setDynamic(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("text").toStdString(), created, range);
        } else if (type == "movePitch") {
            why = movePitch(ms, targets, c.contains("last") ? c.value("last").toStdString() : "", by, range);
        } else if (type == "setHead") {
            why = setHead(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("head").toStdString(), range);
        } else if (type == "setSlur") {
            why = setSlur(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("on").toBool(), range);
        } else if (type == "setLine") {
            why = setLine(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("line").toStdString(), c.value("on").toBool(), range);
        } else if (type == "setKey") {
            const int key = c.contains("key") ? c.value("key").toInt() : 0;
            why = key < -7 || key > 7 ? "bad key" : setKey(ms, target, c.contains("key") ? &key : nullptr, range);
        } else if (type == "setTime") {
            why = setTime(ms, target, c.contains("time") ? c.value("time").toStdString() : "", c.contains("whole"), across, range);
        } else if (type == "setText") {
            const String text = c.contains("text") ? c.value("text").toString() : String();
            why = setText(ms, target, c.value("style").toStdString(), c.contains("text") ? &text : nullptr, c.contains("another"), created, range);
        } else if (type == "setTempo") {
            why = setTempo(ms, target, c.contains("text") ? c.value("text").toString() : String(), c.contains("bpm") ? c.value("bpm").toDouble() : 0,
                           c.contains("beat") ? c.value("beat").toStdString() : "", created, range);
        } else if (type == "setBarLine") {
            why = setBarLine(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.value("line").toStdString(), c.value("on").toBool(), range);
        } else if (type == "setJump") {
            why = setJump(ms, target, c.value("sign").toStdString(), c.value("on").toBool(), created, range);
        } else if (type == "setEnding") {
            why = setEnding(ms, target, c.contains("last") ? c.value("last").toStdString() : "", c.contains("ending") ? c.value("ending").toInt() : 0,
                            c.contains("open"), range);
        } else if (type == "deleteSign") {
            why = deleteSign(ms, target, range);
        } else if (type == "addGrace") {
            why = addGrace(ms, target, c.value("grace").toStdString(), created, range);
        } else if (type == "insertBar") {
            why = insertBars(ms, target, c.contains("count") ? c.value("count").toInt() : 1, created, lastBar, range);
        } else if (type == "deleteBar") {
            why = deleteBar(ms, target, c.contains("last") ? c.value("last").toStdString() : "", range);
        } else if (type == "setInstruments") {
            why = changeInstruments(ms, c, [&](size_t n) { return uint32_t(commandHash(id + " part " + std::to_string(n)) & 0x3fffffff); }, created);
            range.add(Fraction(0, 1));
            range.add(ms->lastMeasure()->tick());
        } else {
            why = "unknown type";
        }
    } catch (const std::exception&) {
        why = "exception";
    }
    if (why.empty() && MScore::_error != MsError::MS_NO_ERROR) {
        why = "refused by the engine";
    }
    if (why.empty()) {
        fixSlurs(ms);
        fixTies(ms);
        // Ties over a jump that isn't there any more: otherwise they go when the file is opened, or when somebody presses Play.
        for (Score* s : ms->scoreList()) {
            s->undoRemoveStaleTieJumpPoints();
        }
        if (type == "setTime") {
            refill(ms, range);
        } else if (!barCommand) {
            refill(ms);
            fixMelismas(ms, true);
            // Flagged ones too: layout would stop holding a syllable that is held for less than its note's written length
            // (one just begun with `_`, or in a tuplet), outside the undo stack. Without a line it leaves it alone.
            dropLyricLines(ms, LyricLines::StaleOrFlagged);
        }
    }
    // The steps above can fail too, and endCmd() then takes everything back, not always exactly.
    if (why.empty() && MScore::_error != MsError::MS_NO_ERROR) {
        why = "refused by the engine";
    }
    // The guard: MuseScore's commands can leave a bar too long, too short or overlapping. Unwind before layout
    // sees it. Bar commands move ticks around until endCmd, so those are checked by the tests instead.
    if (why.empty() && type != "insertBar" && type != "deleteBar" && findBarProblems(ms, false) > m_barProblems) {
        why = "would break a bar";
    }
    // A tuplet halved unevenly passes that, but nobody could open the saved score any more.
    if (why.empty() && type == "setTime" && oddTuplets(ms) > oddBefore) {
        why = "would break a bar";
    }
    // A new time signature that fails is taken back by MuseScore itself, and not completely.
    const bool halfDone = type == "setTime" && (why == "refused by the engine" || why == "would break a bar" || why == "exception");
    if (!why.empty() && !across.empty()) {
        why = across;
    }
    // MuseScore's rollback isn't always exact, so tell the caller when there was something to roll back.
    const bool dirty = !why.empty() && (halfDone || !ms->undoStack()->activeCommand()->empty());
    sortLines(masterScore());
    if (why.empty()) {
        if (type == "setInstruments") {
            textsByStaff(ms);
        }
        fermatasLast(ms);
    }
    ms->endCmd(!why.empty());
    if (!why.empty()) {
        return dirty ? "{\"ok\":false,\"skipped\":true,\"dirty\":true,\"error\":\"" + why + "\"}" : skippedJson(why);
    }
    if (ms->undoStack()->currentIndex() == before) {
        return skippedJson("no change");
    }

    if (type == "paste" && c.contains("grow")) {
        ms->setUpTempoMap();
    }
    if (barCommand) {
        ms->setUpTempoMap();        // its table of time signatures can keep the old one, which decides how rests are split
        fixMelismas(ms, false);     // only now do the bars have their final ticks; these commands are never undone
    }
    // a range has two corners to select it by; what was there before keeps its id
    EngravingObject* last = lastBar != created ? lastBar : nullptr;
    if (type == "deleteRange" || type == "paste") {
        created = cornerIn(ms, block.top, block.from, block.to, false);
        last = cornerIn(ms, block.bottom, block.from, block.to, true);
    }
    if (created && (!last || !created->eid().isValid())) {
        created->assignNewEID();
    }
    EID::setSequence(done.idHash, 1);
    if (last && !last->eid().isValid()) {
        last->assignNewEID();
    }
    // side effects can reach further than the command's own notes, e.g. an accidental some bars later
    const Fraction scoreEnd = ms->lastMeasure()->endTick();
    for (const auto& changed : ms->undoStack()->last()->changesInfo().changedObjects) {
        const EngravingObject* o = changed.first;
        if (o && o->isEngravingItem() && !o->isSpanner()) {
            const Fraction t = toEngravingItem(o)->tick();
            if (t >= Fraction(0, 1) && t <= scoreEnd) {
                range.add(t);
            }
        }
    }
    if (c.contains("ids") && c.value("ids").toInt() >= 2) {
        const Fraction base = created && created->isEngravingItem() ? toEngravingItem(created)->tick() : aboutTick;
        done.placed = assignPlacedIds(ms, done.idHash, base, range.from, range.to, c.value("ids").toInt());
    }
    assignIds(ms, range.from, range.to);
    done.idCount = EID::sequenceNext();
    sortLines(masterScore());
    m_applied.push_back(std::move(done));
    return okJson((created ? ",\"created\":\"" + idOf(created) + "\"" : "")
                  + (last ? ",\"last\":\"" + idOf(last) + "\"" : "")
                  + (length > Fraction(0, 1) ? ",\"length\":\"" + length.reduced().toString().toStdString() + "\"" : ""));
}

std::string Session::undoLast()
{
    MasterScore* ms = masterScore();
    if (!ms || m_applied.empty()) {
        return failJson("undoLast: nothing to undo");
    }
    m_playback.reset();
    const Applied last = m_applied.back();
    m_applied.pop_back();
    // Score::undoRedo(), with a step before its layout: undoing flags syllables whose line may be wrong, and layout would
    // then take away their hyphen, outside the undo stack. Without a line it leaves them alone and makes a new one.
    ms->cmdState().reset();
    ms->undoStack()->undo(nullptr);
    refreshStartingSpanners(ms);
    restoreTextOrder(*last.texts);
    restoreVerseOrder(*last.verses);
    if (last.looks) {
        restoreLooks(*last.looks);
    }
    sortLines(masterScore());
    dropLyricLines(ms, LyricLines::StaleOrFlagged);
    ms->update();
    ms->setPlaylistDirty();
    ms->updateSelection();

    if (!s_keepUndoneIds) {
        // MuseScore never unregisters ids. A reapplied command creates the same ids again for new objects,
        // so forget the old ones before their objects are freed.
        IdSequence seq(last.idHash, 0);
        EIDRegister* reg = ms->eidRegister();
        auto forget = [reg]() {
            const EID eid = EID::newUnique();
            if (EngravingObject* o = reg->itemFromEID(eid)) {
                reg->removeItem(o);
            }
        };
        for (uint64_t i = 0; i < last.idCount; ++i) {
            forget();
        }
        for (uint64_t n : last.placed) {
            EID::setSequence(last.idHash, n);
            forget();
        }
    }
    ms->undoStack()->cleanRedoStack();
    restoreBeams(*last.beams);
    return okJson();
}
}
