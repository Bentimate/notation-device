// mscz-player font adapter. See fontprovideradapter.h and docs/fonts-port.md.
//
// NOTE: this TU is compiled together with the MuseScore 5.0 font sources, with fonts_prelude.h
// force-included (see fonts.cmake). It is the only TU that sees both 4.7.5's IFontProvider
// and 5.0's IFontsEngine / IFontsDatabase.

#include "fontprovideradapter.h"

#include <algorithm>
#include <cctype>
#include <fstream>
#include <iterator>
#include <vector>

#include "global/modularity/ioc.h"
#include "global/io/buffer.h"
#include "global/types/bytearray.h"
#include "log.h"

// 5.0 headers, found through the include directory ${MSCZ_MUSE_FRAMEWORK_DIR}/framework/draw/internal
#include "ifontsengine.h"
#include "ifontsdatabase.h"
#include "fontsengine.h"
#include "fontsdatabase.h"

using namespace muse;
using namespace muse::draw;

namespace mscz::fonts {
static const char* const MODULE_NAME = "mscz_fonts";

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

static std::string lower(std::string s)
{
    std::transform(s.begin(), s.end(), s.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return s;
}

static std::string registryKey(const String& family, bool bold, bool italic)
{
    return lower(family.toStdString()) + (bold ? "|b" : "|-") + (italic ? "i" : "-");
}

static bool readFile(const std::string& path, std::vector<uint8_t>& out)
{
    std::ifstream f(path, std::ios::binary);
    if (!f) {
        return false;
    }
    out.assign(std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>());
    return !out.empty();
}

// ---------------------------------------------------------------------------------------------
// FontProviderAdapter
// ---------------------------------------------------------------------------------------------

FontProviderAdapter::FontProviderAdapter(std::shared_ptr<IFontsEngine> engine, std::shared_ptr<IFontsDatabase> database,
                                         std::string resourceRoot)
    : m_engine(std::move(engine)), m_database(std::move(database)), m_resourceRoot(std::move(resourceRoot))
{
    while (!m_resourceRoot.empty() && m_resourceRoot.back() == '/') {
        m_resourceRoot.pop_back();
    }
}

FontProviderAdapter::~FontProviderAdapter() = default;

std::string FontProviderAdapter::resolvePath(const std::string& path) const
{
    // Qt resource syntax ":/fonts/x.otf" -> "<root>/fonts/x.otf" (same mapping as scripts/gen-resources.py)
    if (path.size() >= 2 && path[0] == ':' && path[1] == '/') {
        return m_resourceRoot + "/" + path.substr(2);
    }
    return path;
}

int FontProviderAdapter::addFontFile(const String& family, bool bold, bool italic, const io::path_t& path)
{
    const std::string key = registryKey(family, bold, italic);
    auto it = m_registered.find(key);
    if (it != m_registered.end()) {
        return it->second;
    }

    const std::string real = resolvePath(path.toStdString());
    std::vector<uint8_t> bytes;
    if (!readFile(real, bytes)) {
        LOGE() << "cannot read font file: " << real;
        return -1;
    }

    // Pass a device WITHOUT the "file_path" meta: FontsDatabase::addFont(device) then reads it
    // itself and never touches io::File::exists / IFileSystem (not available in our build).
    auto device = std::make_shared<io::Buffer>(ByteArray(bytes.data(), bytes.size()));
    const int id = m_database->addFont(FontDataKey(Font::FontFamily(family), bold, italic), device);
    if (id >= 0) {
        m_registered[key] = id;
        m_files.push_back({ family.toStdString(), bold, italic, real });
    }
    return id;
}

int FontProviderAdapter::addSymbolFont(const String& family, const io::path_t& path)
{
    return addFontFile(family, false, false, path);
}

double FontProviderAdapter::lineSpacing(const Font& f) const { return m_engine->lineSpacing(f); }
double FontProviderAdapter::xHeight(const Font& f) const { return m_engine->xHeight(f); }
double FontProviderAdapter::height(const Font& f) const { return m_engine->height(f); }
double FontProviderAdapter::capHeight(const Font& f) const { return m_engine->capHeight(f); }
double FontProviderAdapter::ascent(const Font& f) const { return m_engine->ascent(f); }
double FontProviderAdapter::descent(const Font& f) const { return m_engine->descent(f); }

bool FontProviderAdapter::inFont(const Font& f, char32_t ucs4) const { return m_engine->inFont(f, ucs4); }

double FontProviderAdapter::horizontalAdvance(const Font& f, const String& s) const
{
    return m_engine->horizontalAdvance(f, s.toStdU32String());
}

double FontProviderAdapter::horizontalAdvance(const Font& f, char32_t ucs4) const
{
    return m_engine->horizontalAdvance(f, ucs4);
}

RectF FontProviderAdapter::boundingRect(const Font& f, const String& s) const
{
    return m_engine->boundingRect(f, s.toStdU32String());
}

RectF FontProviderAdapter::boundingRect(const Font& f, char32_t ucs4) const
{
    return m_engine->boundingRect(f, ucs4);
}

RectF FontProviderAdapter::tightBoundingRect(const Font& f, const String& s) const
{
    return m_engine->tightBoundingRect(f, s.toStdU32String());
}

// ---------------------------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------------------------

static std::shared_ptr<FontsEngine> s_engine;
static std::shared_ptr<FontsDatabase> s_database;
static std::shared_ptr<FontProviderAdapter> s_adapter;

namespace {
struct FontEntry {
    const char16_t* family;
    bool bold;
    bool italic;
    const char* path;
    bool essential;   // registered even when registerAllFonts == false
};

// Mirrors the "Init fonts" block of 4.7.5's EngravingModule::onInit (src/engraving/engravingmodule.cpp:171-221)
const FontEntry FONTS[] = {
    // Text
    { u"Edwin", false, false, ":/fonts/edwin/Edwin-Roman.otf", true },
    { u"Edwin", false, true, ":/fonts/edwin/Edwin-Italic.otf", true },
    { u"Edwin", true, false, ":/fonts/edwin/Edwin-Bold.otf", true },
    { u"Edwin", true, true, ":/fonts/edwin/Edwin-BdIta.otf", true },
    // Music symbol fonts and their text fonts
    { u"Bravura", false, false, ":/fonts/bravura/Bravura.otf", true },
    { u"Bravura Text", false, false, ":/fonts/bravura/BravuraText.otf", true },
    { u"Leland", false, false, ":/fonts/leland/Leland.otf", true },
    { u"Leland Text", false, false, ":/fonts/leland/LelandText.otf", true },
    { u"MScore", false, false, ":/fonts/mscore/MScore.otf", false },
    { u"MScore Text", false, false, ":/fonts/mscore/MScoreText.otf", false },
    { u"Gootville", false, false, ":/fonts/gootville/Gootville.otf", false },
    { u"Gootville Text", false, false, ":/fonts/gootville/GootvilleText.otf", false },
    { u"MuseJazz", false, false, ":/fonts/musejazz/MuseJazz.otf", false },
    { u"MuseJazz Text", false, false, ":/fonts/musejazz/MuseJazzText.otf", false },
    { u"Petaluma", false, false, ":/fonts/petaluma/Petaluma.otf", false },
    { u"Petaluma Text", false, false, ":/fonts/petaluma/PetalumaText.otf", false },
    { u"Finale Maestro", false, false, ":/fonts/finalemaestro/FinaleMaestro.otf", false },
    { u"Finale Maestro Text", false, false, ":/fonts/finalemaestro/FinaleMaestroText.otf", false },
    { u"Finale Broadway", false, false, ":/fonts/finalebroadway/FinaleBroadway.otf", false },
    { u"Finale Broadway Text", false, false, ":/fonts/finalebroadway/FinaleBroadwayText.otf", false },
    // Tablature
    { u"FreeSerif", false, false, ":/fonts/FreeSerif.ttf", true },
    { u"FreeSerif", true, false, ":/fonts/FreeSerifBold.ttf", true },
    { u"FreeSerif", false, true, ":/fonts/FreeSerifItalic.ttf", true },
    { u"FreeSerif", true, true, ":/fonts/FreeSerifBoldItalic.ttf", true },
    { u"FreeSans", false, false, ":/fonts/FreeSans.ttf", true },
    { u"MScoreTabulature", false, false, ":/fonts/mscoreTab.ttf", true },
    // Figured bass
    { u"MscoreBC", false, false, ":/fonts/mscore-BC.ttf", true },
    // Metric-compatible substitutes for Windows fonts that scores name (scripts/gen-resources.py, group
    // "extra-fonts"; Liberation, OFL 1.1). Skipped with an error log if the files are absent.
    { u"Times New Roman", false, false, ":/fonts/liberation/LiberationSerif-Regular.ttf", true },
    { u"Times New Roman", true, false, ":/fonts/liberation/LiberationSerif-Bold.ttf", true },
    { u"Times New Roman", false, true, ":/fonts/liberation/LiberationSerif-Italic.ttf", true },
    { u"Times New Roman", true, true, ":/fonts/liberation/LiberationSerif-BoldItalic.ttf", true },
    { u"Arial", false, false, ":/fonts/liberation/LiberationSans-Regular.ttf", true },
    { u"Arial", true, false, ":/fonts/liberation/LiberationSans-Bold.ttf", true },
    { u"Arial", false, true, ":/fonts/liberation/LiberationSans-Italic.ttf", true },
    { u"Arial", true, true, ":/fonts/liberation/LiberationSans-BoldItalic.ttf", true },
    { u"Courier New", false, false, ":/fonts/liberation/LiberationMono-Regular.ttf", true },
    { u"Courier New", true, false, ":/fonts/liberation/LiberationMono-Bold.ttf", true },
    { u"Courier New", false, true, ":/fonts/liberation/LiberationMono-Italic.ttf", true },
    { u"Courier New", true, true, ":/fonts/liberation/LiberationMono-BoldItalic.ttf", true },

    // Roman numeral analysis
    { u"Campania", false, false, ":/fonts/campania/Campania.otf", true },
};

struct Substitution {
    const char16_t* family;
    const char16_t* substitute;
};

// engravingmodule.cpp:223-236 (the 4.7.5 comment calls them "used for Qt font provider"; the 5.0 engine
// uses them too, in FontsEngine::fontFace for glyph fallback)
const Substitution SUBSTITUTIONS[] = {
    { u"Leland Text", u"Bravura Text" },
    { u"Bravura Text", u"Leland Text" },
    { u"MScore Text", u"Leland Text" },
    { u"Gootville Text", u"Leland Text" },
    { u"MuseJazz Text", u"Leland Text" },
    { u"Petaluma Text", u"MuseJazz Text" },
    { u"Finale Maestro Text", u"Leland Text" },
    { u"Finale Broadway Text", u"MuseJazz Text" },
    { u"ScoreFont", u"Leland Text" },
};
}

std::shared_ptr<FontProviderAdapter> setup(const SetupOptions& options)
{
    if (s_adapter) {
        return s_adapter;
    }

    s_database = std::make_shared<FontsDatabase>();
    s_engine = std::make_shared<FontsEngine>(modularity::globalCtx());
    s_adapter = std::make_shared<FontProviderAdapter>(s_engine, s_database, options.resourceRoot);

    modularity::ModulesIoC* ioc = modularity::globalIoc();
    ioc->registerExport<IFontsDatabase>(MODULE_NAME, s_database);
    ioc->registerExport<IFontsEngine>(MODULE_NAME, s_engine);
    ioc->registerExport<IFontProvider>(MODULE_NAME, s_adapter);

    s_engine->init();   // after the exports: it resolves IFontsDatabase and subscribes to its changes

    int loaded = 0;
    for (const FontEntry& e : FONTS) {
        if (!options.registerAllFonts && !e.essential) {
            continue;
        }
        if (s_adapter->addFontFile(String(e.family), e.bold, e.italic, e.path) >= 0) {
            ++loaded;
        }
    }

    // Defaults: engravingmodule.cpp:217-221
    s_database->setDefaultFont(Font::Type::Unknown, FontDataKey(u"Edwin"));
    s_database->setDefaultFont(Font::Type::Text, FontDataKey(u"Edwin"));
    s_database->setDefaultFont(Font::Type::Tablature, FontDataKey(u"FreeSerif"));
    s_database->setDefaultFont(Font::Type::MusicSymbolText, FontDataKey(u"Bravura Text"));
    s_database->setDefaultFont(Font::Type::MusicSymbol, FontDataKey(u"Bravura"));

    for (const Substitution& s : SUBSTITUTIONS) {
        s_database->insertSubstitution(String(s.family), String(s.substitute));
    }

    if (loaded == 0) {
        LOGE() << "no fonts could be loaded from " << options.resourceRoot;
        shutdown();
        return nullptr;
    }
    return s_adapter;
}

bool addExtraFont(const std::string& path, const std::string& family, bool bold, bool italic)
{
    return s_adapter && s_adapter->addFontFile(String::fromStdString(family), bold, italic, muse::io::path_t(path)) >= 0;
}

const std::vector<FontProviderAdapter::File>& registeredFontFiles()
{
    static const std::vector<FontProviderAdapter::File> none;
    return s_adapter ? s_adapter->files() : none;
}

void shutdown()
{
    modularity::ModulesIoC* ioc = modularity::globalIoc();
    if (s_adapter) {
        ioc->unregisterIfRegistered<IFontProvider>(MODULE_NAME, s_adapter);
    }
    if (s_engine) {
        ioc->unregisterIfRegistered<IFontsEngine>(MODULE_NAME, s_engine);
    }
    if (s_database) {
        ioc->unregisterIfRegistered<IFontsDatabase>(MODULE_NAME, s_database);
    }
    s_adapter.reset();
    s_engine.reset();
    s_database.reset();
}
}
