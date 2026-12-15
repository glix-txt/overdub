// Room messages (design doc §9). The host owns RoomState and replicates it to everyone in
// ROOM_STATE, so any client can take over if the host drops. RECORD_START and PREMIERE_AT
// travel inside ROOM_STATE as `phase: 'recording'` + recordEndsAt and `premiereAt`.

export type Phase = 'lobby' | 'casting' | 'download' | 'recording' | 'sync' | 'premiere' | 'vote' | 'results';

export interface ClipSummary {
  id: string;
  title: string;
  hash: string;
  custom: boolean;
  durationMs: number;
  characters: { id: string; name: string; lines: number }[];
}

export interface PlayerResult {
  id: string;
  name: string;
  dubScore: number;
  votes: number;
  reactions: number;
  lines: number;
  titles: string[];
}

export interface RoomState {
  phase: Phase;
  round: number;
  hostId: string;
  names: Record<string, string>;
  clip: ClipSummary | null;
  /** characterId → playerId. One player may hold several characters. */
  cast: Record<string, string>;
  clipReady: string[];
  done: string[];
  takesReady: string[];
  performers: string[];
  votes: Record<string, string>;
  reactions: Record<string, number>;
  /** Times on the host's clock (ms since epoch). */
  recordEndsAt?: number;
  premiereAt?: number;
  voteEndsAt?: number;
  results: PlayerResult[] | null;
}

export type Msg =
  | { t: 'ROOM_STATE'; state: RoomState }
  | { t: 'HOST_CHANGED'; hostId: string }
  | { t: 'NEED_CLIP' }
  | { t: 'CLIP_MANIFEST'; hash: string; files: { path: string; size: number }[] }
  | { t: 'CLIP_READY'; hash: string }
  | { t: 'TAKE_COMPLETE'; lineIds: string[] }
  | { t: 'TAKES_SENT'; count: number }
  | { t: 'TAKES_READY' }
  | { t: 'PING'; c: number }
  | { t: 'PONG'; c: number; h: number }
  | { t: 'REACTION'; i: number; clipMs: number }
  | { t: 'VOTE'; for: string }
  | { t: 'CHAT'; text: string };

/** TAKE_CHUNK: one whole take, 16-bit PCM. */
export interface TakeHeader {
  k: 'TAKE';
  lineId: string;
  playerId: string;
  clipStartSec: number;
  sampleRate: number;
}

export interface FileHeader {
  k: 'FILE';
  path: string;
  offset: number;
}

export type BinHeader = TakeHeader | FileHeader;
