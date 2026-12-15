// Captures mono microphone audio, stamped with the AudioContext frame it arrived at.
// Every chunk carries `frame`, so the main thread can place samples exactly on the
// context timeline (gaps from dropouts become silence instead of shifting the take).

const CHUNK = 4096;
const METER_FRAMES = 1024;

class RecorderProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.buf = new Float32Array(CHUNK);
    this.fill = 0;
    this.bufFrame = 0;
    this.scratch = new Float32Array(128);
    this.peak = 0;
    this.meterCount = 0;
    this.port.onmessage = (e) => {
      if (e.data.cmd === 'start') {
        this.recording = true;
        this.fill = 0;
      } else if (e.data.cmd === 'stop') {
        this.flush();
        this.recording = false;
        this.port.postMessage({ type: 'stopped' });
      }
    };
  }

  flush() {
    if (this.fill > 0) {
      this.port.postMessage({ type: 'chunk', frame: this.bufFrame, data: this.buf.slice(0, this.fill) });
      this.fill = 0;
    }
  }

  /** Mix to mono. Interfaces that put the mic on only one channel would otherwise be halved or silent. */
  toMono(channels) {
    if (channels.length === 1) return channels[0];
    const a = channels[0];
    const b = channels[1];
    let ea = 0;
    let eb = 0;
    for (let i = 0; i < a.length; i++) {
      ea += a[i] * a[i];
      eb += b[i] * b[i];
    }
    if (eb < ea * 0.01) return a;
    if (ea < eb * 0.01) return b;
    if (this.scratch.length !== a.length) this.scratch = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) this.scratch[i] = 0.5 * (a[i] + b[i]);
    return this.scratch;
  }

  process(inputs) {
    const channels = inputs[0];
    let n = 128;
    if (channels && channels.length > 0) {
      const mono = this.toMono(channels);
      n = mono.length;
      for (let i = 0; i < n; i++) {
        const v = Math.abs(mono[i]);
        if (v > this.peak) this.peak = v;
      }
      if (this.recording) {
        for (let i = 0; i < n; i++) {
          if (this.fill === 0) this.bufFrame = currentFrame + i;
          this.buf[this.fill++] = mono[i];
          if (this.fill === CHUNK) this.flush();
        }
      }
    }
    this.meterCount += n;
    if (this.meterCount >= METER_FRAMES) {
      this.port.postMessage({ type: 'level', peak: this.peak });
      this.peak = 0;
      this.meterCount = 0;
    }
    return true;
  }
}

registerProcessor('recorder', RecorderProcessor);
