'use strict';

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const crypto = require('node:crypto');
const { WebSocket } = require('ws');
const { Host, networks } = require('../room/host');
const { Guest } = require('../room/guest');
const { MAX_PACKET } = require('../room/protocol');
const { sanitizeFileName, reserveUniquePath } = require('../core/files');

class RoomManager {
  constructor({ node, prompt, changed, store }) {
    this.node = node;
    this.prompt = prompt;
    this.changed = changed;
    this.store = store;
    this.data = store?.data || {};
    this.room = null;
    this.error = '';
    this.delay = 1000;
  }

  // Never use a signing key as a transfer route. Each transport gets fresh
  // keys while the sidebar follows a remembered peer across reconnects.
  deviceId(d) {
    if (this.room instanceof Guest && d.id === this.room.host) return 'qr-host-' + this.room.signer;
    return 'qr-' + (d.stable || d.id);
  }

  devices() {
    const devices = new Map();
    const add = (id, name, online, remembered) =>
      devices.set(id, { id, name, online, remembered, session: true, trusted: true });
    if (this.room instanceof Host || (!this.room && this.data.active !== 'guest')) {
      for (const d of Object.values(this.data.host?.saved || {})) add('qr-' + d.id, d.name, false, true);
    }
    if (this.data.active === 'guest' && this.data.guest) {
      add('qr-host-' + this.data.guest.signer, this.data.guest.name, false, true);
    }
    for (const d of this.room?.devices || []) {
      const id = this.deviceId(d);
      add(id, d.name, true, devices.has(id));
    }
    return [...devices.values()];
  }

  state() {
    const room = this.room;
    const info = { error: this.error, savedHost: this.data.guest?.name, address: this.data.host?.address };
    if (room instanceof Guest || this.data.active === 'guest') {
      const waiting = !room?.devices.length;
      const reconnecting = waiting && this.data.active === 'guest';
      return { ...info, role: 'guest', reconnecting, code: waiting && !reconnecting ? room?.code : null };
    }
    if (!room) return { ...info, retrying: this.data.active === 'host' };
    return { ...info, role: 'host', address: room.address, qr: room.invite?.qr, expires: room.invite?.expires,
      origin: room.authority ? 'http://' + room.authority + '/' : '' };
  }

  callbacks() {
    let transferId;
    const peer = id => {
      const device = this.room?.devices.find(d => d.id === id);
      if (!device) throw Error('Device disconnected');
      return { fp: this.deviceId(device), name: device.name };
    };
    return {
      name: this.node.getName,
      identity: this.node.identity,
      approve: (name, sas, signal, canRemember) => this.prompt('room-join', { name, sas, canRemember }, signal),
      changed: this.changed,
      closed: () => {
        this.room = null;
        this.changed();
      },
      offer: async (id, { files, text }, total, signal) => {
        const from = peer(id);
        const safe = files.map(f => ({ name: sanitizeFileName(f.name), size: f.size }));
        const allowed = await this.prompt('offer', { name: from.name + ' (QR session)', files: safe, text: !!text, total }, signal);
        if (!allowed || signal.aborted) return false;
        transferId = crypto.randomUUID();
        const current = transferId;
        this.node.emit('incoming-start', { transferId, peer: from, files: safe.map(f => f.name), total });
        signal.addEventListener('abort', () => {
          this.node.emit('incoming-error', { transferId: current, error: 'Transfer interrupted' });
        }, { once: true });
        return true;
      },
      progress: (_, received, total) => this.node.emit('incoming-progress', { transferId, received, total }),
      received: async (id, { text, files }) => {
        const from = peer(id);
        const current = transferId;
        const saved = [];
        try {
          const dir = this.node.getDownloadDir();
          if (files.length) await fs.promises.mkdir(dir, { recursive: true });
          for (const f of files) {
            const dest = await reserveUniquePath(dir, sanitizeFileName(f.name));
            try {
              await fs.promises.writeFile(dest, f.blob.stream());
            } catch (e) {
              await fs.promises.unlink(dest).catch(() => {});
              throw e;
            }
            const info = { peer: from, path: dest, name: path.basename(dest), size: f.size };
            saved.push(info);
            this.node.emit('file', info);
          }
          if (text) this.node.emit('text', { peer: from, text });
          this.node.emit('incoming-done', { transferId: current, peer: from, files: saved });
        } catch (e) {
          this.node.emit('incoming-error', { transferId: current, error: e.message });
          throw e;
        }
      },
    };
  }

  async send(deviceId, { text, files }, options) {
    const room = this.room;
    const attachments = await Promise.all(files.map(async file => {
      const blob = await fs.openAsBlob(file);
      return { name: path.basename(file), size: blob.size, slice: (a, b) => blob.slice(a, b) };
    }));
    if (!room || room !== this.room) throw Error('Device is offline');
    const recipient = room.devices.find(d => this.deviceId(d) === deviceId);
    if (!recipient) throw Error('Device is offline');
    await room.send(recipient.id, { text, files: attachments }, options);
  }


  async startHost(address, invite) {
    if (!networks().some(n => n.address === address)) throw Error('Waiting for the saved Wi-Fi or Ethernet address');
    const previous = this.data.host;
    const saved = previous?.saved || {};
    const host = this.room = new Host({
      ...this.callbacks(), saved,
      persist: () => {
        this.data.host = { address, port: host.server.address().port, saved };
        this.data.active = Object.keys(saved).length ? 'host' : null;
        this.store.flush();
      },
    });
    try {
      await host.start(address, previous?.port || 0, invite);
      this.error = '';
      this.delay = 1000;
      if (previous && address !== previous.address) host.callbacks.persist();
    } catch (e) {
      host.close();
      throw e;
    }
  }

  connect(origin, fragment, signer) {
    const url = new URL(origin);
    if (url.protocol !== 'http:' || !url.port || url.pathname !== '/' || url.search || url.username ||
        url.password || !net.isIPv4(url.hostname) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname) ||
        (!signer && !/^[0-9a-f]{64}\.[0-9a-f]{32}$/.test(fragment))) throw Error('Paste a Beam invite link');
    const guest = this.room = new Guest({
      ...this.callbacks(),
      paired: key => {
        this.data.guest = { origin: url.origin, signer: key, name: this.data.guest?.name || url.host };
        this.data.active = 'guest';
      },
      changed: devices => {
        this.error = '';
        this.delay = 1000;
        if (this.data.active === 'guest') {
          this.data.guest.name = devices.find(d => d.id === guest.host).name;
          this.store.flush();
        }
        this.changed();
      },
      closed: reason => {
        if (this.room !== guest) return;
        this.room = null;
        if (reason === 'revoked' || reason === 'mismatch' || reason === 'replaced') {
          if (reason === 'revoked') delete this.data.guest;
          this.data.active = null;
          this.store.flush();
        }
        if (this.data.active === 'guest') this.retry();
        else this.error = reason === 'revoked' ? 'Access revoked. Join with a new invitation.' :
          reason === 'mismatch' ? 'Host identity changed. Check the host and use a new invitation.' :
          'Disconnected. Check the invite and ask the host to approve your device.';
        this.changed();
      },
    });
    const socket = new WebSocket('ws://' + url.host + '/room/v2', {
      origin: url.origin, maxPayload: MAX_PACKET, handshakeTimeout: 8000, perMessageDeflate: false,
    });
    const identity = this.node.identity;
    guest.connect(socket, fragment, this.node.getName(), {
      publicKey: identity.pub.toString('hex'),
      sign: bytes => crypto.sign(null, bytes, identity.privateKey).toString('hex'),
    }, signer);
  }

  retry() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.restore(), this.delay);
    this.delay = Math.min(this.delay * 2, 30000);
  }

  async restore() {
    if (this.room || !this.data.active) return;
    try {
      if (this.data.active === 'guest') this.connect(this.data.guest.origin, '', this.data.guest.signer);
      else await this.startHost(this.data.host.address, false);
    } catch (e) {
      this.error = e.message;
      this.retry();
    }
    this.changed();
  }

  stop() {
    clearTimeout(this.timer);
    this.data.active = null;
    this.store.flush();
    this.room?.close();
    this.error = '';
  }

  async action(action, value) {
    try {
      if (action === 'networks') return networks();
      if (this.busy) throw Error('Please wait for the current operation');
      this.error = '';
      const room = this.room;
      if (action === 'host') {
        if (room || this.data.active) throw Error('End your current session first');
        this.busy = true;
        try { await this.startHost(value, true); }
        finally { this.busy = false; }
      } else if (action === 'join') {
        if (room || this.data.active) throw Error('End your current session first');
        const url = new URL(value);
        this.connect(url.href, url.hash.slice(1));
      } else if (action === 'resume' && !room && this.data.guest) {
        this.data.active = 'guest';
        this.store.flush();
        await this.restore();
      } else if (action === 'forget-host' && !(room instanceof Host)) {
        delete this.data.guest;
        this.stop();
      } else if (action === 'stop') {
        this.stop();
      } else if (action === 'drop' && !(room instanceof Guest)) {
        const id = String(value).slice(3);
        if (room) {
          if (room.members.has(id)) room.drop(id, 'revoked');
          else room.forget(id);
        } else {
          const saved = this.data.host?.saved || {};
          for (const key of Object.keys(saved)) if (saved[key].id === id) delete saved[key];
          if (!Object.keys(saved).length) this.data.active = null;
          this.store.flush();
        }
      } else if (room instanceof Host && action === 'renew') {
        await room.renew();
      } else throw Error('Session unavailable');
      this.changed();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }
}

module.exports = { RoomManager };
