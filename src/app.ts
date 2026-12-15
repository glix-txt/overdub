// Shared runtime: the audio engine, the loaded clip, and the one transport that plays it.

import { type AudioEngine, type CancelToken, waitUntil } from './audio';
import type { ClipBundle } from './clipBundle';
import { scheduleMix, type MixHandle, type TakeRef } from './playback';

export type ClockKind = 'record' | 'play' | 'premiere';
export interface Clock {
  T0: number;
  from: number;
  to: number;
  kind: ClockKind;
}

export const app = {} as { engine: AudioEngine; bundle: ClipBundle };

export let clock: Clock | null = null;
let playing: MixHandle | null = null;
let cancel: CancelToken = { cancelled: false };

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function setStatus(text: string): void {
  $('status').textContent = text;
}

export const fmtDelta = (ms: number | null) => (ms === null ? '–' : `${ms > 0 ? '+' : ''}${Math.round(ms)} ms`);

/** Clip time (ms) the user is seeing/hearing right now, or null when nothing plays. */
export function clipMsNow(): number | null {
  if (!clock) return null;
  return (app.engine.ctx.currentTime - app.engine.outputDelaySec() - clock.T0 + clock.from) * 1000;
}

export function stopPlayback(): void {
  cancel.cancelled = true;
  playing?.stop();
  playing = null;
  clock = null;
}

/** Stops whatever plays and schedules a new mix. A later stop cancels the returned token. */
export function startMix(
  refs: TakeRef[],
  from: number,
  to: number,
  kind: ClockKind,
  opts: { T0?: number; guide?: boolean } = {},
): { T0: number; token: CancelToken } {
  stopPlayback();
  const token = (cancel = { cancelled: false });
  const ctx = app.engine.ctx;
  const T0 = opts.T0 ?? ctx.currentTime + (kind === 'record' ? 0.15 : 0.1);
  const b = app.bundle;
  playing = scheduleMix(ctx, ctx.destination, b.backing, refs, T0, from, to, opts.guide ? b.guide : null);
  clock = { T0, from, to, kind };
  return { T0, token };
}

export function endMix(token: CancelToken): void {
  if (token.cancelled) return;
  playing?.stop();
  playing = null;
  clock = null;
}

export async function playRange(refs: TakeRef[], from: number, to: number, kind: ClockKind, T0?: number): Promise<boolean> {
  const started = startMix(refs, from, to, kind, { T0 });
  await waitUntil(app.engine.ctx, started.T0 + (to - from) + app.engine.outputDelaySec(), started.token);
  if (started.token.cancelled) return false;
  endMix(started.token);
  return true;
}
