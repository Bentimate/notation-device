// AudioWorkletProcessor hosting MuseAudio.js (MuseScore 4.7.5's Qt-free audio engine).
// Loaded as one module together with MuseAudio.js: client.js fetches both texts and joins them into a blob,
// so `MuseAudio_entry` (the MODULARIZE factory exported by MuseAudio.js) is in scope here.
// Our own version of src/web/appjs/distr/audio_worklet_processor.js.

const MuseAudio = {
  inited: false,
  print: (t) => post({ type: 'log', level: 'info', text: String(t) }),
  printErr: (t) => post({ type: 'log', level: 'error', text: String(t) }),
  onRuntimeInitialized() {
    try {
      MuseAudio._Init(MuseAudio.streamBase ?? 0);   // creates EngineController, sends EngineRunning over the rpc port; 0 = default stream ids
      MuseAudio.inited = true;
      post({ type: 'ready' });
    } catch (e) {
      post({ type: 'error', text: 'Init failed: ' + e });
    }
  },
};
// The Emscripten shell build expects these globals that AudioWorkletGlobalScope lacks.
globalThis.self = globalThis.self ?? { location: { href: '' } };

/** Puts `bytes` into a file at `places` (at, length, …): recordings into the SoundFont (web/src/sounds.ts). */
function writeFile({ file, size, places, bytes }) {
  const { FS } = MuseAudio, isNew = !FS.analyzePath(file).exists, f = FS.open(file, isNew ? 'w+' : 'r+');
  if (isNew) FS.ftruncate(f.fd, size);
  for (let i = 0, from = 0; i < places.length; i += 2) { FS.write(f, bytes, from, places[i + 1], places[i]); from += places[i + 1]; }
  FS.close(f);
}

let mainPort = null;
const post = (m) => mainPort?.postMessage(m);

class MuseEngineProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = { ptr: 0, bytes: 0 };
    this.rec = null;             // optional capture for tests: { l: Float32Array[], r: ..., from: frame }
    this.port.onmessage = (e) => this.onMain(e.data);
    mainPort = this.port;
  }

  onMain(msg) {
    if (msg.type === 'init') {
      this.rpc = msg.rpcPort;
      MuseAudio.streamBase = msg.streamBase;
      // embind installs the real listener over this placeholder (rpc/platform/web/webrpcchannel.cpp)
      MuseAudio.main_worker_rpcListen = () => {};
      MuseAudio.main_worker_rpcSend = (bytes) => {
        // bytes is a view on wasm memory: copy before posting
        const copy = bytes.slice();
        this.rpc.postMessage(copy, [copy.buffer]);
      };
      this.rpc.onmessage = (e) => { if (e.data instanceof Uint8Array) MuseAudio.main_worker_rpcListen(e.data); else writeFile(e.data); };
      try {
        MuseAudio_entry(MuseAudio);
      } catch (e) {
        post({ type: 'error', text: 'MuseAudio_entry failed: ' + e });
      }
    } else if (msg.type === 'record') {       // test hook: capture output
      this.rec = { l: [], r: [], frames: 0, startFrame: 0 };
    } else if (msg.type === 'stopRecord') {
      const r = this.rec; this.rec = null;
      const cat = (a) => { const o = new Float32Array(r.frames); let p = 0; for (const x of a) { o.set(x, p); p += x.length; } return o; };
      const l = cat(r.l), rr = cat(r.r);
      post({ type: 'recording', startFrame: r.startFrame, l, r: rr }, );
    } else if (msg.type === 'mem') {
      post({ type: 'mem', bytes: MuseAudio.HEAPU8?.length ?? 0 });
    }
  }

  process(_inputs, outputs) {
    if (!MuseAudio.inited) return true;
    const out = outputs[0];
    const n = out[0].length;
    const need = n * 2 * 4;
    if (this.buf.bytes < need) {
      if (this.buf.ptr) MuseAudio._free(this.buf.ptr);
      this.buf = { ptr: MuseAudio._malloc(need), bytes: need };
    }
    MuseAudio._process(this.buf.ptr, n);
    const v = new Float32Array(MuseAudio.HEAPU8.buffer, this.buf.ptr, n * 2);   // interleaved stereo
    const L = out[0], R = out[1] ?? out[0];
    for (let i = 0; i < n; i++) { L[i] = v[2 * i]; R[i] = v[2 * i + 1]; }
    if (this.rec) {
      if (!this.rec.frames) this.rec.startFrame = currentFrame;     // nothing is captured before the engine runs
      this.rec.l.push(L.slice()); this.rec.r.push(R.slice()); this.rec.frames += n;
    }
    return true;
  }
}
registerProcessor('muse-engine', MuseEngineProcessor);
