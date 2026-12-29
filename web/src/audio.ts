// Main-thread side of the audio: owns the AudioContext and the worklet node, and hands one end of a
// MessageChannel to the audio worklet and the other to the score worker, so audio traffic never touches this
// thread. The worker (src/worker.ts + engine/src/audio) runs MuseScore's Playback/Player and sends the events.
import type { AudioEvent, AudioStats, AudioTrack, MixLevels, SoundGroup, ToWorker } from './types';

export type AudioState = 'off' | 'loading' | 'ready' | 'failed';

export interface PreparedInfo { tracks: AudioTrack[]; stats: AudioStats; modelMs: number; addMs: number }

export interface AudioOptions {
  /** Where MuseAudio.js (scripts/build-audio.sh) and our worklet processor are served. */
  engineUrl?: string;
  workletUrl?: string;
  soundsUrl?: string;
  /** Test hook: an OfflineAudioContext instead of a real one. */
  context?: BaseAudioContext;
}

const text = async (url: string) => {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
};

let instances = 0;   // each engine instance numbers its rpc streams from its own range (the worker keeps old ones)

export class AudioController {
  state: AudioState = 'off';
  ctx: BaseAudioContext | null = null;
  /** engine position (ms) at the time it was reported, and performance.now() then */
  pos = { ms: 0, at: 0 };
  status = 0;                 // PlaybackStatus: 0 stopped, 1 paused, 2 running
  prepared: PreparedInfo | null = null;
  timings: Record<string, number> = {};

  onState: (s: AudioState, detail?: string) => void = () => {};
  onPrepared: (p: PreparedInfo) => void = () => {};
  onStatus: (status: number) => void = () => {};
  onSounds: () => void = () => {};
  sounds: SoundGroup[] = [];
  onPosition: (ms: number) => void = () => {};
  onProgress: (loaded: number, total: number) => void = () => {};

  #send: (m: ToWorker, t?: Transferable[]) => void;
  #opts: Required<Omit<AudioOptions, 'context'>> & { context?: BaseAudioContext };
  #init: Promise<void> | null = null;
  #node: AudioWorkletNode | null = null;
  #prepareWaiters: ((p: PreparedInfo) => void)[] = [];
  #gen = 0;
  #from = 0;                  // where playing started: the cursor never shows an earlier place
  #t0 = 0;
  #memWaiter: ((bytes: number) => void) | null = null;

  constructor(send: (m: ToWorker, t?: Transferable[]) => void, opts: AudioOptions = {}) {
    this.#send = send;
    this.#opts = {
      engineUrl: opts.engineUrl ?? '/audio-engine/MuseAudio.js',
      workletUrl: opts.workletUrl ?? '/audio/worklet.js',
      soundsUrl: opts.soundsUrl ?? '/sounds',
      context: opts.context,
    };
  }

  /** True once the engine, the SoundFont and the tracks of the current score are ready. */
  get isReady(): boolean { return this.state === 'ready' && this.prepared !== null; }
  get isRunning(): boolean { return this.status === 2; }

  #setState(s: AudioState, detail?: string) { this.state = s; this.onState(s, detail); }

  /** Starts the engine (first call only). Before the first click or key the browser keeps it silent: see resume(). */
  start(): Promise<void> {
    this.#init ??= this.#start().catch((e) => {
      this.#setState('failed', e instanceof Error ? e.message : String(e));
      throw e;
    });
    return this.#init;
  }

  async #start() {
    this.#setState('loading', 'starting the audio engine');
    this.#t0 = performance.now();
    const ctx = this.#opts.context ?? new AudioContext({ latencyHint: 'interactive' });
    this.ctx = ctx;
    const [engine, proc] = await Promise.all([text(this.#opts.engineUrl), text(this.#opts.workletUrl)]);
    const url = URL.createObjectURL(new Blob([engine, '\n', proc], { type: 'text/javascript' }));
    try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
    const node = new AudioWorkletNode(ctx, 'muse-engine', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    node.onprocessorerror = () => this.#setState('failed', 'audio worklet error');
    node.connect(ctx.destination);
    this.#node = node;
    this.timings.workletMs = performance.now() - this.#t0;

    const ch = new MessageChannel();
    const ready = new Promise<void>((res, rej) => {
      node.port.onmessage = (e: MessageEvent<{ type: string; text?: string; level?: string; bytes?: number }>) => {
        if (e.data.type === 'mem') this.#memWaiter?.(e.data.bytes ?? 0);
        else if (e.data.type === 'ready') res();
        else if (e.data.type === 'error') rej(new Error(e.data.text));
        else if (e.data.type === 'log' && e.data.level === 'error') console.warn('[audio engine]', e.data.text);
      };
    });
    // The worker registers its EngineRunning handler first (messages on a port wait until it listens), then the
    // worklet starts the engine, which announces itself on the port.
    this.#send({ type: 'audioInit', port: ch.port1, sampleRate: ctx.sampleRate, soundsUrl: this.#opts.soundsUrl }, [ch.port1]);
    node.port.postMessage({ type: 'init', rpcPort: ch.port2, streamBase: 100000 * (1 + instances++) }, [ch.port2]);
    await ready;
    this.timings.engineStartMs = performance.now() - this.#t0;
    this.#setState('loading', 'loading the SoundFont');
  }

  /** The worker's audio events (FromWorker {type:'audio'}). */
  handle(ev: AudioEvent) {
    switch (ev.kind) {
      case 'sf': this.onProgress(ev.loaded, ev.total); break;
      case 'engine': this.timings.engineInitMs = ev.initMs; break;
      case 'pos':
        this.pos = { ms: ev.ms, at: performance.now() };
        this.onPosition(ev.ms);
        break;
      case 'sounds': this.sounds = ev.groups; this.onSounds(); break;
      case 'status':
        if (ev.status === 2 && this.status !== 2) this.pos.at = performance.now();
        this.status = ev.status;
        this.onStatus(ev.status);
        break;
      case 'prepared': {
        if (ev.gen !== this.#gen || this.state === 'failed') break;   // tracks of a score that was replaced meanwhile
        this.prepared = { tracks: ev.tracks, stats: ev.stats, modelMs: ev.modelMs, addMs: ev.addMs };
        this.timings.preparedMs = performance.now() - this.#t0;
        this.#setState('ready');
        this.onPrepared(this.prepared);
        for (const w of this.#prepareWaiters.splice(0)) w(this.prepared);
        break;
      }
      case 'error':
        console.warn('[audio]', ev.message);
        if (this.state !== 'ready') this.#setState('failed', ev.message);
        break;
    }
  }

  /** Builds the audio tracks of the score that the worker has loaded (all tracks, or only `only`). Resolves when the
   *  engine has added them. Call after `start()`. */
  prepare(gen: number, only?: number): Promise<PreparedInfo> {
    this.#gen = gen;
    this.prepared = null;
    this.status = 0;            // the new tracks get a new player, which starts at 0 unless told otherwise
    if (this.state === 'ready') this.#setState('loading', 'preparing the tracks');
    const p = new Promise<PreparedInfo>((res) => this.#prepareWaiters.push(res));
    this.#send({ type: 'audioPrepare', gen, only });
    return p;
  }

  /** Position now (ms): the engine's last report plus the time since, while it runs. Minus what is still on its way to
   *  the loudspeaker, so it is the position one hears. */
  positionNow(): number {
    if (this.status !== 2) return this.pos.ms;
    const latency = ((this.ctx as AudioContext | null)?.outputLatency || 0) * 1000;
    return Math.max(this.#from, this.pos.ms + (performance.now() - this.pos.at) - latency);
  }

  /** Starts at a position. Until the engine reports that it runs, positionNow() stays there. */
  playFrom(ms: number) {
    if (this.status !== 1 || Math.abs(this.pos.ms - ms) > 1) this.seek(ms);
    this.pos = { ms, at: performance.now() };
    this.#from = ms;
    this.play();
  }

  /** Size of the engine's wasm memory in the worklet (it only grows). */
  workletMemoryBytes(): Promise<number> {
    return new Promise((res) => { this.#memWaiter = res; this.#node?.port.postMessage({ type: 'mem' }); });
  }

  /** On a click or key: the browser may let it sound from here on. */
  resume() { if (this.ctx?.state === 'suspended' && this.ctx instanceof AudioContext) void this.ctx.resume(); }

  /** The speed changed, and the engine went on with it: all times are `scale` times what they were. */
  rescale(scale: number) {
    this.pos = { ms: this.positionNow() * scale, at: performance.now() };
    this.#from = 0;
    if (this.status !== 2) this.status = 0;            // the next start seeks
  }

  /** Another score was opened: its tracks have to be made first. */
  forget() { if (this.isReady) this.stop(); this.prepared = null; }

  play() { this.#send({ type: 'audioPlay' }); }
  pause() { this.#send({ type: 'audioPause' }); }
  stop() { this.#send({ type: 'audioStop' }); this.pos = { ms: 0, at: performance.now() }; }
  seek(ms: number) { this.#from = ms; this.pos = { ms, at: performance.now() }; this.#send({ type: 'audioSeek', ms }); }
  mix(mix: MixLevels) { this.#send({ type: 'audioMix', mix }); }
}
