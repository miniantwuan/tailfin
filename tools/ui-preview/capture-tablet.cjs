// Screenshots of the main phone-app screens at tablet sizes (iPad portrait and landscape), to check that
// layouts hold on big screens. The app is the phone app on iPad (`supportsTablet`), not a tablet design.
// Usage: node capture-tablet.cjs [baseUrl] [outDir]     (fixture server running, as for capture.cjs)
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8100';
const OUT = process.argv[3] ?? 'shots-tablet';
// iPad (11th gen / Air 11") and iPad Pro 13", in points.
const SIZES = [
  ['ipad-portrait', 820, 1180],
  ['ipad-landscape', 1180, 820],
  ['ipadpro-portrait', 1032, 1376],
];
const SCREENS = [
  ['home', '/'],
  ['library', '/library'],
  ['watch', '/watch'],
  ['search', '/search'],
  ['album', '/album/al0'],
  ['settings', '/settings'],
  ['requests', '/requests'],
  ['music-taste', '/music-taste'],
  ['recap', '/recap'],
  ['movie', '/watch/movie/mv5'],
  ['feedback', '/feedback'],
  ['sign-in-tv', '/sign-in-tv'],
  ['invite-new', '/invites/new'],
  ['whats-new', '/whats-new'],
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const errors = [];
  for (const [label, width, height] of SIZES) {
    const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: true, isMobile: true });
    // No Resume listening in these pictures: the mini player it brings back gets in the way of taps (see capture.cjs).
    await ctx.addInitScript(() => localStorage.setItem('twuanflix.previewNoResume', '1'));
    // Never let the preview reach a real server (only-local.cjs).
    await require('./only-local.cjs')(ctx, BASE).ready;
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    await page.goto(BASE);
    await page.waitForTimeout(2500);
    await page.screenshot({ path: `${OUT}/${label}-00-login.png` });
    const other = page.getByText('Use a different server', { exact: true });
    if (await other.count()) await other.click();
    const inputs = page.locator('input');
    await inputs.nth(0).fill(new URL(BASE).host);
    await inputs.nth(1).fill('alex');
    await inputs.nth(2).fill('pw');
    await page.getByText('Sign in', { exact: true }).last().click();
    await page.waitForTimeout(3000);
    let n = 1;
    for (const [name, path] of SCREENS) {
      await page.goto(BASE + path);
      await page.waitForTimeout(2500);
      await page.screenshot({ path: `${OUT}/${label}-${String(n++).padStart(2, '0')}-${name}.png` });
    }
    // Now Playing, from an album (the mini player's label depends on whether the song could start).
    await page.goto(BASE + '/album/al0');
    await page.waitForTimeout(2000);
    await page.getByText('Reckoner').last().click();
    await page.waitForTimeout(1500);
    const mini = page.getByLabel(/^(Now playing|Paused), /).last();
    if (await mini.count()) {
      await mini.click();
      await page.waitForTimeout(1500);
      await page.screenshot({ path: `${OUT}/${label}-${String(n++).padStart(2, '0')}-player.png` });
    } else {
      console.warn(`${label}: no mini player to open Now Playing from`);
    }
    console.log(`captured ${label}`);
    await ctx.close();
  }
  console.log(errors.length ? `\nERRORS:\n${errors.join('\n')}` : '\nno page errors');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})();
