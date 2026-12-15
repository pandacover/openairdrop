'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Endpoint, Link, LIMIT } = require('../src/room/protocol');
const { Host } = require('../src/room/host');
const { Guest } = require('../src/room/guest');
const { WebSocket } = require('ws');
const nacl = require('tweetnacl');
const { hex } = require('../src/room/protocol');
const { RoomManager } = require('../src/main/room');

function endpoints(callbacks) {
  const a = new Endpoint({});
  const b = new Endpoint(callbacks);
  for (const [from, to] of [[a, b], [b, a]]) {
    from.links.set(to.id, new Link(from.keys, to.id));
    from.transmit = (id, packet) => {
      assert.equal(id, to.id);
      const message = to.links.get(from.id).open(packet);
      queueMicrotask(() => to.receive(from.id, message));
    };
  }
  return { a, b };
}

test('QR packets authenticate sender and recipient, sequence and contents', () => {
  const { a, b } = endpoints({});
  const c = new Endpoint({});
  const packet = a.links.get(b.id).seal({ type: 'offer', name: 'private filename' });
  const receiver = b.links.get(a.id);
  assert.ok(!Buffer.from(packet).includes('private filename'));
  assert.throws(() => new Link(c.keys, a.id).open(packet), /Authentication/);
  assert.throws(() => a.links.get(b.id).open(packet), /Authentication/);
  const edited = packet.slice();
  edited[edited.length - 1] ^= 1;
  assert.throws(() => receiver.open(edited), /Authentication/);
  assert.equal(receiver.open(packet).header.name, 'private filename');
  assert.throws(() => receiver.open(packet), /order/);
  assert.throws(() => new Link(a.keys, '0'.repeat(64)), /Invalid key/);
});

test('QR batches handle empty files, several chunks, Unicode and an interrupted save', async () => {
  let result, fail = true;
  const { a, b } = endpoints({
    offer: async (_, h) => {
      assert.equal(h.text, Buffer.byteLength('🌼'));
      return true;
    },
    received: async (_, batch) => {
      if (fail) throw Error('no disk space');
      result = batch;
    },
  });
  const batch = { text: '🌼', files: [
    new File([], 'empty'), new File(['x'.repeat(600001)], 'large'), new File(['end'], 'last'),
  ] };
  await assert.rejects(a.send(b.id, batch), /failed/);
  fail = false;
  await a.send(b.id, batch);
  assert.equal(result.text, '🌼');
  assert.equal(await result.files[0].blob.text(), '');
  assert.equal(await result.files[1].blob.text(), 'x'.repeat(600001));
  assert.equal(await result.files[2].blob.text(), 'end');
  assert.equal(b.incoming, null);
});

test('oversized requests fail before sending and cancellation dismisses approval', async () => {
  let abort;
  const { a, b } = endpoints({
    offer: async (_, h, total, signal) => {
      abort = signal;
      return new Promise(resolve => signal.addEventListener('abort', () => resolve(false)));
    },
  });
  await assert.rejects(a.send(b.id, { files: [{ name: 'big', size: LIMIT + 1 }] }), /128 MiB/);
  assert.equal(a.links.get(b.id).sent, 0);
  const controller = new AbortController();
  const sending = a.send(b.id, { text: 'private' }, { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(sending, /Cancelled/);
  assert.equal(abort.aborted, true);
  assert.equal(b.incoming, null);
  assert.equal(a.pending.size, 0);
});

test('HTTP host serves only client assets and never embeds the invite secret', async t => {
  const host = new Host({ closed() {} });
  t.after(() => host.close());
  const invite = await host.start('127.0.0.1');
  const response = await fetch(invite.url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.ok(!(await response.text()).includes(invite.token));
  assert.equal((await fetch(new URL('/host.js', invite.url))).status, 404);
  assert.equal((await fetch(invite.url, { method: 'POST' })).status, 404);
  assert.notEqual((await host.renew()).token, invite.token);
});

test('remembered devices must prove possession of the enrolled key on every new connection', { timeout: 10000 }, async t => {
  const saved = {};
  let prompts = 0;
  const host = new Host({
    saved, name: () => 'Host', changed() {}, closed() {}, persist() {},
    approve: async () => { prompts++; return prompts === 1 ? 'remember' : true; },
  });
  t.after(() => host.close());
  const invite = await host.start('127.0.0.1');
  const { origin, hash } = new URL(invite.url);
  const identity = nacl.sign.keyPair();
  const key = hex(identity.publicKey);
  const hostKey = hex(host.identity.pub);
  let previous;
  function connect({ pin = hostKey, sign = message => hex(nacl.sign.detached(message, identity.secretKey)) } = {}) {
    return new Promise(resolve => {
      const guest = new Guest({
        paired: signer => { guest.pinned = signer; },
        closed: reason => resolve({ error: reason || 'closed' }),
        changed: () => resolve({ guest }),
      });
      t.after(() => guest.close());
      const socket = new WebSocket('ws://' + host.authority + '/room/v2', { origin });
      guest.connect(socket, pin ? '' : hash.slice(1), 'Phone', { publicKey: key, sign }, pin);
    });
  }
  const first = await connect({ pin: null, sign: msg => {
    previous = hex(nacl.sign.detached(msg, identity.secretKey));
    return previous;
  } });
  assert.equal(first.guest.pinned, hostKey);
  const stable = saved[key].id;
  first.guest.close();
  const temporary = await connect({ pin: null });
  assert.equal(temporary.guest.pinned, undefined);
  temporary.guest.close();
  host.invite = null;
  assert.equal((await connect({ sign: () => previous })).error, 'closed');
  assert.equal((await connect({ pin: 'a'.repeat(64) })).error, 'mismatch');
  const resumed = await connect();
  assert.equal(resumed.guest.pinned, hostKey);
  assert.notEqual(resumed.guest.id, first.guest.id);
  assert.equal(saved[key].id, stable);
  assert.equal(prompts, 2);
  // Leave an invite active so an unknown browser can still contact the host.
  await host.renew();
  host.forget(stable);
  assert.equal((await connect()).error, 'revoked');
  assert.equal(Object.keys(saved).length, 0);
  assert.equal(prompts, 2);
});

test('desktop only joins Beam links on a private address', async () => {
  const rooms = new RoomManager({});
  for (const host of ['example.org', '127.0.0.1', '8.8.8.8', '169.254.0.1', '10.0.0.1.evil.test']) {
    const url = 'http://' + host + ':3001/#' + '1'.repeat(64) + '.' + '2'.repeat(32);
    assert.equal((await rooms.action('join', url)).ok, false);
    assert.equal(rooms.room, null);
  }
});
