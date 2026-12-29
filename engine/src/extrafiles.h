// Files inside an .mscz that the engine doesn't use, kept so that saving doesn't lose them.
#pragma once

#include "global/types/bytearray.h"

#include "session.h"

namespace mscz {
struct Session::ExtraFiles {
    muse::ByteArray audioSettings;
    muse::ByteArray viewSettings;
    muse::ByteArray thumbnail;
};
}
