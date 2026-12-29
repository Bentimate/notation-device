#include "articulationprofiles.h"

#include "mpe/internal/articulationstringutils.h"
#include "log.h"

using namespace muse;
using namespace muse::mpe;

namespace mscz {
static const std::map<ArticulationFamily, io::path_t> DEFAULT_PROFILES = {
    { ArticulationFamily::Keyboards, io::path_t(":/mpe/resources/general_keyboard_articulations_profile.json") },
    { ArticulationFamily::Strings, io::path_t(":/mpe/resources/general_strings_articulations_profile.json") },
    { ArticulationFamily::Winds, io::path_t(":/mpe/resources/general_winds_articulations_profile.json") },
    { ArticulationFamily::Percussions, io::path_t(":/mpe/resources/general_percussion_articulations_profile.json") },
    { ArticulationFamily::Voices, io::path_t(":/mpe/resources/general_voice_articulations_profile.json") },
};

static ArticulationPattern patternFromJson(const JsonArray& array)
{
    ArticulationPattern result;
    for (size_t i = 0; i < array.size(); ++i) {
        const JsonObject seg = array.at(i).toObject();

        ArticulationPatternSegment s;
        const JsonObject arr = seg.value("arrangementPattern").toObject();
        s.arrangementPattern.durationFactor = arr.value("durationFactor").toInt();
        s.arrangementPattern.timestampOffset = arr.value("timestampOffset").toInt();

        const JsonArray pitch = seg.value("pitchPattern").toObject().value("pitchOffsets").toArray();
        for (size_t k = 0; k < pitch.size(); ++k) {
            const JsonObject o = pitch.at(k).toObject();
            s.pitchPattern.pitchOffsetMap.emplace(o.value("offsetPosition").toInt(), o.value("offsetValue").toInt());
        }
        const JsonArray expr = seg.value("expressionPattern").toObject().value("dynamicOffsets").toArray();
        for (size_t k = 0; k < expr.size(); ++k) {
            const JsonObject o = expr.at(k).toObject();
            s.expressionPattern.dynamicOffsetMap.emplace(o.value("offsetPosition").toInt(), o.value("offsetValue").toInt());
        }
        result.emplace(static_cast<duration_percentage_t>(seg.value("patternPosition").toInt()), std::move(s));
    }
    return result;
}

ArticulationsProfilePtr ArticulationProfilesRepository::createNew() const
{
    return std::make_shared<ArticulationsProfile>();
}

ArticulationsProfilePtr ArticulationProfilesRepository::defaultProfile(const ArticulationFamily family) const
{
    auto it = m_defaults.find(family);
    if (it != m_defaults.end()) {
        return it->second;
    }
    auto p = DEFAULT_PROFILES.find(family);
    if (p == DEFAULT_PROFILES.end()) {
        LOGE() << "no default articulation profile for family " << static_cast<int>(family);
        return nullptr;
    }
    ArticulationsProfilePtr r = loadProfile(p->second);
    m_defaults.emplace(family, r);
    return r;
}

ArticulationsProfilePtr ArticulationProfilesRepository::loadProfile(const io::path_t& path) const
{
    RetVal<ByteArray> data = fileSystem()->readFile(path);
    if (!data.ret) {
        LOGE() << "unable to read articulation profile: " << path;
        return nullptr;
    }
    std::string err;
    JsonDocument doc = JsonDocument::fromJson(data.val, &err);
    if (!err.empty() || !doc.isObject()) {
        LOGE() << "articulation profile " << path << ": " << err;
        return nullptr;
    }
    const JsonObject root = doc.rootObject();
    auto result = std::make_shared<ArticulationsProfile>();
    const JsonArray fams = root.value("supportedFamilies").toArray();
    for (size_t i = 0; i < fams.size(); ++i) {
        result->supportedFamilies.push_back(articulationFamilyFromString(fams.at(i).toStdString()));
    }
    const JsonObject patterns = root.value("patterns").toObject();
    for (const std::string& key : patterns.keys()) {
        result->setPattern(articulationTypeFromString(key), patternFromJson(patterns.value(key).toArray()));
    }
    return result;
}
}
