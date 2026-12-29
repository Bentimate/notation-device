// Adding, removing, moving and replacing the instruments of an open score (create.cpp).
#pragma once

#include <cstdint>
#include <functional>
#include <string>

namespace muse {
class JsonObject;
}
namespace mu::engraving {
class EngravingObject;
class MasterScore;
}

namespace mscz {
// {"remove"?:[part,...],"add"?:[{"instrument","after"},...],"replace"?:[{"part","instrument"},...],"order"?:[part,...]}; a part is its id, as in
// Session::partList(). "after": "" = on top, "+0" = behind the first one of "add"; behind a part that is gone: at the end.
// Returns why not, or "". `newId`: the id of the nth new part, the same for everyone.
std::string changeInstruments(mu::engraving::MasterScore* ms, const muse::JsonObject& c, const std::function<uint32_t(size_t)>& newId,
                              mu::engraving::EngravingObject*& created);
}
