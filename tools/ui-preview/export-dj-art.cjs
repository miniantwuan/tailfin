// Exports the DJ picture (docs/brand/dj-alien-record*.svg) to the PNG sizes the app draws
// (DESIGN.md §2 "DJ picture"). The app has no SVG renderer, so it ships PNGs at @1x/@2x/@3x.
// Exports are square, full-bleed tiles: the SVG's own rounded corner is removed, so the app's
// clip (radius.md, or radius.sm below 32pt) is the only corner.
// Usage (from the repo root): node tools/ui-preview/export-dj-art.cjs
// Needs Playwright's Chromium (the same one capture.cjs uses).
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const OUT = path.join(ROOT, 'app/assets/dj');

// name -> [source file, size in pt]. Full file for 64pt and up; small file below.
const EXPORTS = [
  ['dj-record', 'dj-alien-record.svg', 88], // full art for 64pt and up (no place in the app for now; kept for large uses)
  ['dj-record-small', 'dj-alien-record-small.svg', 56], // the DJ card, rows and tiles (42–56pt), the mini player stand-in
  ['dj-record-mark', 'dj-alien-record-small.svg', 24], // the 24pt mark on Now Playing's source line
];

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  for (const [name, file, pt] of EXPORTS) {
    const svg = fs
      .readFileSync(path.join(ROOT, 'docs/brand', file), 'utf8')
      // Full-bleed tile: drop the rounded corner of the background rect.
      .replace(/(<rect width="100" height="100") rx="[\d.]+"/, '$1')
      .replace(/width="\d+" height="\d+" viewBox/, `width="${pt}" height="${pt}" viewBox`);
    if (/rx="/.test(svg.split('\n')[1])) throw new Error(`${file}: couldn't remove the tile's corner`);
    for (const scale of [1, 2, 3]) {
      const page = await browser.newPage({ viewport: { width: pt, height: pt }, deviceScaleFactor: scale });
      await page.setContent(`<html><body style="margin:0;background:#1F1F29">${svg}</body></html>`);
      const out = path.join(OUT, scale === 1 ? `${name}.png` : `${name}@${scale}x.png`);
      await page.locator('svg').screenshot({ path: out, omitBackground: false });
      await page.close();
      console.log(`wrote ${path.relative(ROOT, out)} (${pt * scale}px)`);
    }
  }
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
