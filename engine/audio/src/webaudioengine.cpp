// Our copy of MuseScore 4.7.5 src/web/audioengine/{webaudioengine,engine_export}: the upstream one predates the
// ContextPtr constructor of EngineController and no longer compiles. GPL-3.0-only, (c) MuseScore Limited and others.
#include "webaudioengine.h"

#include "global/modularity/ioc.h"

#include "global/runtime.h"

#include "audio/common/rpc/platform/web/webrpcchannel.h"

#include "audio/engine/internal/enginecontroller.h"

#include "log.h"

using namespace muse;
using namespace muse::io;
using namespace muse::audio;
using namespace muse::audio::engine;
using namespace muse::audio::rpc;

WebAudioEngine* WebAudioEngine::instance()
{
    static WebAudioEngine w;
    return &w;
}

static std::string moduleName()
{
    return "audio_engine";
}

static modularity::ModulesIoC* ioc()
{
    return modularity::globalIoc();
}

void WebAudioEngine::init(unsigned streamBase)
{
    muse::runtime::mainThreadId(); //! NOTE Needs only call
    muse::runtime::setThreadName("audio_engine");

    //! --- Setup logger ---
    using namespace muse::logger;
    Logger* logger = Logger::instance();
    logger->clearDests();

    //! Console
    if (muse::runtime::isDebug()) {
        class ThreadNameProvider : public IThreadNameProvider
        {
        public:
            const std::string& threadName(const std::thread::id&) const { return muse::runtime::threadName(); }
        };

        LogLayout ll("${time} | ${type|5} | ${thread|15} | ${tag|15} | ${message}");
        ll.setThreadNameProvider(std::make_shared<ThreadNameProvider>());
        logger->addDest(new ConsoleLogDest(ll));
    }

    rpc::set_last_stream_id(streamBase ? streamBase : 100000);
    m_rpcChannel = std::make_shared<WebRpcChannel>();
    m_rpcChannel->setupOnEngine();
    ioc()->registerExport<IRpcChannel>(moduleName(), m_rpcChannel);

    m_controller = std::make_shared<EngineController>(m_rpcChannel, muse::modularity::globalCtx());
    m_controller->registerExports();
    m_controller->onStartRunning();

    LOGI() << "Web audio engine running";
}

void WebAudioEngine::process(float* stream, unsigned samplesPerChannel)
{
    m_controller->process(stream, samplesPerChannel);
}
