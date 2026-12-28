# Tailfin

A friendlier front end for Jellyfin, built phone-first for music. It also plays movies and shows, and can search and request new music, movies and shows from the same app.

![Tailfin screens](docs/preview.png)

Tailfin doesn't replace Jellyfin. Your Jellyfin server keeps doing the library, streaming and user accounts. Tailfin has these parts:

| Part | What it is | Where it runs | Required? |
|---|---|---|---|
| `app/` | The iPhone / Android app, with an Android TV build (Expo + React Native) | People's phones and TVs | Yes |
| `server/` | A small companion service (Node.js) for search, requests, mixes, invites and reports | Next to Jellyfin | No |
| `tools/beets/` | The "librarian": scripts that tidy music tags with beets and measure how songs sound | A machine that sees your music files | No |
| `tools/ui-preview/` | A fake Jellyfin and Tailfin server with a screenshot script | Developers' computers | No |

```
Phone app ──► Jellyfin            (browse, stream, favorites, playlists, play counts)
          └─► Tailfin server ──► Jellyseerr  (movie / TV requests)
                            └─► Lidarr      (music requests, with an approval queue)
```

Playback works with Jellyfin alone. The Tailfin server adds the extras.

> **Project status.** Tailfin was built for one household and has only been run on one real setup. Everything in the guides was checked against the code, but other setups are untested. Expect rough edges.

## Guides

- **[docs/SELF-HOSTING.md](docs/SELF-HOSTING.md)**: the full guide. What you need, installing the server, every setting, reaching it from outside your home, each optional feature and how to turn it off, building your own app, troubleshooting and security notes.
- **[docs/LIBRARIAN.md](docs/LIBRARIAN.md)**: the optional beets tools.
- **[docs/PRIVACY.md](docs/PRIVACY.md)**: what the app sends and where.
- **[docs/DESIGN.md](docs/DESIGN.md)**: the design rules every screen follows.

## What it does

**With Jellyfin alone**

- Music: home, library (albums, artists, playlists, favorites), album and artist pages, a queue you can reorder, shuffle and repeat, background audio with lock screen and Bluetooth controls, instant mix ("radio"), lyrics, and downloads for offline listening
- Movies and TV playback
- A streaming quality setting for music (original / 320 / 192 / 128 kbps)
- Playback is reported to Jellyfin, so play counts and "continue" keep working

**With the Tailfin server**

- One search box: what's in your library, plus music you can request (through Lidarr) and movies and shows you can request (through Jellyseerr)
- Movie and TV requests go through Jellyseerr **as that user**, so their Jellyseerr permissions, quotas and auto-approve settings still apply
- Music requests have their own approval queue, because Lidarr has no user accounts. Jellyfin admins approve or decline in the app.
- Daily mixes and Discover
- Invite links that create Jellyfin accounts, "Report a problem" on any song, episode or movie, and optional error reports and feedback filed as GitHub issues

Every server feature is optional and switched on by its settings. See the table in [SELF-HOSTING.md, section 2](docs/SELF-HOSTING.md#2-what-you-need).

**Not built:** CarPlay, Android Auto, and over-the-air app updates (a new version needs a new build). Casting to a Chromecast is built; treat it as new.

## Requirements

- **Jellyfin 10.9 or newer** (checked against Jellyfin's source from 10.9 up to 12.2).
- For the server: Docker, or Node.js 24 (the tests also pass on Node 22.23).
- Optional: Jellyseerr / Seerr for movie and TV requests, Lidarr for music requests.

## 1. Run the Tailfin server

The short version, with Docker. Other ways to install (systemd, by hand) and every setting are in [SELF-HOSTING.md, sections 4 and 5](docs/SELF-HOSTING.md#4-install-the-tailfin-server).

1. Copy the example settings and fill them in:

   ```bash
   cp server/.env.example server/.env
   ```

   - `JELLYFIN_URL` (required): how the server reaches Jellyfin, e.g. `http://jellyfin:8096` or `http://192.168.1.10:8096`
   - `SEERR_URL` / `SEERR_API_KEY`: Jellyseerr › Settings › General › API Key
   - `LIDARR_URL` / `LIDARR_API_KEY`: Lidarr › Settings › General › API Key
   - `GITHUB_REPO`: the example file has a sample value. Empty it, or set your own `owner/repo`.
   - Leave empty anything you don't use. That feature is then off.

2. Start it:

   ```bash
   docker compose up -d --build
   ```

3. Check it:

   ```bash
   curl -s http://localhost:8787/api/health
   ```

   It should answer `{"ok":true,"features":{...}}`, with `true` for each feature whose settings you filled in. `true` means the settings are present, not that the keys are right.

If your Jellyfin, Jellyseerr and Lidarr containers share a Docker network, add the `twuanflix` service from `docker-compose.yml` to that compose file so it can reach them by container name.

**People outside your home** need to reach the Tailfin server the same way they reach Jellyfin. The simplest layout is one `https://` address that serves Jellyfin at the root and the Tailfin server under `/tailfin`. See [SELF-HOSTING.md, section 7](docs/SELF-HOSTING.md#7-reaching-it-from-outside-your-home).

**Jellyseerr accounts:** each person must exist in Jellyseerr before their movie or TV requests work. Have them sign in to Jellyseerr once, or use Jellyseerr › Users › Import Jellyfin Users.

## 2. Build the app

There is no store release yet, so you build the app yourself. Builds run in Expo's cloud service (EAS), so no Mac is needed, even for iPhone builds. The app uses native code and does not run in Expo Go.

```bash
cd app
npm install
npx eas-cli@latest login
npx eas-cli@latest init
npx eas-cli@latest build --profile preview --platform android
```

That makes an APK you can install directly and send to other people. iPhone builds need a paid Apple Developer account. Before your first build, make the app yours:

- The name, link scheme and store IDs are in `app/brand.json`. The rest of the app config is in `app/app.config.js`, which reads that file. Use your own IDs.
- A build has no built-in server address unless you set `EXPO_PUBLIC_BUILT_IN_SERVER` when you build. Without it, the sign-in screen asks for the address.

The details, including iPhone, TestFlight, Google Play and what the stores ask for, are in [SELF-HOSTING.md, section 11](docs/SELF-HOSTING.md#11-building-your-own-app).

## 3. Sign in

On the sign-in screen enter your server address (your one address, or the Jellyfin address with its port, e.g. `http://192.168.1.10:8096`) and your normal Jellyfin username and password. The app works out whether a Tailfin server is behind that address. See [SELF-HOSTING.md, section 10](docs/SELF-HOSTING.md#10-connecting-the-app).

---

## Project layout

```
server/src/
  index.ts          Fastify app; checks the Jellyfin token on every /api route
  config.ts         Every setting and which features they switch on
  jellyfin.ts       Verifies tokens, searches the library
  seerr.ts          Jellyseerr search, details and requests (acts as the user)
  lidarr.ts         Lidarr lookup, add artist/album, download progress
  db.ts             SQLite (built into Node)
  routes/           One file per area: search, video, music, mixes, invites, reports, admin...

app/
  brand.json        Name, link scheme, store IDs
  app.config.js     Expo app config (reads brand.json)
  eas.json          Build profiles
  src/app/          Phone screens (Expo Router: each file is a route)
  src/tv/           TV screens
  src/components/   Shared pieces: track rows, tiles, mini player, seek bar, menus
  src/lib/          Jellyfin client (jellyfin.ts), Tailfin server client (twuanflix.ts), player, downloads

tools/
  beets/            The librarian (docs/LIBRARIAN.md)
  lidarr/, jellyfin/, media/   Library maintenance scripts (docs/SELF-HOSTING.md, section 12)
  ui-preview/       Web preview with fake data, and screenshots
```

### Server API

Every `/api` route needs `Authorization: Bearer <the user's Jellyfin token>`, which the server checks with Jellyfin. Two routes are open:

| Method | Path | |
|---|---|---|
| GET | `/api/health` | Which features are switched on |
| GET | `/api/info` | Says that this is a Tailfin server and, if set, the public Jellyfin address |

The rest are defined in `server/src/routes/`. A few of the main ones:

| Method | Path | |
|---|---|---|
| GET | `/api/me` | Who you are and whether you're an admin |
| GET | `/api/search?q=` | Library results plus requestable music, movies and shows |
| POST | `/api/requests/video` | Request a movie or show (through Jellyseerr) |
| GET | `/api/requests/video` | Your movie and TV requests |
| POST | `/api/requests/music` | Request an artist or album (through Lidarr) |

### Developing

```bash
cd server && npm ci && JELLYFIN_URL=http://192.168.1.10:8096 npm run dev
cd server && npm run typecheck && npm test
cd app && npm install && npm run typecheck && npm test
```

`npm test` in `server/` runs against fake Jellyfin, Jellyseerr and Lidarr servers, so it needs no real services. Passing tests mean the code matches those fakes, not that it works with your servers. For the web preview and screenshots see [`tools/ui-preview`](tools/ui-preview/README.md) and [SELF-HOSTING.md, section 13](docs/SELF-HOSTING.md#13-development-preview-tests-and-checks).

UI changes follow [`docs/DESIGN.md`](docs/DESIGN.md).

## Licence

Tailfin is released under the [Mozilla Public License 2.0](LICENSE). You may use, change and share it; if you share changed versions of its files, those files stay under the same licence.
