// Schedules the backing track plus takes on any context (live or offline export).
// Effects are applied here, at playback, so takes stay dry and effects stay editable.

import type { Effect, Line } from './clip';

export interface TakeRef {
  line: Line;
  buffer: AudioBuffer;
  /** Clip time (s) of the buffer's first sample, already latency-corrected. */
  clipStartSec: number;
}

export interface MixHandle {
  endsAt: number;
  stop(): void;
}

export function scheduleMix(
  ctx: BaseAudioContext,
  dest: AudioNode,
  backing: AudioBuffer | null,
  takes: TakeRef[],
  at: number,
  from: number,
  to: number,
  guide: AudioBuffer | null = null,
): MixHandle {
  const nodes: AudioScheduledSourceNode[] = [];
  const dur = to - from;

  if (backing) {
    const s = ctx.createBufferSource();
    s.buffer = backing;
    s.connect(dest);
    s.start(at, from, dur);
    nodes.push(s);
  }

  if (guide && from < guide.duration) {
    // Guide Voice: the original performance, quietly, for headphones only.
    const s = ctx.createBufferSource();
    s.buffer = guide;
    const g = ctx.createGain();
    g.gain.value = 0.25;
    s.connect(g).connect(dest);
    s.start(at, from, dur);
    nodes.push(s);
  }

  for (const t of takes) {
    const tEnd = t.clipStartSec + t.buffer.duration;
    if (tEnd <= from || t.clipStartSec >= to) continue;
    const offset = Math.max(0, from - t.clipStartSec);
    const when = at + Math.max(0, t.clipStartSec - from);
    const playDur = Math.min(t.buffer.duration - offset, to - (t.clipStartSec + offset));
    const s = ctx.createBufferSource();
    s.buffer = t.buffer;
    applyEffects(ctx, s, t.line.effects ?? [], nodes, at, at + dur).connect(dest);
    s.start(when, offset, playDur);
    nodes.push(s);
  }

  return {
    endsAt: at + dur,
    stop() {
      for (const n of nodes) {
        try {
          n.stop();
        } catch {
          /* already stopped */
        }
      }
    },
  };
}

function applyEffects(
  ctx: BaseAudioContext,
  input: AudioNode,
  effects: Effect[],
  nodes: AudioScheduledSourceNode[],
  start: number,
  end: number,
): AudioNode {
  let node = input;
  for (const fx of effects) {
    if (fx.type === 'robot') {
      // Ring modulation: the voice multiplied by a low sine, with a little dry signal kept for clarity.
      const ring = ctx.createGain();
      ring.gain.value = 0;
      const osc = ctx.createOscillator();
      osc.frequency.value = fx.hz ?? 60;
      osc.connect(ring.gain);
      osc.start(start);
      osc.stop(end);
      nodes.push(osc);
      const dry = ctx.createGain();
      dry.gain.value = 0.3;
      const mix = ctx.createGain();
      node.connect(ring).connect(mix);
      node.connect(dry).connect(mix);
      node = mix;
    } else if (fx.type === 'echo') {
      const mix = ctx.createGain();
      const delay = ctx.createDelay(2);
      delay.delayTime.value = (fx.delayMs ?? 180) / 1000;
      const feedback = ctx.createGain();
      feedback.gain.value = fx.feedback ?? 0.35;
      node.connect(mix);
      node.connect(delay);
      delay.connect(feedback).connect(delay);
      delay.connect(mix);
      node = mix;
    }
    // 'pitch' is part of the format but needs a pitch shifter that keeps the length; a later phase.
  }
  return node;
}
