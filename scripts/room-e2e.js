'use strict';

// Two real Electron profiles and two isolated, phone-sized WebKit contexts.
const { _electron: electron, webkit, devices } = require('playwright-core');
const { PNG } = require('pngjs');
const jsQR = require('jsqr');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const root = path.resolve(__dirname, '..');
fs.mkdirSync(path.join(root, '.profiles'), { recursive: true });
const work = fs.mkdtempSync(path.join(root, '.profiles', 'room-'));
const apps = [];
let browser;

async function desktop(name) {
  const profile = path.join(work, name);
  const inbox = path.join(profile, 'inbox');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ deviceName: name, downloadDir: inbox, notifications: false }));
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const args = ['--beam-profile=' + profile, '--beam-port=0'];
  const app = await electron.launch(process.env.BEAM_EXE ?
    { executablePath: path.resolve(process.env.BEAM_EXE), args, env } : { args: [root, ...args], env });
  apps.push(app);
  await app.firstWindow();
  let win;
  for (let i = 0; i < 100 && !win; i++) {
    win = app.windows().find(page => page.url().endsWith('/main/index.html'));
    if (!win) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(win, 'Main window not found');
  win.setDefaultTimeout(10000);
  win.on('pageerror', e => console.error(e.message));
  await win.click('#room-toggle');
  return win;
}

function decode(data) {
  const png = PNG.sync.read(data);
  return jsQR(new Uint8ClampedArray(png.data), png.width, png.height)?.data;
}

async function run() {
  let host = await desktop('Kitchen');
  let laptop = await desktop('Office');
  browser = await webkit.launch({ executablePath: process.env.BEAM_WEBKIT || undefined });
  await host.click('#room-host');
  await host.waitForSelector('#room-qr');
  await host.screenshot({ path: path.join(work, 'qr.png') });
  const url = decode(await host.locator('#room-qr').screenshot());
  assert.ok(url, 'Could not decode displayed invite');
  console.log('Decoded QR from the displayed pixels');
  async function approve(page, selector) {
    await host.waitForSelector('#modal .code:visible');
    await page.waitForSelector(selector + ':visible');
    assert.equal((await page.textContent(selector)).replace(/\s/g, ''), await host.textContent('#modal .code'));
    await host.click('#modal [data-default]');
  }
  async function phone(name, invite = url, allow = true) {
    const page = await browser.newPage({ ...devices['iPhone 13'] });
    page.setDefaultTimeout(10000);
    page.on('pageerror', e => console.error(e.message));
    page.on('console', m => { if (m.type() === 'error') console.error(m.text()); });
    await page.goto(invite);
    assert.equal(new URL(page.url()).hash, '');
    await page.fill('#name', name);
    await page.click('#join button');
    if (allow) {
      await approve(page, '#code');
      await page.waitForSelector('#connected');
    }
    return page;
  }
  const a = await phone('Alice');
  const b = await phone('Bob');
  await laptop.fill('#room-link', url);
  await laptop.click('#room-join button');
  await approve(laptop, '#guest-code');
  await laptop.waitForSelector('.device-row:has-text("Bob")');
  await a.waitForFunction(() => document.querySelector('#recipient').options.length === 3);
  await a.screenshot({ path: path.join(work, 'mobile.png') });
  console.log('Matched approval codes and shared directory across 4 devices');
  const data = crypto.randomBytes(1024 * 1024 + 17);
  const file = path.join(work, 'photo.bin');
  fs.writeFileSync(file, data);
  async function send(page, target, text, withFile = false) {
    await page.selectOption('#recipient', { label: target });
    await page.fill('#message', text);
    if (withFile) await page.setInputFiles('#files', file);
    await page.click('#send-button');
  }
  async function receive(page, text, withFile = false) {
    await page.click('#accept');
    await page.getByText(text, { exact: true }).waitFor();
    if (withFile) {
      const download = page.waitForEvent('download');
      await page.locator('article a').first().click();
      const result = await download;
      assert.ok(fs.readFileSync(await result.path()).equals(data));
    }
  }
  await send(a, 'Bob', 'phone to phone', true);
  await receive(b, 'phone to phone', true);
  await send(b, 'Alice', 'reply');
  await receive(a, 'reply');
  for (const desktop of [host, laptop]) {
    assert.equal((await desktop.evaluate(async () => (await window.beam.getState()).history)).length, 0);
  }
  console.log('Phone to phone and reply, exact downloaded bytes, no relay history');
  for (const [win, name, label] of [[host, 'Kitchen', 'Kitchen (host)'], [laptop, 'Office', 'Office']]) {
    await send(a, label, 'hello ' + name, true);
    await win.click('#modal [data-default]');
    await win.click('.device-row:has-text("Alice")');
    await win.getByText('hello ' + name, { exact: true }).waitFor();
    assert.ok(fs.readFileSync(path.join(work, name, 'inbox', 'photo.bin')).equals(data));
    const result = win.evaluate(async ({ file, name }) => {
      const d = (await window.beam.getState()).devices.find(d => d.name === 'Bob');
      return window.beam.send({ deviceId: d.id, text: 'from ' + name, paths: [file] });
    }, { file, name });
    await receive(b, 'from ' + name, true);
    assert.equal((await result).ok, true);
    console.log(name + ' desktop sent and received text and identical files');
  }
  await send(b, 'Alice', 'decline this');
  await a.click('#decline');
  await b.waitForSelector('#status:has-text("declined")');
  await host.click('#room-toggle');
  const oldQR = await host.getAttribute('#room-qr', 'src');
  await host.click('#room-renew');
  await host.waitForFunction(old => document.querySelector('#room-qr').src !== old, oldQR);
  const stale = await phone('Stale', url, false);
  await stale.waitForSelector('#ended');
  const renewed = decode(await host.locator('#room-qr').screenshot());
  const rejected = await phone('Rejected', renewed, false);
  await host.click('#modal .btn:not([data-default])');
  await rejected.waitForSelector('#ended');
  const aliceId = async () => host.evaluate(async () =>
    (await window.beam.getState()).devices.find(d => d.name === 'Alice' && d.session)?.id);
  const id = await aliceId();
  assert.ok(id);
  await a.reload();
  await a.waitForSelector('#connected');
  assert.equal(await aliceId(), id);
  await a.click('#leave');
  await host.waitForSelector('.device-row.offline:has-text("Alice")');
  await a.click('#reconnect');
  await a.waitForSelector('#connected');
  await host.waitForSelector('.device-row:not(.offline):has-text("Alice")');
  await apps[1].close();
  await host.waitForSelector('.device-row.offline:has-text("Office")');
  laptop = await desktop('Office');
  await laptop.waitForSelector('.device-row:has-text("Alice")');
  await apps[0].close();
  await a.waitForSelector('#ended');
  host = await desktop('Kitchen');
  await a.waitForSelector('#connected', { timeout: 20000 });
  await a.waitForFunction(() => document.querySelector('#recipient').options.length >= 3);
  await host.waitForSelector('.device-row:not(.offline):has-text("Office")');
  assert.equal(await aliceId(), id);
  assert.equal(await host.isVisible('#room-qr'), false);
  assert.equal(await host.isVisible('#modal'), false);
  await send(a, 'Bob', 'after restart');
  await receive(b, 'after restart');
  console.log('Browser reload, manual rejoin, desktop guest and host restart passed without a new invite');
  await host.click('.device-row:has-text("Bob")');
  await host.click('#unpair');
  await host.click('#modal [data-default]');
  await b.waitForSelector('#ended');
  await a.waitForFunction(() => !document.querySelector('#recipient').textContent.includes('Bob'));
  await b.reload();
  await b.waitForSelector('#ended');
  assert.equal(await b.isVisible('#connected'), false);
  await host.click('#room-toggle');
  await host.click('#room-stop');
  await host.click('#modal [data-default]');
  await a.waitForSelector('#ended');
  await laptop.click('#room-toggle');
  await laptop.waitForSelector('#guest-heading:has-text("Reconnecting")');
  await host.click('#room-host');
  await a.waitForSelector('#connected', { timeout: 20000 });
  await laptop.waitForSelector('.device-row:has-text("Alice")');
  await host.waitForSelector('.device-row:not(.offline):has-text("Alice")');
  assert.equal(await host.isVisible('.device-row:has-text("Bob")'), false);
  console.log('Decline, invite rotation, rejection, persistent revocation, pause and resume passed');
}

fs.mkdirSync(work, { recursive: true });
run().catch(async error => {
  console.error(error);
  process.exitCode = 1;
  for (const [i, app] of apps.entries()) {
    await app.windows()[0]?.screenshot({ path: path.join(work, 'debug-' + i + '.png') }).catch(() => {});
  }
  console.log(work);
}).finally(async () => {
  await browser?.close();
  for (const app of apps) await app.close().catch(() => {});
});
