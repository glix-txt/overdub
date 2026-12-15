// WebSocket relay transport. The rest of the game sees only send/sendBinary/peers,
// so Steam Networking Messages + lobbies can replace this class later.

import type { BinHeader, Msg } from './protocol';

export interface Peer {
  id: string;
  name: string;
}

/** What the room needs from the network: peers in join order (first = host), send, receive. */
export interface Transport {
  selfId: string;
  code: string;
  peers: Peer[];
  onMessage: (from: string, msg: Msg) => void;
  onBinary: (from: string, header: BinHeader, payload: ArrayBuffer) => void;
  onPeers: (peers: Peer[]) => void;
  onClose: () => void;
  send(to: string, msg: Msg): void;
  sendBinary(to: string, header: BinHeader, payload: ArrayBuffer): void;
  close(): void;
}

/** WebSocket relay (server/relay.mjs), for hosting with a server. Build with VITE_TRANSPORT=relay. */
export class RelayTransport implements Transport {
  selfId = '';
  code = '';
  peers: Peer[] = [];
  onMessage: (from: string, msg: Msg) => void = () => {};
  onBinary: (from: string, header: BinHeader, payload: ArrayBuffer) => void = () => {};
  onPeers: (peers: Peer[]) => void = () => {};
  onClose: () => void = () => {};
  private closing = false;

  private constructor(private ws: WebSocket) {}

  static defaultUrl(): string {
    return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/relay`;
  }

  static connect(url: string, req: { t: 'create' | 'join'; name: string; code?: string }): Promise<RelayTransport> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      const tr = new RelayTransport(ws);
      let welcomed = false;
      ws.onopen = () => ws.send(JSON.stringify(req));
      ws.onclose = () => {
        if (!welcomed) reject(new Error('Could not reach the relay.'));
        else if (!tr.closing) tr.onClose();
      };
      ws.onmessage = (e) => {
        if (typeof e.data !== 'string') {
          const buf = e.data as ArrayBuffer;
          const hlen = new DataView(buf).getUint32(0, true);
          const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen))) as BinHeader & { from: string };
          tr.onBinary(header.from, header, buf.slice(4 + hlen));
          return;
        }
        const m = JSON.parse(e.data);
        if (m.t === 'welcome') {
          welcomed = true;
          tr.selfId = m.selfId;
          tr.code = m.code;
          tr.peers = m.peers;
          resolve(tr);
        } else if (m.t === 'error') {
          reject(new Error(m.error));
          tr.closing = true;
          ws.close();
        } else if (m.t === 'peers') {
          tr.peers = m.peers;
          tr.onPeers(m.peers);
        } else if (m.t === 'msg') {
          tr.onMessage(m.from, m.msg);
        }
      };
    });
  }

  send(to: string, msg: Msg): void {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify({ t: 'send', to, msg }));
  }

  sendBinary(to: string, header: BinHeader, payload: ArrayBuffer): void {
    const h = new TextEncoder().encode(JSON.stringify({ ...header, to }));
    const out = new Uint8Array(4 + h.length + payload.byteLength);
    new DataView(out.buffer).setUint32(0, h.length, true);
    out.set(h, 4);
    out.set(new Uint8Array(payload), 4 + h.length);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(out);
  }

  close(): void {
    this.closing = true;
    this.ws.close();
  }
}
