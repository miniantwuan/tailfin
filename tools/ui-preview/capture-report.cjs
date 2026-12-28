// Screenshots of "Report a problem" (DESIGN.md §2): the song menu and the video menu rows, the form step
// by step for a song, an episode and a movie, success, the inline error, and small screens.
// Usage: node capture-report.cjs [baseUrl] [outDir]
// For the inline error, run a second fixture server with FIXTURE_PROBLEMS_FAIL=1 and pass --fail.
const { chromium, devices } = require('playwright');
const fs = require('fs');

const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const FAIL = process.argv.includes('--fail');
const BASE = args[0] ?? 'http://localhost:8100';
const OUT = args[1] ?? 'shots';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'], deviceScaleFactor: 2 });
  // Resume listening off (app/src/lib/resume.ts): every reload here expects an empty player. capture-resume.cjs covers it.
  await ctx.addInitScript(() => localStorage.setItem('twuanflix.previewNoResume', '1'));
  const page = await ctx.newPage();
  // Never let the preview reach a real server (one can be built into the login screen): only-local.cjs.
  await require('./only-local.cjs')(ctx, BASE).ready;
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() !== 'error' || m.text().includes('404') || (FAIL && m.text().includes('status of 500'))) return;
    errors.push(`console: ${m.text().slice(0, 200)}`);
  });
  const shot = async (name) => {
    await page.waitForTimeout(1000);
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log(`captured ${name}`);
  };
  const visible = (loc) => loc.locator('visible=true').first();
  const hold = async (loc, dx, dy) => {
    const box = await loc.boundingBox();
    await page.mouse.move(box.x + (dx ?? box.width / 3), box.y + (dy ?? box.height / 2));
    await page.mouse.down();
    await page.waitForTimeout(800);
    await page.mouse.up();
    await page.waitForTimeout(1000);
  };
  // Everything on screen that runs past the right edge or is cut off by its own box.
  const overflow = () =>
    page.evaluate(() => {
      const out = [];
      for (const e of document.querySelectorAll('[dir="auto"], [role="button"], [role="radio"], [role="switch"], textarea')) {
        const r = e.getBoundingClientRect();
        if (!r.width || !r.height || r.bottom < 0 || r.top > innerHeight) continue;
        if (r.right > innerWidth + 0.5 || r.left < -0.5) out.push(`off screen: ${(e.textContent || e.getAttribute('aria-label') || '').slice(0, 40)}`);
        if (e.getAttribute('dir') === 'auto' && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).webkitLineClamp === 'none') out.push(`clipped: ${e.textContent.slice(0, 40)}`);
      }
      return out;
    });
  // The form scrolls inside its own view: bring Send (and the line under it) into view.
  const toSend = async () => {
    await visible(page.getByText('Send report', { exact: true })).scrollIntoViewIfNeeded();
    await page.mouse.move(195, 400);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(400);
  };
  const report = async (name) => {
    const o = await overflow();
    console.log(`${name}: ${o.length ? o.join(' | ') : 'nothing off screen or clipped'}`);
  };

  // Sign in to the fixture server.
  await page.goto(BASE);
  await page.waitForTimeout(2500);
  const other = page.getByText('Use a different server', { exact: true });
  if (await other.count()) await other.click();
  await page.waitForTimeout(300);
  const inputs = page.locator('input');
  await inputs.nth(0).fill(new URL(BASE).host);
  await inputs.nth(1).fill('alex');
  await inputs.nth(2).fill('pw');
  await page.getByText('Sign in', { exact: true }).last().click();
  await page.waitForTimeout(2500);

  // ---- A song, from its row on the album page ----
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(2500);
  await hold(visible(page.getByLabel(/^Intro, /)));
  const row = visible(page.getByText('Report a problem', { exact: true }));
  await row.scrollIntoViewIfNeeded();
  await shot('70a-song-menu-report-row');
  await row.click();
  await page.waitForTimeout(1200);
  await shot('70b-report-song-empty');
  await report('song form, empty');

  if (FAIL) {
    await visible(page.getByLabel("Won't play", { exact: true })).click();
    await visible(page.getByText('Send report', { exact: true })).click();
    await page.waitForTimeout(1500);
    await toSend();
    await shot('70x-report-song-could-not-send');
    await report('song form, could not send');
    console.log(errors.length ? `\nERRORS:\n${errors.join('\n')}` : '\nno page errors');
    await browser.close();
    process.exit(errors.length ? 1 : 0);
  }

  // Typing first, with nothing chosen: the hint under Send says what's missing.
  await page.locator('textarea').last().fill('It');
  await toSend();
  await shot('70c-report-song-hint-choose');
  await visible(page.getByLabel('Something else', { exact: true })).click();
  await toSend();
  await shot('70d-report-song-other-needs-words');
  await visible(page.getByLabel('Sounds bad or cuts off', { exact: true })).click();
  await page.locator('textarea').last().fill('Skips about a minute in, every time.');
  await visible(page.getByLabel('Ask for a new copy', { exact: true })).click();
  await shot('70e-report-song-filled');
  await report('song form, filled');
  await visible(page.getByText('Send report', { exact: true })).click();
  await page.waitForTimeout(1200);
  await shot('70f-report-song-sent');
  await visible(page.getByText('Done', { exact: true })).click();
  await page.waitForTimeout(1000);
  await shot('70g-back-on-album');

  // ---- The song playing now, from Now Playing's menu (the form opens above the player) ----
  await visible(page.getByText('Reckoner')).click();
  await page.waitForTimeout(1500);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(1500);
  await visible(page.getByLabel('More', { exact: true })).click();
  await page.waitForTimeout(1000);
  const row2 = visible(page.getByText('Report a problem', { exact: true }));
  await row2.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('71a-player-menu-report-row');
  await row2.click();
  await page.waitForTimeout(1200);
  await shot('71b-report-from-player');
  await page.goBack();
  await page.waitForTimeout(1000);
  await shot('71c-back-on-player');

  // ---- An episode, from its row on the show page ----
  await page.goto(BASE + '/watch/show/sr1');
  await page.waitForTimeout(2500);
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(500);
  await hold(page.getByLabel(/^1\. /).first(), 60, 30);
  await shot('72a-episode-menu-report-row');
  await visible(page.getByText('Report a problem', { exact: true })).click();
  await page.waitForTimeout(1200);
  await shot('72b-report-episode-empty');
  await report('episode form, empty');
  await visible(page.getByLabel('Subtitles are wrong or missing', { exact: true })).click();
  await shot('72c-report-episode-chosen');

  // ---- A movie, from a Continue watching tile ----
  await page.goto(BASE + '/watch');
  await page.waitForTimeout(2000);
  await hold(page.getByLabel(/^The Lantern Keeper/).first(), undefined, 40);
  await shot('73a-movie-menu-report-row');
  const movieRow = page.getByText('Report a problem', { exact: true });
  if (await movieRow.count()) {
    await visible(movieRow).click();
    await page.waitForTimeout(1200);
    await shot('73b-report-movie-empty');
    await report('movie form, empty');
  } else console.log('73: that tile has no Report a problem row');

  // ---- Small phones: every control still reachable ----
  for (const [w, h] of [[320, 568], [360, 640]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(BASE + '/album/al0');
    await page.waitForTimeout(2500);
    await page.mouse.move(w / 2, h / 2);
    await page.mouse.wheel(0, 500);
    await page.waitForTimeout(500);
    await hold(visible(page.getByLabel(/^Intro, /)));
    const r = visible(page.getByText('Report a problem', { exact: true }));
    await r.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const rb = await r.boundingBox();
    console.log(`${w}x${h} song menu: Report a problem row bottom ${Math.round(rb.y + rb.height)} of ${h}`);
    await shot(`74a-song-menu-${w}x${h}`);
    await r.click();
    await page.waitForTimeout(1200);
    await shot(`74b-report-song-${w}x${h}-top`);
    await report(`${w}x${h} song form`);
    const send = visible(page.getByText('Send report', { exact: true }));
    await send.scrollIntoViewIfNeeded();
    await page.waitForTimeout(400);
    const sb = await send.boundingBox();
    console.log(`${w}x${h} form: Send report bottom ${Math.round(sb.y + sb.height)} of ${h}`);
    await shot(`74c-report-song-${w}x${h}-bottom`);
  }

  console.log(errors.length ? `\nERRORS:\n${errors.join('\n')}` : '\nno page errors');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})();
