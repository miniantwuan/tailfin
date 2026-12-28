// Our own Cast receiver page (routes/cast.ts) and the CAST_VIDEO setting offered through /api/me.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startMockUpstreams } from './mock-upstreams.mjs';
import { freePort } from './free-port.mjs';

const KID = { Authorization: 'Bearer kidtok' };
let up;
const servers = [];

async function startServer(env) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: {
      ...process.env,
      CAST_VIDEO: '',
      PORT: String(port),
      JELLYFIN_URL: `http://127.0.0.1:${up.port}`,
      DATA_DIR: mkdtempSync(join(tmpdir(), 'twuanflix-cast-test-')),
      LOG_LEVEL: 'silent',
      ...env,
    },
    stdio: 'inherit',
  });
  servers.push(proc);
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return base;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start');
}

before(async () => {
  up = await startMockUpstreams();
});
after(() => {
  for (const s of servers) s.kill();
  up?.close();
});

test('cast receiver page: served without signing in, loads Google\'s receiver library, names no address of ours', async () => {
  const base = await startServer({});
  for (const path of ['/cast/receiver', '/cast/receiver/']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    const html = await res.text();
    assert.match(html, /<cast-media-player><\/cast-media-player>/);
    assert.match(html, /https:\/\/www\.gstatic\.com\/cast\/sdk\/libs\/caf_receiver\/v3\/cast_receiver_framework\.js/);
    assert.match(html, /urn:x-cast:app\.tailfin/);
    assert.match(html, /useShakaForHls = true/);
    // The page is the same for everyone who runs the server: nothing from this machine is written into it.
    assert.ok(!html.includes('127.0.0.1'), 'no server address in the page');
    // The inline script must at least parse.
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.doesNotThrow(() => new Function(script));
  }
});

test('cast receiver page: tells the phone the error codes and nothing else', async () => {
  const base = await startServer({});
  const html = await (await fetch(base + '/cast/receiver')).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  let onError;
  let started;
  const cast = {
    framework: {
      CastReceiverContext: {
        getInstance: () => ({
          getPlayerManager: () => ({ addEventListener: (type, fn) => type === 'ERROR' && (onError = fn) }),
          sendCustomMessage: (ns, to, message) => sent.push({ ns, to, message }),
          start: (options) => (started = options),
        }),
      },
      CastReceiverOptions: class {},
      events: { EventType: { ERROR: 'ERROR' } },
      system: { MessageType: { JSON: 'JSON' } },
    },
  };
  new Function('cast', script)(cast);
  assert.equal(started.useShakaForHls, true);
  assert.deepEqual(started.customNamespaces, { 'urn:x-cast:app.tailfin': 'JSON' });
  onError({ detailedErrorCode: 311, reason: 'x', error: { shakaErrorCode: 1001, data: ['http://192.168.1.10:8096/secret?ApiKey=abc'] } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].ns, 'urn:x-cast:app.tailfin');
  assert.equal(sent[0].to, undefined);
  assert.deepEqual(sent[0].message, { type: 'error', code: 311, reason: 'x', shaka: 1001, v: 1 });
});

test('cast receiver page: answers the phone\'s "hello?" as the page, to that phone only', async () => {
  const base = await startServer({});
  const html = await (await fetch(base + '/cast/receiver')).text();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sent = [];
  let onMessage;
  let listenedOn;
  const cast = {
    framework: {
      CastReceiverContext: {
        getInstance: () => ({
          getPlayerManager: () => ({ addEventListener: () => undefined }),
          addCustomMessageListener: (ns, fn) => {
            listenedOn = ns;
            onMessage = fn;
          },
          sendCustomMessage: (ns, to, message) => sent.push({ ns, to, message }),
          start: () => undefined,
        }),
      },
      CastReceiverOptions: class {},
      events: { EventType: { ERROR: 'ERROR' } },
      system: { MessageType: { JSON: 'JSON' } },
    },
  };
  new Function('cast', script)(cast);
  assert.equal(listenedOn, 'urn:x-cast:app.tailfin');
  onMessage({ senderId: 'phone-1', data: { type: 'hello?' } });
  assert.deepEqual(sent, [{ ns: 'urn:x-cast:app.tailfin', to: 'phone-1', message: { type: 'hello', app: 'page', v: 1 } }]);
  // Anything else is not answered.
  onMessage({ senderId: 'phone-1', data: { type: 'music.load' } });
  onMessage({ senderId: 'phone-1' });
  assert.equal(sent.length, 1);
});

test('CAST_VIDEO: offered to signed-in apps only when set to a known value', async () => {
  const none = await startServer({});
  assert.equal((await (await fetch(none + '/api/me', { headers: KID })).json()).castVideo, undefined);
  const hls = await startServer({ CAST_VIDEO: 'HLS-TS' });
  assert.equal((await (await fetch(hls + '/api/me', { headers: KID })).json()).castVideo, 'hls-ts');
  const bad = await startServer({ CAST_VIDEO: 'webm' });
  assert.equal((await (await fetch(bad + '/api/me', { headers: KID })).json()).castVideo, undefined);
});
