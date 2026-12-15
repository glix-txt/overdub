// Multiplayer round: LOBBY → CASTING → DOWNLOAD → RECORDING (+ green room) → SYNC → PREMIERE → VOTE → RESULTS.
// The host (first peer in join order) owns RoomState and replicates it after every change.
// Secrecy: players send takes only to the host; nobody else hears them until recording closes.

import { app, playRange, setStatus, stopPlayback } from './app';
import type { Booth } from './booth';
import { activeLine, type Line } from './clip';
import { LIMITS, type ClipBundle } from './clipBundle';
import type { BinHeader, ClipSummary, FileHeader, Msg, PlayerResult, RoomState, TakeHeader } from './net/protocol';
import type { Transport } from './net/transport';
import { dubScore } from './scoring';
import { showReaction } from './stage';
import { decodeTake, encodeTake, takeToRef, type Take } from './takes';

export interface RoomHooks {
  render(): void;
  loadDemo(): Promise<ClipBundle>;
  loadFiles(files: Map<string, Blob>): Promise<ClipBundle>;
  left(reason: string): void;
}

export const TIMING = { recordMs: 5 * 60_000, voteMs: 30_000, premiereLeadMs: 2500, premiereTailMs: 1200 };
const FILE_CHUNK = 1 << 20;

const localNow = () => performance.timeOrigin + performance.now();

type RawTake = { header: TakeHeader; payload: ArrayBuffer };

function initialState(hostId: string): RoomState {
  return {
    phase: 'lobby',
    round: 1,
    hostId,
    names: {},
    clip: null,
    cast: {},
    clipReady: [],
    done: [],
    takesReady: [],
    performers: [],
    votes: {},
    reactions: {},
    results: null,
  };
}

export function summarize(b: ClipBundle): ClipSummary {
  const m = b.manifest;
  return {
    id: m.id,
    title: m.title,
    hash: b.hash,
    custom: b.custom,
    durationMs: m.durationMs,
    characters: m.characters.map((c) => ({ id: c.id, name: c.name, lines: m.lines.filter((l) => l.characterId === c.id).length })),
  };
}

export class Room {
  state: RoomState;
  /** The premiere's takes, one per line (host: collected; clients: received when recording closes). */
  takes = new Map<string, Take>();
  chat: { name: string; text: string }[] = [];
  submitted = false;
  downloadPct: number | null = null;

  private raw = new Map<string, RawTake>();
  private mine: RawTake[] = [];
  private offsetMs = 0; // host clock − local clock
  private timers: number[] = [];
  private pings = new Map<number, (h: number | null) => void>();
  private incoming: { hash: string; parts: Map<string, Uint8Array<ArrayBuffer>>; received: number; total: number } | null = null;
  private clipRequested = '';
  private readyKey = '';
  private configuredRound = -1;
  private premiereRound = -1;

  constructor(
    readonly net: Transport,
    private booth: Booth,
    private hooks: RoomHooks,
  ) {
    this.state = initialState(this.hostId);
    net.onMessage = (from, m) => this.onMsg(from, m);
    net.onBinary = (from, h, p) => this.onBinary(from, h, p);
    net.onPeers = () => this.onPeers();
    net.onClose = () => hooks.left('Lost the connection to the room.');
    if (this.isHost) {
      this.mutate((s) => {
        for (const p of net.peers) s.names[p.id] = p.name;
        s.clip = summarize(app.bundle);
      });
    } else void this.syncClock();
  }

  // ---------- identity and clocks ----------

  get selfId(): string {
    return this.net.selfId;
  }
  get hostId(): string {
    return this.net.peers[0]?.id ?? this.net.selfId;
  }
  get isHost(): boolean {
    return this.hostId === this.selfId;
  }
  present(): string[] {
    return this.net.peers.map((p) => p.id);
  }
  name(id: string): string {
    return this.state.names[id] ?? this.net.peers.find((p) => p.id === id)?.name ?? 'Player';
  }
  hostNow(): number {
    return localNow() + this.offsetMs;
  }
  /** Milliseconds until a host-clock time. */
  until(hostTime: number | undefined): number | null {
    return hostTime === undefined ? null : hostTime - this.hostNow();
  }
  myLines(): Line[] {
    const clip = app.bundle.manifest;
    if (this.state.clip?.hash !== app.bundle.hash) return [];
    return clip.lines.filter((l) => this.state.cast[l.characterId] === this.selfId);
  }
  castPlayers(): string[] {
    return [...new Set(Object.values(this.state.cast))];
  }
  candidatesFor(voter: string): string[] {
    return this.state.performers.filter((p) => p !== voter);
  }

  private toHost(m: Msg): void {
    if (this.isHost) this.onMsg(this.selfId, m);
    else this.net.send(this.hostId, m);
  }

  async syncClock(): Promise<void> {
    if (this.isHost) {
      this.offsetMs = 0;
      return;
    }
    let best = Infinity;
    for (let i = 0; i < 8; i++) {
      const c = Math.random();
      const t0 = localNow();
      const h = await new Promise<number | null>((res) => {
        this.pings.set(c, res);
        this.net.send(this.hostId, { t: 'PING', c });
        setTimeout(() => this.pings.delete(c) && res(null), 1000);
      });
      const t1 = localNow();
      if (h !== null && t1 - t0 < best) {
        best = t1 - t0;
        this.offsetMs = h - (t0 + t1) / 2;
      }
    }
  }

  // ---------- host: state changes ----------

  private mutate(fn: (s: RoomState) => void): void {
    if (!this.isHost) return;
    const before = `${this.state.round}:${this.state.phase}`;
    fn(this.state);
    this.state.hostId = this.selfId;
    this.net.send('all', { t: 'ROOM_STATE', state: this.state });
    if (`${this.state.round}:${this.state.phase}` !== before) {
      this.armTimers();
      this.onPhaseEnter();
    }
    this.hooks.render();
    this.advance();
  }

  private armTimers(): void {
    this.timers.forEach(clearTimeout);
    this.timers = [];
    const s = this.state;
    const at = (t: number | undefined, fn: () => void) => {
      if (t !== undefined) this.timers.push(window.setTimeout(fn, Math.max(0, t - this.hostNow()) + 50));
    };
    if (s.phase === 'recording') at(s.recordEndsAt, () => this.advance());
    if (s.phase === 'premiere' && s.premiereAt !== undefined && s.clip)
      at(s.premiereAt + s.clip.durationMs + TIMING.premiereTailMs, () =>
        this.mutate((st) => {
          if (st.phase !== 'premiere') return;
          st.phase = 'vote';
          st.voteEndsAt = this.hostNow() + TIMING.voteMs;
        }),
      );
    if (s.phase === 'vote') at(s.voteEndsAt, () => this.finish());
  }

  /** Moves the round forward when everyone present is ready. Departed players are never waited on. */
  private advance(): void {
    if (!this.isHost) return;
    const s = this.state;
    const present = this.present();
    const all = (have: string[], ids: string[]) => ids.every((id) => have.includes(id));
    if (s.phase === 'download' && all(s.clipReady, present)) {
      this.mutate((st) => {
        st.phase = 'recording';
        st.recordEndsAt = this.hostNow() + TIMING.recordMs;
      });
    } else if (s.phase === 'recording') {
      const cast = this.castPlayers().filter((id) => present.includes(id));
      if (all(s.done, cast) || this.hostNow() >= (s.recordEndsAt ?? Infinity)) this.closeRecording();
    } else if (s.phase === 'sync' && all(s.takesReady, present)) {
      this.mutate((st) => {
        st.phase = 'premiere';
        st.premiereAt = this.hostNow() + TIMING.premiereLeadMs;
      });
    } else if (s.phase === 'vote') {
      const voters = present.filter((id) => this.candidatesFor(id).length > 0);
      if (voters.every((v) => s.votes[v])) this.finish();
    }
  }

  private closeRecording(): void {
    const clip = app.bundle.manifest;
    const takes = [...this.raw.values()];
    for (const t of takes) this.net.sendBinary('all', t.header, t.payload);
    this.takes.clear();
    for (const t of takes) {
      const take = decodeTake(app.engine.ctx, clip, t.header, t.payload);
      if (take) this.takes.set(take.lineId, take);
    }
    this.mutate((s) => {
      s.phase = 'sync';
      s.takesReady = [this.selfId];
      s.performers = [...new Set(takes.map((t) => t.header.playerId))];
    });
    this.net.send('all', { t: 'TAKES_SENT', count: takes.length });
  }

  private finish(): void {
    if (this.state.phase !== 'vote') return;
    const clip = app.bundle.manifest;
    this.mutate((s) => {
      const rows: PlayerResult[] = s.performers.map((id) => {
        const lines = clip.lines.filter((l) => s.cast[l.characterId] === id);
        return {
          id,
          name: this.name(id),
          dubScore: dubScore(lines, (l) => this.takes.get(l.id)?.score.score),
          votes: Object.values(s.votes).filter((v) => v === id).length,
          reactions: s.reactions[id] ?? 0,
          lines: lines.length,
          titles: [],
        };
      });
      const award = (title: string, key: 'votes' | 'dubScore' | 'reactions') => {
        const best = Math.max(0, ...rows.map((r) => r[key]));
        if (best > 0) rows.filter((r) => r[key] === best).forEach((r) => r.titles.push(title));
      };
      award('Best Voice', 'votes');
      award('Sharpest Timing', 'dubScore');
      award('Crowd Favourite', 'reactions');
      rows.sort((a, b) => b.votes - a.votes || b.dubScore - a.dubScore);
      s.results = rows;
      s.phase = 'results';
    });
  }

  // ---------- host: actions from the UI ----------

  setClip(b: ClipBundle): void {
    this.mutate((s) => {
      s.clip = summarize(b);
      s.cast = {};
    });
  }
  openCasting(): void {
    this.mutate((s) => void (s.phase = 'casting'));
  }
  setCast(characterId: string, playerId: string): void {
    this.mutate((s) => {
      if (playerId) s.cast[characterId] = playerId;
      else delete s.cast[characterId];
    });
  }
  autoCast(): void {
    const ids = this.present();
    this.mutate((s) => s.clip?.characters.filter((c) => c.lines > 0).forEach((c, i) => (s.cast[c.id] = ids[i % ids.length])));
  }
  canStart(): boolean {
    const s = this.state;
    // Characters without lines need nobody.
    return !!s.clip && s.clip.characters.every((c) => c.lines === 0 || this.present().includes(s.cast[c.id]));
  }
  startRound(): void {
    if (!this.canStart()) return;
    this.mutate((s) => {
      s.phase = 'download';
      s.clipReady = [];
    });
  }
  nextRound(): void {
    this.mutate((s) => {
      Object.assign(s, {
        phase: 'lobby',
        round: s.round + 1,
        clipReady: [],
        done: [],
        takesReady: [],
        performers: [],
        votes: {},
        reactions: {},
        results: null,
        recordEndsAt: undefined,
        premiereAt: undefined,
        voteEndsAt: undefined,
      });
    });
  }

  // ---------- everyone: actions ----------

  submitTakes(): void {
    const takes = this.booth.lines.map((l) => this.booth.chosen(l.id)).filter((t): t is Take => !!t);
    this.mine = takes.map((t) => encodeTake(t, this.selfId));
    this.submitted = true;
    this.booth.lock();
    this.sendMine();
    setStatus('Takes submitted. Nobody hears them until the premiere.');
    this.hooks.render();
  }

  private sendMine(): void {
    for (const m of this.mine) {
      if (this.isHost) this.raw.set(m.header.lineId, m);
      else this.net.sendBinary(this.hostId, m.header, m.payload);
    }
    this.toHost({ t: 'TAKE_COMPLETE', lineIds: this.mine.map((m) => m.header.lineId) });
  }

  react(i: number): void {
    if (this.state.phase !== 'premiere') return;
    const clipMs = (this.hostNow() - (this.state.premiereAt ?? 0));
    showReaction(i);
    this.net.send('all', { t: 'REACTION', i, clipMs });
    if (this.isHost) this.tally(clipMs);
  }

  vote(playerId: string): void {
    this.toHost({ t: 'VOTE', for: playerId });
  }

  say(text: string): void {
    const clean = text.trim().slice(0, 200);
    if (!clean) return;
    this.chat.push({ name: this.name(this.selfId), text: clean });
    this.net.send('all', { t: 'CHAT', text: clean });
    this.hooks.render();
  }

  leave(): void {
    this.timers.forEach(clearTimeout);
    stopPlayback();
    this.net.close();
  }

  private tally(clipMs: number): void {
    const line = activeLine(app.bundle.manifest, clipMs);
    const pid = line && this.state.cast[line.characterId];
    if (pid) this.state.reactions[pid] = (this.state.reactions[pid] ?? 0) + 1;
  }

  // ---------- phase effects (host and clients) ----------

  private onPhaseEnter(): void {
    const s = this.state;
    if (s.phase === 'lobby' || s.phase === 'casting') stopPlayback();
    if (s.phase === 'recording') this.configureBooth();
    if (s.phase === 'premiere') this.startPremiere();
    this.ensureClip();
  }

  private resetRound(): void {
    this.takes.clear();
    this.raw.clear();
    this.mine = [];
    this.submitted = false;
    this.readyKey = '';
    stopPlayback();
  }

  /** Download phase: get the clip (built-in, or from the host) and confirm its hash. */
  private ensureClip(): void {
    const s = this.state;
    if (!s.clip || s.phase === 'lobby' || s.phase === 'casting') return;
    if (app.bundle.hash !== s.clip.hash) {
      if (!s.clip.custom) {
        void this.hooks.loadDemo().then(() => this.ensureClip());
      } else if (this.clipRequested !== s.clip.hash && !this.isHost) {
        this.clipRequested = s.clip.hash;
        this.net.send(this.hostId, { t: 'NEED_CLIP' });
      }
      return;
    }
    const key = `${s.round}:${s.clip.hash}`;
    if (s.phase === 'download' && this.readyKey !== key) {
      this.readyKey = key;
      this.toHost({ t: 'CLIP_READY', hash: app.bundle.hash });
    }
    if (s.phase === 'recording') this.configureBooth();
  }

  private configureBooth(): void {
    if (this.configuredRound === this.state.round || app.bundle.hash !== this.state.clip?.hash) return;
    this.configuredRound = this.state.round;
    this.submitted = false;
    this.booth.configure({ lines: this.myLines(), mode: 'multi', otherRefs: () => [], onSubmit: () => this.submitTakes() });
  }

  private startPremiere(): void {
    const s = this.state;
    if (s.premiereAt === undefined || this.premiereRound === s.round) return;
    this.premiereRound = s.round;
    const ctx = app.engine.ctx;
    const clip = app.bundle.manifest;
    // Map the agreed host time to this machine's audio clock (getOutputTimestamp includes output latency).
    const local = s.premiereAt - this.offsetMs;
    const ts = ctx.getOutputTimestamp();
    let T0 =
      ts.contextTime !== undefined && ts.performanceTime !== undefined
        ? ts.contextTime + (local - performance.timeOrigin - ts.performanceTime) / 1000
        : ctx.currentTime + (local - localNow()) / 1000;
    let from = 0;
    const earliest = ctx.currentTime + 0.05;
    if (T0 < earliest) {
      from = earliest - T0;
      T0 = earliest;
    }
    if (from >= clip.durationMs / 1000) return;
    const refs = [...this.takes.values()].map((t) => takeToRef(clip, t));
    void playRange(refs, from, clip.durationMs / 1000, 'premiere', T0);
  }

  // ---------- incoming ----------

  private applyState(next: RoomState): void {
    const prev = this.state;
    this.state = next;
    if (next.round !== prev.round) this.resetRound();
    if (next.phase !== prev.phase || next.round !== prev.round) this.onPhaseEnter();
    else this.ensureClip();
    this.hooks.render();
  }

  private onPeers(): void {
    if (this.isHost) {
      if (this.state.hostId !== this.selfId) this.becomeHost();
      const present = this.present();
      this.mutate((s) => {
        for (const p of this.net.peers) s.names[p.id] = p.name;
        if (s.phase === 'lobby' || s.phase === 'casting')
          for (const [c, pid] of Object.entries(s.cast)) if (!present.includes(pid)) delete s.cast[c];
      });
    } else this.hooks.render();
  }

  /** Host migration: the replicated state continues; timestamps move to this machine's clock. */
  private becomeHost(): void {
    const s = this.state;
    const off = this.offsetMs;
    if (s.recordEndsAt !== undefined) s.recordEndsAt -= off;
    if (s.premiereAt !== undefined) s.premiereAt -= off;
    if (s.voteEndsAt !== undefined) s.voteEndsAt -= off;
    this.offsetMs = 0;
    s.hostId = this.selfId;
    if (s.phase === 'download') s.clipReady = s.clipReady.filter((id) => id === this.selfId || this.present().includes(id));
    if (s.phase === 'recording') {
      // Takes held by the old host are gone; players resend theirs when they see HOST_CHANGED.
      this.raw.clear();
      for (const m of this.mine) this.raw.set(m.header.lineId, m);
      s.done = this.submitted ? [this.selfId] : [];
    }
    this.net.send('all', { t: 'HOST_CHANGED', hostId: this.selfId });
    setStatus('The host left. You are the host now.');
    if (s.phase === 'sync') queueMicrotask(() => this.closeRecording());
    this.armTimers();
  }

  private onMsg(from: string, m: Msg): void {
    const fromHost = from === this.hostId;
    switch (m.t) {
      case 'ROOM_STATE':
        if (fromHost && !this.isHost) this.applyState(m.state);
        break;
      case 'HOST_CHANGED':
        this.clipRequested = '';
        this.readyKey = '';
        if (this.state.phase === 'recording' && this.submitted) this.sendMine();
        void this.syncClock();
        this.ensureClip();
        break;
      case 'NEED_CLIP':
        if (this.isHost) void this.sendClip(from);
        break;
      case 'CLIP_MANIFEST':
        if (fromHost) this.beginDownload(m.hash, m.files);
        break;
      case 'CLIP_READY':
        if (this.isHost && m.hash === this.state.clip?.hash && !this.state.clipReady.includes(from))
          this.mutate((s) => s.clipReady.push(from));
        break;
      case 'TAKE_COMPLETE':
        if (this.isHost && this.state.phase === 'recording' && !this.state.done.includes(from))
          this.mutate((s) => s.done.push(from));
        break;
      case 'TAKES_SENT':
        if (fromHost) void this.syncClock().then(() => this.toHost({ t: 'TAKES_READY' }));
        break;
      case 'TAKES_READY':
        if (this.isHost && this.state.phase === 'sync' && !this.state.takesReady.includes(from))
          this.mutate((s) => s.takesReady.push(from));
        break;
      case 'PING':
        if (this.isHost) this.net.send(from, { t: 'PONG', c: m.c, h: localNow() });
        break;
      case 'PONG': {
        const res = this.pings.get(m.c);
        if (res) {
          this.pings.delete(m.c);
          res(m.h);
        }
        break;
      }
      case 'REACTION':
        if (this.state.phase === 'premiere' && m.i >= 0 && m.i < 5) {
          showReaction(m.i);
          if (this.isHost) this.tally(m.clipMs);
        }
        break;
      case 'VOTE':
        if (this.isHost && this.state.phase === 'vote' && this.candidatesFor(from).includes(m.for))
          this.mutate((s) => (s.votes[from] = m.for));
        break;
      case 'CHAT':
        this.chat.push({ name: this.name(from), text: String(m.text).slice(0, 200) });
        if (this.chat.length > 100) this.chat.shift();
        this.hooks.render();
        break;
    }
  }

  private onBinary(from: string, h: BinHeader, payload: ArrayBuffer): void {
    if (h.k === 'FILE') return this.receiveFile(from, h, payload);
    const s = this.state;
    const clip = app.bundle.manifest;
    const line = clip.lines.find((l) => l.id === h.lineId);
    if (!line) return;
    if (this.isHost) {
      // Only accept a player's takes for the characters cast to them.
      if (s.phase === 'recording' && s.cast[line.characterId] === from) this.raw.set(line.id, { header: { ...h, playerId: from }, payload });
    } else if (from === this.hostId) {
      const take = decodeTake(app.engine.ctx, clip, h, payload);
      if (take) {
        this.takes.set(take.lineId, take);
        this.raw.set(take.lineId, { header: h, payload });
      }
    }
  }

  // ---------- clip transfer ----------

  private async sendClip(to: string): Promise<void> {
    const b = app.bundle;
    if (!b.custom || b.hash !== this.state.clip?.hash) return;
    const files = [...b.files.entries()];
    this.net.send(to, { t: 'CLIP_MANIFEST', hash: b.hash, files: files.map(([path, blob]) => ({ path, size: blob.size })) });
    for (const [path, blob] of files) {
      const buf = await blob.arrayBuffer();
      for (let o = 0; o < buf.byteLength; o += FILE_CHUNK) this.net.sendBinary(to, { k: 'FILE', path, offset: o }, buf.slice(o, o + FILE_CHUNK));
    }
  }

  private beginDownload(hash: string, files: { path: string; size: number }[]): void {
    const total = files.reduce((n, f) => n + (Number(f.size) || 0), 0);
    if (!Array.isArray(files) || files.length > 64 || total > LIMITS.total || files.some((f) => typeof f.path !== 'string' || !(f.size >= 0))) {
      setStatus('The host sent a clip that breaks the size limits. Ignored.');
      return;
    }
    this.incoming = { hash, parts: new Map(files.map((f) => [f.path, new Uint8Array(f.size)])), received: 0, total };
    this.downloadPct = 0;
    if (total === 0) void this.finishDownload();
  }

  private receiveFile(from: string, h: FileHeader, payload: ArrayBuffer): void {
    const inc = this.incoming;
    const part = inc?.parts.get(h.path);
    if (!inc || !part || from !== this.hostId || h.offset < 0 || h.offset + payload.byteLength > part.length) return;
    part.set(new Uint8Array(payload), h.offset);
    inc.received += payload.byteLength;
    this.downloadPct = Math.round((inc.received / inc.total) * 100);
    this.hooks.render();
    if (inc.received >= inc.total) void this.finishDownload();
  }

  private async finishDownload(): Promise<void> {
    const inc = this.incoming;
    if (!inc) return;
    this.incoming = null;
    try {
      const files = new Map<string, Blob>([...inc.parts].map(([p, bytes]) => [p, new Blob([bytes])]));
      const b = await this.hooks.loadFiles(files);
      if (b.hash !== inc.hash) throw new Error('The downloaded clip does not match the host’s copy.');
      this.downloadPct = 100;
    } catch (e) {
      this.downloadPct = null;
      this.clipRequested = '';
      setStatus(`Clip download failed: ${(e as Error).message}`);
    }
    this.ensureClip();
    this.hooks.render();
  }
}
