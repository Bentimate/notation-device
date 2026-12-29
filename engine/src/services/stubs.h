// Small services: IApplication, ICryptographicHash, draw::IImageProvider.
#pragma once

#include "global/iapplication.h"
#include "global/icryptographichash.h"
#include "draw/iimageprovider.h"

namespace mscz {
// Version info from compile definitions (fallbacks in stubs.cpp):
//   MUSE_APP_VERSION (string, "4.7.5"), MUSE_APP_REVISION, MUSE_APP_BUILD_NUMBER, MUSE_APP_VERSION_LABEL
// Pass them quoted, e.g. -DMUSE_APP_VERSION=\"4.7.5\".
class Application : public muse::IApplication
{
public:
    muse::String name() const override;
    muse::String title() const override;
    bool unstable() const override;
    muse::Version version() const override;
    muse::Version fullVersion() const override;
    muse::String build() const override;
    muse::String revision() const override;

    RunMode runMode() const override;
    bool noGui() const override;

    void setup() override {}
    void finish() override {}
    void restart() override {}

    muse::modularity::ContextPtr setupNewContext() override { return nullptr; }
    int contextCount() const override { return 0; }
    std::vector<muse::modularity::ContextPtr> contexts() const override { return {}; }

    const muse::modularity::ContextPtr iocContext() const override { return nullptr; }
    muse::modularity::ModulesIoC* ioc() const override;

    void processEvents() override {}
};

// Not cryptographic: a 128-bit FNV-1a style digest. ImageStore only uses it to de-duplicate images,
// so it must not be empty (everything would collapse into one image).
class CryptographicHash : public muse::ICryptographicHash
{
public:
    muse::ByteArray hash(const muse::ByteArray& data, Algorithm alg) const override;
};

// Images are not supported: pixmaps are empty (isNull()), nothing is decoded or encoded.
class ImageProvider : public muse::draw::IImageProvider
{
public:
    std::shared_ptr<muse::draw::Pixmap> createPixmap(const muse::ByteArray& data) const override;
    std::shared_ptr<muse::draw::Pixmap> createPixmap(int w, int h, int dpm, const muse::draw::Color& color) const override;
    muse::draw::Pixmap scaled(const muse::draw::Pixmap& origin, const muse::Size& s) const override;
    muse::draw::IPaintProviderPtr painterForImage(std::shared_ptr<muse::draw::Pixmap> pixmap) override;
    void saveAsPng(std::shared_ptr<muse::draw::Pixmap> px, muse::io::IODevice* device) override;
};
}
