// IArticulationProfilesRepository without QJson: reads the general_*_articulations_profile.json files
// (src/framework/mpe/resources, listed in the resource manifest) with muse::JsonDocument.
// Mirrors the load half of src/framework/mpe/internal/articulationprofilesrepository.cpp; saving is not supported.
#pragma once

#include <map>

#include "mpe/iarticulationprofilesrepository.h"
#include "global/serialization/json.h"
#include "global/io/ifilesystem.h"
#include "global/modularity/ioc.h"

namespace mscz {
class ArticulationProfilesRepository : public muse::mpe::IArticulationProfilesRepository
{
public:
    muse::GlobalInject<muse::io::IFileSystem> fileSystem;

    muse::mpe::ArticulationsProfilePtr createNew() const override;
    muse::mpe::ArticulationsProfilePtr defaultProfile(const muse::mpe::ArticulationFamily family) const override;
    muse::mpe::ArticulationsProfilePtr loadProfile(const muse::io::path_t& path) const override;
    void saveProfile(const muse::io::path_t&, const muse::mpe::ArticulationsProfilePtr) override {}
    muse::async::Channel<muse::io::path_t> profileChanged() const override { return m_changed; }

private:
    mutable std::map<muse::mpe::ArticulationFamily, muse::mpe::ArticulationsProfilePtr> m_defaults;
    muse::async::Channel<muse::io::path_t> m_changed;
};
}
