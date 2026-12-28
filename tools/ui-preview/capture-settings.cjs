// Settings only (DESIGN.md §2 "Settings"): the list, the screens behind its rows, a small screen and a tablet.
//   node tools/ui-preview/capture-settings.cjs http://localhost:8100 .preview/shots-settings
// Run against fixture-server.mjs, like capture.cjs. Prints a line for each thing it checks.
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8100';
const OUT = process.argv[3] ?? '.preview/shots-settings';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  // The preview never contacts anything but the fixture.
  const host = new URL(BASE).hostname;
  await page.route('**/*', (route) => {
    const url = route.request().url();
    return url.startsWith('data:') || url.startsWith('blob:') || new URL(url).hostname === host ? route.continue() : route.abort();
  });
  const shot = async (name) => {
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log('captured', name);
  };
  const go = async (path) => {
    await page.goto(BASE + path);
    await page.waitForTimeout(2000);
  };
  const row = (label) => page.getByLabel(label).last();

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

  await go('/settings');
  await shot('s1-settings');
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 3000);
  await shot('s2-settings-bottom');
  console.log('no Last problem row when nothing is recorded:', (await page.getByLabel(/^Last problem/).count()) === 0);

  // Streaming quality: the row shows the choice; picking another applies at once and shows on the row.
  await go('/settings');
  await row(/^Streaming quality, Original$/).click();
  await page.waitForTimeout(1000);
  await shot('s3-streaming-quality');
  await page.getByLabel('Normal · 192 kbps', { exact: true }).last().click();
  await shot('s3b-streaming-quality-normal');
  await page.goBack();
  await page.waitForTimeout(1000);
  console.log('row shows the new streaming quality:', (await page.getByLabel('Streaming quality, Normal · 192 kbps', { exact: true }).count()) > 0);
  await row(/^Song quality, High · 320 kbps$/).click();
  await page.waitForTimeout(1000);
  await shot('s4-song-download-quality');
  await page.getByLabel('Original (lossless when available)', { exact: true }).last().click();
  await page.goBack();
  await page.waitForTimeout(1000);
  console.log('row shows the new download quality, without the bracket:', (await page.getByLabel('Song quality, Original', { exact: true }).count()) > 0);
  await shot('s5-settings-after-choices');

  // The switch, in its card.
  const toggle = page.getByLabel('Download videos over mobile data', { exact: true }).first();
  await toggle.click();
  await page.waitForTimeout(500);
  await shot('s6-settings-mobile-data-on');
  await toggle.click();

  // Each row that opens a screen.
  for (const [label, path] of [
    ['Sign in on a TV', '/sign-in-tv'],
    ['Invites', '/invites'],
    ['Send feedback', '/feedback'],
    [/ server, /, '/settings-server'],
  ]) {
    await go('/settings');
    await row(typeof label === 'string' ? new RegExp(`^${label}$`) : label).click();
    await page.waitForTimeout(1200);
    console.log(`${label} opens ${path}:`, page.url().endsWith(path));
    if (path === '/settings-server') await shot('s7-server');
  }
  await go('/settings');
  await row(/^What’s new$/).click();
  await page.waitForTimeout(1200);
  await shot('s8-whats-new');
  console.log("What's new opens:", page.url().endsWith('/whats-new'));

  // Last problem: the web build records no crashes, so only its "nothing recorded" state can be seen here.
  // The row and the report itself need a phone or an emulator.
  await go('/settings-problem');
  await shot('s9-last-problem-none');

  // Small phone, and a wide screen (the 640pt column).
  await page.setViewportSize({ width: 320, height: 568 });
  await go('/settings');
  await shot('s11-settings-small');
  await page.mouse.move(160, 300);
  await page.mouse.wheel(0, 3000);
  await shot('s11b-settings-small-bottom');
  await page.setViewportSize({ width: 820, height: 1180 });
  await go('/settings');
  await shot('s12-settings-tablet');
  await browser.close();
})();
