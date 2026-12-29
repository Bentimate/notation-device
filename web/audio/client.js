// Minimal main-side client for MuseScore 4.7.5's audio engine (MuseAudio.js in an AudioWorklet).
// Protocol notes: docs/audio-rpc.md. All wire packing is done by MuseAudioPack.js, which links MuseScore's own
// RpcPacker; this file only does transport, call ids, stream ids and sequencing.
//
// Usage:
//   const eng = await MuseAudioClient.create(audioContext, { base: '/audio-engine', workletUrl: '/audio/worklet.js' });
//   await eng.loadSoundFont('MS Basic.sf3', bytes);
//   const seq = await eng.addSequence();
//   const track = await eng.addPianoTrack(seq, 'MS Basic');
//   eng.sendNotes(track, [{ startMs: 0, durMs: 1000, midi: 60, dynamic: 0.6 }]);
//   eng.play(seq);

// Method ids = position in `enum class Method` (audio/common/rpc/irpcchannel.h); checked by web/test/audio-check.mjs.
export const METHODS = ['Undefined', 'EngineRunning', 'EngineInit', 'EngineDeinit', 'EngineConfigChanged', 'SetOutputSpec', 'AddSequence', 'RemoveSequence', 'GetSequenceIdList', 'RemoveTrack', 'RemoveAllTracks', 'GetTrackIdList', 'GetTrackName', 'AddTrackWithPlaybackData', 'AddTrackWithIODevice', 'AddAuxTrack', 'TrackAdded', 'TrackRemoved', 'GetAvailableInputResources', 'GetAvailableSoundPresets', 'GetInputParams', 'SetInputParams', 'GetInputProcessingProgress', 'InputParamsChanged', 'ProcessInput', 'ClearCache', 'ClearSources', 'PrepareToPlay', 'Play', 'Seek', 'Stop', 'Pause', 'Resume', 'SetDuration', 'SetLoop', 'ResetLoop', 'GetPlaybackStatus', 'GetPlaybackPosition', 'GetOutputParams', 'SetOutputParams', 'GetMasterOutputParams', 'SetMasterOutputParams', 'ClearMasterOutputParams', 'OutputParamsChanged', 'MasterOutputParamsChanged', 'GetSignalChanges', 'GetMasterSignalChanges', 'GetAvailableOutputResources', 'SaveSoundTrack', 'AbortSavingAllSoundTracks', 'GetSaveSoundTrackProgress', 'ClearAllFx', 'LoadSoundFonts', 'AddSoundFont', 'AddSoundFontData', 'TransportEventReceived'];
const M = Object.fromEntries(METHODS.map((n, i) => [n, i]));
const MsgType = { Notification: 1, Request: 2, Response: 3 };
const StreamName = { PlaybackDataMainStream: 101, PlaybackDataOffStream: 102, PlaybackStatus: 105, PlaybackPosition: 106 };
export const PlaybackStatus = { Stopped: 0, Paused: 1, Running: 2 };

async function fetchText(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.text();
}

export class MuseAudioClient {
  /** @param {BaseAudioContext} ctx */
  static async create(ctx, { base = '/audio-engine', workletUrl = '/audio/worklet.js', onLog = () => {} } = {}) {
    const c = new MuseAudioClient(ctx, onLog);
    await c.#start(base, workletUrl);
    return c;
  }

  timings = {};
  /** latest playback position in seconds, as reported by the engine */
  position = 0;
  status = PlaybackStatus.Stopped;
  onPosition = null;
  onStatus = null;

  #ctx; #log; #pack; #node; #rpc; #callId = 0; #streamId = 0; #pending = new Map(); #waiters = new Map();
  #recording = null; #memWaiter = null;

  constructor(ctx, log) { this.#ctx = ctx; this.#log = log; }

  async #start(base, workletUrl) {
    const t0 = performance.now();
    // 1. the packer (main-thread wasm)
    const packSrc = await fetchText(`${base}/MuseAudioPack.js`);
    const packFactory = new Function(packSrc + '\n;return MuseAudioPack_entry;')();
    this.#pack = await packFactory();
    this.timings.packLoadMs = performance.now() - t0;

    // 2. worklet = MuseAudio.js + our processor in one module
    const t1 = performance.now();
    const [engine, proc] = await Promise.all([fetchText(`${base}/MuseAudio.js`), fetchText(workletUrl)]);
    this.timings.engineBytes = engine.length;
    const url = URL.createObjectURL(new Blob([engine, '\n', proc], { type: 'text/javascript' }));
    await this.#ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    this.#node = new AudioWorkletNode(this.#ctx, 'muse-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    this.#node.onprocessorerror = (e) => this.#log('error', 'processorerror ' + (e.message ?? e));
    this.#node.connect(this.#ctx.destination);
    this.timings.workletAddModuleMs = performance.now() - t1;

    // 3. rpc port + handshake: engine sends EngineRunning, we answer EngineInit
    const ch = new MessageChannel();
    this.#rpc = ch.port1;
    this.#rpc.onmessage = (e) => this.#onFrame(e.data);
    const running = this.#waitNotification('EngineRunning');
    const ready = new Promise((res, rej) => {
      this.#node.port.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'ready') res();
        else if (m.type === 'error') rej(new Error(m.text));
        else if (m.type === 'log') this.#log(m.level, m.text);
        else if (m.type === 'recording') this.#recording?.(m);
        else if (m.type === 'mem') this.#memWaiter?.(m.bytes);
      };
    });
    const t2 = performance.now();
    this.#node.port.postMessage({ type: 'init', rpcPort: ch.port2 }, [ch.port2]);
    await ready;
    await running;
    this.timings.workletStartMs = performance.now() - t2;   // wasm instantiate + EngineController up

    const t3 = performance.now();
    const n = this.#packed(() => this.#pack._pk_engine_init(this.#ctx.sampleRate, 128, 2, 0));
    await this.#request('EngineInit', n);
    this.timings.engineInitMs = performance.now() - t3;
  }

  // ---- low level ----
  #packed(fn) { const len = fn(); return this.#pack.HEAPU8.slice(this.#pack._pk_buf(), this.#pack._pk_buf() + len); }
  #withBytes(bytes, fn) {
    const p = this.#pack._malloc(Math.max(bytes.length, 1));
    this.#pack.HEAPU8.set(bytes, p);
    try { return fn(p, bytes.length); } finally { this.#pack._free(p); }
  }
  #sendFrame(frame) { this.#rpc.postMessage(frame, [frame.buffer]); }
  #sendMsg(method, type, data, callId) {
    const frame = this.#withBytes(data, (p, l) => this.#packed(() => this.#pack._pk_frame_msg(callId, M[method], type, p, l)));
    this.#sendFrame(frame);
  }
  #request(method, data = new Uint8Array(0)) {
    const callId = ++this.#callId;
    return new Promise((resolve) => { this.#pending.set(callId, resolve); this.#sendMsg(method, MsgType.Request, data, callId); });
  }
  #notify(method, data = new Uint8Array(0)) { this.#sendMsg(method, MsgType.Notification, data, ++this.#callId); }
  #waitNotification(method) { return new Promise((res) => this.#waiters.set(M[method], res)); }
  #sendStream(name, id, data) {
    this.#sendFrame(this.#withBytes(data, (p, l) => this.#packed(() => this.#pack._pk_frame_stream(name, id, p, l))));
  }

  #streams = new Map();
  #onFrame(bytes) {
    const P = this.#pack;
    const kind = this.#withBytes(bytes, (p, l) => P._pk_unframe(p, l));
    if (kind === 1) {
      const method = P._pk_p_method(), type = P._pk_p_type(), callId = P._pk_p_callId();
      const data = P.HEAPU8.slice(P._pk_p_data(), P._pk_p_data() + P._pk_p_dataLen());
      if (type === MsgType.Response) {
        const r = this.#pending.get(callId);
        if (r) { this.#pending.delete(callId); r({ method, data }); }
      } else {
        const w = this.#waiters.get(method);
        if (w) { this.#waiters.delete(method); w(data); }
      }
    } else if (kind === 2) {
      const id = P._pk_p_streamId();
      const name = P._pk_p_streamName();
      if (name === StreamName.PlaybackPosition) {
        this.position = P._pk_u_secs();
        this.onPosition?.(this.position);
      } else if (name === StreamName.PlaybackStatus) {
        this.status = P._pk_u_status();
        this.onStatus?.(this.status);
      }
      this.#streams.get(id)?.();
    }
  }
  /** Load a response's payload into the packer's "parsed" slot so pk_u_* can decode it. */
  #asParsed(data, fn) {
    // wrap in a synthetic Response frame, then unframe
    const frame = this.#withBytes(data, (p, l) => this.#packed(() => this.#pack._pk_frame_msg(0, 0, MsgType.Response, p, l)));
    this.#withBytes(frame, (p, l) => this.#pack._pk_unframe(p, l));
    return fn();
  }

  // ---- API ----
  /** Send SoundFont bytes; the engine writes them to its MEMFS and parses the presets (blocking, ~seconds for 49 MB). */
  async loadSoundFont(fileName, bytes) {
    const t0 = performance.now();
    const uri = new TextEncoder().encode('file:///' + encodeURIComponent(fileName) + '\0');
    const data = this.#withBytes(uri, (up) => this.#withBytes(bytes, (bp, bl) => this.#packed(() => this.#pack._pk_soundfont_data(up, bp, bl))));
    this.timings.soundFontPackMs = performance.now() - t0;
    // AddSoundFontData is a request without response; the engine notifies via soundfonts-changed internally.
    // We detect completion by round-tripping a cheap request after it (messages are processed in order).
    const t1 = performance.now();
    this.#sendMsg('AddSoundFontData', MsgType.Request, data, ++this.#callId);
    await this.#request('GetSequenceIdList');
    this.timings.soundFontLoadMs = performance.now() - t1;
  }

  async addSequence() {
    const r = await this.#request('AddSequence');
    return this.#asParsed(r.data, () => this.#pack._pk_u_int());
  }

  /** One FluidSynth track (GM piano) using the SoundFont whose basename is `soundFontName`. Returns {seq, id, main}. */
  async addPianoTrack(seq, soundFontName, name = 'Piano') {
    const mainStream = ++this.#streamId, offStream = ++this.#streamId;
    const enc = (s) => new TextEncoder().encode(s + '\0');
    const data = this.#withBytes(enc(name), (np) => this.#withBytes(enc(soundFontName), (sp) =>
      this.#packed(() => this.#pack._pk_add_track(seq, np, this.#pack._pk_sound_id_piano(), sp, mainStream, offStream))));
    const r = await this.#request('AddTrackWithPlaybackData', data);
    const id = this.#asParsed(r.data, () => {
      const p = this.#pack._malloc(4);
      const code = this.#pack._pk_u_add_track_response(p);
      const tid = new Int32Array(this.#pack.HEAPU8.buffer, p, 1)[0];
      this.#pack._free(p);
      if (code !== 0) throw new Error('AddTrackWithPlaybackData failed, ret code ' + code);
      return tid;
    });
    return { seq, id, main: mainStream, off: offStream };
  }

  /** Replace the track's events. notes: [{startMs, durMs, midi, dynamic 0..1}] */
  sendNotes(track, notes) {
    this.#pack._pk_events_clear();
    for (const n of notes) this.#pack._pk_events_add_note(n.startMs * 1000, n.durMs * 1000, n.midi, n.dynamic ?? 0.6);
    const payload = this.#packed(() => this.#pack._pk_events_pack());
    this.#sendStream(StreamName.PlaybackDataMainStream, track.main, payload);
  }

  /** Subscribe to position + status streams of a sequence. */
  async subscribe(seq) {
    const P = this.#pack;
    const idBox = P._malloc(4);
    const u32 = () => new Uint32Array(P.HEAPU8.buffer, idBox, 1)[0];
    const rp = await this.#request('GetPlaybackPosition', this.#packed(() => P._pk_i(seq)));
    this.#asParsed(rp.data, () => { this.position = P._pk_u_pos_response(idBox); });
    const rs = await this.#request('GetPlaybackStatus', this.#packed(() => P._pk_i(seq)));
    this.#asParsed(rs.data, () => { this.status = P._pk_u_status_response(idBox); });
    P._free(idBox);
  }

  setDurationMs(seq, ms) { this.#notify('SetDuration', this.#packed(() => this.#pack._pk_set_duration(seq, ms))); }
  async prepareToPlay(seq) { await this.#request('PrepareToPlay', this.#packed(() => this.#pack._pk_i(seq))); }
  play(seq, delaySecs = 0) { this.#notify('Play', this.#packed(() => this.#pack._pk_seq_secs(seq, delaySecs))); }
  pause(seq) { this.#notify('Pause', this.#packed(() => this.#pack._pk_i(seq))); }
  resume(seq, delaySecs = 0) { this.#notify('Resume', this.#packed(() => this.#pack._pk_seq_secs(seq, delaySecs))); }
  stop(seq) { this.#notify('Stop', this.#packed(() => this.#pack._pk_i(seq))); }
  seek(seq, secs, flush = true) { this.#notify('Seek', this.#packed(() => this.#pack._pk_seek(seq, secs, flush ? 1 : 0))); }

  // ---- test hooks ----
  startRecording() { this.#node.port.postMessage({ type: 'record' }); }
  stopRecording() {
    return new Promise((res) => { this.#recording = res; this.#node.port.postMessage({ type: 'stopRecord' }); });
  }
  workletMemoryBytes() {
    return new Promise((res) => { this.#memWaiter = res; this.#node.port.postMessage({ type: 'mem' }); });
  }
}
