'use strict';

// Shared by the Electron host, desktop guests and the browser client.
// Only the route (32-byte public key) is visible to the forwarding host.
(function (nacl) {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  const random = () => hex(nacl.randomBytes(16));
  const CHUNK = 256 * 1024;
  const LIMIT = 128 * 1024 * 1024;
  const MAX_PACKET = CHUNK + 8192;
  const keyBytes = id => {
    if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw Error('Invalid device key');
    return new Uint8Array(id.match(/../g).map(b => parseInt(b, 16)));
  };

  // Derive separate sending and receiving keys, binding both routing IDs.
  // Each connection creates a new key pair. Never admit a guest key twice.
  class Link {
    constructor(keys, id) {
      this.id = id;
      const other = keyBytes(id);
      const shared = nacl.scalarMult(keys.secretKey, other);
      if (!shared.some(Boolean) || id === hex(keys.publicKey)) throw Error('Invalid key');
      const derive = (a, b) => nacl.hash(new Uint8Array([...shared, ...a, ...b])).slice(0, 32);
      this.tx = derive(keys.publicKey, other);
      this.rx = derive(other, keys.publicKey);
      this.sent = this.received = 0;
    }

    seal(header, bytes = new Uint8Array()) {
      const json = encoder.encode(JSON.stringify(header));
      if (json.length > CHUNK || bytes.length > CHUNK) throw Error('Message is too large');
      const plain = new Uint8Array(8 + json.length + bytes.length);
      const view = new DataView(plain.buffer);
      view.setUint32(0, this.sent);
      view.setUint32(4, json.length);
      plain.set(json, 8);
      plain.set(bytes, 8 + json.length);
      const nonce = nacl.randomBytes(24);
      const cipher = nacl.secretbox(plain, nonce, this.tx);
      const packet = new Uint8Array(32 + 24 + cipher.length);
      if (packet.length > MAX_PACKET) throw Error('Message is too large');
      packet.set(keyBytes(this.id));
      packet.set(nonce, 32);
      packet.set(cipher, 56);
      this.sent++;
      return packet;
    }

    open(packet) {
      if (packet.length > MAX_PACKET || packet.length < 80) throw Error('Invalid packet');
      const plain = nacl.secretbox.open(packet.subarray(56), packet.subarray(32, 56), this.rx);
      if (!plain) throw Error('Authentication failed');
      const view = new DataView(plain.buffer, plain.byteOffset, plain.byteLength);
      if (view.getUint32(0) !== this.received) throw Error('Out of order');
      const offset = 8 + view.getUint32(4);
      if (offset > plain.length) throw Error('Invalid header');
      const header = JSON.parse(decoder.decode(plain.subarray(8, offset)));
      this.received++;
      return { header, bytes: plain.subarray(offset) };
    }
  }

  function validate({ files, text }) {
    if (!Array.isArray(files) || files.length > 64) throw Error('Send up to 64 files at a time');
    if (!Number.isSafeInteger(text) || text < 0 || text > 128 * 1024) throw Error('Message too long');
    if (!files.length && !text) throw Error('Nothing to send');
    let total = 0;
    for (const f of files) {
      if (typeof f.name !== 'string' || !f.name || f.name.length > 255 ||
          !Number.isSafeInteger(f.size) || f.size < 0) throw Error('Invalid file');
      total += f.size;
    }
    if (total > LIMIT) throw Error('Send up to 128 MiB at a time in a QR session');
    return total;
  }

  // Each chunk waits for an authenticated receipt, bounding queued data even
  // if a phone goes to sleep. One incoming batch per endpoint bounds RAM.
  class Endpoint {
    constructor(callbacks) {
      this.callbacks = callbacks;
      this.keys = nacl.box.keyPair();
      this.id = hex(this.keys.publicKey);
      this.links = new Map();
      this.pending = new Map();
      this.incoming = null;
    }

    remove(id) {
      this.links.delete(id);
      for (const wait of this.pending.values()) {
        if (wait.id === id) wait.finish(Error('Device disconnected'));
      }
      if (this.incoming?.id === id) this.cancelIncoming();
    }

    close() {
      for (const id of this.links.keys()) this.remove(id);
    }

    write(id, header, bytes) {
      const link = this.links.get(id);
      if (!link) throw Error('Device disconnected');
      this.transmit(id, link.seal(header, bytes));
    }

    async send(id, { text = '', files = [] }, { signal, onProgress } = {}) {
      const batch = random();
      const message = encoder.encode(text || '');
      const offer = { text: message.length, files: files.map(f => ({ name: f.name, size: f.size })) };
      const total = validate(offer);
      let sent = 0;
      const request = (type, data, bytes) => new Promise((resolve, reject) => {
        const ack = random();
        const abort = () => finish(Error('Cancelled'));
        const timer = setTimeout(() => finish(Error('Device stopped responding')), type === 'offer' ? 65000 : 30000);
        const finish = error => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          this.pending.delete(ack);
          if (error) reject(error);
          else resolve();
        };
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });
        this.pending.set(ack, { id, finish });
        try { this.write(id, { type, batch, ack, ...data }, bytes); }
        catch (error) { finish(error); }
      });
      try {
        onProgress?.({ sent, total });
        await request('offer', offer);
        for (const file of files) {
          for (let pos = 0; pos < file.size; pos += CHUNK) {
            const bytes = new Uint8Array(await file.slice(pos, pos + CHUNK).arrayBuffer());
            await request('chunk', {}, bytes);
            sent += bytes.length;
            onProgress?.({ sent, total });
          }
        }
        await request('done', {}, message);
      } catch (error) {
        try { this.write(id, { type: 'cancel', batch }); } catch {}
        throw error;
      }
    }

    cancelIncoming() {
      const transfer = this.incoming;
      if (!transfer) return;
      this.incoming = null;
      clearTimeout(transfer.timer);
      transfer.controller.abort();
    }

    async receive(id, { header: h, bytes }) {
      if (h.type === 'ack') {
        const wait = this.pending.get(h.ack);
        if (wait?.id === id) wait.finish(h.ok === true ? null : Error('Transfer declined or failed'));
        return;
      }
      const matches = () => this.incoming?.id === id && this.incoming.batch === h.batch;
      if (h.type === 'cancel') {
        if (matches()) this.cancelIncoming();
        return;
      }
      if (typeof h.ack !== 'string' || typeof h.batch !== 'string' ||
          !/^[a-f0-9]{32}$/.test(h.ack) || !/^[a-f0-9]{32}$/.test(h.batch)) throw Error('Invalid request');
      const reply = ok => this.write(id, { type: 'ack', ack: h.ack, ok });
      if (h.type === 'offer') {
        if (this.incoming) return reply(false);
        const total = validate(h);
        const controller = new AbortController();
        const t = this.incoming = { id, batch: h.batch, files: h.files, text: h.text,
          controller, parts: [], size: 0, total, ready: false, index: 0, remaining: 0 };
        t.timer = setTimeout(() => {
          this.cancelIncoming();
          try { reply(false); } catch {}
        }, 60000);
        const allowed = await this.callbacks.offer(id, h, total, controller.signal).catch(() => false);
        if (this.incoming !== t) return;
        if (!allowed) {
          this.cancelIncoming();
          return reply(false);
        }
        t.ready = true;
      } else {
        if (!matches() || !this.incoming.ready) return reply(false);
        const t = this.incoming;
        if (h.type === 'chunk') {
          if (bytes.length !== Math.min(CHUNK, t.remaining) || !bytes.length) throw Error('Invalid chunk');
          t.parts.push(bytes);
          t.size += bytes.length;
          t.remaining -= bytes.length;
        } else if (h.type === 'done' && t.size === t.total && bytes.length === t.text) {
          clearTimeout(t.timer);
          t.ready = false;
          const blob = new Blob(t.parts);
          let pos = 0;
          const files = t.files.map(f => {
            const start = pos;
            pos += f.size;
            return { name: f.name, size: f.size, blob: blob.slice(start, pos) };
          });
          let saved = false;
          try {
            await this.callbacks.received(id, { text: decoder.decode(bytes), files });
            saved = true;
          } catch {
            // Report a failed save without tearing down unrelated transfers.
          } finally {
            if (this.incoming === t) {
              this.incoming = null;
              reply(saved);
            }
          }
          return;
        } else throw Error('Invalid transfer');
      }
      const t = this.incoming;
      while (!t.remaining && t.index < t.files.length) t.remaining = t.files[t.index++].size;
      clearTimeout(t.timer);
      t.timer = setTimeout(() => this.cancelIncoming(), 35000);
      this.callbacks.progress?.(id, t.size, t.total);
      reply(true);
    }
  }

  // Sign only domain-separated QR handshakes, never arbitrary network bytes.
  const proof = (role, challenge, host, guest = '') =>
    encoder.encode(['Beam-QR-v2', role, challenge, host, guest].join(':'));
  function verify(publicKey, signature, message) {
    if (!/^[a-f0-9]{128}$/.test(signature)) return false;
    const bytes = new Uint8Array(signature.match(/../g).map(b => parseInt(b, 16)));
    return nacl.sign.detached.verify(message, bytes, keyBytes(publicKey));
  }
  const api = { Link, Endpoint, hex, keyBytes, random, proof, verify, MAX_PACKET, LIMIT };
  if (typeof module === 'object') module.exports = api;
  else window.BeamRoom = api;
})(typeof module === 'object' ? require('tweetnacl') : window.nacl);
