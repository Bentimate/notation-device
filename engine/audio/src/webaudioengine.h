// Our copy of MuseScore 4.7.5 src/web/audioengine/{webaudioengine,engine_export}: the upstream one predates the
// ContextPtr constructor of EngineController and no longer compiles. GPL-3.0-only, (c) MuseScore Limited and others.
#pragma once

#include <memory>

namespace muse {
class GlobalModule;
}

namespace muse::audio::rpc {
class IRpcChannel;
}

namespace muse::audio::engine {
class EngineController;
class WebAudioEngine
{
public:

    static WebAudioEngine* instance();

    // streamBase: the engine numbers the streams it creates from here. Every engine instance that talks to the same
    // main side (a score worker outlives its audio contexts) needs its own range.
    void init(unsigned streamBase = 100000);
    void process(float* stream, unsigned samplesPerChannel);

private:
    WebAudioEngine() = default;

    std::shared_ptr<rpc::IRpcChannel> m_rpcChannel;
    std::shared_ptr<engine::EngineController> m_controller;
};
}
