// Remuxed video downloads: a real Twuanflix server and real ffmpeg against a fake Jellyfin that serves a
// small generated MKV (HEVC, AAC x2, DTS 5.1, PCM 7.1, FLAC, a subtitle and chapters).
// Skipped when ffmpeg isn't installed.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { freePort } from './free-port.mjs';

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;

// Tokens long enough to spot in logs.
const OWNER = 'ownertoken0123456789abcdefOWNER';
const OTHER = 'othertoken0123456789abcdefOTHER';
const NODL = 'nodltoken0123456789abcdefNODL';
const users = {
  [OWNER]: { Id: 'cccc3333cccc3333cccc3333cccc3333', Name: 'Owner', Policy: { IsAdministrator: false, EnableContentDownloading: true } },
  [OTHER]: { Id: 'dddd4444dddd4444dddd4444dddd4444', Name: 'Other', Policy: { IsAdministrator: false, EnableContentDownloading: true } },
  [NODL]: { Id: 'eeee5555eeee5555eeee5555eeee5555', Name: 'NoDownloads', Policy: { IsAdministrator: false, EnableContentDownloading: false } },
};
const MOVIE = 'a1000000000000000000000000000001';
const MOVIE2 = 'a1000000000000000000000000000002';
const VP9 = 'a1000000000000000000000000000003';
const BROKEN = 'a1000000000000000000000000000004';
const HIDDEN = 'a1000000000000000000000000000005';

/** Jellyfin-shaped MediaStream (ProbeResultNormalizer: ffprobe codec names and indexes). */
const stream = (Index, Type, Codec, extra = {}) => ({ Index, Type, Codec, IsExternal: false, IsDefault: false, IsForced: false, IsInterlaced: false, ...extra });
function mediaSource(id, videoCodec, size) {
  const MediaStreams = [
    stream(0, 'Video', videoCodec, { Width: 160, Height: 90, BitDepth: 8, Profile: 'Main', VideoRangeType: 'SDR', IsDefault: true, BitRate: 60_000, CodecTag: videoCodec === 'hevc' ? 'hev1' : undefined }),
    stream(1, 'Audio', 'aac', { Language: 'eng', Channels: 1, BitRate: 69_000 }),
    stream(2, 'Audio', 'aac', { Language: 'spa', Channels: 1, BitRate: 69_000 }),
    stream(3, 'Subtitle', 'subrip', { Language: 'eng', IsTextSubtitleStream: true }),
    stream(4, 'Audio', 'dts', { Language: 'jpn', Channels: 6, IsDefault: true, BitRate: 1_509_000, Profile: 'DTS' }),
    stream(5, 'Audio', 'pcm_s16le', { Language: 'ger', Channels: 8, BitRate: 6_144_000 }),
    stream(6, 'Audio', 'flac', { Language: 'fre', Channels: 2 }),
    // An external subtitle file: never mapped (its index is past the file's own streams).
    stream(7, 'Subtitle', 'subrip', { Language: 'eng', IsExternal: true, Path: '/media/movie.en.srt' }),
  ];
  return {
    Protocol: 'File', Id: id, Path: `/media/movies/Movie ${id.slice(-1)}/Movie.mkv`, Type: 'Default', Container: 'mkv', Size: size,
    Name: 'Movie', IsRemote: false, RunTimeTicks: 20_000_000, VideoType: 'VideoFile', Bitrate: 8_000_000,
    SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: true, DefaultAudioStreamIndex: 4, MediaStreams,
  };
}

function makeMkv(file) {
  const hevc = spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout.toString().includes('libx265');
  const res = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=10:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-f', 'ffmetadata', '-i', 'pipe:0',
    '-filter_complex', '[1]asplit=5[a][b][c][d][e];[c]pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0[c6];[d]pan=7.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0|c6=c0|c7=c0[d8];[e]pan=stereo|c0=c0|c1=c0[e2]',
    '-i', 'data:text/plain;base64,' + Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nHello\n').toString('base64'),
    '-map', '0:v', '-map', '[a]', '-map', '[b]', '-map', '3:s', '-map', '[c6]', '-map', '[d8]', '-map', '[e2]', '-map_chapters', '2',
    ...(hevc ? ['-c:v', 'libx265', '-x265-params', 'log-level=none'] : ['-c:v', 'libx264']),
    '-c:a:0', 'aac', '-c:a:1', 'aac', '-c:a:2', 'dca', '-strict', '-2', '-c:a:3', 'pcm_s16le', '-c:a:4', 'flac', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=spa', '-metadata:s:a:2', 'language=jpn', '-metadata:s:a:3', 'language=ger', '-metadata:s:a:4', 'language=fre',
    '-disposition:a:0', '0', '-disposition:a:2', 'default', file,
  ], { input: ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=Opening\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=End\n' });
  if (res.status !== 0) throw new Error('could not make the test MKV: ' + res.stderr);
  return hevc;
}

/** Fake Jellyfin: /Users/Me, /Items/{id}?userId=&Fields=, /Items/{id}/Download (PhysicalFile with ranges). */
function fakeJellyfin(mkv) {
  const calls = [];
  const size = fs.statSync(mkv).size;
  const tokenOf = (req, u) => u.searchParams.get('ApiKey') ?? req.headers.authorization?.match(/Token="([^"]*)"/)?.[1];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const token = tokenOf(req, u);
    calls.push({ method: req.method, path: p, query: Object.fromEntries(u.searchParams), headers: req.headers });
    const user = users[token];
    const json = (o, s = 200) => res.writeHead(s, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(o));
    if (!user) return res.writeHead(401).end();
    if (p === '/Users/Me') return json(user);
    let m;
    if ((m = p.match(/^\/Items\/(\w+)$/))) {
      const id = m[1];
      if (![MOVIE, MOVIE2, VP9, BROKEN].includes(id)) return json({ type: 'https://tools.ietf.org/html/rfc9110#section-15.5.5', title: 'Not Found', status: 404 }, 404);
      const fields = u.searchParams.get('Fields') ?? '';
      const src = mediaSource(id, id === VP9 ? 'vp9' : 'hevc', size);
      return json({
        Name: 'Movie', Id: id, Type: 'Movie', MediaType: 'Video', IsFolder: false, RunTimeTicks: 20_000_000,
        ...(fields.includes('MediaSources') ? { MediaSources: [src] } : {}),
        // BaseItem.CanDownload(user)
        ...(fields.includes('CanDownload') ? { CanDownload: user.Policy.EnableContentDownloading } : {}),
      });
    }
    if ((m = p.match(/^\/Items\/(\w+)\/Download$/))) {
      if (!user.Policy.EnableContentDownloading) return res.writeHead(403).end();
      if (m[1] === BROKEN) return res.writeHead(500).end();
      if (![MOVIE, MOVIE2].includes(m[1])) return res.writeHead(404).end();
      const r = req.headers.range?.match(/bytes=(\d*)-(\d*)/);
      const h = { 'content-type': 'video/x-matroska', 'accept-ranges': 'bytes', 'content-disposition': 'attachment; filename="Movie.mkv"' };
      if (r) {
        const start = r[1] ? Number(r[1]) : size - Number(r[2]);
        const end = r[1] && r[2] ? Math.min(Number(r[2]), size - 1) : size - 1;
        if (start >= size) return res.writeHead(416, { ...h, 'content-range': `bytes */${size}` }).end();
        res.writeHead(206, { ...h, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
        return req.method === 'HEAD' ? res.end() : fs.createReadStream(mkv, { start, end }).pipe(res);
      }
      res.writeHead(200, { ...h, 'content-length': size });
      return req.method === 'HEAD' ? res.end() : fs.createReadStream(mkv).pipe(res);
    }
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, calls, close: () => server.close() })));
}

async function startServer(jellyfinPort, env) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(join(tmpdir(), 'twuanflix-remux-'));
  const proc = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    env: { ...process.env, PORT: String(port), JELLYFIN_URL: `http://127.0.0.1:${jellyfinPort}`, DATA_DIR: dataDir, LOG_LEVEL: 'info', REMUX_PUBLIC_URL: 'https://dl.example.test/dl', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  proc.stdout.on('data', (c) => (output += c));
  proc.stderr.on('data', (c) => (output += c));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/api/health')).ok) return { base, dataDir, proc, logs: () => output };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Twuanflix server did not start: ' + output);
}

const auth = (t) => ({ Authorization: `Bearer ${t}` });
async function api(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(token ? auth(token) : {}), ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}
async function waitFor(base, jobId, token, until = (b) => b.state !== 'preparing', ms = 30_000) {
  const end = Date.now() + ms;
  for (;;) {
    const r = await api(base, `/api/downloads/remux/${jobId}`, { token });
    if (r.status !== 200 || until(r.body) || Date.now() > end) return r;
    await new Promise((res) => setTimeout(res, 150));
  }
}
const probe = (file) =>
  JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-show_streams', '-show_chapters', '-of', 'json', file]).stdout.toString());

describe('remuxed downloads', { skip: hasFfmpeg ? false : 'ffmpeg is not installed' }, () => {
  let jf, A, hevc, mkv, tmp;

  before(async () => {
    tmp = fs.mkdtempSync(join(tmpdir(), 'twuanflix-remux-src-'));
    mkv = join(tmp, 'movie.mkv');
    hevc = makeMkv(mkv);
    jf = await fakeJellyfin(mkv);
    A = await startServer(jf.port, { REMUX_MAX_JOBS: '1' });
  });
  after(() => {
    A?.proc.kill();
    jf?.close();
  });

  test('health shows remux on, and the API needs a sign-in', async () => {
    const h = await api(A.base, '/api/health');
    assert.equal(h.body.features.remux, true);
    assert.equal((await api(A.base, '/api/me', { token: OWNER })).body.features.remux, true);
    assert.equal((await api(A.base, '/api/downloads/remux', { method: 'POST', body: { itemId: MOVIE, mediaSourceId: MOVIE } })).status, 401);
    assert.equal((await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: 'nope', mediaSourceId: MOVIE } })).status, 400);
  });

  let job, file;
  test('prepares an MP4: video copied as hvc1, every audio track with its language, chapters, no subtitles', async () => {
    const first = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: MOVIE } });
    assert.equal(first.status, 200);
    assert.match(first.body.jobId, /^[0-9a-f]{32}$/);
    assert.equal(first.body.state, 'preparing');
    // Idempotent per person and version (dashes and case don't matter).
    const dashed = MOVIE.replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-').toUpperCase();
    const again = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: dashed } });
    assert.equal(again.body.jobId, first.body.jobId);

    const done = await waitFor(A.base, first.body.jobId, OWNER);
    assert.equal(done.body.state, 'ready', JSON.stringify(done.body) + A.logs());
    assert.ok(done.body.sizeBytes > 1000);
    assert.equal(done.body.url, `https://dl.example.test/dl/${first.body.jobId}/video.mp4`);
    job = done.body;

    // ffmpeg fetched the source as the owner, with the token in a header (never in its command line).
    const dl = jf.calls.filter((c) => c.path === `/Items/${MOVIE}/Download`);
    assert.ok(dl.length >= 1);
    for (const c of dl) {
      assert.equal(c.query.ApiKey, undefined);
      assert.match(c.headers.authorization, new RegExp(`Token="${OWNER}"`));
    }

    const res = await fetch(`${A.base}/dl/${job.jobId}/video.mp4?ApiKey=${OWNER}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    assert.equal(Number(res.headers.get('content-length')), job.sizeBytes);
    assert.ok(res.headers.get('etag'));
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.length, job.sizeBytes);
    file = join(tmp, 'out.mp4');
    fs.writeFileSync(file, bytes);
    // faststart: the index (moov) comes before the media (mdat).
    assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));

    const info = probe(file);
    const v = info.streams.filter((s) => s.codec_type === 'video');
    const a = info.streams.filter((s) => s.codec_type === 'audio');
    assert.equal(v.length, 1);
    if (hevc) assert.equal(v[0].codec_tag_string, 'hvc1');
    assert.deepEqual(a.map((s) => [s.codec_name, s.tags?.language, s.channels]), [
      ['aac', 'eng', 1], // copied
      ['aac', 'spa', 1], // copied
      ['eac3', 'jpn', 6], // DTS 5.1
      ['eac3', 'ger', 6], // PCM 7.1, folded to 5.1
      ['aac', 'fre', 2], // FLAC stereo
    ]);
    assert.deepEqual(a.map((s) => s.disposition.default), [0, 0, 1, 0, 0]); // the file's default audio stays the default
    assert.equal(Number(a[2].bit_rate), 640_000);
    assert.equal(info.streams.filter((s) => s.codec_type === 'subtitle').length, 0);
    assert.deepEqual(info.chapters.map((c) => c.tags.title), ['Opening', 'End']);
  });

  test('serves byte ranges and HEAD for the background downloader', async () => {
    const full = fs.readFileSync(file);
    const url = `${A.base}/dl/${job.jobId}/video.mp4?ApiKey=${OWNER}`;
    let r = await fetch(url, { headers: { Range: 'bytes=0-99' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-length'), '100');
    assert.equal(r.headers.get('content-range'), `bytes 0-99/${full.length}`);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), full.subarray(0, 100));
    r = await fetch(url, { headers: { Range: `bytes=${full.length - 10}-` } });
    assert.equal(r.status, 206);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), full.subarray(full.length - 10));
    r = await fetch(url, { headers: { Range: 'bytes=-5' } });
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), full.subarray(full.length - 5));
    r = await fetch(url, { headers: { Range: `bytes=${full.length}-` } });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), `bytes */${full.length}`);
    // A resume against a changed file (If-Range doesn't match) gets the whole file again.
    r = await fetch(url, { headers: { Range: 'bytes=0-9', 'If-Range': '"something-else"' } });
    assert.equal(r.status, 200);
    await r.arrayBuffer();
    r = await fetch(url, { method: 'HEAD' });
    assert.equal(r.status, 200);
    assert.equal(Number(r.headers.get('content-length')), full.length);
    // Header sign-in works too.
    r = await fetch(`${A.base}/dl/${job.jobId}/video.mp4`, { headers: { Range: 'bytes=0-0', ...auth(OWNER) } });
    assert.equal(r.status, 206);
    await r.arrayBuffer();
  });

  test('only the person who prepared it can see or fetch it', async () => {
    const path = `/dl/${job.jobId}/video.mp4`;
    assert.equal((await fetch(A.base + path)).status, 401);
    assert.equal((await fetch(`${A.base}${path}?ApiKey=wrong`)).status, 401);
    assert.equal((await fetch(`${A.base}${path}?ApiKey=${OTHER}`)).status, 404);
    assert.equal((await fetch(`${A.base}/dl/${'0'.repeat(32)}/video.mp4?ApiKey=${OWNER}`)).status, 404);
    assert.equal((await api(A.base, `/api/downloads/remux/${job.jobId}`, { token: OTHER })).status, 404);
    assert.equal((await api(A.base, `/api/downloads/remux/${job.jobId}`, { method: 'DELETE', token: OTHER })).status, 404);
    // Another person asking for the same file gets their own job.
    const theirs = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OTHER, body: { itemId: MOVIE, mediaSourceId: MOVIE } });
    assert.notEqual(theirs.body.jobId, job.jobId);
    await api(A.base, `/api/downloads/remux/${theirs.body.jobId}`, { method: 'DELETE', token: OTHER });
    // Big files must not go through the Cloudflare tunnel.
    assert.equal((await fetch(`${A.base}${path}?ApiKey=${OWNER}`, { headers: { 'CF-Ray': '8abc-LHR' } })).status, 403);
  });

  test('says unsupported for video the iPhone can\'t play even repackaged, and passes on Jellyfin refusals', async () => {
    const vp9 = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: VP9, mediaSourceId: VP9 } });
    assert.equal(vp9.status, 200);
    assert.equal(vp9.body.state, 'failed');
    assert.equal(vp9.body.error, 'unsupported');
    assert.equal((await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: HIDDEN, mediaSourceId: HIDDEN } })).status, 404);
    assert.equal((await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: MOVIE2 } })).status, 404);
    assert.equal((await api(A.base, '/api/downloads/remux', { method: 'POST', token: NODL, body: { itemId: MOVIE, mediaSourceId: MOVIE } })).status, 403);
  });

  test('a source Jellyfin fails to send ends as failed, and can be tried again', async () => {
    const r = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: BROKEN, mediaSourceId: BROKEN } });
    const done = await waitFor(A.base, r.body.jobId, OWNER);
    assert.equal(done.body.state, 'failed');
    assert.equal(done.body.error, 'failed');
    const retry = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: BROKEN, mediaSourceId: BROKEN } });
    assert.notEqual(retry.body.jobId, r.body.jobId);
    assert.equal(retry.body.state, 'preparing');
  });

  test('jobs past the limit wait their turn (REMUX_MAX_JOBS=1)', async () => {
    const r = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OTHER, body: { itemId: MOVIE, mediaSourceId: MOVIE } });
    const r2 = await api(A.base, '/api/downloads/remux', { method: 'POST', token: OTHER, body: { itemId: MOVIE2, mediaSourceId: MOVIE2 } });
    assert.equal(r2.body.state, 'preparing');
    for (const x of [r, r2]) assert.equal((await waitFor(A.base, x.body.jobId, OTHER)).body.state, 'ready');
  });

  test('releasing deletes the file', async () => {
    const dir = join(A.dataDir, 'remux', job.jobId);
    assert.ok(fs.existsSync(join(dir, 'video.mp4')));
    assert.equal((await api(A.base, `/api/downloads/remux/${job.jobId}`, { method: 'DELETE', token: OWNER })).status, 204);
    assert.equal((await api(A.base, `/api/downloads/remux/${job.jobId}`, { token: OWNER })).status, 404);
    assert.equal((await fetch(`${A.base}/dl/${job.jobId}/video.mp4?ApiKey=${OWNER}`)).status, 404);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fs.existsSync(dir), false);
  });

  test('never logs a token', () => {
    const logs = A.logs();
    assert.ok(logs.includes('/dl/'), 'request logs are on');
    for (const t of [OWNER, OTHER, NODL]) assert.equal(logs.includes(t), false, `token ${t} in the logs`);
  });

  test('fails as busy when the disk is short', async () => {
    const B = await startServer(jf.port, { REMUX_RESERVE_GB: '100000000' });
    try {
      const r = await api(B.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: MOVIE } });
      const done = await waitFor(B.base, r.body.jobId, OWNER);
      assert.equal(done.body.state, 'failed');
      assert.equal(done.body.error, 'busy');
    } finally {
      B.proc.kill();
    }
  });

  test('deletes files nobody released after REMUX_KEEP_HOURS', async () => {
    const C = await startServer(jf.port, { REMUX_KEEP_HOURS: String(2 / 3600) }); // 2 s
    try {
      const r = await api(C.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: MOVIE } });
      assert.equal((await waitFor(C.base, r.body.jobId, OWNER)).body.state, 'ready');
      await new Promise((res) => setTimeout(res, 4000));
      assert.equal((await api(C.base, `/api/downloads/remux/${r.body.jobId}`, { token: OWNER })).status, 404);
      assert.deepEqual(fs.readdirSync(join(C.dataDir, 'remux')), []);
    } finally {
      C.proc.kill();
    }
  });

  test('stays off without ffmpeg or a public address', async () => {
    for (const env of [{ FFMPEG_PATH: '/nonexistent/ffmpeg' }, { REMUX_PUBLIC_URL: '' }, { REMUX_PUBLIC_URL: 'http://not-https.example.test/dl' }]) {
      const D = await startServer(jf.port, env);
      try {
        assert.equal((await api(D.base, '/api/health')).body.features.remux, false, JSON.stringify(env));
        assert.equal((await api(D.base, '/api/downloads/remux', { method: 'POST', token: OWNER, body: { itemId: MOVIE, mediaSourceId: MOVIE } })).status, 503);
      } finally {
        D.proc.kill();
      }
    }
  });
});
