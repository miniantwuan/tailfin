// The end of a cast episode, the way each kind of phone sees it (owner's iPhone and Android phone against
// the same Shield, 2026-12-27). The pretend TV is made to behave like the TV app: it says "video.next" on
// the app's channel and its status goes idle; an Android phone still sees our video in that status, an
// iPhone sees no media at all. In every case the phone must load the next episode on the TV and keep its
// controls. Also: a TV that goes idle with no word at all brings the video back to the phone.
// Usage: node capture-cast-next.cjs [baseUrl]   (fixture server running; add FIXTURE_NO_AUTOPLAY=1 to it
// to check that the phone follows the TV even with "Play next episode automatically" off)
// GROUP=wake runs the phone-was-asleep cases instead (player open); GROUP=wake GROUP_PART=mini the mini
// player's cases (each on a fresh fixture server).
// Prints one line per case and exits 1 if any fails. ONLY=2 runs just the third case (fresh fixture server).
const { chromium, devices } = require('playwright');

const BASE = process.argv[2] ?? 'http://localhost:8100';

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  await ctx.addInitScript(() => localStorage.setItem('twuanflix.previewNoResume', '1'));
  const page = await ctx.newPage();
  const refused = require('./only-local.cjs')(ctx, BASE);
  await refused.ready;
  await page.goto(BASE);
  await page.waitForTimeout(2500);
  const other = page.getByText('Use a different server', { exact: true });
  if (await other.count()) await other.click();
  const inputs = page.locator('input');
  await inputs.nth(0).fill(new URL(BASE).host);
  await inputs.nth(1).fill('alex');
  await inputs.nth(2).fill('pw');
  await page.getByText('Sign in', { exact: true }).last().click();
  await page.waitForTimeout(2500);
  await page.evaluate(() => localStorage.setItem('twuanflix.fakeCast', '1'));

  const tvItem = () => page.evaluate(() => globalThis.__fakeTv.getState().lastLoad?.url.match(/videos\/(\w+)/)?.[1] ?? null);
  const tvSession = () => page.evaluate(() => globalThis.__fakeTv.getState().status?.playSessionId ?? null);
  const casting = async () => (await page.getByText('Stop casting').count()) > 0;
  /** Opens episode 1 of the show and moves it to the pretend TV. */
  const castFirst = async () => {
    await page.goto(BASE + '/watch/show/sr4');
    await page.waitForTimeout(2500);
    await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
    await page.waitForTimeout(2000);
    // The controls fade: tap until they are up (as capture.cjs does).
    for (let i = 0; i < 3; i++) {
      const up = await page.getByLabel('Close').first().evaluate((el) => {
        for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0') return false;
        return true;
      }).catch(() => false);
      if (up) break;
      await page.mouse.click(200, 420);
      await page.waitForTimeout(300);
    }
    await page.getByLabel('Play on TV', { exact: true }).last().click();
    await page.waitForTimeout(1000);
    await page.getByLabel('Living Room TV', { exact: true }).last().click();
    await page.waitForTimeout(3500);
  };
  const stop = async () => {
    await page.evaluate(() => globalThis.__fakeTv.setState({ status: null, connected: false }));
    await page.goto(BASE + '/');
    await page.waitForTimeout(1500);
  };
  let failed = 0;
  const check = (name, ok, detail) => {
    if (!ok) failed++;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}`);
  };

  // ---------- GROUP=wake: the phone was asleep while the TV moved on by itself ----------
  if (process.env.GROUP === 'wake') {
    /** Opens an episode's player directly and moves it to the pretend TV. */
    const castEpisode = async (item) => {
      await page.goto(BASE + `/watch-player?id=${item}&start=0`);
      await page.waitForTimeout(2500);
      for (let i = 0; i < 3; i++) {
        const up = await page.getByLabel('Close').first().evaluate((el) => {
          for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0') return false;
          return true;
        }).catch(() => false);
        if (up) break;
        await page.mouse.click(200, 420);
        await page.waitForTimeout(300);
      }
      await page.getByLabel('Play on TV', { exact: true }).last().click();
      await page.waitForTimeout(1000);
      await page.getByLabel('Living Room TV', { exact: true }).last().click();
      await page.waitForTimeout(3500);
    };
    /** The TV app's answer to "video.state?" from now on (null: it doesn't answer, like an older TV app). */
    const tvAnswers = (now) =>
      page.evaluate((n) => {
        globalThis.__fakeTvAsked = [];
        globalThis.__fakeTvAnswer = n ? (m) => (m.type === 'video.state?' ? { type: 'video.now', ...n } : null) : undefined;
      }, now);
    /** The phone is unlocked: the app comes to the front. */
    const wake = () =>
      page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    const tvLoad = () => page.evaluate(() => ({ item: globalThis.__fakeTv.getState().lastLoad?.url.match(/videos\/(\w+)/)?.[1] ?? null, start: globalThis.__fakeTv.getState().lastLoad?.startTime ?? null }));
    // Really playing: its time moves (the preview's clip is a few seconds long and can sit at its end unpaused).
    const phonePlaying = async () => {
      const at = () => page.evaluate(() => [...document.querySelectorAll('video')].map((v) => v.currentTime));
      const a = await at();
      await page.waitForTimeout(1000);
      const b = await at();
      return b.some((t, i) => t > (a[i] ?? 0) + 0.3);
    };
    const title = () => page.getByText(/S\d+ · E\d+ · /).first().textContent().catch(() => '');

    if (process.env.GROUP_PART !== 'mini') {
    // 1. Player open, iPhone: the TV's status has no media when the phone wakes; the TV plays the next episode by itself.
    await castEpisode('sr4e101');
    let session = await tvSession();
    await tvAnswers({ item: 'sr4e102', position: 300, paused: false, session: null, from: session });
    await page.evaluate(() => globalThis.__fakeTv.setState({ status: { playerState: 'idle', idleReason: 'finished' } }));
    await wake();
    await page.waitForTimeout(5000);
    let l = await tvLoad();
    check('wake, one episode later (status shows no media)', l.item === 'sr4e102' && Math.abs(l.start - 300) <= 2 && (await casting()) && !(await phonePlaying()), `tv load ${JSON.stringify(l)}, title "${await title()}", casting ${await casting()}, phone playing ${await phonePlaying()}`);
    await stop();

    // 2. Player open, several episodes later, the status gone entirely (null, as an iPhone can have it), paused on the TV.
    await castEpisode('sr4e101');
    session = await tvSession();
    await tvAnswers({ item: 'sr4e103', position: 640, paused: true, session: null, from: session });
    await page.evaluate(() => globalThis.__fakeTv.setState({ status: null }));
    await wake();
    await page.waitForTimeout(5000);
    l = await tvLoad();
    check('wake, two episodes later (no status at all), paused there', l.item === 'sr4e103' && Math.abs(l.start - 640) <= 2 && (await casting()) && !(await phonePlaying()), `tv load ${JSON.stringify(l)}, title "${await title()}", casting ${await casting()}, phone playing ${await phonePlaying()}`);
    await stop();

    // 3. The TV still plays our cast: waking changes nothing (no reload).
    await castEpisode('sr4e101');
    session = await tvSession();
    const loadBefore = JSON.stringify(await tvLoad());
    await tvAnswers({ item: 'sr4e101', position: 20, paused: false, session, from: session });
    await wake();
    await page.waitForTimeout(4000);
    check('wake, the TV still plays ours: nothing reloads', JSON.stringify(await tvLoad()) === loadBefore && (await casting()), `tv load ${JSON.stringify(await tvLoad())}, casting ${await casting()}`);
    await stop();

    // 4. Someone chose something else with the remote (not from our cast): the phone never takes it over, and nothing plays on the phone.
    await castEpisode('sr4e101');
    session = await tvSession();
    await tvAnswers({ item: 'mv5', position: 100, paused: false, session: null, from: null });
    // Early in the episode, inside the preview's short clip, so a phone that played would be seen moving.
    await page.evaluate(() => globalThis.__fakeTv.setState({ position: 2, status: { playerState: 'idle', idleReason: 'finished' } }));
    await wake();
    await page.waitForTimeout(6000);
    l = await tvLoad();
    check('wake, the TV plays something that is not from our cast', l.item === 'sr4e101' && !(await casting()) && !(await phonePlaying()), `tv load ${JSON.stringify(l)}, casting ${await casting()}, phone playing ${await phonePlaying()}`);
    await stop();

    }
    if (process.env.GROUP_PART !== 'mini') {
      await browser.close();
      process.exit(failed ? 1 : 0);
    }
    // 5. Mini player (player closed): the TV says it moved on, iPhone-style status: the mini player follows.
    // From the show's page, so Close has somewhere to go back to (fresh fixture: Play starts episode 1).
    const mini = async () => (await page.getByLabel(/^Now playing, /).count()) > 0;
    await castFirst();
    for (let i = 0; i < 3; i++) {
      const up = await page.getByLabel('Close').first().evaluate((el) => {
        for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0') return false;
        return true;
      }).catch(() => false);
      if (up) break;
      await page.mouse.click(200, 420);
      await page.waitForTimeout(300);
    }
    session = await tvSession();
    await tvAnswers(null);
    await page.getByLabel('Close').first().click();
    await page.waitForTimeout(1500);
    const miniBefore = await mini();
    // In one step: the pretend TV is quick, and a status set after the phone's next load would wipe that load.
    await page.evaluate((s) => {
      globalThis.__fakeTvSay({ type: 'video.next', session: s, next: 'sr4e102' });
      globalThis.__fakeTv.setState({ status: { playerState: 'idle', idleReason: 'finished' } });
    }, session);
    await page.waitForTimeout(5000);
    l = await tvLoad();
    check('mini player, the TV moves on (iPhone-style status)', miniBefore && l.item === 'sr4e102' && (await mini()) && !(await phonePlaying()), `mini before ${miniBefore}, tv load ${JSON.stringify(l)}, mini after ${await mini()}, phone playing ${await phonePlaying()}`);

    // 6. Mini player, asleep through that and one more episode: on waking it follows to the one playing.
    session = await tvSession();
    await tvAnswers({ item: 'sr4e103', position: 410, paused: false, session: null, from: session });
    await page.evaluate(() => globalThis.__fakeTv.setState({ status: null }));
    await wake();
    await page.waitForTimeout(5000);
    l = await tvLoad();
    check('mini player, wake one episode later', l.item === 'sr4e103' && Math.abs(l.start - 410) <= 2 && (await mini()) && !(await phonePlaying()), `tv load ${JSON.stringify(l)}, mini ${await mini()}, phone playing ${await phonePlaying()}`);

    await browser.close();
    process.exit(failed ? 1 : 0);
  }

  // What the TV app does at the end of an episode, as each phone sees it.
  const cases = [
    { name: 'Android: word, then idle+finished with our video', word: true, status: 'ours', first: 'word' },
    { name: 'iPhone: word, then idle with no media', word: true, status: 'none', first: 'word' },
    { name: 'iPhone, late word: idle with no media, word 0.5 s later', word: true, status: 'none', first: 'status' },
  ];
  // The made-up show is short and each case uses up an episode: ONLY=<n> runs one case against a fresh fixture server.
  const only = process.env.ONLY === undefined ? null : Number(process.env.ONLY);
  // Without ONLY the third case is left out: by then the made-up show has no next episode left.
  for (const c of cases.filter((_, i) => (only === null ? i < 2 : i === only))) {
    await castFirst();
    const before = await tvItem();
    const session = await tvSession();
    const say = () => page.evaluate((s) => globalThis.__fakeTvSay({ type: 'video.next', session: s, next: 'x' }), session);
    const idle = () =>
      page.evaluate((kind) => {
        const s = globalThis.__fakeTv.getState().status;
        globalThis.__fakeTv.setState({ status: kind === 'ours' ? { ...s, playerState: 'idle', idleReason: 'finished' } : { playerState: 'idle', idleReason: 'finished' } });
      }, c.status);
    if (c.first === 'word') {
      await say();
      await page.waitForTimeout(60);
      await idle();
    } else {
      await idle();
      await page.waitForTimeout(500);
      await say();
    }
    await page.waitForTimeout(5000);
    const after = await tvItem();
    check(c.name, !!before && !!after && after !== before && (await casting()), `tv item ${before} -> ${after}, phone still casting: ${await casting()}`);
    await stop();
  }

  // No word at all (an older TV app, or the receiver page gone): the video comes back to the phone.
  if (only !== null) {
    await browser.close();
    process.exit(failed ? 1 : 0);
  }
  await castFirst();
  const before = await tvItem();
  await page.evaluate(() => globalThis.__fakeTv.setState({ status: { playerState: 'idle', idleReason: 'finished' } }));
  await page.waitForTimeout(4500);
  const notes = await page.evaluate(() => globalThis.__castNotes ?? []);
  check('no word from the TV: back on the phone, and noted', (await tvItem()) === before && !(await casting()) && notes.some((n) => n.startsWith('video-gone')), `tv item stays ${await tvItem()}, phone casting: ${await casting()}, notes: ${JSON.stringify(notes)}`);

  await browser.close();
  process.exit(failed ? 1 : 0);
})();
