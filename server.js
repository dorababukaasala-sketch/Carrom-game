// Carrom online server: serves index.html and relays game messages between
// players in the same room over WebSocket (/ws). No dependencies (Node 18+).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const MAXP = 16 * 1024, MAXROOM = 6, TOPICS = new Set(['shot', 'sync', 'rematch']);
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') { res.writeHead(200); res.end('ok'); return; }
  if (url === '/' || url === '/index.html') {
    fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); res.end('index.html missing'); return; }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  res.writeHead(404); res.end('Not found');
});

const rooms = new Map();   // code -> { members:Set<client> }
const clients = new Set();

function frame(str) {
  const p = Buffer.from(str), n = p.length;
  let h;
  if (n < 126) h = Buffer.from([0x81, n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x81; h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x81; h[1] = 127; h.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([h, p]);
}
function send(c, o) { if (c.open && !c.sock.destroyed) c.sock.write(frame(JSON.stringify(o))); }

function peers(r) {
  const list = [...r.members].map(c => ({ id: c.id, presence: c.presence || {} }));
  for (const c of r.members) send(c, { t: 'peers', list });
}
function leave(c) {
  if (!c.room) return;
  const r = rooms.get(c.room);
  c.room = null;
  if (!r) return;
  r.members.delete(c);
  if (r.members.size === 0) { for (const [k, v] of rooms) if (v === r) rooms.delete(k); }
  else peers(r);
}
function drop(c) { leave(c); c.open = false; clients.delete(c); }
function close(c) {
  if (c.open) { c.open = false; try { c.sock.write(Buffer.from([0x88, 0x00])); c.sock.end(); } catch (e) {} }
  drop(c);
}

function handle(c, s) {
  if (c.tokens < 1) return;
  c.tokens--;
  let m; try { m = JSON.parse(s); } catch (e) { return; }
  if (!m || typeof m !== 'object') return;
  if (m.t === 'join') {
    const code = String(m.room || '').toLowerCase();
    if (!/^[a-z0-9]{3,8}$/.test(code)) { send(c, { t: 'error', code: 'bad_code' }); return; }
    leave(c);
    let r = rooms.get(code);
    if (!r) { r = { members: new Set() }; rooms.set(code, r); }
    if (r.members.size >= MAXROOM) { send(c, { t: 'error', code: 'room_full' }); return; }
    r.members.add(c); c.room = code; c.presence = null;
    send(c, { t: 'joined' });
    peers(r);
  } else if (!c.room) {
    return;
  } else if (m.t === 'presence') {
    const p = m.p;
    if (p && typeof p === 'object') {
      c.presence = { id: String(p.id || '').slice(0, 16), t: Number(p.t) || 0 };
      peers(rooms.get(c.room));
    }
  } else if (m.t === 'emit') {
    if (!TOPICS.has(m.topic)) return;
    const r = rooms.get(c.room);
    if (!r) return;
    for (const o of r.members) if (o !== c) send(o, { t: 'msg', topic: m.topic, data: m.data, peer: c.id });
  }
}

function parse(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = b[0] & 128, op = b[0] & 15, masked = b[1] & 128;
    let len = b[1] & 127, off = 2;
    if (!masked) { close(c); return; }
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (b.length < 10) return;
      const big = b.readBigUInt64BE(2);
      if (big > BigInt(MAXP)) { close(c); return; }
      len = Number(big); off = 10;
    }
    if (len > MAXP) { close(c); return; }
    if (b.length < off + 4 + len) return;
    const mask = b.subarray(off, off + 4);
    const pl = Buffer.from(b.subarray(off + 4, off + 4 + len));
    for (let i = 0; i < len; i++) pl[i] ^= mask[i & 3];
    c.buf = b.subarray(off + 4 + len);
    c.alive = true;
    if (op === 8) { close(c); return; }
    if (op === 9) { if (pl.length <= 125) c.sock.write(Buffer.concat([Buffer.from([0x8a, pl.length]), pl])); continue; }
    if (op === 10) continue;
    if (op === 1 || op === 0) {
      if (op === 1) c.frag = [];
      c.frag.push(pl);
      if (c.frag.reduce((a, x) => a + x.length, 0) > MAXP) { close(c); return; }
      if (fin) { const s = Buffer.concat(c.frag).toString(); c.frag = []; handle(c, s); }
    }
  }
}

server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (req.url.split('?')[0] !== '/ws' || String(req.headers.upgrade).toLowerCase() !== 'websocket' || !key) { sock.destroy(); return; }
  if (ORIGINS.length && !ORIGINS.includes(req.headers.origin)) {
    sock.write('HTTP/1.1 403 Forbidden\r\n\r\n'); sock.destroy(); return;
  }
  const acc = crypto.createHash('sha1').update(key + GUID).digest('base64');
  sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  const c = { sock, open: true, id: crypto.randomBytes(6).toString('hex'), room: null, presence: null, buf: Buffer.alloc(0), frag: [], alive: true, tokens: 40 };
  clients.add(c);
  send(c, { t: 'hello', id: c.id });
  sock.on('data', d => { c.buf = Buffer.concat([c.buf, d]); if (c.buf.length > MAXP * 2) { close(c); return; } parse(c); });
  sock.on('close', () => drop(c));
  sock.on('error', () => drop(c));
});

setInterval(() => { for (const c of clients) c.tokens = 40; }, 1000);          // rate limit refill
setInterval(() => {                                                            // heartbeat
  for (const c of [...clients]) {
    if (!c.alive) { close(c); continue; }
    c.alive = false;
    try { c.sock.write(Buffer.from([0x89, 0x00])); } catch (e) {}
  }
}, 30000);

server.listen(PORT, () => console.log('Carrom online server listening on port ' + PORT));
