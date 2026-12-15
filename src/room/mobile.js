'use strict';

const $ = id => document.getElementById(id);
const { Guest, LIMIT, hex, keyBytes } = window.BeamRoom;
const fragment = location.hash.slice(1);
history.replaceState(null, '', '/');
const deviceName = id => guest.devices.find(d => d.id === id)?.name || 'Disconnected device';
const size = bytes => bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + ' MiB' : Math.ceil(bytes / 1024) + ' KiB';
const statusText = message => { $('status').textContent = message; };
let stored = 0;
let sending = false;

function screenFor(id) {
  for (const section of ['join', 'waiting', 'connected', 'ended']) $(section).hidden = section !== id;
  $('leave').hidden = id === 'join' || id === 'ended';
}

function refresh() {
  const files = [...$('files').files];
  $('attachments').replaceChildren();
  if (files.length) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.textContent = 'Clear';
    clear.disabled = sending;
    clear.onclick = () => { $('files').value = ''; refresh(); };
    $('attachments').append(files.map(f => f.name).join(', '), '  ', clear);
  }
  $('send-button').disabled = sending || !$('recipient').value || !(files.length || $('message').value.trim());
  for (const id of ['files', 'message', 'recipient']) $(id).disabled = sending;
}

function directory(devices) {
  delay = 1000;
  $('saved-note').hidden = !guest.remembered;
  const selected = $('recipient').value;
  $('recipient').replaceChildren(...devices.map(d => new Option(d.name + (d.id === guest.host ? ' (host)' : ''), d.id)));
  if (selected) $('recipient').value = selected;
  if (!$('recipient').value) {
    $('recipient').prepend(new Option('Choose a device', ''));
    $('recipient').value = '';
  }
  screenFor('connected');
  refresh();
}

async function offer(id, { text, files }, total, signal) {
  if (stored + total > 2 * LIMIT || $('items').childElementCount >= 100) {
    statusText('Inbox full. Save and remove older transfers to receive more.');
    return false;
  }
  const description = files.map(f => f.name + '  ·  ' + size(f.size));
  if (text) description.unshift('A message');
  $('sender').textContent = deviceName(id) + ' wants to send';
  $('description').textContent = description.join('\n');
  const dialog = $('offer');
  return new Promise(resolve => {
    const finish = ok => {
      dialog.close();
      signal.removeEventListener('abort', cancel);
      resolve(ok);
    };
    const cancel = () => finish(false);
    signal.addEventListener('abort', cancel, { once: true });
    $('decline').onclick = dialog.oncancel = cancel;
    $('accept').onclick = () => finish(true);
    dialog.showModal();
  });
}

function received(id, { text, files }) {
  const item = document.createElement('article');
  const sender = document.createElement('strong');
  sender.textContent = deviceName(id);
  item.append(sender);
  if (text) {
    const p = document.createElement('p');
    p.textContent = text;
    item.append(p);
  }
  for (const file of files) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file.blob);
    a.download = file.name.split(/[\\/]/).pop().replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, '_') || 'file';
    a.textContent = 'Save ' + a.download + '  ·  ' + size(file.size);
    item.append(a);
    stored += file.size;
  }
  const remove = document.createElement('button');
  remove.textContent = 'Remove from inbox';
  remove.onclick = () => {
    for (const a of item.querySelectorAll('a')) URL.revokeObjectURL(a.href);
    for (const f of files) stored -= f.size;
    item.remove();
    $('inbox').hidden = !$('items').childElementCount;
  };
  item.append(remove);
  $('items').prepend(item);
  $('inbox').hidden = false;
  if (!sending) statusText('Received from ' + sender.textContent + '. See below.');
}

const storageKey = 'beam-pair-v2';
let guest, saved = null, timer, delay = 1000, paused = false;
try {
  const record = JSON.parse(localStorage.getItem(storageKey));
  if (record && /^[a-f0-9]{64}$/.test(record.seed) && /^[a-f0-9]{64}$/.test(record.host)) saved = record;
} catch {
  $('remember-row').hidden = true;
  $('remember').checked = false;
}

function forget() {
  saved = null;
  try { localStorage.removeItem(storageKey); } catch {}
}

function disconnected(reason) {
  clearTimeout(timer);
  if (reason === 'revoked') forget();
  if ((reason && reason !== 'full') || !saved) paused = true;
  const retry = !paused && !!saved;
  screenFor('ended');
  $('end-title').textContent = retry ? 'Reconnecting…' : 'Disconnected';
  $('end-info').textContent = reason === 'mismatch' ? 'This host’s identity changed. Check the host and scan a new code.' :
    reason === 'replaced' ? 'Connected in another tab.' :
    retry ? 'Waiting for Beam on the same network. Keep this tab open.' :
    saved ? 'Your pairing is saved in this browser.' : 'Scan a current Beam code to join again.';
  $('saved-actions').hidden = !saved;
  if (retry) {
    timer = setTimeout(() => connect(true), delay);
    delay = Math.min(delay * 2, 30000);
  }
}

function connect(resume) {
  if (resume && !saved) return;
  clearTimeout(timer);
  paused = false;
  const name = resume ? saved.name : $('name').value.trim();
  const seed = saved?.seed || hex(nacl.randomBytes(32));
  const pair = nacl.sign.keyPair.fromSeed(keyBytes(seed));
  const identity = resume || $('remember').checked ? {
    publicKey: hex(pair.publicKey),
    sign: bytes => hex(nacl.sign.detached(bytes, pair.secretKey)),
  } : null;
  const current = new Guest({
    changed: directory, offer, received,
    paired: host => {
      saved = { seed, host, name };
      try {
        localStorage.setItem(storageKey, JSON.stringify(saved));
        current.remembered = true;
      } catch { statusText('Browser storage unavailable. Reconnect works only in this tab.'); }
    },
    progress: (_, n, total) => { if (total && !sending) statusText('Receiving ' + Math.round(100 * n / total) + '%'); },
    closed: reason => { if (current === guest) disconnected(reason); },
  });
  const old = guest;
  guest = current;
  old?.close();
  if (!resume) {
    $('code').textContent = guest.code.slice(0, 3) + ' ' + guest.code.slice(3);
    screenFor('waiting');
  } else {
    screenFor('ended');
    $('end-title').textContent = 'Reconnecting…';
    $('end-info').textContent = 'Waiting for Beam on the same network.';
    $('saved-actions').hidden = false;
  }
  try {
    current.connect(new WebSocket('ws://' + location.host + '/room/v2'), resume ? '' : fragment, name, identity,
      resume ? saved.host : null);
  } catch { current.close(); }
}

$('name').value = saved?.name || (/iPhone/.test(navigator.userAgent) ? 'iPhone' :
  /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad' :
  /Android/.test(navigator.userAgent) ? 'Android' : 'Laptop');
if (!/^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(fragment)) {
  if (saved) connect(true);
  else disconnected();
}
$('join').onsubmit = event => {
  event.preventDefault();
  if (!$('name').value.trim()) return $('name').focus();
  connect(false);
};
$('leave').onclick = () => {
  paused = true;
  guest.close();
};
$('reconnect').onclick = () => connect(true);
$('forget').onclick = () => {
  paused = true;
  forget();
  guest?.close();
  disconnected();
};
window.addEventListener('pagehide', () => {
  guest?.close();
  clearTimeout(timer);
});
function wake() {
  if (saved && !paused && guest?.closed && !document.hidden) connect(true);
}
window.addEventListener('pageshow', wake);
window.addEventListener('online', wake);
document.addEventListener('visibilitychange', wake);
$('files').onchange = $('message').oninput = $('recipient').onchange = refresh;
$('send').onsubmit = async event => {
  event.preventDefault();
  if ($('send-button').disabled) return;
  const id = $('recipient').value;
  const name = deviceName(id);
  sending = true;
  refresh();
  statusText('Waiting for ' + name + ' to accept…');
  try {
    await guest.send(id, { text: $('message').value, files: [...$('files').files] }, {
      onProgress: ({ sent, total }) => {
        if (sent) statusText('Sending ' + Math.round(sent / total * 100) + '%');
      },
    });
    $('message').value = $('files').value = '';
    statusText('Sent to ' + name);
  } catch (error) { statusText(error.message); }
  finally { sending = false; refresh(); }
};
