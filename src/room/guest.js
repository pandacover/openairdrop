'use strict';

(function ({ Endpoint, Link, random, hex, proof, verify }) {
  class Guest extends Endpoint {
    constructor(callbacks) {
      super(callbacks);
      this.devices = [];
      this.code = String(parseInt(random().slice(0, 10), 16) % 1000000).padStart(6, '0');
    }

    connect(socket, fragment, name, identity, pinnedHost) {
      const [expected, token] = fragment.split('.');
      this.resuming = !!pinnedHost;
      if (!this.resuming && !/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid invite');
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      const timer = setTimeout(() => this.close(), this.resuming ? 12000 : 75000);
      socket.onclose = () => {
        clearTimeout(timer);
        this.close();
      };
      socket.onerror = () => this.close();
      let challenged = false;
      socket.onmessage = event => {
        if (this.closed) return;
        try {
          const packet = new Uint8Array(event.data);
          if (!challenged) {
            if (packet.length !== 144) throw Error('Invalid challenge');
            challenged = true;
            const challenge = hex(packet.subarray(0, 16));
            const host = this.host = hex(packet.subarray(16, 48));
            const signer = this.signer = hex(packet.subarray(48, 80));
            if ((this.resuming ? signer !== pinnedHost : host !== expected) ||
                !verify(signer, hex(packet.subarray(80)), proof('host', challenge, host))) {
              return this.close('mismatch');
            }
            this.links.set(host, new Link(this.keys, host));
            const join = this.links.get(host).seal({
              type: this.resuming ? 'resume' : 'join', challenge, name, token, code: this.code,
              signer: identity?.publicKey, signature: identity?.sign(proof('guest', challenge, host, this.id)),
            });
            join.set(this.keys.publicKey);
            socket.send(join);
            return;
          }
          const from = hex(packet.subarray(0, 32));
          const message = this.links.get(from).open(packet);
          if (from === this.host && message.header.type === 'disconnect') {
            return this.close(message.header.reason);
          }
          if (from === this.host && message.header.type === 'directory') {
            clearTimeout(timer);
            if (!this.devices.length && identity && message.header.remembered) this.callbacks.paired?.(this.signer);
            this.update(message.header.devices);
          } else {
            if (!this.devices.length) throw Error('Not admitted');
            this.receive(from, message).catch(() => this.close());
          }
        } catch { this.close(); }
      };
    }

    update(devices) {
      if (!Array.isArray(devices) || !devices.some(d => d.id === this.host) ||
          !devices.some(d => d.id === this.id) || devices.length > 17) throw Error('Invalid directory');
      for (const id of this.links.keys()) {
        if (!devices.some(d => d.id === id)) this.remove(id);
      }
      for (const d of devices) {
        if (typeof d.name !== 'string' || d.name.length > 64) throw Error('Invalid name');
        if (d.id !== this.id && !this.links.has(d.id)) this.links.set(d.id, new Link(this.keys, d.id));
      }
      this.devices = devices.filter(d => d.id !== this.id);
      this.callbacks.changed(this.devices);
    }

    transmit(_, packet) {
      if (this.socket.readyState !== 1 || this.socket.bufferedAmount > 2097152) {
        this.close();
        throw Error('Connection interrupted');
      }
      this.socket.send(packet);
    }

    close(reason) {
      if (this.closed) return;
      this.closed = true;
      super.close();
      this.socket?.close();
      this.devices = [];
      this.callbacks.closed(reason);
    }
  }

  if (typeof module === 'object') module.exports = { Guest };
  else window.BeamRoom.Guest = Guest;
})(typeof module === 'object' ? require('./protocol') : window.BeamRoom);
