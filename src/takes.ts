import type { ClipManifest } from './clip';
import type { TakeHeader } from './net/protocol';
import type { TakeRef } from './playback';
import { scoreTake, type LineScore } from './scoring';

export interface Take {
  id: number;
  lineId: string;
  buffer: AudioBuffer;
  clipStartSec: number;
  score: LineScore;
  starred: boolean;
  playerId?: string;
}

export function takeToRef(clip: ClipManifest, t: Take): TakeRef {
  return { line: clip.lines.find((l) => l.id === t.lineId)!, buffer: t.buffer, clipStartSec: t.clipStartSec };
}

/** 16-bit PCM for transfer. (Opus at 64–96 kbps is the planned upgrade.) */
export function encodeTake(t: Take, playerId: string): { header: TakeHeader; payload: ArrayBuffer } {
  const d = t.buffer.getChannelData(0);
  const pcm = new Int16Array(d.length);
  for (let i = 0; i < d.length; i++) {
    const v = Math.max(-1, Math.min(1, d[i]));
    pcm[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return { header: { k: 'TAKE', lineId: t.lineId, playerId, clipStartSec: t.clipStartSec, sampleRate: t.buffer.sampleRate }, payload: pcm.buffer };
}

let seq = 1_000_000;

/** Rebuilds a take received from another player; returns null for anything malformed. */
export function decodeTake(ctx: BaseAudioContext, clip: ClipManifest, h: TakeHeader, payload: ArrayBuffer): Take | null {
  const line = clip.lines.find((l) => l.id === h.lineId);
  if (!line || !Number.isFinite(h.sampleRate) || h.sampleRate < 8000 || h.sampleRate > 96000) return null;
  if (!Number.isFinite(h.clipStartSec) || h.clipStartSec < 0 || h.clipStartSec > clip.durationMs / 1000) return null;
  const length = payload.byteLength >> 1;
  if (length === 0 || length > h.sampleRate * 60) return null;
  const pcm = new Int16Array(payload, 0, length);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i++) samples[i] = pcm[i] / 0x8000;
  const buffer = ctx.createBuffer(1, length, h.sampleRate);
  buffer.copyToChannel(samples, 0);
  return {
    id: ++seq,
    lineId: line.id,
    buffer,
    clipStartSec: h.clipStartSec,
    score: scoreTake(samples, h.sampleRate, h.clipStartSec * 1000, line),
    starred: true,
    playerId: h.playerId,
  };
}
