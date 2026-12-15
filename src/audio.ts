// Microphone input, capture on the AudioContext timeline, and latency settings.

export type NoiseMode = 'off' | 'standard' | 'strong';

export interface Capture {
  /** AudioContext frame of samples[0]. */
  startFrame: number;
  samples: Float32Array;
}

export interface CancelToken {
  cancelled: boolean;
}

const LATENCY_KEY = 'overdub.latencyMs';

export class AudioEngine {
  readonly ctx: AudioContext;
  /** Round-trip delay (speaker out → mic in) in ms. Subtracted from every take. */
  latencyMs: number;
  latencyCalibrated: boolean;
  /** Last peak from the mic, 0..1. */
  level = 0;
  noiseMode: NoiseMode = 'standard';
  deviceId: string | undefined;

  private stream?: MediaStream;
  private source?: MediaStreamAudioSourceNode;
  private readonly inputGain: GainNode;
  private readonly highpass: BiquadFilterNode;
  private readonly lowpass: BiquadFilterNode;
  private readonly monitor: GainNode;
  private readonly recorder: AudioWorkletNode;
  private chunks: { frame: number; data: Float32Array }[] = [];
  private onStopped?: () => void;
  /** How many takes/checks currently need the mic; it is open only while this is above 0. */
  private holds = 0;
  private opening?: Promise<void>;
  private closeTimer?: number;

  static async create(): Promise<AudioEngine> {
    const ctx = new AudioContext({ latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule(`${import.meta.env.BASE_URL}recorder-worklet.js`);
    const engine = new AudioEngine(ctx);
    await engine.checkMicAccess();
    return engine;
  }

  private constructor(ctx: AudioContext) {
    this.ctx = ctx;
    this.inputGain = ctx.createGain();
    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.lowpass = ctx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.monitor = ctx.createGain();
    this.monitor.gain.value = 0;
    this.recorder = new AudioWorkletNode(ctx, 'recorder', { numberOfOutputs: 1, outputChannelCount: [1] });

    // The recorder must reach the destination to keep processing; a muted gain does that silently.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    this.inputGain.connect(this.highpass).connect(this.lowpass);
    this.lowpass.connect(this.recorder).connect(sink).connect(ctx.destination);
    this.lowpass.connect(this.monitor).connect(ctx.destination);

    this.recorder.port.onmessage = (e: MessageEvent) => {
      const m = e.data;
      if (m.type === 'level') this.level = m.peak;
      else if (m.type === 'chunk') this.chunks.push({ frame: m.frame, data: m.data });
      else if (m.type === 'stopped') this.onStopped?.();
    };

    const stored = localStorage.getItem(LATENCY_KEY);
    this.latencyCalibrated = stored !== null;
    this.latencyMs = stored !== null ? Number(stored) : this.estimatedLatencyMs();
  }

  /** What the browser reports for output delay. Input delay is unknown, so calibrate. */
  estimatedLatencyMs(): number {
    return Math.round(((this.ctx.outputLatency || 0) + this.ctx.baseLatency) * 1000 + 10);
  }

  /** Delay between the audio clock and what the user hears, in seconds. */
  outputDelaySec(): number {
    return (this.ctx.outputLatency || 0) + this.ctx.baseLatency;
  }

  /**
   * Asks for mic permission up front (so a refusal shows before the game starts) without keeping it open.
   * If permission was already given, the mic is not touched at all.
   */
  private async checkMicAccess(): Promise<void> {
    try {
      const status = await navigator.permissions.query({ name: 'microphone' as PermissionName });
      if (status.state === 'granted') return;
    } catch {
      // Some browsers can't query the mic permission; fall through and ask.
    }
    const probe = await navigator.mediaDevices.getUserMedia({ audio: true });
    probe.getTracks().forEach((t) => t.stop());
  }

  /** Opens the mic (if it isn't already) for one take or check. Pair every call with releaseMic(). */
  async acquireMic(): Promise<void> {
    this.holds++;
    clearTimeout(this.closeTimer);
    try {
      if (!this.stream) await (this.opening ??= this.openStream().finally(() => (this.opening = undefined)));
    } catch (err) {
      this.holds--;
      throw err;
    }
  }

  /** The mic closes (and the browser's recording indicator goes away) shortly after the last holder lets go. */
  releaseMic(): void {
    this.holds = Math.max(0, this.holds - 1);
    if (this.holds > 0) return;
    clearTimeout(this.closeTimer);
    this.closeTimer = window.setTimeout(() => {
      if (this.holds > 0) return;
      this.stream?.getTracks().forEach((t) => t.stop());
      this.source?.disconnect();
      this.stream = undefined;
      this.source = undefined;
      this.level = 0;
    }, 800);
  }

  /** Changes mic options; takes effect now if the mic is open, otherwise at the next take. */
  async setMicOptions(mode: NoiseMode = this.noiseMode, deviceId: string | undefined = this.deviceId): Promise<void> {
    this.noiseMode = mode;
    this.deviceId = deviceId;
    if (this.stream) await this.openStream();
  }

  private async openStream(): Promise<void> {
    const mode = this.noiseMode;
    const deviceId = this.deviceId;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false, // it fights the backing track and adds variable delay
        autoGainControl: false,
        noiseSuppression: mode !== 'off',
        channelCount: { ideal: 2 },
      },
    });
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source?.disconnect();
    this.stream = stream;
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.inputGain);
    const strong = mode === 'strong';
    this.highpass.frequency.value = strong ? 120 : 40;
    this.lowpass.frequency.value = strong ? 9000 : 20000;
  }

  async listMics(): Promise<MediaDeviceInfo[]> {
    return (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
  }

  setGainPercent(pct: number): void {
    this.inputGain.gain.value = pct / 100;
  }

  setMonitor(on: boolean): void {
    this.monitor.gain.value = on ? 1 : 0;
  }

  setLatency(ms: number, calibrated: boolean): void {
    this.latencyMs = Math.round(ms);
    this.latencyCalibrated = calibrated;
    localStorage.setItem(LATENCY_KEY, String(this.latencyMs));
  }

  startCapture(): void {
    this.chunks = [];
    this.recorder.port.postMessage({ cmd: 'start' });
  }

  stopCapture(): Promise<Capture> {
    return new Promise((resolve) => {
      this.onStopped = () => {
        this.onStopped = undefined;
        resolve(this.assemble());
      };
      this.recorder.port.postMessage({ cmd: 'stop' });
    });
  }

  private assemble(): Capture {
    const chunks = this.chunks;
    this.chunks = [];
    if (chunks.length === 0) return { startFrame: 0, samples: new Float32Array(0) };
    const first = chunks[0].frame;
    const last = chunks[chunks.length - 1];
    const samples = new Float32Array(last.frame + last.data.length - first);
    for (const c of chunks) samples.set(c.data, c.frame - first);
    return { startFrame: first, samples };
  }
}

/** Copy `length` samples starting at context frame `fromFrame`, zero-padding anything not captured. */
export function extract(cap: Capture, fromFrame: number, length: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(length);
  const offset = fromFrame - cap.startFrame;
  const srcStart = Math.max(0, offset);
  const srcEnd = Math.min(cap.samples.length, offset + length);
  if (srcEnd > srcStart) out.set(cap.samples.subarray(srcStart, srcEnd), srcStart - offset);
  return out;
}

export function waitUntil(ctx: BaseAudioContext, t: number, token?: CancelToken): Promise<void> {
  return new Promise((resolve) => {
    const tick = () => {
      if (ctx.currentTime >= t || token?.cancelled) resolve();
      else setTimeout(tick, 15);
    };
    tick();
  });
}
