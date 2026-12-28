// Screenshots the TV app's web preview (EXPO_TV=1 export) at the TV's 960×540 canvas, moving focus from
// the script (the browser has no D-pad focus engine). A layout and copy check only: how focus really
// moves, held keys and the on-screen keyboard need the Shield (DESIGN.md §9 "Auditing TV").
//
//   cd app && EXPO_TV=1 EXPO_OFFLINE=1 CI=1 npx expo export --platform web --output-dir ../.preview/web-tv
//   FIXTURE_QC_APPROVE_MS=1500 node tools/ui-preview/fixture-server.mjs .preview/web-tv 8101 &
//   node tools/ui-preview/capture-tv.cjs http://localhost:8101 .preview/shots-tv
const { chromium } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8101';
const OUT = process.argv[3] ?? 'shots-tv';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  // Never let the preview reach a real server (one can be built into the sign-in screen): only-local.cjs.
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
  const focus = async (label, exact = true) => {
    const el = byLabel(label, exact);
    await el.scrollIntoViewIfNeeded();
    await el.focus();
  };
  // Holding Select: the browser's stand-in is holding the mouse button.
  const hold = async (locator) => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
  };

  // Sign in: the server address, then the fixture approves the Quick Connect code by itself.
  await page.goto(BASE);
  await page.waitForTimeout(2500);
  const address = page.locator('input').first();
  if (await address.count()) {
    await address.fill(BASE);
    await byLabel('Continue').click();
  }
  await page.waitForSelector('text=Recently added', { timeout: 20000 });

  // Music (Phase 1c). Home: landing (Continue watching), the DJ tile in Jump into music, an album tile further down.
  await page.getByRole('button', { name: /^Continue, / }).first().focus();
  await shot('tv-30-home');
  // Holding Select on a Continue watching tile on Home: the same menu as on Watch.
  const homeNext = page.locator('[aria-label*="S1"], [aria-label*="S2"]').first();
  if (await homeNext.count()) {
    await hold(homeNext);
    await shot('tv-30b-home-hold-menu');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(500);
  }
  await focus('DJ, Nonstop music');
  await shot('tv-31-home-dj-focused');
  const lower = page.getByText('Recently played', { exact: true });
  if (await lower.count()) {
    await lower.scrollIntoViewIfNeeded();
    await shot('tv-32-home-lower-rows');
  }
  // Library: albums (landing), a sort chip, artists, genres, playlists, favorites.
  await page.goto(BASE + '/library');
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^In Rainbows/ }).first().focus();
  await shot('tv-33-library-albums');
  await focus('Year');
  await shot('tv-34-library-sort-focused');
  for (const [label, name] of [['Artists', 'tv-35-library-artists'], ['Genres', 'tv-36-library-genres'], ['Playlists', 'tv-37-library-playlists'], ['Favorites', 'tv-38-library-favorites']]) {
    await page.getByRole('radio', { name: label, exact: true }).click();
    await page.waitForTimeout(700);
    await shot(name);
  }
  // Album, artist and genre pages.
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(1500);
  await shot('tv-39-album');
  const song = page.getByRole('button', { name: /^Reckoner/ }).first();
  await song.focus();
  await shot('tv-40-album-song-focused');
  await page.goto(BASE + '/library');
  await page.waitForTimeout(1000);
  await page.getByRole('radio', { name: 'Playlists', exact: true }).click();
  await page.waitForTimeout(700);
  const playlist = page.locator('[role="button"][aria-label*="song"]').first();
  if (await playlist.count()) {
    await playlist.click();
    await page.waitForTimeout(1200);
    await shot('tv-40b-playlist');
  }
  await page.goto(BASE + '/artist/ar1');
  await page.waitForTimeout(1500);
  await shot('tv-41-artist');
  await page.mouse.wheel(0, 500);
  await shot('tv-42-artist-albums');
  await page.goto(BASE + '/library');
  await page.waitForTimeout(1000);
  await page.getByRole('radio', { name: 'Genres', exact: true }).click();
  await page.waitForTimeout(700);
  await page.locator('[role="button"][aria-label*="album"]').first().click();
  await page.waitForTimeout(1200);
  await shot('tv-43-genre');
  // Now Playing, reached inside the app (a page load would stop the music): Library, an album, Play.
  await page.goto(BASE + '/library');
  await page.waitForTimeout(1500);
  await page.getByRole('button', { name: /^In Rainbows/ }).first().click();
  await page.waitForTimeout(1500);
  await byLabel('Play').click();
  await page.waitForTimeout(1500);
  await shot('tv-44-now-playing');
  await byLabel('Position').focus();
  await shot('tv-45-now-playing-seek-focused');
  await byLabel('Shuffle off').click();
  await byLabel('Repeat off').click();
  await byLabel('Repeat all').click();
  await byLabel('Shuffle on').focus();
  await shot('tv-45b-now-playing-shuffle-repeat-one');
  await byLabel('Repeat this song').click();
  await byLabel('Shuffle on').click();
  await byLabel('Up next').click();
  await shot('tv-46-now-playing-up-next');
  await page.keyboard.press('Escape');
  await page.goBack();
  await page.waitForTimeout(800);
  await page.getByRole('button', { name: /^Nude/ }).first().focus();
  await shot('tv-47-album-while-playing');
  await page.goBack();
  await page.waitForTimeout(800);
  await page.getByLabel(/^Now playing, /).last().focus();
  await shot('tv-48-library-now-playing-pill');
  // The DJ from Home.
  await page.getByRole('tab', { name: 'Home' }).click();
  await page.waitForSelector('text=Jump into music');
  await byLabel('DJ, Nonstop music').click();
  await page.waitForTimeout(2000);
  await shot('tv-49-now-playing-dj');
  await page.goBack();
  await page.waitForTimeout(800);
  const mixTile = page.getByRole('button', { name: /^Daily Mix|^Discover/ }).first();
  if (await mixTile.count()) {
    await mixTile.click();
    await page.waitForTimeout(1200);
    await shot('tv-50-mix');
  }

  await page.goto(BASE + '/watch');
  await page.waitForSelector('text=Recently added', { timeout: 20000 });

  // Watch: landing (first tile of the first row), a row's See all, the hold menu.
  const tiles = page.locator('[role="button"][aria-label]');
  await tiles.first().focus();
  await shot('tv-01-watch');
  const seeAll = page.getByLabel(/^See all, /).nth(1);
  const seeAllName = await seeAll.getAttribute('aria-label');
  await seeAll.scrollIntoViewIfNeeded();
  await seeAll.focus();
  await shot('tv-02-watch-see-all-focused');
  const nextUpTile = page.locator('[aria-label*="S1"], [aria-label*="S2"]').first();
  await hold(nextUpTile);
  await shot('tv-03-watch-hold-menu');
  await page.keyboard.press('Escape');
  await page.goBack().catch(() => undefined);
  await page.goto(BASE + '/watch');
  await page.waitForSelector('text=Recently added');

  // See all: a category, chips, then every movie and show from Recently added.
  await byLabel(seeAllName).click();
  await page.waitForTimeout(800);
  await page.locator('[role="button"][aria-label]').last().focus().catch(() => undefined);
  await shot('tv-04-see-all-category');
  await focus('Shows');
  await shot('tv-05-see-all-chip-focused');
  await byLabel('Shows').click();
  await byLabel('Year').click();
  await shot('tv-06-see-all-shows-by-year');
  await page.goto(BASE + '/watch');
  await page.waitForSelector('text=Recently added');
  await byLabel('See all, Recently added').click();
  await shot('tv-07-see-all-everything');
  await page.mouse.wheel(0, 900);
  await shot('tv-08-see-all-scrolled');

  // Movie page: More options, the full description.
  await page.goto(BASE + '/watch');
  await page.waitForSelector('text=Recently added');
  // mv2 (Saltwater Roads) has the fixture's long overview.
  await page.goto(BASE + '/movie/mv2');
  await page.waitForTimeout(1500);
  await shot('tv-09-movie');
  await focus('More options');
  await shot('tv-10-movie-more-focused');
  await byLabel('More options').click();
  await shot('tv-11-movie-more-panel');
  await page.getByLabel(/^Mark (un)?watched$/).last().click();
  await shot('tv-12-movie-marked');
  const overview = page.getByRole('button', { name: /^Two cousins/ }).last();
  await overview.focus();
  await shot('tv-13-movie-overview-focused');
  await overview.click();
  await shot('tv-14-movie-overview-panel');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await shot('tv-14b-movie-overview-scrolled');

  // Show page: More options, an episode's hold menu.
  const showHref = await page.evaluate(async () => {
    const r = await fetch('/Shows/NextUp?Limit=1', { headers: { Authorization: 'MediaBrowser Token="tok"' } }).then((x) => x.json()).catch(() => null);
    return r?.Items?.[0]?.SeriesId ? `/show/${r.Items[0].SeriesId}` : null;
  });
  if (showHref) {
    await page.goto(BASE + showHref);
    await page.waitForTimeout(2000);
    await shot('tv-15-show');
    await byLabel('More options').click();
    await shot('tv-16-show-more-panel');
    await page.goto(BASE + showHref);
    await page.waitForTimeout(2000);
    const more = page.getByLabel(/^More options, /).first();
    await more.focus();
    await shot('tv-17-show-episode-more-focused');
    await more.click();
    await shot('tv-17b-show-episode-menu');
  }

  // Search: landing, results as you type, nothing found.
  await page.goto(BASE + '/search');
  await page.waitForTimeout(1500);
  await shot('tv-18-search');
  await page.locator('input').first().fill('the');
  await shot('tv-19-search-results');
  const firstResult = page.locator('[role="button"][aria-label]').nth(0);
  await firstResult.focus();
  await shot('tv-20-search-result-focused');
  await page.locator('input').first().fill('zzzz');
  await shot('tv-21-search-no-results');
  await page.getByRole('tab', { name: 'Search' }).focus();
  await shot('tv-22-search-nav-focused');

  // A movie with a resume point (Resume, Play from start, Remove from Continue watching in More options).
  await page.goto(BASE + '/movie/mv1');
  await page.waitForTimeout(1500);
  await byLabel('More options').click();
  await shot('tv-23-movie-resume-more-panel');

  console.log(errors.length ? `ERRORS:\n${errors.join('\n')}` : 'no page errors');
  await browser.close();
})();
