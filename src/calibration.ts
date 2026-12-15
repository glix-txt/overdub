// Mic check: plays clicks and finds when each one comes back through the mic.
// Works two ways: hold the headphones to the mic (loopback), or say "ta" on every click.
// Either way the measured offset is exactly the delay a take must be shifted by.

import { type AudioEngine, waitUntil } from './audio';

export interface CalibrationResult {
  latencyMs: number;
  hits: number;
  clicks: number;
  spreadMs: number;
}

const CLICKS = 8;
const INTERVAL = 0.75;

export async function calibrate(engine: AudioEngine): Promise<CalibrationResult | null> {
  const ctx = engine.ctx;
  const sr = ctx.sampleRate;
  await engine.acquireMic();
  try {
    return await listenForClicks(engine, ctx, sr);
  } finally {
    engine.releaseMic();
  }
}

async function listenForClicks(engine: AudioEngine, ctx: AudioContext, sr: number): Promise<CalibrationResult | null> {
  engine.startCapture();
  const t0 = ctx.currentTime + 0.8;
  for (let i = 0; i < CLICKS; i++) {
    const t = t0 + i * INTERVAL;
    const osc = ctx.createOscillator();
    osc.frequency.value = 1500;
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.6, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.03);
    osc.connect(g).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.04);
  }
  await waitUntil(ctx, t0 + CLICKS * INTERVAL + 0.3);
  const cap = await engine.stopCapture();
  const s = cap.samples;
  const idx = (time: number) => Math.round(time * sr) - cap.startFrame;

  const offsets: number[] = [];
  for (let i = 0; i < CLICKS; i++) {
    const click = t0 + i * INTERVAL;
    // Noise reference just before the search window; the search allows a slightly early "ta".
    let noise = 0;
    for (let j = Math.max(0, idx(click - 0.35)); j < Math.min(s.length, idx(click - 0.17)); j++) noise = Math.max(noise, Math.abs(s[j]));
    const threshold = Math.max(noise * 3, 0.02);
    for (let j = Math.max(0, idx(click - 0.15)); j < Math.min(s.length, idx(click + 0.5)); j++) {
      if (Math.abs(s[j]) > threshold) {
        offsets.push(((j + cap.startFrame) / sr - click) * 1000);
        break;
      }
    }
  }
  if (offsets.length < CLICKS / 2) return null;
  offsets.sort((a, b) => a - b);
  const median = offsets[Math.floor(offsets.length / 2)];
  const q1 = offsets[Math.floor(offsets.length / 4)];
  const q3 = offsets[Math.floor((offsets.length * 3) / 4)];
  return { latencyMs: Math.round(median), hits: offsets.length, clicks: CLICKS, spreadMs: Math.round(q3 - q1) };
}
