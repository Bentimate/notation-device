// Our copy of MuseScore 4.7.5 src/web/audioengine/{webaudioengine,engine_export}: the upstream one predates the
// ContextPtr constructor of EngineController and no longer compiles. GPL-3.0-only, (c) MuseScore Limited and others.

#include "webaudioengine.h"

#include "log.h"

using namespace muse::audio::engine;

int main()
{
    // noop
    return 0;
}

extern "C" {
void Init(unsigned int streamBase)
{
    WebAudioEngine::instance()->init(streamBase);
}

void process(uintptr_t ptr, unsigned samplesPerChannel)
{
    float* stream = reinterpret_cast<float*>(ptr);
    std::memset(stream, 0, samplesPerChannel * 2 * sizeof(float));
    WebAudioEngine::instance()->process(stream, samplesPerChannel);
}
}
