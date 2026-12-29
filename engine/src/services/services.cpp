#include "services.h"

#include "global/modularity/ioc.h"

#include "filesystem.h"
#include "engravingconfiguration.h"
#include "stubs.h"
#include "articulationprofiles.h"

namespace mscz {
static std::shared_ptr<FileSystem> s_fs;
static std::shared_ptr<EngravingConfiguration> s_config;

void registerServices(const std::string& resourceRoot)
{
    if (s_fs) {
        s_fs->setResourceRoot(resourceRoot);
        return;
    }

    // NOTE: kors IoC asserts on double registration. All of these are looked up through
    // GlobalInject, or through ContextInject with a null/unknown context, which falls back to the
    // global IoC (kors::modularity::conf::FALLBACK_TO_GLOBAL = true), so global registration is enough.
    static const std::string module = "mscz";
    muse::modularity::ModulesIoC* ioc = muse::modularity::globalIoc();

    s_fs = std::make_shared<FileSystem>(resourceRoot);
    s_config = std::make_shared<EngravingConfiguration>();

    ioc->registerExport<muse::io::IFileSystem>(module, std::shared_ptr<muse::io::IFileSystem>(s_fs));
    ioc->registerExport<mu::engraving::IEngravingConfiguration>(
        module, std::shared_ptr<mu::engraving::IEngravingConfiguration>(s_config));
    ioc->registerExport<muse::IApplication>(module, std::make_shared<Application>());
    ioc->registerExport<muse::ICryptographicHash>(module, std::make_shared<CryptographicHash>());
    ioc->registerExport<muse::draw::IImageProvider>(module, std::make_shared<ImageProvider>());
    ioc->registerExport<muse::mpe::IArticulationProfilesRepository>(module, std::make_shared<ArticulationProfilesRepository>());
}

std::shared_ptr<FileSystem> fileSystem() { return s_fs; }
std::shared_ptr<EngravingConfiguration> engravingConfiguration() { return s_config; }
}
