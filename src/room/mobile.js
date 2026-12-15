'use strict';

const $ = id => document.getElementById(id);
const { Guest, LIMIT } = window.BeamRoom;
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

const guest = new Guest({
  changed: directory, offer, received,
  progress: (_, n, total) => { if (total && !sending) statusText('Receiving ' + Math.round(100 * n / total) + '%'); },
  closed: () => screenFor('ended'),
});

if (!/^[a-f0-9]{64}\.[a-f0-9]{32}$/.test(fragment)) screenFor('ended');
$('name').value = /iPhone/.test(navigator.userAgent) ? 'iPhone' :
  /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1) ? 'iPad' :
  /Android/.test(navigator.userAgent) ? 'Android' : 'Laptop';

$('join').onsubmit = event => {
  event.preventDefault();
  if (!$('name').value.trim()) return $('name').focus();
  $('code').textContent = guest.code.slice(0, 3) + ' ' + guest.code.slice(3);
  screenFor('waiting');
  try {
    guest.connect(new WebSocket('ws://' + location.host + '/room'), fragment, $('name').value.trim());
  } catch { guest.close(); }
};
$('leave').onclick = () => guest.close();
window.addEventListener('pagehide', () => guest.close());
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
