// Peer-to-peer transport for static hosting (GitHub Pages): no server of our own.
//
// The room's first player is the hub: it registers the room code with the free PeerJS broker
// (only used to introduce browsers; WebRTC traffic is direct, or via PeerJS's public TURN when a
// network blocks direct links). Everyone else connects to the hub, which forwards messages exactly
// like the old WebSocket relay did, so the room logic is unchanged. Peers are listed in join order
// and the first is the host, so when the hub leaves, the next player takes over the code and the
// others reconnect to them with their old ids.

import Peer, { type DataConnection } from 'peerjs';
import type { BinHeader, Msg } from './protocol';
import type { Peer as PeerInfo, Transport } from './transport';

const PREFIX = 'overdub-v1-';
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PEERS = 8;
const HANDOVER_MS = 45000; // how long to keep trying to re-form the room after the hub leaves
const STRAGGLER_MS = 25000; // a player who hasn't reconnected by then has left

type Wire =
  | { k: 'hello'; name: string; prevId?: string }
  | { k: 'welcome'; code: string; selfId: string; peers: PeerInfo[] }
  | { k: 'error'; error: string }
  | { k: 'peers'; peers: PeerInfo[] }
  | { k: 'msg'; from?: string; to?: string; msg: Msg }
  | { k: 'bin'; from?: string; to?: string; header: BinHeader; payload: ArrayBuffer };

interface Member {
  id: string;
  name: string;
  conn: DataConnection | null; // null: the hub itself, or someone not yet back after a handover
  queue: Wire[];
}

const randomCode = () => Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function openPeer(id?: string): Promise<Peer> {
  return new Promise((resolve, reject) => {
    const p = id ? new Peer(id, { debug: 0 }) : new Peer({ debug: 0 });
    const fail = (e: { type?: string; message?: string }) => {
      p.destroy();
      reject(Object.assign(new Error(e.message ?? 'PeerJS error'), { type: e.type }));
    };
    p.once('open', () => {
      p.off('error', fail);
      resolve(p);
    });
    p.once('error', fail);
  });
}

export class P2PTransport implements Transport {
  selfId = '';
  code = '';
  peers: PeerInfo[] = [];
  onMessage: (from: string, msg: Msg) => void = () => {};
  onBinary: (from: string, header: BinHeader, payload: ArrayBuffer) => void = () => {};
  onPeers: (peers: PeerInfo[]) => void = () => {};
  onClose: () => void = () => {};

  private peer: Peer | null = null;
  private closing = false;
  // Hub state
  private hub = false;
  private members: Member[] = [];
  private nextId = 1;
  // Guest state
  private conn: DataConnection | null = null;
  private outbox: Wire[] = [];

  private constructor(private name: string) {}

  static async connect(req: { t: 'create' | 'join'; name: string; code?: string }): Promise<P2PTransport> {
    const tr = new P2PTransport(req.name.slice(0, 24) || 'Player');
    if (req.t === 'create') await tr.createRoom();
    else await tr.joinRoom(String(req.code ?? '').toUpperCase().trim());
    return tr;
  }

  // ------------------------------------------------------------------ hub

  private async createRoom(): Promise<void> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const code = randomCode();
      try {
        this.peer = await openPeer(PREFIX + code);
      } catch (e) {
        if ((e as { type?: string }).type === 'unavailable-id') continue; // code in use: pick another
        throw new Error("Couldn't reach the matchmaking server. Check your internet connection.");
      }
      this.code = code;
      this.selfId = `p${this.nextId++}`;
      this.becomeHub([{ id: this.selfId, name: this.name, conn: null, queue: [] }]);
      return;
    }
    throw new Error("Couldn't create a room. Try again.");
  }

  private becomeHub(members: Member[]): void {
    this.hub = true;
    this.members = members;
    this.nextId = Math.max(this.nextId, ...members.map((m) => Number(m.id.slice(1)) + 1));
    this.peers = members.map(({ id, name }) => ({ id, name }));
    this.peer!.on('connection', (c) => this.acceptGuest(c));
    this.peer!.on('disconnected', () => !this.closing && this.peer?.reconnect());
  }

  private acceptGuest(c: DataConnection): void {
    // A room that is closing must not take anyone in: they'd follow it out of the game.
    if (this.closing) {
      c.on('open', () => c.close());
      return;
    }
    let member: Member | null = null;
    c.on('data', (raw) => {
      const w = raw as Wire;
      if (!member) {
        if (w.k !== 'hello') return;
        const back = w.prevId ? this.members.find((m) => m.id === w.prevId && !m.conn && m.id !== this.selfId) : undefined;
        if (back) {
          member = back;
          back.conn = c;
        } else {
          if (this.members.length >= MAX_PEERS) {
            c.send({ k: 'error', error: 'That room is full.' } satisfies Wire);
            setTimeout(() => c.close(), 500);
            return;
          }
          member = { id: `p${this.nextId++}`, name: String(w.name || 'Player').slice(0, 24), conn: c, queue: [] };
          this.members.push(member);
        }
        c.send({ k: 'welcome', code: this.code, selfId: member.id, peers: this.peerList() } satisfies Wire);
        for (const q of member.queue.splice(0)) c.send(q);
        this.announcePeers();
        return;
      }
      if (w.k === 'msg' || w.k === 'bin') this.route(member.id, w);
    });
    c.on('close', () => {
      // While the room itself is closing, departures are expected: telling the others would mislead the handover.
      if (this.closing || !member || member.conn !== c) return;
      this.members = this.members.filter((m) => m !== member);
      this.announcePeers();
    });
    c.on('error', () => c.close());
  }

  private peerList(): PeerInfo[] {
    return this.members.map(({ id, name }) => ({ id, name }));
  }

  private announcePeers(): void {
    this.peers = this.peerList();
    for (const m of this.members) this.deliver(m, { k: 'peers', peers: this.peers });
    this.onPeers(this.peers);
  }

  private deliver(m: Member, w: Wire): void {
    if (m.id === this.selfId) return;
    if (m.conn?.open) m.conn.send(w);
    else m.queue.push(w);
  }

  /** Relay semantics: `to` is a peer id, 'all' or undefined; the sender never gets its own message. */
  private route(from: string, w: Extract<Wire, { k: 'msg' | 'bin' }>): void {
    const out = { ...w, from, to: undefined };
    const forMe = w.to === undefined || w.to === 'all' || w.to === this.selfId;
    if (forMe && from !== this.selfId) this.receive(out);
    for (const m of this.members) {
      if (m.id === from || m.id === this.selfId) continue;
      if (w.to === undefined || w.to === 'all' || w.to === m.id) this.deliver(m, out);
    }
  }

  // ------------------------------------------------------------------ guest

  private async joinRoom(code: string, prevId?: string, allowedHubs?: string[]): Promise<void> {
    if (!/^[A-Z]{4}$/.test(code)) throw new Error('Room codes are 4 letters.');
    this.code = code;
    if (!this.peer || this.peer.destroyed) {
      try {
        this.peer = await openPeer();
      } catch {
        throw new Error("Couldn't reach the matchmaking server. Check your internet connection.");
      }
    }
    const peer = this.peer;
    await new Promise<void>((resolve, reject) => {
      const c = peer.connect(PREFIX + code, { reliable: true });
      const timer = setTimeout(() => fail('No room with that code (or it could not be reached).'), 15000);
      const onPeerError = (e: { type?: string }) => e.type === 'peer-unavailable' && fail('No room with that code.');
      const fail = (msg: string) => {
        clearTimeout(timer);
        peer.off('error', onPeerError);
        c.close();
        reject(new Error(msg));
      };
      peer.on('error', onPeerError);
      c.on('open', () => c.send({ k: 'hello', name: this.name, prevId } satisfies Wire));
      c.on('data', (raw) => {
        const w = raw as Wire;
        if (w.k === 'welcome') {
          // After a handover, only a hub run by someone still in the game will do.
          if (allowedHubs && !allowedHubs.includes(w.peers[0]?.id)) return fail('Stale room.');
          clearTimeout(timer);
          peer.off('error', onPeerError);
          this.conn = c;
          this.selfId = w.selfId;
          this.peers = w.peers;
          for (const q of this.outbox.splice(0)) c.send(q);
          resolve();
          if (prevId) this.onPeers(this.peers);
        } else if (w.k === 'error') fail(w.error);
        else if (w.k === 'peers') {
          this.peers = w.peers;
          this.onPeers(w.peers);
        } else if (w.k === 'msg' || w.k === 'bin') this.receive(w);
      });
      c.on('close', () => {
        if (this.conn === c && !this.closing) void this.handover();
      });
    });
  }

  /**
   * The hub left: the next player in join order takes over the room code and the rest reconnect
   * with their old ids. If someone else got the code first, whoever is expected to be hub joins them instead.
   */
  private async handover(): Promise<void> {
    this.conn = null;
    const oldHub = this.peers[0]?.id;
    const remaining = this.peers.filter((p) => p.id !== oldHub);
    const allowed = remaining.map((p) => p.id);
    this.peers = remaining;
    this.onPeers(remaining); // the room logic sees the new host at once
    const me = this.selfId;
    const deadline = Date.now() + HANDOVER_MS;
    let claimUntil = remaining[0]?.id === me ? Date.now() + 10000 : 0;
    const guestPeer = this.peer;
    while (!this.closing && Date.now() < deadline) {
      if (Date.now() < claimUntil) {
        // Our turn to be the hub. The broker frees the old id once the old hub's connection is gone.
        try {
          const hubPeer = await openPeer(PREFIX + this.code);
          if (this.closing) return void hubPeer.destroy();
          guestPeer?.destroy();
          this.peer = hubPeer;
          this.becomeHub(remaining.map((p) => ({ ...p, conn: null, queue: [] })));
          setTimeout(() => {
            const gone = this.members.filter((m) => !m.conn && m.id !== this.selfId);
            if (!gone.length) return;
            this.members = this.members.filter((m) => !gone.includes(m));
            this.announcePeers();
          }, STRAGGLER_MS);
          return;
        } catch {
          await sleep(1000);
          continue;
        }
      }
      claimUntil = 0;
      try {
        await this.joinRoom(this.code, me, allowed);
        return;
      } catch {
        await sleep(1500);
      }
    }
    this.lost();
  }

  private lost(): void {
    if (this.closing) return;
    this.closing = true;
    this.peer?.destroy();
    this.onClose();
  }

  // ------------------------------------------------------------------ shared

  private receive(w: Wire): void {
    if (w.k === 'msg') this.onMessage(w.from!, w.msg);
    else if (w.k === 'bin') this.onBinary(w.from!, w.header, w.payload);
  }

  private sendWire(w: Extract<Wire, { k: 'msg' | 'bin' }>): void {
    if (this.hub) return this.route(this.selfId, w);
    if (this.conn?.open) this.conn.send(w);
    else this.outbox.push(w);
  }

  send(to: string, msg: Msg): void {
    this.sendWire({ k: 'msg', to, msg });
  }

  sendBinary(to: string, header: BinHeader, payload: ArrayBuffer): void {
    this.sendWire({ k: 'bin', to, header: { ...header }, payload });
  }

  close(): void {
    this.closing = true;
    this.conn?.close();
    for (const m of this.members) m.conn?.close();
    // Give the closes a moment to reach the others before the broker connection goes.
    setTimeout(() => this.peer?.destroy(), 300);
  }
}
