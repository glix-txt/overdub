// Dub Score: judges only whether speech starts and ends on cue (design doc §5).

import type { Line } from './clip';

export interface LineScore {
  score: number; // 0..100
  /** Detected speech in clip ms, or null for silence. */
  speechStartMs: number | null;
  speechEndMs: number | null;
  /** Signed: negative = early, positive = late. */
  startDeltaMs: number | null;
  endDeltaMs: number | null;
}

const HOP_SEC = 0.01;
const MIN_RUN = 5; // 50 ms of speech counts as an onset
const MERGE_GAP = 25; // pauses under 250 ms stay inside one utterance

/** Energy-based voice activity detection. Returns seconds relative to the first sample. */
export function detectSpeech(samples: Float32Array, sampleRate: number): { start: number; end: number } | null {
  const hop = Math.round(sampleRate * HOP_SEC);
  const frames = Math.floor(samples.length / hop);
  if (frames === 0) return null;
  const rms = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let sum = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) sum += samples[i] * samples[i];
    rms[f] = Math.sqrt(sum / hop);
  }
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(frames * 0.1)];
  const threshold = Math.max(floor * 3.2, 0.006); // ~10 dB over the noise floor, never below -44 dBFS

  const runs: [number, number][] = [];
  let runStart = -1;
  for (let f = 0; f <= frames; f++) {
    const loud = f < frames && rms[f] > threshold;
    if (loud && runStart < 0) runStart = f;
    if (!loud && runStart >= 0) {
      if (f - runStart >= MIN_RUN) {
        const prev = runs[runs.length - 1];
        if (prev && runStart - prev[1] <= MERGE_GAP) prev[1] = f;
        else runs.push([runStart, f]);
      }
      runStart = -1;
    }
  }
  if (runs.length === 0) return null;
  return { start: (runs[0][0] * hop) / sampleRate, end: (runs[runs.length - 1][1] * hop) / sampleRate };
}

const f = (errMs: number) => Math.min(1, Math.max(0, 1 - (errMs - 80) / 600));

export function scoreTake(samples: Float32Array, sampleRate: number, takeStartMs: number, line: Line): LineScore {
  const speech = detectSpeech(samples, sampleRate);
  if (!speech) return { score: 0, speechStartMs: null, speechEndMs: null, startDeltaMs: null, endDeltaMs: null };
  const speechStartMs = takeStartMs + speech.start * 1000;
  const speechEndMs = takeStartMs + speech.end * 1000;
  const startDeltaMs = speechStartMs - line.startMs;
  const endDeltaMs = speechEndMs - line.endMs;
  const score = Math.round(100 * (0.6 * f(Math.abs(startDeltaMs)) + 0.4 * f(Math.abs(endDeltaMs))));
  return { score, speechStartMs, speechEndMs, startDeltaMs, endDeltaMs };
}

/** Average of line scores weighted by line duration; unrecorded lines count as 0. */
export function dubScore(lines: Line[], scoreOf: (line: Line) => number | undefined): number {
  let total = 0;
  let weight = 0;
  for (const l of lines) {
    const w = l.endMs - l.startMs;
    total += w * (scoreOf(l) ?? 0);
    weight += w;
  }
  return weight ? Math.round(total / weight) : 0;
}
