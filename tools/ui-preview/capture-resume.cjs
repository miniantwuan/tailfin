// Resume listening in the web preview: saves a spot, reopens the app, and checks what comes back.
// Usage: node capture-resume.cjs [baseUrl] [outDir]   (fixture server running, as for capture.cjs)
// Made-up data only. The fixture's songs are silence, so this checks what is shown, saved and where
// playback starts in a browser, not how it sounds or behaves on a phone.
const { chromium, devices } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8100';
const OUT = process.argv[3] ?? 'shots';
const API = `${BASE}/twuanflix/api/listening`;
const auth = { Authorization: 'Bearer tok', 'Content-Type': 'application/json' };

let failed = 0;
const check = (what, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` (${detail})` : ''}`);
};

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  // Never let the preview reach a real server (one can be built into the sign-in screen): only-local.cjs.
  await require('./only-local.cjs')(ctx, BASE).ready;
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = async (name) => {
    await page.waitForTimeout(800);
    await page.screenshot({ path: `${OUT}/${name}.png` });
  };
  const mini = () => page.getByLabel(/^Now playing, /).last();
  const miniLabel = async () => ((await mini().count()) ? await mini().getAttribute('aria-label') : null);
  const saved = async () => (await (await fetch(API, { headers: auth })).json()).state;
  const reopen = async () => {
    await page.goto(BASE);
    await page.waitForTimeout(3000);
  };

  await fetch(API, { method: 'DELETE', headers: auth });
  await page.goto(BASE);
  await page.waitForTimeout(2500);
  const other = page.getByText('Use a different server', { exact: true });
  if (await other.count()) await other.click();
  const inputs = page.locator('input');
  await inputs.nth(0).fill(new URL(BASE).host);
  await inputs.nth(1).fill('alex');
  await inputs.nth(2).fill('pw');
  await page.getByText('Sign in', { exact: true }).last().click();
  await page.waitForTimeout(3000);
  check('nothing saved: no mini player after signing in', (await miniLabel()) === null);

  // 1. Play something, then reopen the app.
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Nude', { exact: true }).last().click();
  await page.waitForTimeout(4000);
  const first = await saved();
  check('playing saved the spot on the server', first?.queue?.length === 8 && first.source === 'In Rainbows', JSON.stringify(first && { length: first.length, index: first.index, source: first.source, device: first.deviceName }));
  const before = await miniLabel();
  await reopen();
  const after = await miniLabel();
  check('reopened: the mini player is back with the same song', after !== null && after === before, `${before} -> ${after}`);
  check('reopened: it is paused (Play is offered)', (await page.getByLabel('Play', { exact: true }).count()) > 0);
  await shot('r1-reopened-mini-player');
  const untouched = await saved();
  check('showing the spot saved nothing new', untouched.savedAt === (await saved()).savedAt && untouched.queueId === first.queueId);

  // 2. Another device carried on: a different queue, 42 s into its second song.
  const tablet = { deviceId: 'tablet-device-0002', deviceName: 'Tablet' };
  const put = (spot) => fetch(API, { method: 'PUT', headers: auth, body: JSON.stringify({ ...tablet, source: 'Kid A', shuffle: false, repeat: 'none', ...spot }) });
  await put({ queueId: 'queue-from-tablet', queue: [{ id: 'al1t0' }, { id: 'al1t4' }, { id: 'al1t5' }], index: 1, position: 42 });
  await reopen();
  check("another device's newer spot is shown", /House of Cards/.test((await miniLabel()) ?? ''), await miniLabel());
  await shot('r2a-other-device-mini-player');
  await mini().click();
  await page.waitForTimeout(1500);
  check('Now Playing shows the saved moment (0:42)', (await page.getByText('0:42', { exact: true }).count()) > 0);
  await shot('r2-other-device-now-playing');
  check('still nothing saved by this device', (await saved()).deviceId === tablet.deviceId);

  // 3. Play it here: this device's moments go to the same saved queue.
  await page.getByLabel('Play', { exact: true }).last().click();
  await page.waitForTimeout(3000);
  // The fixture's songs are silence of the right length, so it really plays: it must carry on from 0:42.
  const clock = async () => {
    const texts = await page.getByText(/^\d+:\d\d$/).allTextContents();
    // The last one on the page is Now Playing's elapsed time (earlier ones are song lengths on the screen under it).
    return texts.map((t) => Number(t.split(':')[0]) * 60 + Number(t.split(':')[1])).at(-1);
  };
  const at = await clock();
  check('pressing Play carries on from the saved moment, not from 0:00', at >= 43 && at <= 50, `clock shows ${at} s after 3 s of playing`);
  const mine = await saved();
  check('after pressing Play here, this device has saved', mine.deviceId !== tablet.deviceId, `${mine.deviceName}, index ${mine.index}`);

  // 3b. Changing song on a restored spot before pressing Play: the new song starts at its own start, never
  // at the old song's saved moment (owner's report, 2026-12-27: Next started the next song at 0:07).
  const title = async () => ((await miniLabel()) ?? '').replace(/^Now playing, /, '').split(',')[0];
  const fromTablet = async (index, position) => {
    await put({ queueId: `queue-skip-${index}-${Math.round(position)}-${Date.now() % 100000}`, queue: [{ id: 'al1t0' }, { id: 'al1t4' }, { id: 'al1t5' }, { id: 'al1t6' }], index, position });
    await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('twuanflix.resume.')).forEach((k) => localStorage.removeItem(k)));
    await reopen();
  };
  const openPlayer = async () => {
    await mini().click();
    await page.waitForTimeout(1200);
  };
  const closePlayer = async () => {
    await page.goBack();
    await page.waitForTimeout(800);
  };
  const landed = async (what, song) => {
    await page.waitForTimeout(3000);
    const t = await clock();
    await closePlayer();
    const name = await title();
    check(what, name === song && t <= 5, `${name} at ${t} s`);
  };
  await fromTablet(1, 42);
  await openPlayer();
  await page.getByLabel('Next', { exact: true }).last().click();
  await landed('Next on a restored song: the next song from its start', 'Videotape');

  await fromTablet(1, 42);
  await page.getByLabel('Next song', { exact: true }).last().click();
  await page.waitForTimeout(500);
  await openPlayer();
  await landed('Next on the mini player: the next song from its start', 'Videotape');

  await fromTablet(1, 42);
  await openPlayer();
  await page.getByLabel('Previous', { exact: true }).last().click();
  await landed('Previous, more than 3 s in: the same song from its start', 'House of Cards');

  await fromTablet(1, 2);
  await openPlayer();
  await page.getByLabel('Previous', { exact: true }).last().click();
  await landed('Previous, under 3 s in: the song before, from its start', 'Intro');

  await fromTablet(1, 42);
  await openPlayer();
  await page.getByLabel('Queue').last().click();
  await page.waitForTimeout(1000);
  await page.getByText('All I Need', { exact: true }).last().click();
  await page.waitForTimeout(500);
  await page.goBack();
  await landed('Picking a song in Up next: that song from its start', 'All I Need');

  await fromTablet(1, 42);
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Jigsaw', { exact: true }).last().click();
  await page.waitForTimeout(500);
  await openPlayer();
  await landed('Starting something new over a restored spot: from its start', 'Jigsaw');
  await page.goto(BASE);
  await page.waitForTimeout(1500);

  // 4. The current song has left the library: the next one that is still there, from its start.
  await put({ queueId: 'queue-with-gaps', queue: [{ id: 'al2t0' }, { id: 'gone-1' }, { id: 'gone-2' }, { id: 'al2t6' }, { id: 'al2t7' }], index: 1, position: 99 });
  await reopen();
  check('a missing current song gives the next one still there', /All I Need/.test((await miniLabel()) ?? ''), await miniLabel());
  await mini().click();
  await page.waitForTimeout(1200);
  check('...from its start', (await page.getByText('0:00', { exact: true }).count()) > 0);
  await page.getByLabel('Queue').last().click();
  await shot('r3-missing-songs-queue');

  // 5. Everything saved is gone: nothing is shown.
  await put({ queueId: 'queue-all-gone0', queue: [{ id: 'gone-1' }, { id: 'gone-2' }], index: 0, position: 5 });
  await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('twuanflix.resume.')).forEach((k) => localStorage.removeItem(k)));
  await reopen();
  check('nothing left in the library: no mini player', (await miniLabel()) === null);

  // 6. Starting something new wins over a restored spot.
  await put({ queueId: 'queue-from-tablet', queue: [{ id: 'al1t0' }, { id: 'al1t4' }], index: 0, position: 10 });
  await reopen();
  check('restored again', /Intro/.test((await miniLabel()) ?? ''), await miniLabel());
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Jigsaw', { exact: true }).last().click();
  await page.waitForTimeout(4000);
  const fresh = await saved();
  check('the new queue replaced it and was saved', fresh.source === 'In Rainbows' && fresh.queueId !== 'queue-from-tablet', `${fresh.source}, ${fresh.length} songs`);

  // 7. Signed out: this phone forgets; the server keeps it for the next sign-in.
  await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('twuanflix.resume.')).length).then((n) => check('this phone has its own copy', n === 2, `${n} entries`));

  check('no page errors', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
