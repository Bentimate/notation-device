// mscz-player: adapter between MuseScore 4.7.5's engraving (muse::draw::IFontProvider)
// and the MuseScore 5.0 font engine (FontsEngine / FontsDatabase, vendored by reference
// from third_party/muse_framework). See docs/fonts-port.md.
//
// This header deliberately exposes ONLY 4.7.5 types plus forward declarations, so engine
// code can include it without ever seeing 5.0 headers (which would clash with 4.7.5's).
#pragma once

#include <map>
#include <memory>
#include <string>
#include <vector>

#include "draw/ifontprovider.h"   // 4.7.5's IFontProvider (include root: musescore/src/framework)

namespace muse::draw {
// Forward declarations of the 5.0 interfaces. Only fontprovideradapter.cpp sees their definitions.
class IFontsEngine;
class IFontsDatabase;
}

namespace mscz::fonts {
class FontProviderAdapter final : public muse::draw::IFontProvider
{
public:
    //! resourceRoot: directory that holds the extracted Qt resources (build/res). A path such as
    //! ":/fonts/leland/Leland.otf" is read from "<resourceRoot>/fonts/leland/Leland.otf".
    //! Paths that do not start with ":/" are used as they are.
    FontProviderAdapter(std::shared_ptr<muse::draw::IFontsEngine> engine,
                        std::shared_ptr<muse::draw::IFontsDatabase> database,
                        std::string resourceRoot);
    ~FontProviderAdapter() override;

    //! Reads the font file and adds it to the 5.0 fonts database as (family, regular, upright).
    //! Returns the font id, or -1 on failure. Registering the same family twice is a no-op
    //! (returns the first id), because every database change drops all loaded faces.
    int addSymbolFont(const muse::String& family, const muse::io::path_t& path) override;

    //! Generic version for the setup code: any bold/italic combination. Same dedupe rule.
    int addFontFile(const muse::String& family, bool bold, bool italic, const muse::io::path_t& path);

    double lineSpacing(const muse::draw::Font& f) const override;
    double xHeight(const muse::draw::Font& f) const override;
    double height(const muse::draw::Font& f) const override;
    double capHeight(const muse::draw::Font& f) const override;
    double ascent(const muse::draw::Font& f) const override;
    double descent(const muse::draw::Font& f) const override;

    bool inFont(const muse::draw::Font& f, char32_t ucs4) const override;

    double horizontalAdvance(const muse::draw::Font& f, const muse::String& string) const override;
    double horizontalAdvance(const muse::draw::Font& f, char32_t ucs4) const override;

    muse::RectF boundingRect(const muse::draw::Font& f, const muse::String& string) const override;
    muse::RectF boundingRect(const muse::draw::Font& f, char32_t ucs4) const override;

    muse::RectF tightBoundingRect(const muse::draw::Font& f, const muse::String& string) const override;

private:
    std::string resolvePath(const std::string& path) const;

    std::shared_ptr<muse::draw::IFontsEngine> m_engine;
    std::shared_ptr<muse::draw::IFontsDatabase> m_database;
    std::string m_resourceRoot;
    std::map<std::string, int> m_registered;   // "lowercased family|b|i" -> id
public:
    //! Every font file registered so far (one entry per family/bold/italic), in registration order.
    struct File {
        std::string family;
        bool bold;
        bool italic;
        std::string path;   // as read (MEMFS path)
    };
    const std::vector<File>& files() const { return m_files; }

private:
    std::vector<File> m_files;
};

struct SetupOptions {
    //! Directory with the extracted resources (scripts/gen-resources.py output, i.e. build/res
    //! at build time, or the Emscripten MEMFS mount point at run time). Must contain fonts/.
    std::string resourceRoot;

    //! Register the music fonts besides Leland/Bravura/Edwin... (all of 4.7.5's list). Costs
    //! start-up time because every file is read fully (see docs/fonts-port.md, "risks").
    bool registerAllFonts = true;
};

//! One-call start-up. Must run after the global IoC exists and BEFORE any
//! EngravingFont / Score is created. It:
//!   1. creates the 5.0 FontsDatabase and FontsEngine and registers them in muse::modularity::globalIoc()
//!      (module name "mscz_fonts");
//!   2. creates the FontProviderAdapter and registers it as muse::draw::IFontProvider;
//!   3. calls FontsEngine::init();
//!   4. registers the text/music/tab fonts, the default fonts and the family substitutions
//!      exactly as 4.7.5's EngravingModule::onInit does (that block is compiled out by
//!      ENGRAVING_NO_INTERNAL, so we must do it here).
//! Returns the adapter so the caller can add more fonts; nullptr if no font could be loaded.
std::shared_ptr<FontProviderAdapter> setup(const SetupOptions& options);

//! Registers one more font file (real file path, e.g. in MEMFS) under `family`. Call after setup().
bool addExtraFont(const std::string& path, const std::string& family, bool bold, bool italic);

//! The font files registered by setup() and addExtraFont() (null adapter: empty list).
const std::vector<FontProviderAdapter::File>& registeredFontFiles();

//! Drops all registrations made by setup() (tests).
void shutdown();
}
