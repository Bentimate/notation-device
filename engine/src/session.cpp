#include "session.h"
#include "extrafiles.h"

#include <chrono>
#include <cstdio>
#include <algorithm>
#include <cmath>
#include <exception>
#include <vector>

#include "global/modularity/ioc.h"
#include "global/types/ret.h"

#include "draw/bufferedpaintprovider.h"
#include "draw/painter.h"
#include "draw/utils/drawdatajson.h"

#include "engraving/compat/engravingcompat.h"
#include "engraving/dom/drumset.h"
#include "engraving/dom/excerpt.h"
#include "engraving/dom/figuredbass.h"
#include "engraving/dom/instrtemplate.h"
#include "engraving/dom/masterscore.h"
#include "engraving/dom/measure.h"
#include "engraving/dom/mscore.h"
#include "engraving/dom/page.h"
#include "engraving/dom/system.h"
#include "engraving/dom/part.h"
#include "engraving/dom/repeatlist.h"
#include "engraving/dom/segment.h"
#include "engraving/dom/staff.h"
#include "engraving/dom/tempo.h"
#include "engraving/dom/stafftype.h"
#include "engraving/engravingerrors.h"
#include "engraving/engravingproject.h"
#include "engraving/infrastructure/localfileinfoprovider.h"
#include "engraving/infrastructure/mscreader.h"
#include "engraving/infrastructure/smufl.h"
#include "engraving/playback/playbackmodel.h"
#include "engraving/internal/engravingfontsprovider.h"
#include "engraving/rendering/score/paint.h"
#include "engraving/rendering/score/scorerenderer.h"
#include "engraving/rendering/single/singlerenderer.h"
#include "engraving/rendering/editmode/editmoderenderer.h"
#include "engraving/rw/inoutdata.h"
#include "engraving/style/defaultstyle.h"

#include "fonts/fontprovideradapter.h"
#include "services/engravingconfiguration.h"
#include "services/services.h"

using namespace mu::engraving;

namespace mscz {
static Session* s_session = nullptr;
static bool s_failed = false;

static std::string jsonStr(const std::string& s)
{
    std::string o = "\"";
    for (unsigned char c : s) {
        switch (c) {
        case '"': o += "\\\""; break;
        case '\\': o += "\\\\"; break;
        case '\n': o += "\\n"; break;
        case '\r': o += "\\r"; break;
        case '\t': o += "\\t"; break;
        default:
            if (c < 0x20) {
                char b[8];
                std::snprintf(b, sizeof b, "\\u%04x", c);
                o += b;
            } else {
                o += char(c);
            }
        }
    }
    return o + "\"";
}

static std::string jsonStr(const muse::String& s) { return jsonStr(s.toStdString()); }

static std::string num(double v)
{
    char b[64];
    std::snprintf(b, sizeof b, "%.4f", v);
    return b;
}

static double nowMs()
{
    using namespace std::chrono;
    return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
}

static std::string errorJson(const std::string& msg)
{
    return "{\"ok\":false,\"error\":" + jsonStr(msg) + "}";
}

Session* Session::create(const std::string& resourceRoot)
{
    if (s_session || s_failed) {
        return s_session;
    }
    auto* s = new Session();
    if (!s->startup(resourceRoot)) {
        s_failed = true;
        delete s;
        return nullptr;
    }
    s_session = s;
    return s_session;
}

bool Session::startup(const std::string& resourceRoot)
{
    registerServices(resourceRoot);

    fonts::SetupOptions fo;
    fo.resourceRoot = resourceRoot;
    fo.registerAllFonts = true;
    if (!fonts::setup(fo)) {
        std::fprintf(stderr, "mscz: fonts setup failed\n");
        return false;
    }

    auto ioc = muse::modularity::globalIoc();
    auto ctx = muse::modularity::globalCtx();
    static const std::string module = "mscz";

    auto provider = std::make_shared<EngravingFontsProvider>(ctx);
    ioc->registerExport<IEngravingFontsProvider>(module, provider);
    ioc->registerExport<rendering::IScoreRenderer>(module, new rendering::score::ScoreRenderer());
    ioc->registerExport<rendering::ISingleRenderer>(module, new rendering::single::SingleRenderer());
    ioc->registerExport<rendering::IEditModeRenderer>(module, new rendering::editmode::EditModeRenderer());

    struct F { const char* name; const char* family; const char* path; };
    static const F mf[] = {
        { "Bravura", "Bravura", ":/fonts/bravura/Bravura.otf" },
        { "Leland", "Leland", ":/fonts/leland/Leland.otf" },
        { "Emmentaler", "MScore", ":/fonts/mscore/MScore.otf" },
        { "Gonville", "Gootville", ":/fonts/gootville/Gootville.otf" },
        { "MuseJazz", "MuseJazz", ":/fonts/musejazz/MuseJazz.otf" },
        { "Petaluma", "Petaluma", ":/fonts/petaluma/Petaluma.otf" },
        { "Finale Maestro", "Finale Maestro", ":/fonts/finalemaestro/FinaleMaestro.otf" },
        { "Finale Broadway", "Finale Broadway", ":/fonts/finalebroadway/FinaleBroadway.otf" },
    };
    for (const F& f : mf) {
        provider->addInternalFont(f.name, f.family, f.path);
    }
    provider->setFallbackFont("Bravura");
    Smufl::init();
    provider->loadAllFonts();

    auto cfg = engravingConfiguration();
    DefaultStyle::instance()->init(cfg->defaultStyleFilePath(), cfg->partStyleFilePath(), cfg->defaultPageSize());
    StaffType::initStaffTypes(cfg->defaultColor());

    MScore::warnPitchRange = true;
    MScore::warnGuitarBends = true;
    MScore::pedalEventsMinTicks = 1;

    Drumset::initDrumset();
    FiguredBass::readConfigFile(muse::String());

    loadInstrumentTemplates(":/engraving/instruments/instruments.xml");
    loadInstrumentTemplates(":/engraving/instruments/orders.xml");
    return true;
}

bool Session::addFont(const std::string& path, const std::string& family, bool bold, bool italic)
{
    return fonts::addExtraFont(path, family, bold, italic);
}

// Width of a strip of the continuous view, in engraving units; `STRIP` in web/src/main.ts is the same.
static constexpr double STRIP = 10000;

static void pageInfo(Score* s, size_t& pages, double& w, double& h)
{
    pages = s->npages();
    w = h = 0;
    if (pages) {
        const RectF r = s->pages().front()->ldata()->bbox();
        w = r.width() / DPI;
        h = r.height() / DPI;
    }
}

std::string Session::fontFiles()
{
    std::string o = "[";
    bool first = true;
    for (const fonts::FontProviderAdapter::File& f : fonts::registeredFontFiles()) {
        o += first ? "" : ",";
        first = false;
        o += "{\"family\":" + jsonStr(f.family) + ",\"bold\":" + (f.bold ? "true" : "false")
             + ",\"italic\":" + (f.italic ? "true" : "false") + ",\"path\":" + jsonStr(f.path) + "}";
    }
    return o + "]";
}

int Session::pageCount() const
{
    const MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
    if (ms && ms->lineMode() && ms->npages()) {
        return std::max(1, int(std::ceil(ms->pages().front()->ldata()->bbox().width() / STRIP)));
    }
    return ms ? int(ms->npages()) : 0;
}

std::string Session::setView(bool line)
{
    m_line = line;
    if (MasterScore* ms = m_project ? m_project->masterScore() : nullptr; ms && ms->lineMode() != line) {
        ms->setLayoutMode(line ? LayoutMode::LINE : LayoutMode::PAGE);
        relayout();
    }
    return viewSize();
}

std::string Session::viewSize() const
{
    const MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
    const RectF box = ms && ms->npages() ? ms->pages().front()->ldata()->bbox() : RectF();
    return std::string("{\"ok\":true,\"line\":") + (m_line ? "true" : "false") + ",\"pages\":" + std::to_string(pageCount())
           + ",\"width\":" + num(box.width()) + ",\"height\":" + num(box.height()) + "}";
}

std::string Session::renderPage(int index)
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms || index < 0 || index >= pageCount()) {
            return errorJson("renderPage: no such page");
        }
        const int page = ms->lineMode() ? 0 : index;
        const RectF box = ms->pages().at(page)->ldata()->bbox();

        // Same options as desktop's PDF export (pdfwriter.cpp), single page, no viewport/window
        // transform so the coordinates stay in engraving units (DPI = 1200 per inch) with the
        // origin at the page's top-left (isMultiPage=false: no translation by the page position).
        auto provider = std::make_shared<muse::draw::BufferedPaintProvider>();
        {
            muse::draw::Painter painter(provider, "page");
            rendering::IScoreRenderer::ScorePaintOptions opt;
            opt.fromPage = page;
            opt.toPage = page;
            if (ms->lineMode()) {
                // only what lies in this strip, a little wider for what is drawn outside its box
                opt.frameRect = RectF(index * STRIP - 100, 0, STRIP + 200, box.height());
            }
            opt.isMultiPage = false;
            opt.isSetViewport = false;
            opt.printPageBackground = true;
            opt.isPrinting = true;
            rendering::score::Paint::paintScore(&painter, ms, opt);
        }
        const muse::ByteArray json = muse::draw::DrawDataJson::toJson(provider->drawData(), false);

        std::string o = "{\"page\":" + std::to_string(index);
        o += ",\"width\":" + num(box.width()) + ",\"height\":" + num(box.height());
        o += ",\"units\":\"1/1200 inch (mu::engraving::DPI); points = u*0.06, css px@96dpi = u*0.08\"";
        o += ",\"draw\":" + std::string(json.constChar(), json.size()) + "}";
        return o;
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    } catch (...) {
        return errorJson("unknown exception");
    }
}

// ---- playback: timeline, cursor, hit test (M2 step 2) ----
namespace {
struct CursorGeom { int page = -1; double x1 = 0, x2 = 0, y = 0, h = 0, w = 0; };

struct Span { int t1, t2; CursorGeom g; };

// Desktop's PlaybackCursor::resolveCursorRectByTick, page-local, split into the chord/rest spans it
// interpolates over. Only the spans of the (possibly multi-measure-rest) measure holding `tick`.
static std::vector<Span> spansOfMeasure(const Score* score, const Measure* measure)
{
    std::vector<Span> out;
    const System* system = measure ? measure->system() : nullptr;
    if (!system || !system->page() || system->staves().empty()) {
        return out;
    }
    const double sp = score->style().spatium();
    const double y = system->staffYpage(0) - 3 * sp;
    double y2 = 0.0;
    for (size_t i = 0; i < score->nstaves(); ++i) {
        const SysStaff* ss = system->staff(i);
        if (!ss || !ss->show() || !score->staff(i)->show()) {
            continue;
        }
        y2 = ss->bbox().bottom();
    }
    const double h = y2 + 6 * sp;
    const int page = int(system->page()->pageNumber());

    for (Segment* s = measure->first(SegmentType::ChordRest); s;) {
        const int t1 = s->tick().ticks();
        const double x1 = s->pagePos().x();
        Segment* ns = s->next(SegmentType::ChordRest);
        while (ns && !ns->visible()) {
            ns = ns->next(SegmentType::ChordRest);
        }
        int t2;
        double x2;
        if (ns) {
            t2 = ns->tick().ticks();
            x2 = ns->pagePos().x();
        } else {
            t2 = measure->endTick().ticks();
            const Segment* eb = measure->findSegment(SegmentType::EndBarLine, measure->endTick());
            x2 = eb ? eb->pagePos().x() : measure->pagePos().x() + measure->width();
        }
        CursorGeom g;
        g.page = page;
        g.x1 = x1 - sp;
        g.x2 = x2 - sp;
        g.y = y;
        g.h = h;
        g.w = 0.4 * sp;
        out.push_back({ t1, t2, g });
        s = ns;
    }
    return out;
}

static std::string rectJson(const CursorGeom& g, double x)
{
    return "{\"ok\":true,\"page\":" + std::to_string(g.page) + ",\"x\":" + num(x) + ",\"y\":" + num(g.y)
           + ",\"w\":" + num(g.w) + ",\"h\":" + num(g.h) + "}";
}
}

static const RepeatList& playRepeats(MasterScore* ms) { return ms->repeatList(true); }

std::string Session::timeline() const
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms) {
            return errorJson("timeline: no score");
        }
        const RepeatList& rl = playRepeats(ms);
        std::string o = "{\"ok\":true,\"entries\":[", tempos;
        bool first = true;
        double total = 0;
        const TempoMap* tm = ms->tempomap();
        double lastBpm = 0;
        auto tempoFrom = [&](int utick, int tick) {      // quarters a minute, as written
            const double bpm = tm->tempo(tick).val * 60;
            if (std::abs(bpm - lastBpm) > 0.001) {
                tempos += (tempos.empty() ? "[" : ",[") + num(rl.utick2utime(utick) * 1000.0) + "," + num(bpm) + "]";
                lastBpm = bpm;
            }
        };
        for (const RepeatSegment* rs : rl) {
            tempoFrom(rs->utick, rs->tick);
            for (auto it = tm->upper_bound(rs->tick); it != tm->end() && it->first < rs->tick + rs->len(); ++it) {
                tempoFrom(rs->utick + it->first - rs->tick, it->first);
            }
            for (const Measure* m : rs->measureList()) {
                const int tick = m->tick().ticks();
                const int utick = rs->utick + (tick - rs->tick);
                o += first ? "" : ",";
                first = false;
                o += "{\"utick\":" + std::to_string(utick) + ",\"tick\":" + std::to_string(tick)
                     + ",\"ms\":" + num(rl.utick2utime(utick) * 1000.0) + ",\"no\":" + std::to_string(m->no())
                     + ",\"beat\":" + std::to_string(mu::engraving::Constants::DIVISION * 4 / std::max(1, m->timesig().denominator())) + "}";
            }
            total = rl.utick2utime(rs->utick + rs->len());
        }
        return o + "],\"tempos\":[" + tempos + "],\"totalMs\":" + num(total * 1000.0) + ",\"measuresInScore\":" + std::to_string(ms->nmeasures()) + "}";
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    }
}

std::string Session::cursorAt(int utick) const
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms) {
            return errorJson("cursorAt: no score");
        }
        const RepeatList& rl = playRepeats(ms);
        const int tick = rl.utick2tick(utick);
        const Measure* m = ms->tick2measureMM(Fraction::fromTicks(tick));
        for (const Span& sp : spansOfMeasure(ms, m)) {
            if (tick >= sp.t1 && tick < sp.t2) {
                const double x = sp.g.x1 + (sp.g.x2 - sp.g.x1) * double(tick - sp.t1) / double(sp.t2 - sp.t1);
                return rectJson(sp.g, x);
            }
        }
        return errorJson("cursorAt: no position for tick");
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    }
}

std::string Session::cursorTable() const
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms) {
            return errorJson("cursorTable: no score");
        }
        const RepeatList& rl = playRepeats(ms);
        const TempoMap* tm = ms->tempomap();
        auto msAt = [&](int u) { return rl.utick2utime(u) * 1000.0; };
        std::string o = "{\"ok\":true,\"spans\":[";
        bool first = true;
        double prevEnd = 0;
        for (const RepeatSegment* rs : rl) {
            for (const Measure* m : rs->measureList()) {
                const Measure* mm = ms->tick2measureMM(m->tick());
                // a measure inside a multi-measure rest is drawn (and its time covered) by the rest's span
                if (!mm || mm->tick() != m->tick()) {
                    continue;
                }
                const int off = rs->utick - rs->tick;
                for (const Span& sp : spansOfMeasure(ms, mm)) {
                    const int u0 = sp.t1 + off, u1 = sp.t2 + off;
                    const double d = msAt(u0);
                    double a = d - tm->pauseSecs(sp.t1) * 1000.0;
                    a = std::max(a, std::min(prevEnd, d));
                    double e = msAt(u1) - tm->pauseSecs(sp.t2) * 1000.0;
                    e = std::max(e, d);
                    prevEnd = e;
                    o += first ? "[" : ",[";
                    first = false;
                    o += std::to_string(u0) + "," + std::to_string(u1) + "," + num(a) + "," + num(d) + "," + num(e)
                         + "," + std::to_string(sp.g.page) + "," + num(sp.g.x1) + "," + num(sp.g.x2) + "," + num(sp.g.y)
                         + "," + num(sp.g.h) + "," + num(sp.g.w) + "]";
                }
            }
        }
        return o + "]}";
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    }
}

std::string Session::hitTest(int pageIndex, double px, double py) const
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms || pageIndex < 0 || pageIndex >= int(ms->npages())) {
            return errorJson("hitTest: no such page");
        }
        const double sp = ms->style().spatium();
        const Page* page = ms->pages().at(pageIndex);
        const System* best = nullptr;
        double bestD = 1e18;
        for (const System* sys : page->systems()) {
            if (sys->staves().empty() || sys->measures().empty()) {
                continue;
            }
            const RectF r = sys->pageBoundingRect();
            if (px < r.left() - 2 * sp || px > r.right() + 2 * sp || py < r.top() - 3 * sp || py > r.bottom() + 3 * sp) {
                continue;
            }
            const double d = std::abs(py - (r.top() + r.bottom()) / 2);
            if (d < bestD) {
                bestD = d;
                best = sys;
            }
        }
        if (!best) {
            return errorJson("not on a system");
        }
        const Measure* hit = nullptr;
        double hd = 1e18;
        for (const MeasureBase* mb : best->measures()) {
            if (!mb->isMeasure()) {
                continue;
            }
            const double x0 = mb->pagePos().x(), x1 = x0 + mb->width();
            const double d = px < x0 ? x0 - px : (px > x1 ? px - x1 : 0.0);
            if (d < hd) {
                hd = d;
                hit = toMeasure(mb);
            }
        }
        if (!hit || hd > 2 * sp) {
            return errorJson("not on a measure");
        }
        const Segment* seg = nullptr;
        for (const Segment* s = hit->first(SegmentType::ChordRest); s; s = s->next(SegmentType::ChordRest)) {
            if (!s->visible()) {
                continue;
            }
            if (!seg || s->pagePos().x() <= px) {
                seg = s;
            }
        }
        const int mtick = hit->tick().ticks();
        const int tick = seg ? seg->tick().ticks() : mtick;
        // staff: the one whose band contains y, else the nearest
        int staff = -1;
        double sd = 1e18;
        for (size_t i = 0; i < best->staves().size(); ++i) {
            const SysStaff* ss = best->staff(i);
            if (!ss || !ss->show() || !ms->staff(i)->show()) {
                continue;
            }
            const double top = best->staffYpage(i), bot = top + ss->bbox().height();
            const double d = py < top ? top - py : (py > bot ? py - bot : 0.0);
            if (d < sd) {
                sd = d;
                staff = int(i);
            }
        }
        const RepeatList& rl = playRepeats(ms);
        return "{\"ok\":true,\"tick\":" + std::to_string(tick) + ",\"utick\":" + std::to_string(rl.tick2utick(tick))
               + ",\"measureTick\":" + std::to_string(mtick) + ",\"measureUtick\":" + std::to_string(rl.tick2utick(mtick))
               + ",\"measureIndex\":" + std::to_string(hit->no()) + ",\"staff\":" + std::to_string(staff) + "}";
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    }
}

std::string Session::debugMeasures() const
{
    try {
        MasterScore* ms = m_project ? m_project->masterScore() : nullptr;
        if (!ms) {
            return errorJson("debugMeasures: no score");
        }
        const RepeatList& rl = playRepeats(ms);
        std::string o = "[";
        bool first = true;
        for (const Measure* m = ms->firstMeasure(); m; m = m->nextMeasure()) {
            const Measure* mm = ms->tick2measureMM(m->tick());
            if (!mm || !mm->system() || !mm->system()->page()) {
                continue;
            }
            const RectF r = mm->pageBoundingRect();
            o += first ? "" : ",";
            first = false;
            o += "{\"no\":" + std::to_string(m->no()) + ",\"tick\":" + std::to_string(m->tick().ticks())
                 + ",\"utick\":" + std::to_string(rl.tick2utick(m->tick().ticks()))
                 + ",\"page\":" + std::to_string(mm->system()->page()->pageNumber())
                 + ",\"x\":" + num(r.x()) + ",\"y\":" + num(r.y()) + ",\"w\":" + num(r.width()) + ",\"h\":" + num(r.height())
                 + ",\"mmrest\":" + (mm != m ? "true" : "false") + "}";
        }
        return o + "]";
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    }
}

Session* Session::instance() { return s_session; }

MasterScore* Session::masterScore() const { return m_project ? m_project->masterScore() : nullptr; }

double Session::totalSecs() const
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return 0;
    }
    const RepeatList& rl = playRepeats(ms);
    return ms->utick2utime(rl.ticks());
}

void Session::setSpeed(double speed)
{
    m_speed = std::clamp(speed, 0.1, 4.0);
    MasterScore* ms = masterScore();
    if (ms && ms->tempomap()->setTempoMultiplier(BeatsPerSecond(m_speed))) {
        ms->updateRepeatListTempo();
        m_playback.reset();
    }
}

PlaybackModel* Session::playbackModel()
{
    MasterScore* ms = masterScore();
    if (!ms) {
        return nullptr;
    }
    if (!m_playback) {
        // desktop defaults (NotationConfiguration): play repeats, chord symbols. The metronome is a track that we mute.
        m_playback = std::make_shared<PlaybackModel>(muse::modularity::globalCtx());
        m_playback->setPlayRepeats(true);
        m_playback->setPlayChordSymbols(true);
        m_playback->setIsMetronomeEnabled(true);
        m_playback->load(ms);
    }
    return m_playback.get();
}

std::string Session::loadScore(const std::string& path)
{
    try {
        m_playback.reset();   // holds a pointer into the score
        m_project.reset();
        auto ctx = muse::modularity::globalCtx();
        auto project = EngravingProject::create(ctx);
        project->setFileInfoProvider(std::make_shared<LocalFileInfoProvider>(muse::io::path_t(path)));

        const double t0 = nowMs();
        MscReader::Params p;
        p.filePath = muse::io::path_t(path);
        p.mode = MscIoMode::Zip;
        MscReader reader(p);
        if (muse::Ret r = reader.open(); !r) {
            return errorJson("open: code " + std::to_string(r.code()) + " " + r.text());
        }

        auto extra = std::make_shared<ExtraFiles>();
        extra->audioSettings = reader.readAudioSettingsJsonFile();
        extra->viewSettings = reader.readViewSettingsJsonFile();
        extra->thumbnail = reader.readThumbnailFile();

        rw::ReadInOutData io;     // desktop defaults: forcePageMode=false
        if (muse::Ret r = project->loadMscz(reader, &io, false); !r) {
            return errorJson("load: code " + std::to_string(r.code()) + " " + r.text());
        }
        MasterScore* ms = project->masterScore();
        const double t1 = nowMs();

        ms->lockUpdates(true);
        if (muse::Ret r = project->setupMasterScore(false); !r) {
            ms->lockUpdates(false);
            return errorJson("setup: code " + std::to_string(r.code()) + " " + r.text());
        }
        compat::EngravingCompat::doPreLayoutCompatIfNeeded(ms);
        ms->updateCapo(true);
        ms->lockUpdates(false);
        sortLines(ms);
        ms->setLayoutAll();
        ms->update();
        compat::EngravingCompat::doPostLayoutCompatIfNeeded(ms);
        if (!ms->isLayoutMode(LayoutMode::PAGE)) {
            ms->setLayoutMode(LayoutMode::PAGE);
            ms->doLayout();
        }
        if (m_line) {
            ms->setLayoutMode(LayoutMode::LINE);
            ms->doLayout();
        }
        ms->updateSwing();
        for (Excerpt* ex : ms->excerpts()) {
            if (ex->isEmpty()) {
                ms->initEmptyExcerpt(ex);
            }
        }
        ms->setExcerptsChanged(false);
        const double t2 = nowMs();

        m_project = project;
        afterLoad(extra);
        setSpeed(m_speed);

        size_t pages;
        double w, h;
        pageInfo(ms, pages, w, h);

        std::string o = "{\"ok\":true";
        o += ",\"mscVersion\":" + std::to_string(ms->mscVersion());
        o += ",\"programVersion\":" + jsonStr(ms->mscoreVersion());
        o += ",\"title\":" + jsonStr(ms->name());
        o += ",\"pages\":" + std::to_string(pages);
        o += ",\"pageSizeInches\":[" + num(w) + "," + num(h) + "]";
        const Measure* last = ms->lastMeasure();
        o += ",\"measures\":" + std::to_string(last ? last->no() + 1 : 0);
        o += ",\"measureObjects\":" + std::to_string(ms->nmeasures());
        o += ",\"systems\":[";
        for (size_t pi = 0; pi < ms->pages().size(); ++pi) {
            o += pi ? ",[" : "[";
            bool f1 = true;
            for (System* sys : ms->pages()[pi]->systems()) {
                const Measure* fm = sys->firstMeasure();
                o += f1 ? "" : ",";
                f1 = false;
                o += fm ? std::to_string(fm->no() + 1) : "0";
            }
            o += "]";
        }
        o += "]";
        o += ",\"parts\":[";
        bool first = true;
        for (Part* part : ms->parts()) {
            o += first ? "" : ",";
            first = false;
            o += "{\"name\":" + jsonStr(part->partName());
            o += ",\"instrument\":" + jsonStr(part->longName(Fraction(0, 1)));
            o += ",\"staves\":" + std::to_string(part->nstaves()) + "}";
        }
        o += "],\"excerpts\":[";

        const double t3 = nowMs();
        first = true;
        for (Excerpt* ex : ms->excerpts()) {
            Score* es = ex->excerptScore();
            if (!es) {
                continue;
            }
            es->setIsOpen(true);
            es->doLayout();
            size_t ep;
            double ew, eh;
            pageInfo(es, ep, ew, eh);
            o += first ? "" : ",";
            first = false;
            o += "{\"name\":" + jsonStr(ex->name()) + ",\"pages\":" + std::to_string(ep) + "}";
        }
        const double t4 = nowMs();
        o += "],\"loadMs\":" + num(t1 - t0) + ",\"layoutMs\":" + num(t2 - t1)
             + ",\"excerptLayoutMs\":" + num(t4 - t3) + "}";
        return o;
    } catch (const std::exception& e) {
        return errorJson(std::string("exception: ") + e.what());
    } catch (...) {
        return errorJson("unknown exception");
    }
}
}
