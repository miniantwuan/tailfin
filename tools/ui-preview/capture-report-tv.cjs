// Screenshots of "Report a problem" on the TV app's web preview (DESIGN.md §9): the row in a movie's
// More options and an episode's menu, the panel, a choice made, Send with nothing chosen, and sent.
// A layout and copy check only; how focus really moves needs the Shield.
//   cd app && EXPO_TV=1 EXPO_OFFLINE=1 CI=1 npx expo export --platform web --output-dir ../.preview/web-tv
//   FIXTURE_QC_APPROVE_MS=1500 node tools/ui-preview/fixture-server.mjs .preview/web-tv 8101 &
//   node tools/ui-preview/capture-report-tv.cjs http://localhost:8101 .preview/report-tv
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8101';
const OUT = process.argv[3] ?? 'report-tv';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await require('./only-local.cjs')(ctx, BASE).ready;
  const errors = [];
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('404') && !m.text().includes('ERR_FAILED')) errors.push(`console: ${m.text().slice(0, 200)}`);
  });
  const shot = async (name) => {
    await page.waitForTimeout(900);
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log(`captured ${name}; focus on: ${await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName)}`);
  };
  const byLabel = (label, exact = true) => page.getByLabel(label, { exact }).last();
  // Text cut off by its own one-line box inside the open panel.
  const clipped = () =>
    page.evaluate(() => [...document.querySelectorAll('[dir="auto"]')].filter((e) => e.offsetParent && e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent.slice(0, 50)));

  await page.goto(BASE);
  await page.waitForTimeout(2500);
  const address = page.locator('input').first();
  if (await address.count()) {
    await address.fill(BASE);
    await byLabel('Continue').click();
  }
  await page.waitForSelector('text=Recently added', { timeout: 20000 });

  // A movie: More options, then the report panel.
  await page.goto(BASE + '/movie/mv2');
  await page.waitForTimeout(1500);
  await byLabel('More options').click();
  await byLabel('Report a problem').focus();
  await shot('tv-r1-movie-more-report-row');
  await byLabel('Report a problem').click();
  await shot('tv-r2-report-panel');
  console.log('clipped text:', JSON.stringify(await clipped()));
  await byLabel('Send report').click();
  await shot('tv-r3-send-with-nothing-chosen');
  await byLabel('Picture or sound is bad').click();
  await byLabel(/^Ask for a new copy/, false).click();
  await byLabel('Send report').focus();
  await shot('tv-r4-chosen-send-focused');
  await byLabel('Send report').click();
  await shot('tv-r5-sent');
  await byLabel('Done').click();
  await shot('tv-r6-back-on-movie');

  // An episode, from its "…" on the show page.
  await page.goto(BASE + '/show/sr1');
  await page.waitForTimeout(2000);
  const more = page.getByLabel(/^More options, /).first();
  await more.scrollIntoViewIfNeeded();
  await more.click();
  await shot('tv-r7-episode-menu');
  await byLabel('Report a problem').click();
  await shot('tv-r8-episode-report-panel');
  console.log('clipped text:', JSON.stringify(await clipped()));
  await page.keyboard.press('Escape');

  console.log(errors.length ? `\nERRORS:\n${errors.join('\n')}` : '\nno page errors');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})();
