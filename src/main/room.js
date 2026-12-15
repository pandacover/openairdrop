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
  constructor({ node, prompt, changed }) {
    this.node = node;
    this.prompt = prompt;
    this.changed = changed;
    this.room = null;
    this.error = '';
  }

  devices() {
    return (this.room?.devices || []).map(d => ({
      ...d, id: 'qr-' + d.id, trusted: true, online: true, session: true,
    }));
  }

  state() {
    const room = this.room;
    if (!room) return { error: this.error };
    if (room instanceof Guest) return { role: 'guest', code: room.devices.length ? null : room.code };
    const invite = room.invite;
    return { role: 'host', address: room.address, qr: invite?.qr, expires: invite?.expires };
  }

  callbacks() {
    let transferId;
    const peer = id => {
      const device = this.devices().find(d => d.id === 'qr-' + id);
      if (!device) throw Error('Device disconnected');
      return { fp: device.id, name: device.name };
    };
    return {
      name: this.node.getName,
      approve: (name, sas, signal) => this.prompt('room-join', { name, sas }, signal),
      changed: this.changed,
      closed: () => {
        if (this.room instanceof Guest) this.error = 'Disconnected. Check the invite and ask the host to approve your device.';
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
    await room.send(deviceId.slice(3), { text, files: attachments }, options);
  }

  async action(action, value) {
    try {
      if (action === 'networks') return networks();
      if (this.busy) throw Error('Please wait for the current operation');
      this.error = '';
      const room = this.room;
      if (action === 'host') {
        if (!networks().some(n => n.address === value)) throw Error('Choose a local Wi-Fi or Ethernet network');
        if (room && (!(room instanceof Host) || room.members.size)) throw Error('End your current session first');
        this.busy = true;
        try {
          room?.close();
          const host = this.room = new Host(this.callbacks());
          try { await host.start(value); }
          catch (error) { host.close(); throw error; }
        } finally { this.busy = false; }
      } else if (action === 'join') {
        if (room) throw Error('End your current session first');
        const url = new URL(value);
        if (url.protocol !== 'http:' || !url.port || url.pathname !== '/' || url.search ||
            url.username || url.password || net.isIPv4(url.hostname) === false ||
            !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname) ||
            !/^#[0-9a-f]{64}\.[0-9a-f]{32}$/.test(url.hash)) throw Error('Paste a Beam invite link');
        const guest = this.room = new Guest(this.callbacks());
        const socket = new WebSocket('ws://' + url.host + '/room', {
          origin: url.origin, maxPayload: MAX_PACKET, handshakeTimeout: 8000, perMessageDeflate: false,
        });
        try { guest.connect(socket, url.hash.slice(1), this.node.getName()); }
        catch (error) {
          socket.on('error', () => {});
          socket.terminate();
          guest.close();
          throw error;
        }
      } else if (action === 'stop') {
        room?.close();
        this.error = '';
      } else if (room instanceof Host && action === 'drop') {
        room.drop(String(value).slice(3));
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
