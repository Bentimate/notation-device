#include "stubs.h"

#include "global/types/version.h"
#include "global/modularity/ioc.h"

using namespace muse;

namespace mscz {
String Application::name() const
{
    return String::fromAscii("MuseScore");   // desktop's MUSE_APP_NAME (compat name)
}

String Application::title() const
{
    return String::fromAscii("MuseScore Studio");
}

bool Application::unstable() const
{
    return false;
}

Version Application::version() const
{
#ifdef MUSE_APP_VERSION
    static Version v(std::string(MUSE_APP_VERSION));
#else
    static Version v(std::string("4.7.5"));
#endif
    return v;
}

Version Application::fullVersion() const
{
    Version fv = version();
#ifdef MUSE_APP_VERSION_LABEL
    if (std::string(MUSE_APP_VERSION_LABEL).size() > 0) {
        fv.setSuffix(String::fromAscii(MUSE_APP_VERSION_LABEL));
    }
#endif
    return fv;
}

String Application::build() const
{
#ifdef MUSE_APP_BUILD_NUMBER
    return String::fromAscii(MUSE_APP_BUILD_NUMBER);
#else
    return String();
#endif
}

String Application::revision() const
{
#ifdef MUSE_APP_REVISION
    return String::fromAscii(MUSE_APP_REVISION);
#else
    return String();
#endif
}

// Writer/reader never look at the run mode; ConsoleApp = no GUI, which is what we are.
IApplication::RunMode Application::runMode() const
{
    return RunMode::ConsoleApp;
}

bool Application::noGui() const
{
    return true;
}

modularity::ModulesIoC* Application::ioc() const
{
    return modularity::globalIoc();
}

ByteArray CryptographicHash::hash(const ByteArray& data, Algorithm) const
{
    uint64_t h1 = 0xcbf29ce484222325ULL;
    uint64_t h2 = 0x84222325cbf29ce4ULL ^ (static_cast<uint64_t>(data.size()) * 0x9E3779B97F4A7C15ULL);
    const uint8_t* p = data.constData();
    for (size_t i = 0, n = data.size(); i < n; ++i) {
        h1 = (h1 ^ p[i]) * 0x100000001b3ULL;
        h2 = (h2 ^ p[n - 1 - i]) * 0x100000001b3ULL;
    }

    uint8_t out[16];
    for (int i = 0; i < 8; ++i) {
        out[i] = static_cast<uint8_t>(h1 >> (8 * i));
        out[8 + i] = static_cast<uint8_t>(h2 >> (8 * i));
    }
    return ByteArray(out, sizeof(out));
}

std::shared_ptr<draw::Pixmap> ImageProvider::createPixmap(const ByteArray&) const
{
    return std::make_shared<draw::Pixmap>();
}

std::shared_ptr<draw::Pixmap> ImageProvider::createPixmap(int w, int h, int, const draw::Color&) const
{
    return std::make_shared<draw::Pixmap>(w, h);
}

draw::Pixmap ImageProvider::scaled(const draw::Pixmap& origin, const muse::Size&) const
{
    return origin;
}

draw::IPaintProviderPtr ImageProvider::painterForImage(std::shared_ptr<draw::Pixmap>)
{
    return nullptr;
}

void ImageProvider::saveAsPng(std::shared_ptr<draw::Pixmap>, io::IODevice*)
{
}
}
