// Dumb relay standing in for Steam lobbies + Networking Messages during development.
// It only groups sockets into rooms by invite code and forwards messages; all game
// logic is host-authoritative in the clients. Peers are listed in join order, and the
// first one is the host, so when the host leaves everyone agrees on the next host.

import { WebSocketServer } from 'ws';

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const MAX_PEERS = 8;
// Limits for running in public. A whole take is at most ~15 MB (2:30 of 16-bit audio); clips go in 1 MB chunks.
const LIMITS = {
  maxPayload: 16 * 1024 * 1024,
  maxRooms: 1000,
  maxConnections: 2000,
  perIpConnections: 16,
  perIpConnectsPerMinute: 40,
  // Inbound bytes per connection per minute: room for a 300 MB clip to reach a full room.
  bytesPerMinute: 400 * 1024 * 1024,
  heartbeatMs: 30000,
};
const rooms = new Map(); // code -> Map<peerId, { id, name, ws }>
const perIp = new Map(); // ip -> { open, recent: number[] }
let nextId = 1;

/** Client address; behind a proxy (TRUST_PROXY=1) the first X-Forwarded-For entry. */
function clientIp(req) {
  const fwd = process.env.TRUST_PROXY ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim() : '';
  return fwd || req.socket.remoteAddress || '?';
}

function makeCode() {
  let code;
  do code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
  while (rooms.has(code));
  return code;
}

function frame(header, payload) {
  const h = Buffer.from(JSON.stringify(header));
  const out = Buffer.alloc(4 + h.length + payload.length);
  out.writeUInt32LE(h.length, 0);
  h.copy(out, 4);
  payload.copy(out, 4 + h.length);
  return out;
}

export function createRelay() {
  const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxPayload });

  // Drop sockets that stopped answering, so dead players leave their rooms.
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.alive === false) {
        ws.terminate();
        continue;
      }
      ws.alive = false;
      ws.ping();
    }
  }, LIMITS.heartbeatMs);
  wss.on('close', () => clearInterval(beat));

  wss.on('connection', (ws, req) => {
    ws.alive = true;
    ws.on('pong', () => (ws.alive = true));
    const ip = req ? clientIp(req) : '?';
    const ipState = perIp.get(ip) ?? { open: 0, recent: [] };
    perIp.set(ip, ipState);
    ipState.open++;
    let windowStart = Date.now(), windowBytes = 0;
    let code = null;
    let room = null;
    let self = null;
    const peerList = () => [...room.values()].map((p) => ({ id: p.id, name: p.name }));
    const sendJson = (sock, obj) => sock.readyState === 1 && sock.send(JSON.stringify(obj));
    const route = (to, data, binary) => {
      for (const p of room.values()) {
        if (p === self) continue;
        if (to === undefined || to === 'all' || to === p.id) if (p.ws.readyState === 1) p.ws.send(data, { binary });
      }
    };

    ws.on('message', (data, isBinary) => {
      const size = Buffer.isBuffer(data) ? data.length : Array.isArray(data) ? data.reduce((a, b) => a + b.length, 0) : data.byteLength;
      if (Date.now() - windowStart > 60000) (windowStart = Date.now()), (windowBytes = 0);
      if ((windowBytes += size) > LIMITS.bytesPerMinute) {
        sendJson(ws, { t: 'error', error: 'Too much data; slow down.' });
        return ws.close(1008, 'rate limit');
      }
      try {
        if (isBinary) {
          if (!room) return;
          const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
          const hlen = buf.readUInt32LE(0);
          const header = JSON.parse(buf.subarray(4, 4 + hlen).toString('utf8'));
          route(header.to, frame({ ...header, from: self.id }, buf.subarray(4 + hlen)), true);
          return;
        }
        const m = JSON.parse(data.toString());
        if (m.t === 'create' || m.t === 'join') {
          if (room) return;
          const wanted = m.t === 'create' ? makeCode() : String(m.code ?? '').toUpperCase().trim();
          if (m.t === 'create' && rooms.size >= LIMITS.maxRooms) return sendJson(ws, { t: 'error', error: 'The server is full right now. Try again soon.' });
          if (m.t === 'create') rooms.set(wanted, new Map());
          const r = rooms.get(wanted);
          if (!r) return sendJson(ws, { t: 'error', error: 'No room with that code.' });
          if (r.size >= MAX_PEERS) return sendJson(ws, { t: 'error', error: 'That room is full.' });
          code = wanted;
          room = r;
          self = { id: `p${nextId++}`, name: String(m.name || 'Player').slice(0, 24), ws };
          room.set(self.id, self);
          sendJson(ws, { t: 'welcome', code, selfId: self.id, peers: peerList() });
          for (const p of room.values()) if (p !== self) sendJson(p.ws, { t: 'peers', peers: peerList() });
        } else if (m.t === 'send' && room) {
          route(m.to, JSON.stringify({ t: 'msg', from: self.id, msg: m.msg }), false);
        }
      } catch {
        /* ignore malformed input */
      }
    });

    ws.on('close', () => {
      if (--ipState.open <= 0 && !ipState.recent.length) perIp.delete(ip);
      if (!room) return;
      room.delete(self.id);
      if (room.size === 0) rooms.delete(code);
      else for (const p of room.values()) sendJson(p.ws, { t: 'peers', peers: peerList() });
    });
  });

  return wss;
}

/**
 * Serves the relay at `path` on an existing HTTP(S) server (the Vite dev server or server/serve.mjs).
 * Only pages from the same host may connect, and each address gets a limited number of sockets.
 */
export function attachRelay(httpServer, path = '/relay') {
  const wss = createRelay();
  httpServer.on('upgrade', (req, socket, head) => {
    if ((req.url ?? '').split('?')[0] !== path) return;
    const reject = (status) => {
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    // Browsers always send Origin: other websites can't use this relay through their visitors.
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch {}
      if (host !== req.headers.host) return reject('403 Forbidden');
    }
    if (wss.clients.size >= LIMITS.maxConnections) return reject('503 Service Unavailable');
    const ip = clientIp(req);
    const st = perIp.get(ip) ?? { open: 0, recent: [] };
    const now = Date.now();
    st.recent = st.recent.filter((t) => now - t < 60000);
    if (st.open >= LIMITS.perIpConnections || st.recent.length >= LIMITS.perIpConnectsPerMinute) return reject('429 Too Many Requests');
    st.recent.push(now);
    perIp.set(ip, st);
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  // Forget quiet addresses.
  setInterval(() => {
    const now = Date.now();
    for (const [ip, st] of perIp) {
      st.recent = st.recent.filter((t) => now - t < 60000);
      if (!st.open && !st.recent.length) perIp.delete(ip);
    }
  }, 60000).unref();
  return wss;
}
