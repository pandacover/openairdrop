'use strict';

(function ({ Endpoint, Link, random, hex }) {
  class Guest extends Endpoint {
    constructor(callbacks) {
      super(callbacks);
      this.devices = [];
      this.code = String(parseInt(random().slice(0, 10), 16) % 1000000).padStart(6, '0');
    }

    connect(socket, fragment, name) {
      const [host, token] = fragment.split('.');
      if (!/^[a-f0-9]{32}$/.test(token)) throw Error('Invalid invite');
      this.host = host;
      this.links.set(host, new Link(this.keys, host));
      this.socket = socket;
      socket.binaryType = 'arraybuffer';
      const timer = setTimeout(() => this.close(), 75000);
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
            if (packet.length !== 16) throw Error('Invalid challenge');
            challenged = true;
            const join = this.links.get(host).seal({ type: 'join', challenge: hex(packet), name, token, code: this.code });
            join.set(this.keys.publicKey);
            socket.send(join);
            return;
          }
          const from = hex(packet.subarray(0, 32));
          const message = this.links.get(from).open(packet);
          if (from === host && message.header.type === 'directory') {
            clearTimeout(timer);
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

    close() {
      if (this.closed) return;
      this.closed = true;
      super.close();
      this.socket?.close();
      this.devices = [];
      this.callbacks.closed();
    }
  }

  if (typeof module === 'object') module.exports = { Guest };
  else window.BeamRoom.Guest = Guest;
})(typeof module === 'object' ? require('./protocol') : window.BeamRoom);
