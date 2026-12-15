'use strict';

const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const { Endpoint, Link, hex, keyBytes, random, proof, verify, MAX_PACKET } = require('./protocol');
const { generateIdentity } = require('../core/identity');

function networks() {
  const result = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const { address, family, internal } of list || []) {
      if (internal || family !== 'IPv4' || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address)) continue;
      const rank = /wi-?fi|wlan|^en0$/i.test(name) ? 0 : /virtual|vEthernet|vpn|docker/i.test(name) ? 2 : 1;
      result.push({ address, name, rank });
    }
  }
  return result.sort((a, b) => a.rank - b.rank);
}

// Only these assets can be requested. The invite secret stays in the URL
// fragment and is sent only inside the authenticated join message.
function clientAssets() {
  const files = new Map();
  for (const file of ['index.html', 'mobile.css', 'mobile.js', 'protocol.js', 'guest.js', 'nacl.js']) {
    const source = file === 'nacl.js' ? require.resolve('tweetnacl/nacl-fast.min.js') : path.join(__dirname, file);
    const type = file.endsWith('html') ? 'text/html' : file.endsWith('css') ? 'text/css' : 'text/javascript';
    files.set(file === 'index.html' ? '/' : '/' + file, { type, body: fs.readFileSync(source) });
  }
  return files;
}

class Host extends Endpoint {
  constructor(callbacks) {
    super(callbacks);
    this.identity = callbacks.identity || generateIdentity();
    this.saved = callbacks.saved || {};
    this.members = new Map();
    this.used = new Set();
    this.devices = [];
  }

  async start(address, port = 0, invite = true) {
    const assets = clientAssets();
    const server = this.server = http.createServer((req, res) => {
      const file = assets.get(req.url);
      if (req.method !== 'GET' || req.headers.host !== this.authority || !file) return res.writeHead(404).end();
      res.writeHead(200, {
        'Content-Type': file.type + '; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src ws://" + this.authority +
          "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(file.body);
    });
    server.maxConnections = 64;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, address, resolve);
    });
    this.address = address;
    this.authority = address + ':' + server.address().port;
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PACKET, perMessageDeflate: false });
    server.on('upgrade', (req, socket, head) => {
      const v2 = req.url === '/room/v2';
      if ((!v2 && req.url !== '/room') || req.headers.host !== this.authority ||
          req.headers.origin !== 'http://' + this.authority || this.wss.clients.size >= 20 ||
          (!v2 && !this.invite)) return socket.destroy();
      this.wss.handleUpgrade(req, socket, head, ws => this.accept(ws, v2));
    });
    this.heartbeat = setInterval(() => {
      for (const socket of this.wss.clients) {
        if (!socket.alive) socket.terminate();
        else {
          socket.alive = false;
          socket.ping();
        }
      }
    }, 15000);
    if (invite) return this.renew();
  }

  async renew() {
    const token = random();
    const url = 'http://' + this.authority + '/#' + this.id + '.' + token;
    const qr = await QRCode.toDataURL(url, { scale: 6, margin: 4 });
    clearTimeout(this.expiry);
    this.invite = { url, token, expires: Date.now() + 300000, qr };
    this.expiry = setTimeout(() => {
      this.invite = null;
      this.callbacks.changed(this.devices);
      this.closeIfIdle();
    }, 300000);
    return this.invite;
  }

  closeIfIdle() {
    if (!this.members.size && !this.invite && !Object.keys(this.saved).length) this.close();
  }

  accept(ws, v2) {
    const challenge = crypto.randomBytes(16);
    const controller = new AbortController();
    let id, pending = false;
    let timer = setTimeout(() => ws.terminate(), 10000);
    ws.alive = true;
    ws.on('pong', () => { ws.alive = true; });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      clearTimeout(timer);
      controller.abort();
      if (this.members.get(id)?.ws === ws) this.drop(id);
    });
    ws.on('message', (packet, binary) => {
      try {
        if (!binary || packet.length < 80 || pending) throw Error('Invalid packet');
        const route = hex(packet.subarray(0, 32));
        if (!id) {
          if (packet.length > 2048 || this.used.has(route)) throw Error('Invalid join');
          const link = new Link(this.keys, route);
          const { header: h } = link.open(packet);
          const resume = h.type === 'resume';
          if ((!resume && (h.type !== 'join' || !this.invite || Date.now() >= this.invite.expires || h.token !== this.invite.token)) ||
              h.challenge !== hex(challenge) || typeof h.name !== 'string' ||
              !h.name.trim() || h.name.length > 64 || typeof h.code !== 'string' ||
              !/^\d{6}$/.test(h.code)) throw Error('Invalid invite');
          const name = h.name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '').trim();
          if (!name) throw Error('Invalid name');
          const signer = v2 && h.signer;
          if (signer && !verify(signer, h.signature, proof('guest', h.challenge, this.id, route))) throw Error('Invalid proof');
          const saved = signer && this.saved[signer];
          const refuse = reason => {
            const response = link.seal({ type: 'disconnect', reason });
            response.set(this.keys.publicKey);
            ws.send(response);
            ws.close();
          };
          if (resume && !saved) return refuse('revoked');
          this.used.add(route);
          pending = true;
          clearTimeout(timer);
          timer = setTimeout(() => ws.terminate(), 65000);
          const invite = this.invite;
          const decision = resume ? Promise.resolve('remember') :
            this.callbacks.approve(name, h.code, controller.signal, !!signer);
          decision.then(ok => {
            if (this.closed || ws.readyState !== 1) return;
            if (!ok || (!resume && (this.invite !== invite || Date.now() >= invite.expires))) return refuse('declined');
            if (resume && this.saved[signer] !== saved) return refuse('revoked');
            const remember = signer && ok === 'remember';
            const existing = remember && [...this.members].find(([, member]) => member.signer === signer);
            if (existing) this.drop(existing[0], 'replaced');
            if (this.members.size >= 16) return refuse('full');
            if (remember && !resume) {
              this.saved[signer] = { id: this.saved[signer]?.id || random(), name };
              this.callbacks.persist();
            }
            clearTimeout(timer);
            pending = false;
            id = route;
            this.links.set(id, link);
            this.members.set(id, { ws, name: resume ? saved.name : name, signer: remember ? signer : null });
            this.publish();
          }).catch(() => ws.terminate());
          return;
        }
        if (this.members.get(id)?.ws !== ws) throw Error('Removed');
        if (route === this.id) {
          this.receive(id, this.links.get(id).open(packet)).catch(() => ws.terminate());
        } else if (route !== id && this.members.has(route)) {
          // Replace destination with the authenticated sender, never a claimed ID.
          packet.set(keyBytes(id));
          this.forward(route, packet);
        }
      } catch { ws.terminate(); }
    });
    if (v2) {
      const signature = crypto.sign(null, proof('host', hex(challenge), this.id), this.identity.privateKey);
      ws.send(Buffer.concat([challenge, this.keys.publicKey, this.identity.pub, signature]));
    } else ws.send(challenge);
  }

  publish() {
    const names = new Set([this.callbacks.name()]);
    this.devices = Array.from(this.members, ([id, member]) => {
      let name = member.name;
      for (let i = 2; names.has(name); i++) name = member.name.slice(0, 59) + ' (' + i + ')';
      names.add(name);
      return { id, name, stable: this.saved[member.signer]?.id };
    });
    const devices = [{ id: this.id, name: this.callbacks.name() }, ...this.devices];
    for (const { id, stable } of this.devices) this.write(id, { type: 'directory', devices, remembered: !!stable });
    this.callbacks.changed(this.devices);
  }

  transmit(id, packet) {
    packet.set(this.keys.publicKey);
    this.forward(id, packet);
  }

  forward(id, packet) {
    const ws = this.members.get(id)?.ws;
    if (!ws || ws.readyState !== 1 || ws.bufferedAmount > 2097152) {
      ws?.terminate();
      return;
    }
    ws.send(packet);
  }

  forget(stable) {
    const entry = Object.entries(this.saved).find(([, d]) => d.id === stable);
    if (!entry) return;
    delete this.saved[entry[0]];
    this.callbacks.persist();
    for (const [id, member] of this.members) {
      if (member.signer === entry[0]) this.drop(id, 'revoked');
    }
    this.closeIfIdle();
  }

  drop(id, reason) {
    const member = this.members.get(id);
    if (!member) return;
    if (reason && member.ws.readyState === 1) {
      this.write(id, { type: 'disconnect', reason });
      member.ws.close();
    } else member.ws.terminate();
    this.members.delete(id);
    this.remove(id);
    this.publish();
    this.closeIfIdle();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.invite = null;
    clearInterval(this.heartbeat);
    clearTimeout(this.expiry);
    this.members.clear();
    for (const ws of this.wss?.clients || []) ws.terminate();
    this.wss?.close();
    this.server?.close();
    this.server?.closeAllConnections();
    super.close();
    this.callbacks.closed();
  }
}

module.exports = { Host, networks };
