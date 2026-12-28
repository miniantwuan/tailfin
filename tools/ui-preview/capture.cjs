// Signs in to the preview and screenshots every main screen at phone size.
// Usage: node capture.cjs [baseUrl] [outDir]
// Prints any page errors so broken screens are caught, not just ugly ones.
const { chromium, devices } = require('playwright');
const fs = require('fs');

const BASE = process.argv[2] ?? 'http://localhost:8100';
const OUT = process.argv[3] ?? 'shots';

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  // Resume listening off (app/src/lib/resume.ts): every reload here expects an empty player. capture-resume.cjs covers it.
  await ctx.addInitScript(() => localStorage.setItem('twuanflix.previewNoResume', '1'));
  const page = await ctx.newPage();
  // Never let the preview reach a real server (one can be built into the login screen): only-local.cjs.
  const refused = require('./only-local.cjs')(ctx, BASE);
  await refused.ready;
  const errors = [];
  let expectedHttp = [];
  // Browsers reject a pending video play() when a new stream loads (a subtitle/audio switch reloads the
  // stream) or before anyone has tapped the page. Phones don't; these are preview-only.
  const BROWSER_VIDEO_NOISE = /play\(\) (request was interrupted by a new load request|failed because the user didn't interact)/;
  page.on('pageerror', (e) => {
    if (!BROWSER_VIDEO_NOISE.test(e.message)) errors.push(`pageerror: ${e.message}`);
  });
  page.on('console', (m) => {
    // Fixture server has no audio files; those 404s are expected. Refused: the login's "nothing answers" shot.
    // expectedHttp: statuses a step asks for on purpose (Sign in on a TV: an already approved code, Quick Connect off).
    if (expectedHttp.some((st) => m.text().includes(`status of ${st} `))) return;
    if (m.type() === 'error' && !m.text().includes('404') && !m.text().includes('ERR_CONNECTION_REFUSED')) errors.push(`console: ${m.text().slice(0, 200)}`);
  });
  const shot = async (name) => {
    await page.waitForTimeout(1200);
    await page.screenshot({ path: `${OUT}/${name}.png` });
    console.log(`captured ${name}`);
  };

  // "Play on TV" (one button for AirPlay and Chromecast): open its picker, and pick a row by name.
  const openPlayOnTv = async () => {
    await page.getByLabel('Play on TV', { exact: true }).last().click();
    await page.waitForTimeout(1000);
  };
  const pickOnTv = async (name) => {
    await openPlayOnTv();
    await page.getByLabel(name, { exact: true }).last().click();
  };
  // How far a spinner sits from the centre of its round backing (DESIGN.md: centred exactly, both ways).
  const spinnerOffset = (label) =>
    page.evaluate((l) => {
      const sp = [...document.querySelectorAll('[role="progressbar"]')].find((e) => !l || e.getAttribute('aria-label') === l);
      if (!sp) return 'no spinner';
      let back = sp.parentElement;
      while (back && back.getBoundingClientRect().width <= sp.getBoundingClientRect().width + 1) back = back.parentElement;
      const a = sp.getBoundingClientRect();
      const b = back.getBoundingClientRect();
      return `dx ${(a.x + a.width / 2 - (b.x + b.width / 2)).toFixed(1)} dy ${(a.y + a.height / 2 - (b.y + b.height / 2)).toFixed(1)} (backing ${b.width}x${b.height})`;
    }, label);

  await page.goto(BASE);
  await page.waitForTimeout(2500);
  await shot('01-login');
  const host = new URL(BASE).host;
  const inputs = page.locator('input');
  // The app has the owner's real servers built in; always switch to the fixture server first so the
  // preview never contacts them.
  const other = page.getByText('Use a different server', { exact: true });
  if (await other.count()) {
    await other.click();
    await page.waitForTimeout(300);
    await shot('01b-login-servers');
  }
  // One address field (Server address, Username, Password). An address where nothing answers first, for
  // its error; then the fixture, which answers like the one-address setup (Twuanflix under /twuanflix).
  await inputs.nth(0).fill('http://127.0.0.1:59999');
  await inputs.nth(1).fill('alex');
  await inputs.nth(2).fill('pw');
  await page.getByText('Sign in', { exact: true }).last().click();
  await shot('01c-login-unreachable');
  await inputs.nth(0).fill(host);
  if (refused()) console.warn(`refused ${refused()} request(s) to addresses outside the preview`);
  await page.getByText('Sign in', { exact: true }).last().click();
  await shot('02-home');
  await page.getByText('In Rainbows').last().click();
  await shot('03-album');
  // Shuffle asks the server for an order (the fixture takes 1 s): capture the loading state.
  await page.getByText('Shuffle', { exact: true }).last().click();
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/03b-album-shuffling.png` });
  console.log('captured 03b-album-shuffling');
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click();
  await shot('04-album-playing');
  await page.getByLabel(/^Now playing, /).last().click();
  await shot('05-player');
  await page.getByLabel('Queue').last().click();
  await shot('06-queue');
  for (const [name, path] of [['07-search', '/search'], ['08-requests', '/requests'], ['09-library', '/library'], ['10-settings', '/settings']]) {
    await page.goto(BASE + path);
    await page.waitForTimeout(1500);
    if (name === '07-search') await page.locator('input').first().fill('radiohead');
    await shot(name);
  }
  // Admin-only: the invite form (the fixture signs in as an admin with invites turned on).
  await page.goto(BASE + '/invites/new');
  await page.waitForTimeout(1500);
  await shot('11-invite-new');
  // The form scrolls inside its own view, so scroll that (a full-page screenshot can't).
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 2000);
  await shot('11b-invite-new-bottom');
  // The DJ: tapping its tile on Home starts playing and opens Now Playing.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2000);
  await shot('12-home-dj');
  await page.getByLabel(/^DJ, /).first().click();
  await shot('13-dj-player');
  // Watch: the tab, a library grid, a movie with a resume point, a show, and the player.
  for (const [name, path] of [
    ['14-watch', '/watch'],
    ['15-watch-movies', '/watch/library/lib2?name=Movies&kind=movies'],
    ['16-movie-resume', '/watch/movie/mv5'],
    ['16b-movie-no-images', '/watch/movie/mv6'],
    ['17-show', '/watch/show/sr1'],
  ]) {
    await page.goto(BASE + path);
    await page.waitForTimeout(2000);
    await shot(name);
  }
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 900);
  await shot('17b-show-episodes');
  await page.goto(BASE + '/watch/movie/mv5');
  await page.waitForTimeout(1500);
  await page.getByText(/^Resume /).first().click();
  await page.waitForTimeout(4000);
  await shot('18-video-player');
  // A show that's partly on Jellyfin: the request details offer Watch next to Request.
  await page.goto(BASE + '/video/tv/2');
  await page.waitForTimeout(2000);
  await shot('19-request-partial-watch');
  // A Ready title in Search opens its show page instead of the request details.
  await page.goto(BASE + '/search');
  await page.waitForTimeout(1500);
  await page.locator('input').first().fill('radio');
  await page.waitForTimeout(2000);
  await page.getByText('Radio Days', { exact: true }).first().click();
  await shot('20-search-ready-opens-show');
  // Press and hold a Continue watching tile: the video menu sheet.
  await page.goto(BASE + '/watch');
  await page.waitForTimeout(2000);
  const tile = page.getByLabel(/^The Lantern Keeper/).first();
  const box = await tile.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 40);
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
  await shot('21-video-menu');
  // Library's chip for a movies library.
  await page.goto(BASE + '/library?tab=video:lib2');
  await page.waitForTimeout(2000);
  await shot('22-library-movies');
  await page.goto(BASE + '/library?tab=albums');
  await page.waitForTimeout(2000);
  await shot('22b-library-music');
  // Your recap: movies & TV for each period, then music.
  for (const [name, path, chip] of [
    ['23-recap-video-year', '/recap?kind=video', null],
    ['23b-recap-video-month', '/recap?kind=video', 'This month'],
    ['23c-recap-video-all', '/recap?kind=video', 'All time'],
    ['24-recap-music-year', '/recap?kind=music', null],
  ]) {
    await page.goto(BASE + path);
    await page.waitForTimeout(2500);
    if (chip) {
      await page.getByText(chip, { exact: true }).first().click();
      await page.waitForTimeout(2000);
    }
    await shot(name);
  }
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 1400);
  await shot('24b-recap-music-scrolled');
  // Watch genre rows, a genre's See all, music genres and a genre page.
  await page.goto(BASE + '/watch');
  await page.waitForTimeout(2500);
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 1500);
  await shot('25-watch-genre-rows');
  await page.goto(BASE + '/watch/category/anime?name=Anime');
  await page.waitForTimeout(2000);
  await shot('26-watch-category-anime');
  await page.goto(BASE + '/library?tab=genres');
  await page.waitForTimeout(2500);
  await shot('27-library-genres');
  await page.goto(BASE + '/genre/indie?name=' + encodeURIComponent('Alternative & Indie'));
  await page.waitForTimeout(2500);
  await shot('28-music-genre');
  // Press and hold a Next up tile: "Hide next episode".
  await page.goto(BASE + '/watch');
  await page.waitForTimeout(2500);
  const nu = page.getByLabel(/^The Cartographers/).first();
  const nb = await nu.boundingBox();
  await page.mouse.move(nb.x + nb.width / 2, nb.y + 40);
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await shot('29-next-up-menu');
  // Press and hold an episode on its show page: no "Go to show".
  await page.goto(BASE + '/watch/show/sr1');
  await page.waitForTimeout(2500);
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(500);
  const ep = page.getByLabel(/^1\. /).first();
  const eb = await ep.boundingBox();
  await page.mouse.move(eb.x + 60, eb.y + 30);
  await page.mouse.down();
  await page.waitForTimeout(900);
  await page.mouse.up();
  await shot('30-episode-menu');
  // Player controls fade while playing: tap the picture until Close is clickable (not covered).
  const showControls = async () => {
    for (let i = 0; i < 3; i++) {
      const up = await page.getByLabel('Close').first().evaluate((el) => {
        for (let n = el; n; n = n.parentElement) if (getComputedStyle(n).opacity === '0') return false;
        return true;
      }).catch(() => false);
      if (up) return;
      await page.mouse.click(200, 420);
      await page.waitForTimeout(300);
    }
  };
  // Subtitles & audio: an anime-like episode with Japanese/English audio and several subtitles.
  // Started from its show page with a tap, like on a phone (browsers block autoplay otherwise).
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(1500);
  await page.getByLabel('Subtitles and audio').first().click();
  await page.waitForTimeout(1200);
  await shot('31-video-tracks');
  const signs = page.getByText(/Signs & songs/).first();
  if (await signs.count()) {
    await signs.click();
    await page.waitForTimeout(3000);
    await showControls();
    await shot('32-video-after-switch');
  }
  // Casting, against the web build's pretend TV (lib/cast.ts; switched on by this flag).
  const reports = [];
  page.on('request', (r) => /\/Sessions\/Playing/.test(r.url()) && reports.push(`${r.url().replace(/^.*\/Sessions\/Playing/, 'Playing')} ${r.postData() ?? ''}`));
  // Watched marks and the list refreshes that should follow them.
  page.on('request', (r) => /\/UserPlayedItems\/|\/Resume\b|\/Shows\/NextUp/.test(r.url()) && reports.push(`${r.method()} ${r.url().replace(/^https?:\/\/[^/]+/, '').split('?')[0]}`));
  await page.evaluate(() => localStorage.setItem('twuanflix.fakeCast', '1'));
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(2500);
  await showControls();
  await shot('33-video-cast-button');
  await showControls();
  await openPlayOnTv();
  await shot('33a-video-play-on-tv-picker');
  await page.getByLabel('Living Room TV', { exact: true }).last().click();
  // The move takes about a second on the pretend TV: catch the spinner while it's there.
  await page.waitForSelector('[role="progressbar"]', { timeout: 3000 }).catch(() => undefined);
  await page.screenshot({ path: `${OUT}/33b-moving-to-tv.png` });
  console.log('captured 33b-moving-to-tv; video spinner offset:', await spinnerOffset());
  await page.waitForTimeout(3350);
  await shot('34-casting');
  const load = await page.evaluate(() => globalThis.__fakeTv?.getState().lastLoad);
  console.log('cast load:', JSON.stringify(load));
  await page.getByLabel('Subtitles and audio').first().click();
  await page.waitForTimeout(1200);
  await shot('35-casting-tracks');
  const english = page.getByText(/^English$/).last();
  if (await english.count()) {
    await english.click();
    await page.waitForTimeout(1500);
    console.log('tv text tracks:', JSON.stringify(await page.evaluate(() => globalThis.__fakeTv?.getState().textTracks)));
  }
  // Choosing closes the sheet; if it's still open, close it.
  if (!(await page.getByText('Stop casting').count())) await page.goBack().catch(() => undefined);
  await page.waitForTimeout(800);
  await page.getByText('Stop casting').first().click();
  await page.waitForTimeout(200);
  await shot('35b-moving-back');
  await page.waitForTimeout(2800);
  await showControls();
  await shot('36-back-on-phone');
  console.log('reports:\n  ' + reports.map((r) => r.slice(0, 220)).join('\n  '));
  // Next episode and Skip intro. The preview's test clip is short, so the credits are reached on the
  // pretend TV (it runs on the episode's real length): connect, jump to the credits, then Play now.
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(2000);
  await showControls();
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(3500);
  await page.evaluate(() => globalThis.__fakeTv.setState({ position: 4 }));
  await page.waitForTimeout(1500);
  await shot('37-skip-intro');
  console.log('skip intro shown:', await page.getByText('Skip intro').count());
  await page.evaluate(() => { const s = globalThis.__fakeTv.getState(); s && globalThis.__fakeTv.setState({ position: s.duration - 50 }); });
  await page.waitForTimeout(2500);
  await shot('38-next-episode');
  // Landscape: the card keeps beside the middle controls.
  const portrait = page.viewportSize();
  await page.setViewportSize({ width: portrait.height, height: portrait.width });
  await page.waitForTimeout(800);
  await shot('38b-next-episode-landscape');
  await page.setViewportSize(portrait);
  await page.waitForTimeout(800);
  const titleBefore = await page.getByText(/S\d+ · E\d+ · /).first().textContent().catch(() => '');
  await page.getByText('Play now').first().click();
  await page.waitForTimeout(4500);
  await shot('39-next-episode-playing');
  const titleAfter = await page.getByText(/S\d+ · E\d+ · /).first().textContent().catch(() => '');
  console.log('next episode:', titleBefore, '->', titleAfter, '| tv load:', JSON.stringify(await page.evaluate(() => globalThis.__fakeTv.getState().lastLoad?.url.match(/videos\/(\w+)/)?.[1])));
  await page.getByText('Stop casting').first().click().catch(() => undefined);
  await page.waitForTimeout(1500);
  console.log('reports since casting:\n  ' + reports.slice(-12).map((r) => r.replace(/"(MediaSourceId|CanSeek|AudioStreamIndex|SubtitleStreamIndex|IsPaused)":[^,]*,/g, '').slice(0, 150)).join('\n  '));
  await page.evaluate(() => localStorage.removeItem('twuanflix.fakeCast'));
  // After moving on: episode 1 is watched (out of Continue watching), Next up shows episode 2.
  await page.goto(BASE + '/watch');
  await page.waitForTimeout(3000);
  await shot('40-watch-after-next-episode');
  console.log('watch tab mentions:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('[aria-label]')].map((e) => e.getAttribute('aria-label')).filter((l) => /Signal Lost/.test(l)).slice(0, 6))));
  // Video downloads (DESIGN.md §2 "Video downloads"), against the web build's fake engine (about 3 s
  // per download). Alerts don't render in the web build, so the Pause / Remove / "Download season"
  // confirmations can't be captured here; they're checked on a phone.
  // Moves inside the app without reloading, so downloads started in this page are still in memory.
  const softGo = async (path) => {
    await page.evaluate((p) => {
      history.pushState({}, '', p);
      dispatchEvent(new PopStateEvent('popstate'));
    }, path);
    await page.waitForTimeout(1500);
    if (!page.url().endsWith(path)) await page.goto(BASE + path);
  };
  await page.goto(BASE + '/watch/movie/mv1');
  await page.waitForTimeout(2500);
  await shot('41-movie-download');
  const dl = page.getByText('Download', { exact: true }).first();
  console.log('movie Download shown:', await dl.count());
  if (await dl.count()) {
    await dl.click();
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${OUT}/41b-movie-downloading.png` });
    console.log('captured 41b-movie-downloading');
    await page.waitForTimeout(4000);
    await shot('41c-movie-downloaded');
  }
  // A show's episodes: a download button on each row and "Download season" in the list's header.
  await softGo('/watch/show/sr1');
  await page.waitForTimeout(1000);
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 700);
  await shot('42-show-episode-downloads');
  console.log('Download season shown:', await page.getByText('Download season', { exact: true }).count());
  const epDl = page.locator('[aria-label="Download"]').first();
  if (await epDl.count()) {
    await epDl.click();
    await page.waitForTimeout(500);
    await shot('42b-episode-downloading');
    await page.waitForTimeout(3500);
    await shot('42c-episode-downloaded');
  }
  // Library › Movies & TV › Downloads.
  await softGo('/library?tab=videoDownloads');
  await page.waitForTimeout(1000);
  await shot('43-library-video-downloads');
  const showRow = page.getByLabel(/^Static Bloom, /).first();
  if (await showRow.count()) {
    await showRow.click();
    await page.waitForTimeout(600);
    await shot('43b-library-video-downloads-show');
  }
  // On mobile data with "Download videos over mobile data" off, downloads wait for Wi-Fi (the web engine
  // reads this switch at each start).
  await page.evaluate(() => localStorage.setItem('twuanflix.preview.network', 'cellular'));
  await softGo('/watch/movie/mv4');
  await page.waitForTimeout(1000);
  const dl4 = page.getByText('Download', { exact: true }).first();
  if (await dl4.count()) {
    await dl4.click();
    await page.waitForTimeout(1500);
    await shot('45-movie-waiting-wifi');
    console.log('waiting note shown:', await page.getByText('Waiting for Wi-Fi to download.').count());
  }
  await softGo('/watch/show/sr2');
  await page.waitForTimeout(1000);
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 700);
  const epDl2 = page.locator('[aria-label="Download"]').first();
  if (await epDl2.count()) {
    await epDl2.click();
    await page.waitForTimeout(1500);
    await shot('45b-episode-waiting-wifi');
  }
  await softGo('/library?tab=videoDownloads');
  await page.waitForTimeout(1000);
  await shot('45c-library-waiting-wifi');
  await page.evaluate(() => localStorage.removeItem('twuanflix.preview.network'));
  // A file this phone can't play as it is (the fixture's mkv): no Download, and the page says why.
  await softGo('/watch/movie/mv2');
  await page.waitForTimeout(1500);
  await shot('46-movie-cant-save');
  console.log("can't-save note shown:", await page.getByText("This file can't be saved to this phone.").count());
  // Settings: "Download videos over mobile data".
  await softGo('/settings');
  await page.waitForTimeout(800);
  const toggle = page.getByLabel('Download videos over mobile data').first();
  if (await toggle.count()) {
    await toggle.scrollIntoViewIfNeeded();
    await shot('44-settings-video-mobile-data');
    await toggle.click();
    await page.waitForTimeout(500);
    await shot('44b-settings-video-mobile-data-on');
  }
  // Casting music (DESIGN.md §2 "Casting music"), against the pretend TV: play an album, open Now Playing,
  // tap Cast; the TV gets the queue and Now Playing's header says "Playing on" / "Living Room TV".
  const musicReports = [];
  page.on('request', (r) => /\/Sessions\/Playing/.test(r.url()) && musicReports.push(`${r.url().replace(/^.*\/Sessions\/Playing/, 'Playing')} ${(r.postData() ?? '').replace(/"(CanSeek|PlayMethod)":[^,}]*,?/g, '')}`));
  await page.evaluate(() => localStorage.setItem('twuanflix.fakeCast', '1'));
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1200);
  await page.getByLabel(/^Now playing, /).last().click();
  await shot('47-player-cast-button');
  await openPlayOnTv();
  await shot('47a-player-play-on-tv-picker');
  await page.getByLabel('Living Room TV', { exact: true }).last().click();
  await page.waitForTimeout(2000);
  await shot('47b-player-casting');
  console.log('music playing on TV shown:', await page.getByLabel('Playing on Living Room TV.').count());
  const tvQueue = await page.evaluate(() => globalThis.__fakeTv?.getState().queue.map((q) => `${q.item.metadata.title} [${q.item.contentType}] ${q.item.url.replace(/^https?:\/\/[^/]+/, '').replace(/ApiKey=[^&]+/, 'ApiKey=…').slice(0, 90)}`));
  console.log('tv queue:\n  ' + (tvQueue ?? []).join('\n  '));
  // Next on the phone moves the TV on; Jellyfin hears "stopped" for one song and "start" for the next.
  await page.getByLabel('Next', { exact: true }).last().click();
  await page.waitForTimeout(2000);
  await shot('47c-player-casting-next');
  // The mini player says where it plays too.
  await page.getByLabel('Close').first().click();
  await page.waitForTimeout(1000);
  await shot('47d-mini-player-casting');
  console.log('mini player line shown:', await page.getByText('Playing on Living Room TV').count());
  // Disconnecting brings the music back to this phone, paused.
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(1000);
  await openPlayOnTv();
  await shot('47d2-player-picker-connected');
  await page.getByLabel('This phone', { exact: true }).last().click();
  await page.waitForTimeout(1500);
  await shot('47e-player-back-on-phone');
  console.log('back on phone, play button:', await page.getByLabel(/^(Play|Pause)$/).last().getAttribute('aria-label'));
  console.log('music cast reports:\n  ' + musicReports.map((r) => r.slice(0, 200)).join('\n  '));
  // Casting again (47e shows the phone back at the TV's time, paused): the spinner says "Moving to Living Room TV" until the TV plays.
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(100);
  await page.screenshot({ path: `${OUT}/47f-player-moving-to-tv.png` });
  console.log('music spinner offset:', await spinnerOffset());
  console.log('captured 47f-player-moving-to-tv; moving line shown:', await page.getByText('Moving to Living Room TV').count());
  await page.waitForTimeout(2000);
  console.log('header after moving:', await page.getByText('Playing on', { exact: true }).count(), await page.getByText('Living Room TV', { exact: true }).count());
  await pickOnTv('This phone');
  await page.waitForTimeout(1500);
  await page.evaluate(() => localStorage.removeItem('twuanflix.fakeCast'));
  // The Play on TV picker as an iPhone shows it: the preview can draw the "AirPlay and Bluetooth" row
  // (Apple's picker itself exists only on the phone). With the pretend TV, then with no Chromecast found.
  await page.evaluate(() => {
    localStorage.setItem('twuanflix.fakeAirPlay', '1');
    localStorage.setItem('twuanflix.fakeCast', '1');
  });
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(2500);
  await showControls();
  await openPlayOnTv();
  await shot('48-video-picker-airplay');
  console.log('picker rows:', JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('[role="radio"], [aria-label="AirPlay and Bluetooth"]')].map((e) => `${e.getAttribute('aria-label')} ${e.getAttribute('aria-checked') ?? ''} ${Math.round(e.getBoundingClientRect().height)}pt`))));
  await page.evaluate(() => localStorage.removeItem('twuanflix.fakeCast'));
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(2500);
  await showControls();
  await page.screenshot({ path: `${OUT}/48b-video-top-bar-airplay-only.png` });
  console.log('captured 48b-video-top-bar-airplay-only');
  await showControls();
  await openPlayOnTv();
  await shot('48c-video-picker-no-chromecasts');
  console.log('no chromecasts line:', await page.getByText('No TVs found on this Wi-Fi').count());
  // Now Playing (music): the same button and picker.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1200);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(800);
  await openPlayOnTv();
  await shot('48d-player-picker-airplay');
  await page.evaluate(() => localStorage.removeItem('twuanflix.fakeAirPlay'));

  // Casting fixes (52): the phone's time follows the TV, a video left on the TV after closing the player,
  // and a cast the TV can't play. The pretend TV here reports its position only when its status changes
  // (fakeCastNoProgress), as the Cast library does on an iPhone once its progress timer has stopped, so
  // the time moving proves the app's own clock follows the TV. Alerts don't render in the web build: the
  // app's real Alert.alert call is recorded (lib/cast.ts) and drawn over the page for the screenshot.
  const castTime = () => page.evaluate(() => [(document.body.innerText.match(/\b\d+:\d\d\b/) ?? [])[0], globalThis.__fakeTv?.getState().position]);
  const drawAlert = () =>
    page.evaluate(() => {
      const a = (globalThis.__alerts ?? []).at(-1);
      if (!a) return 'no alert';
      const d = document.createElement('div');
      d.id = 'preview-alert';
      d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;z-index:99999;font-family:-apple-system,system-ui,sans-serif';
      d.innerHTML = `<div style="width:270px;background:rgba(40,40,44,.97);border-radius:14px;color:#fff;text-align:center;overflow:hidden"><div style="padding:18px 16px 16px"><div style="font-weight:600;font-size:17px">${a.title}</div><div style="font-size:13px;margin-top:4px">${a.message ?? ''}</div></div><div style="border-top:0.5px solid rgba(255,255,255,.2);padding:11px;color:#0a84ff;font-size:17px">OK</div></div>`;
      document.body.appendChild(d);
      return `${a.title} / ${a.message}`;
    });
  const pickerState = () =>
    page.evaluate(() => [...document.querySelectorAll('[role="radio"]')].map((e) => `${e.getAttribute('aria-label')} checked=${e.getAttribute('aria-checked')}`));
  await page.evaluate(() => {
    localStorage.setItem('twuanflix.fakeCast', '1');
    localStorage.setItem('twuanflix.fakeCastNoProgress', '1');
    localStorage.removeItem('twuanflix.fakeCastFail');
  });
  // (a) Music: Now Playing's time follows the TV, also after the TV moves on to the next song.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1200);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(800);
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(3000);
  await shot('52a-music-casting-time-1');
  console.log('music time (phone, tv):', JSON.stringify(await castTime()));
  await page.waitForTimeout(3800);
  await shot('52a2-music-casting-time-2');
  console.log('music time 4 s later (phone, tv):', JSON.stringify(await castTime()));
  await page.evaluate(() => { const s = globalThis.__fakeTv.getState(); globalThis.__fakeTv.setState({ position: s.duration - 2 }); });
  await page.waitForTimeout(6000);
  console.log('after the TV moved on (phone, tv):', JSON.stringify(await castTime()), 'song:', (await page.evaluate(() => document.body.innerText.match(/Reckoner|House of Cards/)?.[0])));
  await page.getByLabel('Close').first().click();
  await page.waitForTimeout(1000);
  const bar1 = await page.evaluate(() => [...document.querySelectorAll('div')].find((d) => d.style.width?.endsWith('%') && d.offsetHeight === 2)?.style.width);
  await page.waitForTimeout(3000);
  const bar2 = await page.evaluate(() => [...document.querySelectorAll('div')].find((d) => d.style.width?.endsWith('%') && d.offsetHeight === 2)?.style.width);
  await shot('52a3-music-mini-player-casting');
  console.log('mini player progress moves:', bar1, '->', bar2);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(800);
  await pickOnTv('This phone');
  await page.waitForTimeout(1500);
  // (b) Video: close the player while casting, the mini player shows it; tap reopens the casting view.
  const vidReports = [];
  page.on('request', (r) => /\/Sessions\/Playing/.test(r.url()) && vidReports.push(`${r.url().replace(/^.*\/Sessions\/Playing/, 'Playing')} ${(r.postData() ?? '').replace(/"(MediaSourceId|CanSeek|AudioStreamIndex|SubtitleStreamIndex|PlayMethod)":[^,]*,/g, '').slice(0, 140)}`));
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(2500);
  await showControls();
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(3500);
  await page.getByLabel('Close').first().click();
  await page.waitForTimeout(1500);
  await shot('52b-video-mini-player-casting');
  console.log('TV after closing the player:', await page.evaluate(() => globalThis.__fakeTv.getState().status?.playerState), '| mini player:', await page.getByLabel(/^Now playing, /).last().getAttribute('aria-label'));
  const before = vidReports.length;
  await page.waitForTimeout(11000);
  console.log('reported while closed:\n  ' + vidReports.slice(before).join('\n  '));
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(2000);
  await shot('52b2-video-reopened-casting');
  console.log('reopened (time, tv):', JSON.stringify(await castTime()), '| Stop casting shown:', await page.getByText('Stop casting').count());
  // Closed again, then music started: the video on the TV stops first and the music plays there.
  await page.getByLabel('Close').first().click();
  await page.waitForTimeout(1200);
  await page.evaluate(() => { history.pushState({}, '', '/'); dispatchEvent(new PopStateEvent('popstate')); });
  await page.waitForTimeout(2000);
  await page.getByText('In Rainbows').last().click().catch(() => undefined);
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click().catch(() => undefined);
  await page.waitForTimeout(2500);
  console.log('after starting music: tv plays', await page.evaluate(() => globalThis.__fakeTv.getState().status?.customData?.kind), '| mini player:', await page.getByLabel(/^Now playing, /).last().getAttribute('aria-label').catch(() => 'none'));
  console.log('video reports at the end:\n  ' + vidReports.slice(-2).join('\n  '));
  // (c) A cast the TV can't play: it buffers, then drops the video. The Alert, the session ends, the phone
  // carries on from the same moment, and the picker has "This phone" checked again.
  await page.evaluate(() => {
    localStorage.removeItem('twuanflix.fakeCastNoProgress');
    localStorage.setItem('twuanflix.fakeCastFail', '1');
  });
  await page.goto(BASE + '/watch/show/sr4');
  await page.waitForTimeout(2500);
  await page.getByText(/^(Play|Resume)( S\d+ · E\d+)?$/).first().click();
  await page.waitForTimeout(3000);
  const phoneAt = await page.evaluate(() => document.querySelector('video')?.currentTime);
  await showControls();
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(3000);
  console.log('alert:', await drawAlert());
  await page.screenshot({ path: `${OUT}/52c-video-cast-failed-alert.png` });
  console.log('captured 52c-video-cast-failed-alert');
  await page.evaluate(() => document.getElementById('preview-alert')?.remove());
  await page.waitForTimeout(1500);
  await showControls();
  await shot('52c2-video-back-on-phone');
  console.log('phone before casting / now:', phoneAt, JSON.stringify(await page.evaluate(() => ({ at: document.querySelector('video')?.currentTime, paused: document.querySelector('video')?.paused }))), '| still connected:', await page.evaluate(() => globalThis.__fakeTv.getState().connected), '| "Moving" shown:', await page.getByText(/Moving/).count());
  await showControls();
  await openPlayOnTv();
  await shot('52c3-video-picker-this-phone');
  console.log('picker rows:', JSON.stringify(await pickerState()));
  await page.getByLabel('Living Room TV', { exact: true }).last().click();
  await page.waitForTimeout(500);
  console.log('picking the TV again connects:', await page.evaluate(() => globalThis.__fakeTv.getState().connected));
  await page.waitForTimeout(3000);
  // Music: a queue the TV can't play comes back to the phone the same way.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByText('In Rainbows').last().click();
  await page.waitForTimeout(1500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1200);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(800);
  await pickOnTv('Living Room TV');
  await page.waitForTimeout(3500);
  console.log('music cast failed: alert', JSON.stringify(await page.evaluate(() => globalThis.__alerts?.at(-1))), '| connected', await page.evaluate(() => globalThis.__fakeTv.getState().connected), '| "Moving" shown:', await page.getByText(/Moving/).count());
  await page.evaluate(() => {
    localStorage.removeItem('twuanflix.fakeCastFail');
    localStorage.removeItem('twuanflix.fakeCast');
  });
  // Sign in on a TV (DESIGN.md §2): the TV asks the fixture for a Quick Connect code (as the TV app does),
  // the phone approves it from Settings. Then a code that doesn't exist, and Quick Connect turned off
  // (the fixture's 401, as FIXTURE_NO_QUICKCONNECT=1 gives, for this one call).
  await softGo('/settings');
  await page.waitForTimeout(800);
  const tvCodeButton = page.getByLabel('Sign in on a TV', { exact: true }).last();
  await tvCodeButton.scrollIntoViewIfNeeded();
  await shot('55a-settings-sign-in-tv');
  await tvCodeButton.click();
  await page.waitForTimeout(1000);
  await shot('55b-sign-in-tv-empty');
  const tvCodeField = page.getByLabel('TV code', { exact: true }).last();
  const signInTv = page.getByLabel('Sign in the TV', { exact: true }).last();
  console.log('Sign in the TV disabled while empty:', await signInTv.getAttribute('aria-disabled'));
  const tvRequest = await fetch(`${BASE}/QuickConnect/Initiate`, {
    method: 'POST',
    headers: { Authorization: 'MediaBrowser Client="Twuanflix TV", Device="Android TV", DeviceId="preview-tv", Version="0.1.0"' },
  }).then((r) => r.json());
  await tvCodeField.fill(tvRequest.Code);
  await shot('55c-sign-in-tv-filled');
  await signInTv.click();
  await page.waitForTimeout(800);
  await shot('55d-sign-in-tv-success');
  const tvState = await fetch(`${BASE}/QuickConnect/Connect?secret=${tvRequest.Secret}`).then((r) => r.json());
  console.log('TV code approved:', tvState.Authenticated);
  await page.getByLabel('Done', { exact: true }).last().click();
  await page.waitForTimeout(1000);
  console.log('Done goes back to Settings:', page.url().endsWith('/settings'));
  await softGo('/sign-in-tv');
  // The same code again (already approved): still the success state.
  expectedHttp = [500, 401];
  await tvCodeField.fill(tvRequest.Code);
  await signInTv.click();
  await page.waitForTimeout(800);
  console.log('already-approved shows success:', await page.getByText('Your TV is signing in', { exact: true }).count());
  // Fresh from Settings again (so the header keeps its back arrow).
  await page.goto(BASE + '/settings');
  await page.waitForTimeout(2500);
  await page.getByLabel('Sign in on a TV', { exact: true }).last().click();
  await page.waitForTimeout(1000);
  await tvCodeField.fill('000000');
  await signInTv.click();
  await page.waitForTimeout(800);
  await shot('55e-sign-in-tv-wrong-code');
  await page.route(/\/QuickConnect\/Authorize/, (route) => route.fulfill({ status: 401, contentType: 'text/plain', body: 'Quick connect is disabled' }));
  await tvCodeField.fill('123456');
  await signInTv.click();
  await page.waitForTimeout(800);
  await shot('55f-sign-in-tv-quick-connect-off');
  console.log('still signed in after Quick Connect off:', !page.url().includes('login'));
  await page.unroute(/\/QuickConnect\/Authorize/);
  expectedHttp = [];
  // Send feedback (DESIGN.md §2): Settings group, the form step by step, a screenshot from the photo
  // picker (a fixture image, 1170x2532, which the app shrinks to 1600 px), success, then the two errors.
  // Play a song first (so "Include what's playing" shows), then go to Settings inside the app (the
  // report's screen is the album page).
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(2500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1000);
  await softGo('/settings');
  const feedbackButton = page.getByLabel('Send feedback', { exact: true }).last();
  await feedbackButton.scrollIntoViewIfNeeded();
  await shot('56a-settings-feedback');
  await feedbackButton.click();
  await page.waitForTimeout(1000);
  await shot('56b-feedback-empty');
  const sendFeedback = page.getByLabel('Send', { exact: true }).last();
  console.log('Send disabled while empty:', await sendFeedback.getAttribute('aria-disabled'));
  await page.getByLabel("Something's wrong", { exact: true }).last().click();
  await page.locator('textarea').last().fill('The song skipped twice when I tapped next on the lock screen.');
  await shot('56c-feedback-bug-text');
  console.log('Send enabled with a choice and text:', await sendFeedback.getAttribute('aria-disabled'));
  await page.getByLabel('I have an idea', { exact: true }).last().click();
  await shot('56d-feedback-idea');
  await page.getByLabel("Something's wrong", { exact: true }).last().click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByLabel('Add a screenshot', { exact: true }).last().click();
  await (await chooser).setFiles(require('path').join(__dirname, 'feedback-screenshot.png'));
  await page.waitForTimeout(1500);
  await shot('56e-feedback-screenshot');
  // What the app sends (the fixture logs it too).
  const sent = page.waitForRequest((r) => r.url().endsWith('/api/feedback') && r.method() === 'POST');
  await sendFeedback.click();
  const body = JSON.parse((await sent).postData() ?? '{}');
  console.log('feedback sent:', JSON.stringify({ ...body, screenshot: body.screenshot && `${body.screenshot.type} ${Math.round((body.screenshot.data.length * 0.75) / 1024)} KB` }));
  await page.waitForTimeout(800);
  await shot('56f-feedback-sent');
  await page.getByLabel('Done', { exact: true }).last().click();
  await page.waitForTimeout(1000);
  console.log('Done goes back to Settings:', page.url().endsWith('/settings'));
  // The draft was cleared once sent; a new one, then no connection (the text stays), then too many.
  await page.getByLabel('Send feedback', { exact: true }).last().click();
  await page.waitForTimeout(1000);
  console.log('draft cleared after sending:', (await page.locator('textarea').last().inputValue()) === '');
  await page.getByLabel("Something's wrong", { exact: true }).last().click();
  await page.locator('textarea').last().fill('Downloads stop when the screen locks.');
  await page.route(/\/api\/feedback$/, (route) => route.abort('connectionrefused'));
  expectedHttp = [429];
  await sendFeedback.click();
  await page.waitForTimeout(800);
  await shot('56g-feedback-no-connection');
  await page.unroute(/\/api\/feedback$/);
  // Leaving by accident keeps the draft.
  await page.goBack();
  await page.waitForTimeout(800);
  await page.getByLabel('Send feedback', { exact: true }).last().click();
  await page.waitForTimeout(1000);
  console.log('draft kept after leaving:', await page.locator('textarea').last().inputValue());
  await page.route(/\/api\/feedback$/, (route) => route.fulfill({ status: 429, contentType: 'application/json', body: '{"error":"Too many reports in a short time. Try again in a little while."}' }));
  await sendFeedback.click();
  await page.waitForTimeout(800);
  await shot('56h-feedback-too-many');
  await page.unroute(/\/api\/feedback$/);
  expectedHttp = [];
  // ---------- 60: menu and tabs, Recap switch, Toast, DJ picture (DESIGN.md §2 "Menu and tabs", "Toast", "DJ picture") ----------
  const visible = (loc) => loc.locator('visible=true').first();
  const openMenuHere = async () => {
    await visible(page.getByLabel('Menu', { exact: true })).click();
    await page.waitForTimeout(700);
  };
  const chooseInMenu = async (row) => {
    await openMenuHere();
    await visible(page.getByLabel(row, { exact: true })).click();
    await page.waitForTimeout(2000);
  };
  const showToast = async (message, undoName) => {
    await page.evaluate(([m, n]) => window.__twuanflixToast(m, n), [message, undoName]);
    await page.waitForTimeout(400);
  };
  const DISLIKE_SONG = "This song won't play in your DJ, mixes, radio or shuffles anymore.";
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await shot('60a-home-menu-button');
  console.log('tabs:', JSON.stringify(await page.getByRole('tab').allInnerTexts()));
  await openMenuHere();
  await shot('60b-menu-open');
  const menuRows = [];
  for (const row of ['Your recap', 'Your music taste', 'Requests', 'Settings', 'Close menu']) {
    const el = page.getByLabel(row, { exact: true }).locator('visible=true').first();
    if (await el.count()) menuRows.push(`${row} y=${Math.round((await el.boundingBox()).y)}`);
  }
  console.log('menu rows:', JSON.stringify(menuRows));
  // The menu badge, close up (3x crop of the title row's left end).
  await visible(page.getByLabel('Close menu', { exact: true })).click();
  await page.waitForTimeout(600);
  {
    const b = await visible(page.getByLabel('Menu', { exact: true })).boundingBox();
    await page.screenshot({ path: `${OUT}/62a-menu-badge-zoom.png`, clip: { x: 0, y: b.y - 8, width: 200, height: b.height + 16 } });
    console.log('captured 62a-menu-badge-zoom (button box', Math.round(b.width), 'x', Math.round(b.height), ')');
  }
  // Swipe left to close, wherever it starts: a menu row (which must not be chosen), the top row, the scrim.
  // A swipe right or a mostly vertical drag does nothing. (Mouse drags in the preview; a finger on a phone.)
  const swipeFrom = async (x, y, dx, dy = 0) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let k = 1; k <= 8; k++) await page.mouse.move(x + (dx * k) / 8, y + (dy * k) / 8);
    await page.mouse.up();
    await page.waitForTimeout(700);
  };
  const menuOpen = async () => (await page.getByLabel('Close menu', { exact: true }).count()) > 0;
  for (const [what, where] of [
    ['a menu row (Settings)', async () => visible(page.getByLabel('Settings', { exact: true })).boundingBox()],
    ['the top row (name)', async () => visible(page.getByText('Alex', { exact: true })).boundingBox()],
    ['the scrim', async () => visible(page.getByLabel('Close menu', { exact: true })).boundingBox()],
  ]) {
    await openMenuHere();
    const b = await where();
    const path = new URL(page.url()).pathname;
    await swipeFrom(b.x + b.width / 2, b.y + b.height / 2, -160);
    console.log(`swipe left from ${what} closes the menu:`, !(await menuOpen()), '| no row chosen:', new URL(page.url()).pathname === path);
    if (await menuOpen()) await page.keyboard.press('Escape');
    await page.waitForTimeout(400);
  }
  await openMenuHere();
  {
    const b = await visible(page.getByLabel('Your recap', { exact: true })).boundingBox();
    const at = new URL(page.url()).pathname;
    await swipeFrom(b.x + 40, b.y + b.height / 2, 120);
    console.log('swipe right keeps the menu open:', await menuOpen(), '| no row chosen:', new URL(page.url()).pathname === at);
    await swipeFrom(b.x + 40, b.y + b.height / 2, -20, 200);
    console.log('vertical drag keeps the menu open:', await menuOpen(), '| no row chosen:', new URL(page.url()).pathname === at);
    await swipeFrom(b.x + 40, b.y + b.height / 2, 0, 12);
    console.log('small drag inside a row keeps the menu open:', await menuOpen(), '| no row chosen:', new URL(page.url()).pathname === at);
    const half = await visible(page.getByLabel('Your recap', { exact: true })).boundingBox();
    await swipeFrom(half.x + 120, half.y + half.height / 2, -40);
    console.log('short swipe springs back (menu open):', await menuOpen());
  }
  await visible(page.getByLabel('Close menu', { exact: true })).click();
  await page.waitForTimeout(600);
  console.log('scrim closes the menu:', (await page.getByLabel('Close menu', { exact: true }).count()) === 0);
  await openMenuHere();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(600);
  console.log('Escape (Back) closes the menu:', (await page.getByLabel('Close menu', { exact: true }).count()) === 0);
  for (const [name, path] of [['60c-tab-library', '/library'], ['60d-tab-watch', '/watch'], ['60e-tab-search', '/search']]) {
    await softGo(path);
    await page.waitForTimeout(1000);
    await shot(name);
  }
  // From Watch, Your recap opens on Movies & TV; the switch goes to Music.
  await softGo('/watch');
  await chooseInMenu('Your recap');
  await shot('60f-recap-video-from-watch');
  await visible(page.getByRole('radio', { name: 'Music', exact: true })).click();
  await page.waitForTimeout(2000);
  await shot('60g-recap-music');
  // From Home, Requests, then Your music taste (placeholder for now).
  await softGo('/');
  await chooseInMenu('Requests');
  await shot('60h-requests-from-menu');
  await page.goBack();
  await page.waitForTimeout(1500);
  console.log('Back returns to Home:', new URL(page.url()).pathname === '/');
  await chooseInMenu('Your music taste');
  await shot('60i-music-taste-placeholder');
  // A person with no picture: the placeholder (the fixture leaves the tag out with FIXTURE_NO_USER_PICTURE=1;
  // here the picture itself is answered 404, which the app shows the same way).
  await page.route(/\/UserImage/, (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await openMenuHere();
  await shot('60i2-menu-no-picture');
  await page.unroute(/\/UserImage/);
  // Toast: above the tab bar (nothing playing), above the mini player on a tab and on a detail page.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await showToast(DISLIKE_SONG, 'Reckoner');
  await shot('60j-toast-no-mini-player');
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(2500);
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1500);
  await showToast(DISLIKE_SONG, 'Reckoner');
  await shot('60k-toast-detail-mini-player');
  await softGo('/');
  await showToast("This artist won't play in your DJ, mixes, radio or shuffles anymore.", 'Radiohead');
  await shot('60l-toast-tab-mini-player');
  await visible(page.getByLabel('Undo', { exact: true })).click();
  await page.waitForTimeout(400);
  console.log('Undo closes the toast:', (await page.getByLabel('Undo', { exact: true }).count()) === 0);
  await showToast(DISLIKE_SONG, 'Reckoner');
  await page.waitForTimeout(6500);
  console.log('toast gone after 6 s:', (await page.getByText(DISLIKE_SONG).count()) === 0);
  // DJ picture: the card (88pt), and the mini player stand-in (42pt) for a DJ song without art.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByLabel(/^DJ, /).first().scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 120);
  await shot('60m-dj-card');
  // No art anywhere (answered 404 from a fresh load, so nothing comes from the browser's cache).
  await page.route(/\/Items\/[^/]+\/Images\/Primary/, (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(2500);
  await page.goBack();
  await page.waitForTimeout(1500);
  await shot('60n-dj-mini-player-no-art');
  await page.unroute(/\/Items\/[^/]+\/Images\/Primary/);
  // The exported art at every size the rules name (an asset sheet, not an app screen): 88 (card, full file),
  // 56 and 42 (rows, mini player), 20 (the source-line mark), clipped as the app clips them.
  {
    const dir = require('path').join(__dirname, '../../app/assets/dj');
    const uri = (f) => 'data:image/png;base64,' + fs.readFileSync(require('path').join(dir, f)).toString('base64');
    const tile = (f, pt) =>
      `<figure style="margin:0;display:flex;flex-direction:column;align-items:center;gap:6px"><img src="${uri(f)}" style="width:${pt}px;height:${pt}px;border-radius:${pt < 32 ? 6 : 10}px"><figcaption style="font:12px -apple-system,sans-serif;color:#A0A0B0">${pt}pt</figcaption></figure>`;
    const sheet = await ctx.newPage();
    await sheet.setContent(
      `<body style="margin:0;background:#0B0B0F;padding:16px;display:flex;gap:16px;align-items:flex-end;align-content:flex-start;flex-wrap:wrap">${tile('dj-record@3x.png', 88)}${tile('dj-record-small@3x.png', 56)}${tile('dj-record-small@3x.png', 42)}${tile('dj-record-mark@3x.png', 20)}` +
        `<div style="font:15px -apple-system,sans-serif;color:#A0A0B0;display:flex;align-items:center;gap:6px;width:100%"><img src="${uri('dj-record-mark@3x.png')}" style="width:20px;height:20px;border-radius:6px"> DJ · Similar to Radiohead</div></body>`,
    );
    await sheet.waitForTimeout(300);
    await sheet.screenshot({ path: `${OUT}/60o-dj-picture-sizes.png` });
    console.log('captured 60o-dj-picture-sizes');
    await sheet.close();
  }
  // ---------- 61: Your music taste, Dislike shortcuts, the DJ card's choices (DESIGN.md "Your music taste and the DJ") ----------
  // Alerts don't render on web: lib/previewAlerts.ts notes them (with buttons) and can press one.
  const drawLastAlert = () =>
    page.evaluate(() => {
      const a = (globalThis.__alertLog ?? []).at(-1);
      if (!a) return 'no alert';
      const d = document.createElement('div');
      d.id = 'preview-alert';
      d.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center;z-index:99999;font-family:-apple-system,system-ui,sans-serif';
      const btns = a.buttons.map((b) => `<div style="flex:1;padding:11px;color:${/Start over|Remove/.test(b) ? '#ff453a' : '#0a84ff'};font-size:17px;border-left:0.5px solid rgba(255,255,255,.2)">${b}</div>`).join('');
      d.innerHTML = `<div style="width:270px;background:rgba(40,40,44,.97);border-radius:14px;color:#fff;text-align:center;overflow:hidden"><div style="padding:18px 16px 16px"><div style="font-weight:600;font-size:17px">${a.title}</div><div style="font-size:13px;margin-top:4px">${a.message ?? ''}</div></div><div style="display:flex;border-top:0.5px solid rgba(255,255,255,.2)">${btns}</div></div>`;
      document.body.appendChild(d);
      return `${a.title} / ${a.message} [${a.buttons.join(', ')}]`;
    });
  const clearDrawnAlert = () => page.evaluate(() => document.getElementById('preview-alert')?.remove());
  const chipIn = (group, chip) => visible(page.locator(`[role="radiogroup"][aria-label^="${group}"]`).getByRole('radio', { name: chip, exact: true }));
  // A song's menu: Dislike song, then its Toast on the album page.
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(2500);
  // Press and hold a song row (its ••• is hidden from screen readers, so the hold opens the same menu).
  {
    const box = await visible(page.getByLabel(/^Intro, /)).boundingBox();
    await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(800);
    await page.mouse.up();
  }
  await page.waitForTimeout(1000);
  await shot('61a-song-menu-dislike');
  await visible(page.getByText('Dislike song', { exact: true })).click();
  await page.waitForTimeout(1000);
  await shot('61b-song-dislike-toast');
  console.log('song toast shown on the album page:', (await page.getByText("This song won't play", { exact: false }).count()) > 0);
  // Now Playing: the thumbs-down off, then on with its own Toast (Reckoner, a favorite: the heart goes off too).
  await page.getByText('Reckoner').last().click();
  await page.waitForTimeout(1200);
  await page.getByLabel(/^Now playing, /).last().click();
  await page.waitForTimeout(1200);
  console.log("album page's toast didn't follow onto Now Playing:", (await page.getByText("This song won't play", { exact: false }).count()) === 0);
  await shot('61c-player-thumbs-off');
  await visible(page.getByLabel('Dislike song', { exact: true })).click();
  await page.waitForTimeout(1200);
  await shot('61d-player-thumbs-on-toast');
  console.log('thumbs-down on:', await page.getByLabel('Disliked', { exact: true }).count(), '| heart now:', await page.getByLabel('Favorite', { exact: true }).count() ? 'off' : 'on');
  await visible(page.getByLabel('Disliked', { exact: true })).click();
  await page.waitForTimeout(1000);
  console.log('tap again undoes:', (await page.getByLabel('Dislike song', { exact: true }).count()) > 0);
  // Undone some other way than its own Undo: the Toast about it closes (DESIGN.md "Toast").
  console.log('toast closed by thumbs-down undo:', (await page.getByText("This song won't play", { exact: false }).count()) === 0);
  await shot('61d2-player-thumbs-undo-toast-gone');
  // Now Playing's ••• adds Dislike artist.
  await visible(page.getByLabel('More', { exact: true })).click();
  await page.waitForTimeout(800);
  await shot('61e-player-menu-dislike-artist');
  await page.goBack();
  await page.waitForTimeout(800);
  // Artist page: the ••• sheet, then Dislike artist (Toast, and the "Disliked" line).
  await page.goto(BASE + '/artist/ar0');
  await page.waitForTimeout(2500);
  await visible(page.getByLabel('More options', { exact: true })).click();
  await page.waitForTimeout(1000);
  await shot('61f-artist-sheet');
  await visible(page.getByLabel('Dislike artist', { exact: true })).click();
  await page.waitForTimeout(1200);
  await shot('61g-artist-disliked-toast');
  // Your music taste: the page, Others opened, a genre Dislike with its Toast, Left out, Start over.
  await page.goto(BASE + '/music-taste');
  await page.waitForTimeout(3000);
  await shot('61h-taste-page');
  await visible(page.getByText('Your artists', { exact: true })).scrollIntoViewIfNeeded();
  await shot('61i-taste-artists');
  // The fixture's unplayed families: with "Other" no longer a row, there may be none (then no Others row).
  if (await page.getByLabel(/^Others in your library/).count()) {
    await visible(page.getByLabel(/^Others in your library/)).click();
    await page.waitForTimeout(500);
    await visible(page.getByLabel(/^Others in your library/)).scrollIntoViewIfNeeded();
    await shot('61j-taste-others-open');
  } else console.log('no Others in your library row (every owned family is played in the fixture)');
  await chipIn('Metal', 'Dislike, four of four').scrollIntoViewIfNeeded();
  await chipIn('Metal', 'Dislike, four of four').click();
  await page.waitForTimeout(1200);
  await shot('61k-taste-genre-dislike-toast');
  await visible(page.getByText('Left out', { exact: true })).scrollIntoViewIfNeeded();
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, 3000);
  await page.waitForTimeout(800);
  await shot('61l-taste-left-out');
  await visible(page.getByText('Start over', { exact: true })).click();
  await page.waitForTimeout(400);
  console.log('start over alert:', await drawLastAlert());
  await shot('61m-taste-start-over-confirm');
  await clearDrawnAlert();
  await page.evaluate(() => globalThis.__pressAlert('Start over'));
  await page.waitForTimeout(1500);
  console.log('Left out gone after Start over:', (await page.getByText('Left out', { exact: true }).count()) === 0);
  // All artists: the list, a search, no match.
  await page.mouse.wheel(0, -6000);
  await visible(page.getByLabel('Show all artists', { exact: true })).scrollIntoViewIfNeeded();
  await visible(page.getByLabel('Show all artists', { exact: true })).click();
  await page.waitForTimeout(2500);
  await shot('61n-all-artists');
  await visible(page.getByLabel('Search your artists', { exact: true })).fill('ra');
  await page.waitForTimeout(1500);
  await shot('61o-all-artists-search');
  await visible(page.getByLabel('Search your artists', { exact: true })).fill('slep');
  await page.waitForTimeout(1500);
  await shot('61p-all-artists-no-match');
  // A new person with no plays (the page's answer reshaped as the server gives it then).
  await page.route(/\/api\/taste$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const r = await route.fetch();
    const j = await r.json();
    j.otherGenres = [...j.genres.map((g) => ({ key: g.key, name: g.name, artistCount: 3, choice: g.choice })), ...j.otherGenres];
    j.genres = [];
    j.artists = [];
    j.summary = { plays: 0, favorites: 0, mainFamilies: [], hasPlays: false };
    return route.fulfill({ response: r, json: j });
  });
  await page.goto(BASE + '/music-taste');
  await page.waitForTimeout(3000);
  await shot('61q-taste-no-plays');
  await page.unroute(/\/api\/taste$/);
  // The DJ card's choices; a change while the DJ plays says when it applies.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByLabel(/^DJ, /).first().scrollIntoViewIfNeeded();
  await page.mouse.wheel(0, 200);
  await shot('61r-dj-card-chips');
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(2000);
  await page.goBack();
  await page.waitForTimeout(1500);
  await chipIn('Mood', 'Chill').click();
  await page.waitForTimeout(1000);
  await shot('61s-dj-card-change-pending');
  // The next set follows the mood; songs the mood was widened for say so on Now Playing (with the DJ mark).
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(2500);
  await shot('61t-player-dj-mood-note');
  await page.goBack();
  await page.waitForTimeout(1500);
  await chipIn('Mood', 'Any mood').click();
  await page.waitForTimeout(800);
  // Everything left out: the Alert with "Open music taste".
  await page.route(/\/api\/dj(\?|$)/, (route) =>
    route.fulfill({ json: { tracks: [], segments: [], similarity: false, tasteSeen: true, settings: { mode: 'mixed', mood: 'any' }, nothingLeft: true, message: 'Nothing left to play. Change your music taste to bring some back.' } }),
  );
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(1500);
  console.log('nothing left alert:', await drawLastAlert());
  await shot('61u-dj-nothing-left-alert');
  await clearDrawnAlert();
  await page.evaluate(() => globalThis.__pressAlert('Open music taste'));
  await page.waitForTimeout(1500);
  console.log('Open music taste goes to the page:', new URL(page.url()).pathname === '/music-taste');
  await page.unroute(/\/api\/dj(\?|$)/);
  // First DJ tap: someone who has never seen the page gets it instead of the set.
  await page.route(/\/api\/me$/, async (route) => {
    const r = await route.fetch();
    return route.fulfill({ response: r, json: { ...(await r.json()), tasteSeen: false } });
  });
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(3000);
  console.log('first DJ tap opens:', new URL(page.url()).pathname + new URL(page.url()).search);
  await shot('61v-first-dj-tap');
  await chipIn('Rock', 'Dislike, four of four').click();
  await page.waitForTimeout(1200);
  await shot('61w-first-dj-tap-toast-above-footer');
  await page.unroute(/\/api\/me$/);
  await visible(page.getByLabel('Start the DJ', { exact: true })).click();
  await page.waitForTimeout(3000);
  console.log('Start the DJ opens Now Playing:', new URL(page.url()).pathname === '/player');
  // ---------- 62: music taste feedback round (DESIGN.md: Less, All artists by genre, compact DJ card, DJ header) ----------
  // Now Playing from the DJ with an ordinary reason (no mood note): header "Playing from" / [mark] DJ, reason above the title.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  // The whole card (top row and both chip rows) in view, centred.
  await page.evaluate(() => document.querySelector('[aria-label^="DJ, "]')?.parentElement?.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(400);
  await shot('62b-dj-card-compact');
  console.log('DJ card label:', await page.getByLabel(/^DJ, /).first().getAttribute('aria-label'));
  await page.getByLabel(/^DJ, /).first().click();
  await page.waitForTimeout(2500);
  await shot('62c-player-dj-reason');
  console.log('reason line:', await page.getByLabel(/^Why the DJ picked this/).first().getAttribute('aria-label').catch(() => 'none'));
  // Its ••• : Play less of this song / artist, before the Dislikes.
  await visible(page.getByLabel('More', { exact: true })).click();
  await page.waitForTimeout(800);
  await shot('62d-player-menu-less');
  await visible(page.getByText('Play less of this song', { exact: true })).click();
  await page.waitForTimeout(1000);
  console.log('Less shows no toast:', (await page.getByText("won't play", { exact: false }).count()) === 0);
  await visible(page.getByLabel('More', { exact: true })).click();
  await page.waitForTimeout(800);
  await shot('62e-player-menu-less-set');
  console.log('Play less of this song checked:', await visible(page.getByRole('button', { name: 'Play less of this song' })).getAttribute('aria-checked'));
  await page.goBack();
  await page.waitForTimeout(800);
  // A song menu from a list (album page) showing Less.
  await page.goto(BASE + '/album/al0');
  await page.waitForTimeout(2500);
  {
    const box = await visible(page.getByLabel(/^Intro, /)).boundingBox();
    await page.mouse.move(box.x + box.width / 3, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(800);
    await page.mouse.up();
  }
  await page.waitForTimeout(1000);
  await shot('62f-song-menu-less');
  await page.goBack();
  await page.waitForTimeout(800);
  // Artist sheet: three rows, then Less set (checkmark, no toast).
  await page.goto(BASE + '/artist/ar1');
  await page.waitForTimeout(2500);
  await visible(page.getByLabel('More options', { exact: true })).click();
  await page.waitForTimeout(1000);
  await visible(page.getByLabel('Play less of this artist', { exact: true })).click();
  await page.waitForTimeout(1200);
  console.log('artist Less shows no toast:', (await page.getByText("won't play", { exact: false }).count()) === 0);
  await visible(page.getByLabel('More options', { exact: true })).click();
  await page.waitForTimeout(1000);
  await shot('62g-artist-sheet-less-set');
  await page.goBack();
  await page.waitForTimeout(800);
  // Taste page: genre rows with Less; set one to Less; artist rows with chips under the full width.
  await page.goto(BASE + '/music-taste');
  await page.waitForTimeout(3000);
  await chipIn('Rock', 'Less, three of four').click();
  await page.waitForTimeout(1000);
  console.log('genre Less shows no toast:', (await page.getByText("won't play", { exact: false }).count()) === 0);
  await shot('62h-taste-genres-less');
  // How the four chips fit: each row's chips on one line, and the widest group's width.
  const chipFit = await page.evaluate(() =>
    [...document.querySelectorAll('[role="radiogroup"]')]
      .filter((g) => g.getBoundingClientRect().height > 0)
      .map((g) => {
        const r = [...g.querySelectorAll('[role="radio"]')].map((c) => c.getBoundingClientRect());
        const lines = new Set(r.map((x) => Math.round(x.top))).size;
        return { group: g.getAttribute('aria-label'), lines, used: Math.round(r.at(-1).right - r[0].left), avail: Math.round(g.getBoundingClientRect().width) };
      }),
  );
  console.log('chip groups on more than one line:', JSON.stringify(chipFit.filter((g) => g.lines > 1)));
  console.log('widest chip group:', JSON.stringify(chipFit.sort((a, b) => b.used - a.used)[0]), 'of', chipFit.length, 'groups');
  await visible(page.getByText('Your artists', { exact: true })).scrollIntoViewIfNeeded();
  await shot('62i-taste-artists-less');
  // All artists in genre sections, "More artists" last, no combined credits.
  await page.goto(BASE + '/taste-artists');
  await page.waitForTimeout(3000);
  await shot('62j-all-artists-sections');
  const heads = await page.locator('[role="heading"]').allInnerTexts();
  console.log('All artists sections:', JSON.stringify(heads));
  const names = await page.evaluate(() => [...document.querySelectorAll('[role="radiogroup"]')].map((g) => g.getAttribute('aria-label')));
  console.log('combined credits shown:', JSON.stringify(names.filter((n) => /\/| feat\.? /i.test(n))));
  await visible(page.getByText('More artists', { exact: true })).scrollIntoViewIfNeeded();
  await page.waitForTimeout(600);
  await shot('62k-all-artists-more-artists');
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(600);
  await shot('62l-all-artists-sticky-header');
  await visible(page.getByLabel('Search your artists', { exact: true })).fill('ra');
  await page.waitForTimeout(1500);
  await shot('62m-all-artists-search-sections');
  console.log('sections after search "ra":', JSON.stringify(await page.locator('[role="heading"]').allInnerTexts()));
  // Now Playing's ••• on small phones: the header stays, the rows scroll down to "Sleep timer" (DESIGN.md §3 Sheets).
  for (const [w, h] of [[375, 667], [320, 568]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(BASE + '/album/al0');
    await page.waitForTimeout(2500);
    await page.getByText('Reckoner').last().click();
    await page.waitForTimeout(1500);
    await page.getByLabel(/^Now playing, /).last().click();
    await page.waitForTimeout(1500);
    await visible(page.getByLabel('More', { exact: true })).click();
    await page.waitForTimeout(1000);
    await shot(`62n-player-menu-${w}x${h}-top`);
    const sleepRow = visible(page.getByText(/^Sleep timer/));
    await sleepRow.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500);
    await shot(`62o-player-menu-${w}x${h}-sleep-timer`);
    const box = await sleepRow.boundingBox();
    const header = await visible(page.getByText('Radiohead · In Rainbows', { exact: true })).boundingBox().catch(() => null);
    console.log(`${w}x${h} menu: Sleep timer row bottom ${Math.round(box.y + box.height)} of ${h} | header still on screen:`, Boolean(header && header.y >= 0));
    await page.goBack();
    await page.waitForTimeout(800);
  }
  await page.setViewportSize(devices['iPhone 13'].viewport);

  // What's new after an update (roadmap 1.7). The sign-in above was a fresh install, so nothing may have
  // shown and the version must be remembered; an older remembered version opens the sheet once.
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  const seenFresh = await page.evaluate(() => localStorage.getItem('twuanflix.whatsNewSeen'));
  const shownFresh = await page.getByText('Done', { exact: true }).count();
  await page.evaluate(() => localStorage.setItem('twuanflix.whatsNewSeen', '"0.0.1"'));
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  const shownUpdate = await page.getByText('Done', { exact: true }).count();
  await shot('63a-whats-new');
  if (shownUpdate) await page.getByText('Done', { exact: true }).last().click();
  await page.waitForTimeout(800);
  await shot('63b-whats-new-closed');
  await page.goto(BASE + '/');
  await page.waitForTimeout(2500);
  const shownAgain = await page.getByText('Done', { exact: true }).count();
  console.log(`What's new: fresh install shown ${shownFresh} (want 0), remembered ${seenFresh}; after an update shown ${shownUpdate} (want 1); next launch shown ${shownAgain} (want 0)`);
  if (shownFresh || shownUpdate !== 1 || shownAgain || !seenFresh) errors.push("What's new: wrong launch behaviour (see the line above)");
  for (const [w, h] of [[320, 568]]) {
    await page.setViewportSize({ width: w, height: h });
    await page.goto(BASE + '/whats-new');
    await page.waitForTimeout(2000);
    await shot(`63c-whats-new-${w}x${h}`);
  }
  await page.setViewportSize(devices['iPhone 13'].viewport);
  console.log(errors.length ? `\nERRORS:\n${errors.join('\n')}` : '\nno page errors');
  await browser.close();
  process.exit(errors.length ? 1 : 0);
})();
