# Self-hosting Tailfin

This guide is for someone who already runs Jellyfin and wants to use Tailfin with their own servers. It covers what each part does, what you need and what's optional, every server setting, how to connect the app, how to build your own copy of the app, and what to do when something doesn't work.

> **Project status.** Tailfin was built for one household and is being prepared for wider use. Everything here was checked against the code, but it has only been run on one real setup (Jellyfin 12.2 on Proxmox, behind a Cloudflare Tunnel). Treat other setups as untested and expect rough edges.

Contents

1. [What Tailfin is](#1-what-tailfin-is)
2. [What you need](#2-what-you-need)
3. [Quick start: music only, no server](#3-quick-start-music-only-no-server)
4. [Install the Tailfin server](#4-install-the-tailfin-server)
5. [Server settings reference](#5-server-settings-reference)
6. [Check it's working: `/api/health`](#6-check-its-working-apihealth)
7. [Reaching it from outside your home](#7-reaching-it-from-outside-your-home)
8. [Optional features, one by one](#8-optional-features-one-by-one)
9. [Turning features off](#9-turning-features-off)
10. [Connecting the app](#10-connecting-the-app)
11. [Building your own app](#11-building-your-own-app)
12. [Library maintenance tools](#12-library-maintenance-tools)
13. [Development: preview, tests and checks](#13-development-preview-tests-and-checks)
14. [Troubleshooting](#14-troubleshooting)
15. [Security notes](#15-security-notes)

---

## 1. What Tailfin is

Tailfin is a phone app for Jellyfin, built music first, that also plays movies and TV. It can also request new music, movies and shows from the same search box. It doesn't replace Jellyfin. Jellyfin still holds the library, the user accounts, the play counts and the streams. Tailfin is a different front end on top of it, with a few extras.

| Part | Folder | What it does | Required? |
|---|---|---|---|
| **App** | `app/` | The iPhone and Android app (Expo / React Native). Signs in to Jellyfin and plays from it directly. | Yes |
| **Tailfin server** | `server/` | A small Node.js service next to Jellyfin. It handles combined search, movie/TV requests (through Jellyseerr), music requests with an approval queue (through Lidarr), daily mixes and Discover, invite links, error reports, and a few video helpers. | No, but most extras need it |
| **Librarian** (beets) | `tools/beets/` | Optional scripts that tidy music tags with [beets](https://beets.io), tag new downloads automatically, and measure how songs sound so shuffles flow better. Its own guide: [`LIBRARIAN.md`](LIBRARIAN.md). | No |
| **UI preview** | `tools/ui-preview/` | A fake Jellyfin and Tailfin server plus a screenshot script, used to develop the app in a browser. | Developers only |

How the pieces talk to each other:

```
Phone app ──► Jellyfin                 browse, stream, favourites, playlists, play counts
          └─► Tailfin server ──► Jellyfin        checks each user's sign-in; admin tasks (optional key)
                               ├─► Jellyseerr     movie / TV search and requests (optional)
                               ├─► Lidarr         music search and requests (optional)
                               ├─► MusicBrainz    album lists for artists Lidarr doesn't have yet
                               ├─► Last.fm        similar artists for mixes (optional)
                               └─► GitHub         error reports as issues (optional)
beets librarian (optional) ──► Tailfin server   "these albums were re-tagged", sound measurements
```

The server never holds anyone's Jellyfin password. Each app request carries the user's own Jellyfin token, and the server checks it with Jellyfin before doing anything. Service keys (Jellyseerr, Lidarr and so on) stay on the server and never reach the phone.

---

## 2. What you need

### Required

- **Jellyfin 10.9 or newer.** The app and server were checked against Jellyfin's source from 10.9 up to 12.2. Older versions are missing endpoints the app uses (favourites, item details, lyrics).
- A phone with the Tailfin app (see [section 10](#10-connecting-the-app) and [section 11](#11-building-your-own-app)).

### Optional

Every row below is independent. Leave any of them out and the rest still works.

| Feature | What users get | Needs | Server settings |
|---|---|---|---|
| **Tailfin server** | Search across library + requestable items, daily mixes and Discover, smoother shuffle and DJ, Requests tab, movie/TV categories, "hide from Next up", error reports, invites | Node.js 22 or 24, or Docker | `JELLYFIN_URL` |
| **Movie & TV requests** | Requestable movies/shows in search, request pages with seasons, the Movies & TV half of Requests | [Jellyseerr / Seerr](https://github.com/seerr-team/seerr) connected to the same Jellyfin | `SEERR_URL`, `SEERR_API_KEY` |
| **Music requests** | Requestable artists/albums in search, artist pages for artists you don't have, an approval queue for admins, download progress | [Lidarr](https://lidarr.audio) | `LIDARR_URL`, `LIDARR_API_KEY` (+ optional profile settings) |
| **Smarter mixes** | Daily mixes, Discover and radio also use "similar artists" | A free [Last.fm API key](https://www.last.fm/api/account/create) | `LASTFM_API_KEY` |
| **Error reports** | App errors are filed as issues in a GitHub repository you own, with personal details removed | A GitHub repo and a fine-grained token | `GITHUB_TOKEN`, `GITHUB_REPO` |
| **Send feedback** | Settings › Send feedback: bugs and ideas from anyone signed in become issues (and cards on a `BOARD.md`, if the repo has one) | The same, plus **Contents: Read and write** on the token | `GITHUB_TOKEN`, `GITHUB_REPO` |
| **Problem reports** | A "Report a problem" row on every song, episode and movie: what's wrong, a note, and an optional "Ask for a new copy". An admin reads them on the admin pages' Reports tab and marks each fixed or dismissed. Nothing is downloaded or replaced automatically. Optional: a notice to you for each new report | Nothing (kept in the server's own database). For notices: an ntfy topic, or a Discord or Slack webhook | none; `REPORT_NOTIFY_URL` for notices |
| **Invites** | Admins send single-use sign-up links that create Jellyfin accounts with chosen libraries, an optional expiry date and request limits | A Jellyfin API key (admin level) and a public address for the sign-up page | `JELLYFIN_ADMIN_API_KEY`, `PUBLIC_URL` |
| **Librarian** | New downloads are tagged by beets and Jellyfin re-reads just those albums | beets on a machine that sees your music files, plus the Jellyfin API key | `LIBRARIAN_TOKEN`, `JELLYFIN_ADMIN_API_KEY` |
| **Sound analysis** | Shuffles, mixes and the DJ keep similar-sounding songs together | [Essentia](https://essentia.upf.edu) on the beets machine | `LIBRARIAN_TOKEN` |
| **One address** | People type a single address; the app finds Jellyfin and the Tailfin server behind it | A reverse proxy serving Jellyfin and (under `/tailfin`) this server on one **https** address | `JELLYFIN_PUBLIC_URL`, `PUBLIC_URL` |
| **Separate video address** | Movies and TV stream from a different Jellyfin address than the one users sign in with | A second **https** address for the same Jellyfin | `JELLYFIN_VIDEO_URL` |

Music playback, the library, favourites, playlists, lyrics, downloads for offline listening, and movie/TV playback all work with **Jellyfin alone**.

---

## 3. Quick start: music only, no server

1. Install the app (see [section 10](#10-connecting-the-app)).
2. On the sign-in screen, tap **Use a different server** if you see it, then enter:
   - **Server address:** the address you use for Jellyfin, including the port, e.g. `http://192.168.1.10:8096` or `https://jellyfin.example.com`
   - your Jellyfin **username** and **password**.
3. Sign in. The app looks for a Tailfin server at that address, finds none, and signs in to Jellyfin alone. You can add a Tailfin server later in **Settings › Tailfin server**.

Without a server, search covers only your own library, there's no Requests tab content, and Home has no daily mixes.

---

## 4. Install the Tailfin server

The server is one Node.js process and one SQLite file (music requests, invites, error-report bookkeeping, sound measurements). It uses about as little memory as any small Node service; 512 MB of RAM and 1 CPU core is plenty.

**Node.js:** use **Node 24** (what the Docker image and the systemd example use). The test suite also passes on Node 22.23. The server uses Node's built-in `node:sqlite` module, so older Node versions won't start it. No other database is needed.

Pick one of the three ways below. All of them read their settings from `server/.env`; [section 5](#5-server-settings-reference) explains every setting.

### Get the code and make the settings file

```bash
git clone <repository URL> twuanflix
cd twuanflix
cp server/.env.example server/.env
```

Open `server/.env` and set at least `JELLYFIN_URL`: the address **the server** uses to reach Jellyfin (inside your network is fine, e.g. `http://192.168.1.10:8096` or `http://jellyfin:8096` on a shared Docker network). `server/.env` is ignored by git, so your keys stay out of the repository.

### Option A: Docker

The repository has a `docker-compose.yml` with one service, `twuanflix`, built from `server/Dockerfile` (Node 24). It reads `server/.env`, listens on port `8787` and keeps its database in `./twuanflix-data`.

```bash
docker compose up -d --build
```

Logs: `docker compose logs -f twuanflix`. Update later: `git pull && docker compose up -d --build`.

If Jellyfin, Jellyseerr and Lidarr already run in Docker Compose, you can add the `twuanflix` service to that same compose file instead, so it can reach them by container name (`http://jellyfin:8096`, `http://jellyseerr:5055`, `http://lidarr:8686`, which are also the defaults in `.env.example`).

### Option B: a plain Linux machine with systemd

For Debian 12 or a similar Linux, on a small machine, virtual machine or container of its own. This is how the project's own server runs. As root:

```bash
apt update && apt install -y curl git ca-certificates
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs
useradd --system --no-create-home --shell /usr/sbin/nologin twuanflix
git clone <repository URL> /opt/twuanflix
cd /opt/twuanflix/server && npm ci && npm run build
cp .env.example .env && nano .env
chown root:twuanflix .env && chmod 640 .env
mkdir -p /var/lib/twuanflix && chown twuanflix:twuanflix /var/lib/twuanflix
cp deploy/twuanflix.service /etc/systemd/system/
systemctl daemon-reload && systemctl enable --now twuanflix
```

The unit file `server/deploy/twuanflix.service` assumes:

| In the unit | Value | Change it if… |
|---|---|---|
| `User=` | `twuanflix` | you run it as another user |
| `WorkingDirectory=` / `EnvironmentFile=` | `/opt/twuanflix/server`, `/opt/twuanflix/server/.env` | you cloned somewhere else |
| `Environment=DATA_DIR=` | `/var/lib/twuanflix` (also the only writable path, via `ReadWritePaths=`) | you want the database elsewhere (change both lines) |
| `ExecStart=` | `/usr/bin/node --disable-warning=ExperimentalWarning dist/index.js` | your `node` lives elsewhere (`which node`) |

It also hardens the service (`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`) and restarts it if it crashes.

Logs: `journalctl -u twuanflix -f`. Update later:

```bash
cd /opt/twuanflix && git pull && cd server && npm ci && npm run build && systemctl restart twuanflix
```

### Option C: run it by hand (testing)

```bash
cd server
npm ci
npm run build
set -a; . ./.env; set +a
npm start
```

`npm start` doesn't load `.env` itself (systemd and Docker do that), hence the `set -a` line. For development with automatic reloads, use `npm run dev` instead of build + start.

### What the server needs to reach

- Jellyfin at `JELLYFIN_URL` (always), and Jellyseerr and Lidarr if you set them up.
- The internet, for: `musicbrainz.org` (album lists for artists Lidarr doesn't have, unless you set `MUSICBRAINZ_URL`), `coverartarchive.org` image links shown in the app, `ws.audioscrobbler.com` (Last.fm, if enabled) and `api.github.com` (error reports and feedback, if enabled).

---

## 5. Server settings reference

Settings are environment variables, normally in `server/.env`. Empty means "not set". Addresses can end with or without `/`. All of these were checked in `server/src/config.ts`, `server/src/index.ts`, `server/src/lidarr.ts` and `server/src/routes/invites.ts`.

### Core

| Variable | Default | What it does |
|---|---|---|
| `JELLYFIN_URL` | none, **required** | How the server reaches Jellyfin. The server won't start without it. It must be the **same Jellyfin** the phones sign in to, because the server checks each phone's token against it. |
| `JELLYFIN_PUBLIC_URL` | none | The `https://` address phones use for Jellyfin from anywhere, e.g. `https://myserver.example.com` when one address serves both ([7.1](#71-one-address-for-everything-recommended)). The server tells it to anyone who asks (`GET /api/info`, no sign-in) so the app can find Jellyfin from the one address a person types, and to signed-in apps (`/api/me`) so they move to it. **Must start with `https://`**; anything else is ignored with a warning in the log. Same Jellyfin, same base path as `JELLYFIN_URL`. |
| `PORT` | `8787` | Port the server listens on (all interfaces). |
| `DATA_DIR` | `./data` (relative to where it starts); `/data` in Docker; `/var/lib/twuanflix` in the systemd unit | Where `twuanflix.db` (SQLite) is kept. Back this folder up if you care about pending music requests and invites. |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

### Movies and TV

| Variable | Default | What it does |
|---|---|---|
| `SEERR_URL` | none | Jellyseerr (or Seerr) address. |
| `SEERR_API_KEY` | none | Jellyseerr › Settings › General › API Key. With both set, **movie & TV requests** turn on. |
| `JELLYFIN_VIDEO_URL` | none | Not needed with [one address](#71-one-address-for-everything-recommended) (older app builds still use it, so keep it while they're around). Optional second address for the same Jellyfin, used only for movie and TV streams. **Must start with `https://`** (each video request carries the viewer's token); anything else is ignored with a warning in the log. The app picks it up automatically from the server. See [8.8](#88-a-separate-video-address). |
| `JELLYFIN_CAST_URL` | `JELLYFIN_URL`, unless that is `localhost`/`127.x` or a one-word Docker name | The Jellyfin address **TVs and Cast devices** use when someone casts: the stream, subtitles and artwork are all built on it. Set it when your TVs can't reach `JELLYFIN_URL` (e.g. it's a Docker name) or the phones' addresses (TVs on a separate network, public addresses blocked). `http://` is fine on the home network. Same Jellyfin, same base path. The app gets it from `/api/me` (`castUrl`, signed-in users only). |
| `CAST_VIDEO` | not set (the app chooses) | How a video Jellyfin has to convert is sent to a Cast device: `mp4` (one file), `hls-ts` or `hls-mp4` (HLS pieces). Leave it unset unless converted video won't cast; then try the others. Takes effect after a server restart, with no new app build. The app gets it from `/api/me` (`castVideo`). |

### Music requests

| Variable | Default | What it does |
|---|---|---|
| `LIDARR_URL` | none | Lidarr address. |
| `LIDARR_API_KEY` | none | Lidarr › Settings › General › API Key. With both set, **music requests** turn on. |
| `LIDARR_ROOT_FOLDER` | Lidarr's first root folder | Root folder path for new artists, exactly as Lidarr shows it. |
| `LIDARR_QUALITY_PROFILE_ID` | Lidarr's first quality profile | Number. Must be a number or the server won't start. |
| `LIDARR_METADATA_PROFILE_ID` | Lidarr's first metadata profile | Number. Same rule. |
| `MUSIC_AUTO_APPROVE` | `false` | `true` sends everyone's music requests straight to Lidarr. Otherwise non-admins' requests wait for a Jellyfin admin to approve them in the app. Admins' own requests always skip the queue. |
| `MUSICBRAINZ_URL` | `https://musicbrainz.org` | Where the server looks up album lists for artists Lidarr doesn't have yet. Point it at your own MusicBrainz mirror if you run one. |

### Mixes

| Variable | Default | What it does |
|---|---|---|
| `LASTFM_API_KEY` | none | Turns on **similar artists** for daily mixes, Discover and radio. Only the API key is needed, not the shared secret. Without it, mixes use your play history and genres. |
| `LASTFM_URL` | `https://ws.audioscrobbler.com/2.0` | Last.fm API address. Only change it for testing. |
| `LISTENBRAINZ_LABS_URL` | `https://labs.api.listenbrainz.org` | Similar artists when Last.fm can't be used (free, no key). |
| `LISTENBRAINZ_URL` | `https://api.listenbrainz.org` | Fallback for the line above. |

### Error reports

| Variable | Default | What it does |
|---|---|---|
| `GITHUB_TOKEN` | none | Fine-grained GitHub token on one repository with **Issues: Read and write**, plus **Contents: Read and write** for Send feedback (§8.4). Nothing else. |
| `GITHUB_REPO` | none in the code (`.env.example` has a sample value: **replace it** with your own `owner/repo`) | Where issues are filed. With both set, **error reports** turn on. |
| `GITHUB_API_URL` | `https://api.github.com` | GitHub API address. Only change it for GitHub Enterprise or testing. |

### Invites

| Variable | Default | What it does |
|---|---|---|
| `JELLYFIN_ADMIN_API_KEY` | none | Jellyfin › Dashboard › API Keys › **+**. Turns on **invites**, and is also needed by the **librarian**. This key can do anything a Jellyfin admin can; keep it only in this file. |
| `PUBLIC_URL` | worked out from the request (`X-Forwarded-Proto`/`X-Forwarded-Host`, else `Host`) | The public `https://` address of this server, used to build invite links (`<PUBLIC_URL>/invite/<code>`). Set it; guessing from headers goes wrong behind some proxies. With [one address](#71-one-address-for-everything-recommended) it's that address plus `/tailfin`. When it starts with `https://`, signed-in apps are also told to use it (`/api/me`), so they move to it by themselves. |
| `INVITE_IOS_URL` | none | Optional link shown on the sign-up page after an account is made (e.g. your App Store or TestFlight link). |
| `INVITE_ANDROID_URL` | none | Same, for Android (Play Store link or an APK download). |
| `INVITE_TRIES_PER_HOUR` | `10` | How many sign-up attempts one address may make per hour on the public invite page (opening the page is allowed 60 times an hour). |
| `EXPIRY_CHECK_MS` | `3600000` (1 hour) | How often accounts past their expiry date are switched off. |
| `EXPIRY_FIRST_CHECK_MS` | `30000` (30 s) | Delay before the first expiry check after start. |

### Librarian and sound analysis

| Variable | Default | What it does |
|---|---|---|
| `LIBRARIAN_TOKEN` | none | Shared secret between the beets scripts and this server. **At least 32 characters**, or both features stay off. Make one with `openssl rand -hex 32`. With it, **sound analysis** turns on; with it and `JELLYFIN_ADMIN_API_KEY`, the **librarian** turns on too. |
| `REPORT_NOTIFY_URL` | none | Where to send a short notice when someone reports a problem with a song, episode or movie: one HTTP POST per new report. An [ntfy](https://ntfy.sh) topic address works as it is (plain text with a title and a link to the admin pages); a Discord or Slack webhook address is recognised and gets that service's JSON. The notice names the person, the title and what they wrote, so point it somewhere private. Test it from the admin pages' Reports tab. |
| `REPORT_NOTIFY_TOKEN` | none | An ntfy access token, sent as `Authorization: Bearer …`, if your topic needs one. |
| `REPORT_NOTIFY_FORMAT` | by address | `text`, `discord`, `slack` or `json` (`{ title, message, url, report }`), for an address that isn't recognised on its own. |
| `ADMIN_PAGE` | on | The admin pages in a browser at `<your Tailfin address>/admin` (sign in with a Jellyfin admin account): what is switched on, what an off feature still needs, problems people reported with a song, episode or movie (Reports tab), and read-only beets lookups once the beets helper is set up ([`LIBRARIAN.md`](LIBRARIAN.md), section 8). `off` removes them. |
| `LIBRARIAN_JELLYFIN_ROOT` | `/music` | The music folder **as Jellyfin sees it**. The librarian reports album folders relative to its own music folder (`Artist/Album`); the server adds this prefix before asking Jellyfin to re-read them. |

### Settings that aren't in `.env.example` yet

`PORT`, `DATA_DIR`, `LOG_LEVEL`, `INVITE_IOS_URL`, `INVITE_ANDROID_URL`, `INVITE_TRIES_PER_HOUR`, `EXPIRY_CHECK_MS`, `EXPIRY_FIRST_CHECK_MS`, `GITHUB_API_URL`, `LASTFM_URL` and `LIBRARIAN_JELLYFIN_ROOT` all work but aren't listed in the example file. Add the ones you need by hand.

---

## 6. Check it's working: `/api/health`

`GET /api/health` needs no sign-in and shows which features are on:

```bash
curl -s http://<server-address>:8787/api/health
```

```json
{"ok":true,"features":{"videoRequests":true,"musicRequests":true,"errorReports":false,"feedback":false,"problemReports":true,"similarArtists":true,"invites":false,"librarian":false,"soundAnalysis":false,"beetsHelper":false,"adminPage":true,"remux":false}}
```

| Feature | `true` when |
|---|---|
| `videoRequests` | `SEERR_URL` and `SEERR_API_KEY` are set |
| `musicRequests` | `LIDARR_URL` and `LIDARR_API_KEY` are set |
| `errorReports` | `GITHUB_TOKEN` and `GITHUB_REPO` are set |
| `reportNotices` | `REPORT_NOTIFY_URL` is set |
| `problemReports` | always (the app shows "Report a problem" only when it sees this) |
| `feedback` | `GITHUB_TOKEN` and `GITHUB_REPO` are set (the Settings › Feedback group shows only then) |
| `similarArtists` | always (the server uses Last.fm when `LASTFM_API_KEY` is set and ListenBrainz otherwise) |
| `invites` | `JELLYFIN_ADMIN_API_KEY` is set |
| `librarian` | `LIBRARIAN_TOKEN` is 32+ characters **and** `JELLYFIN_ADMIN_API_KEY` is set |
| `soundAnalysis` | `LIBRARIAN_TOKEN` is 32+ characters |
| `beetsHelper` | `LIBRARIAN_TOKEN` is 32+ characters |
| `adminPage` | `ADMIN_PAGE` is not `off` |
| `remux` | `REMUX_PUBLIC_URL` is set to an `https://` address and ffmpeg runs on the server (repackaged video downloads) |

**`true` only means the settings are present**, not that the keys are right or the service is reachable. A wrong key shows up later as an error in the server log (`journalctl -u twuanflix -f` or `docker compose logs -f twuanflix`) when someone searches or requests. The app's sign-in also calls this address to check the Tailfin server is reachable.

The server prints the same feature list in its log when it starts (`Tailfin server ready`).

---

## 7. Reaching it from outside your home

On home Wi-Fi, phones can use the server's local address (`http://192.168.x.x:8787`). For use away from home, publish it the same way you publish Jellyfin. The simplest is **one `https://` address for both** ([7.1](#71-one-address-for-everything-recommended)): people then type just that address, and it works at home and away.

What has to be reachable from where:

| Path | Who calls it | Expose publicly? |
|---|---|---|
| `/api/*` | The app (every call carries a Jellyfin token, checked with Jellyfin) | Yes |
| `/api/health` | The app (Settings › Tailfin server), you | Yes (it shows only which features are on) |
| `/api/info` | The app at sign-in, to recognise the server and find Jellyfin | Yes (it says only that it's Tailfin, and `JELLYFIN_PUBLIC_URL` if set) |
| `/invite/<code>` | Invited people, in a web browser | Yes, if you use invites |
| `/hooks/librarian`, `/hooks/analysis` | The beets scripts, with `LIBRARIAN_TOKEN` | **No need.** Keep them on your local network; you can block `/hooks/` at your proxy. |

### 7.1 One address for everything (recommended)

One `https://` address, say `https://myserver.example.com`, serves Jellyfin at the root and the Tailfin server under `/tailfin` (with the prefix removed, so the server still sees `/api/...`, `/dl/...` and `/invite/...`). People type only `myserver.example.com` (or nothing at all, if your build has it built in, [11.2](#112-change-the-built-in-server-address)).

A Caddyfile for it (Caddy gets the certificate by itself; replace the addresses with yours):

```caddy
myserver.example.com {
	# The Tailfin server. handle_path removes /tailfin before passing the request on.
	handle_path /tailfin/* {
		# The beets scripts call these on the local address; nobody needs them from outside.
		respond /hooks/* 404
		reverse_proxy 192.168.1.20:8787
	}
	# Everything else is Jellyfin (websockets included).
	handle {
		reverse_proxy 192.168.1.10:8096
	}
}
```

Then in `server/.env`:

```bash
JELLYFIN_PUBLIC_URL=https://myserver.example.com
PUBLIC_URL=https://myserver.example.com/tailfin
# Only if you use repackaged video downloads:
REMUX_PUBLIC_URL=https://myserver.example.com/tailfin/dl
```

`JELLYFIN_VIDEO_URL` can be left unset: video already comes through this address. Keep `JELLYFIN_CAST_URL` as it is (TVs use the home address). Restart the server, then check `https://myserver.example.com/tailfin/api/info` in a browser: it should show `{"app":"twuanflix","jellyfinUrl":"https://myserver.example.com"}`.

How the app uses it: at sign-in it asks `<address>/tailfin/api/info`, then `<address>/api/info`. (The path was `/twuanflix` under the project's first name. Apps still try that second, so a proxy set up back then keeps working, and a proxy can serve both paths while older apps are in use. The server's answer still says `"app":"twuanflix"`; that label is how apps recognise it.) If the first answers, the Tailfin server is at `<address>/tailfin` and Jellyfin at `JELLYFIN_PUBLIC_URL` (or the address itself). If only the second answers (you typed the Tailfin server's own address), Jellyfin is at `JELLYFIN_PUBLIC_URL`, and the app says so if that's not set. If neither answers, it signs in to Jellyfin alone at the address.

**Moving from two addresses.** People already signed in don't need to sign in again. Once `JELLYFIN_PUBLIC_URL` and `PUBLIC_URL` are set, the app hears about them from `/api/me`, checks that both answer (`/System/Info/Public` must be the same Jellyfin, the existing sign-in must work there, `/api/info` must be Tailfin) and switches over. If either check fails it keeps the old addresses and tries again next time the app starts. Keep the old addresses running until everyone has opened the app once (older app builds keep using them, and `JELLYFIN_VIDEO_URL`, for good).

Jellyfin notes: leave Jellyfin's **Base URL** empty for this layout (with a base URL such as `/jellyfin`, set `JELLYFIN_PUBLIC_URL=https://myserver.example.com/jellyfin`; people still type `myserver.example.com`). Add the proxy to Jellyfin's **Known proxies** ([below](#jellyfin-behind-a-proxy)).

### Reverse proxy (Nginx, Caddy, Traefik, Nginx Proxy Manager…)

For [one address](#71-one-address-for-everything-recommended), see above. For a separate address instead, add a host such as `tailfin.example.com` that forwards to `http://<server-ip>:8787`. Plain HTTP forwarding is enough; no websockets. Forward the usual `Host` and `X-Forwarded-Proto` headers, and set `PUBLIC_URL` anyway if you use invites. Error reports from the app can be up to a few KB; Send feedback with a screenshot up to about 7 MB; sound-analysis uploads (local only) up to 20 MB.

### Cloudflare Tunnel

Zero Trust dashboard › Networks › Tunnels › your tunnel › Public hostname › Add: your subdomain, service type **HTTP**, URL `<server-ip>:8787`. With a local `config.yml` instead, add an ingress rule (`hostname: tailfin.example.com`, `service: http://<server-ip>:8787`) above the catch-all.

Three things to know with Cloudflare:

- **Don't put a Cloudflare Access login in front of Tailfin or Jellyfin.** The app can't get past a browser login page. The Tailfin server already refuses anyone without a valid Jellyfin sign-in.
- **Video through the tunnel.** Cloudflare's terms restrict serving video through its proxy and tunnels. If you watch movies and TV away from home, give Jellyfin a second, direct `https://` address that doesn't go through Cloudflare and put it in `JELLYFIN_VIDEO_URL` ([8.8](#88-a-separate-video-address)).
- **Scripts get blocked.** Cloudflare's bot protection can block non-browser clients on the public address ("error code: 1010"). That's why the beets scripts should use the server's local address.

### Jellyfin behind a proxy

If Jellyfin itself is behind a proxy or tunnel, add the proxy's address to Jellyfin's **Known proxies** (Dashboard › Networking). Otherwise Jellyfin sees every remote viewer as local and doesn't apply your remote streaming limits.

---

## 8. Optional features, one by one

### 8.1 Movie and TV requests (Jellyseerr)

1. Jellyseerr must use **the same Jellyfin** as its media server, with Sonarr and Radarr connected the way you already use them. Tailfin never talks to Sonarr or Radarr directly; every request goes through Jellyseerr.
2. Set `SEERR_URL` and `SEERR_API_KEY`, restart, and check `"videoRequests":true`.
3. **Each person needs a Jellyseerr account** linked to their Jellyfin user. Jellyseerr › Users › **Import Jellyfin Users**, or have each person sign in to Jellyseerr once. Tailfin finds the Jellyseerr user by Jellyfin user ID and sends the request **as that user**, so their Jellyseerr permissions, quotas and auto-approve settings apply. If someone has no Jellyseerr account, the app tells them.
4. For download progress ("Downloading", "Stuck") to show, turn on **Enable Scan** for each Sonarr/Radarr server in Jellyseerr's settings. Known limit: Jellyseerr only reads the first part of Sonarr's and Radarr's queues, so a big show or a busy queue may show "Requested" instead of "Downloading".

### 8.2 Music requests (Lidarr)

1. Set `LIDARR_URL` and `LIDARR_API_KEY`. Optionally set the root folder and profile IDs ([section 5](#music-requests)); otherwise Lidarr's first ones are used. Restart and check `"musicRequests":true`.
2. Lidarr has no user accounts, so Tailfin keeps its own approval queue. **Jellyfin admins are the approvers.** They see a "Needs approval" list in the app's Requests tab and can approve, decline or retry. Set `MUSIC_AUTO_APPROVE=true` to skip approval for everyone.
3. People can request a whole artist or one album. Approved requests are added to Lidarr and searched; the app shows "Downloading" and then "Ready" from Lidarr's file counts. "Ready" doesn't check that Jellyfin has scanned the new files yet; Jellyfin picks them up at its next library scan (or straight away with the librarian).
4. Artist pages for artists Lidarr doesn't track yet are built from MusicBrainz, so the server needs internet access to `musicbrainz.org` (or your `MUSICBRAINZ_URL`).

### 8.3 Smarter mixes (Last.fm)

Create a free API account at [last.fm/api/account/create](https://www.last.fm/api/account/create), put the **API key** (not the secret) in `LASTFM_API_KEY`, restart, check `"similarArtists":true`. Daily mixes, Discover and radio then also pull in artists Last.fm calls similar, from your own library.

### 8.4 Error reports (GitHub issues)

When the app hits an error in its own code, it sends a short report (message, stack trace, app version, phone platform and OS version, which screen, and a random ID made on the phone) to your Tailfin server. If error reports are on, the server removes addresses, IPs, emails, tokens, long IDs and the user's name, groups repeats of the same error on one issue, and files it on GitHub with the label `auto-report`. It writes to GitHub at most 10 times an hour. If error reports are off, the server accepts and drops them.

1. github.com › your picture › Settings › Developer settings › Personal access tokens › **Fine-grained tokens** › Generate new token.
2. Repository access: **Only select repositories** › your repo. Permissions: **Issues: Read and write**. Nothing else.
3. Put the token in `GITHUB_TOKEN` and your `owner/repo` in `GITHUB_REPO`. Restart; check `"errorReports":true`.
4. If labels don't appear, create a label named `auto-report` once in the repo (an issues-only token may not be allowed to create labels).

**Use a private repository** if you can. Reports are scrubbed, but they come from your family's phones.

**Send feedback.** With the same two settings, everyone signed in gets Settings › Send feedback. The app sends the kind (bug or idea), the text (10–4000 characters), the screen they were on, what's playing (if they leave "Include what's playing" on), phone model, OS and app version, and optionally one screenshot (shrunk on the phone to 1600 px, at most 5 MB). The server takes the sender's name from their sign-in, scrubs the text like error reports, and:
- opens an issue titled `[bug] …` or `[idea] …` with labels `feedback`, `bug`/`idea` and the platform;
- saves a screenshot with the contents API on a branch `feedback-attachments` (created from your default branch the first time) at `feedback/<yyyy-mm>/<random id>.jpg`, and shows it in the issue through its github.com address (visible to anyone who can see the repo). GitHub's API has no way to attach a file to an issue directly;
- adds `- [ ] [bug] <title> #feedback #bug ([#12](<issue link>))` (ideas get `#feature`) at the end of the `## New` column of `BOARD.md` on the default branch (an [Obsidian Kanban](https://github.com/mgmeyers/obsidian-kanban) board). No `BOARD.md`, no `## Ideas` heading, or a protected default branch: no card, but the issue is still filed.

The token needs **Contents: Read and write** as well as **Issues: Read and write** (fine-grained token › Repository permissions). Create the labels `feedback`, `bug`, `idea`, `ios` and `android` once if the token can't. One person can send 5 in 10 minutes (then the app says to try later); everyone together, 40 an hour. Requests with a screenshot can be up to about 7 MB, so a reverse proxy in front must allow that.

### 8.5 Invites

Invites let a Jellyfin admin send someone a single-use link (valid 7 days) that opens a sign-up page served by the Tailfin server. The person picks a username and password, and the server creates a Jellyfin account with:

- only the libraries chosen on the invite;
- an optional account expiry (expired accounts are **disabled, never deleted**, and admins can extend them in the app);
- optional request limits: music requests per week, and movie/TV limits that are written into the person's new Jellyseerr account (if movie & TV requests are on).

Setup:

1. Jellyfin › Dashboard › API Keys › **+**, name it e.g. `twuanflix-invites`.
2. In `server/.env`: `JELLYFIN_ADMIN_API_KEY=<the key>` and `PUBLIC_URL=https://tailfin.example.com`. Optionally `INVITE_IOS_URL` and `INVITE_ANDROID_URL` (links shown after sign-up so people can get the app).
3. In Jellyseerr › Settings › Users › **Default Permissions**: invited people get these. Tick **Auto-Approve** if you want their requests approved automatically.
4. Restart; check `"invites":true`. Admins then see **Settings › Invites** in the app.

The invite page must be reachable from the internet at `PUBLIC_URL` for people outside your home. See also the rate-limit note in [section 15](#15-security-notes).

### 8.6 The librarian (beets)

The librarian is a script on a machine that can see your music files. Every 30 minutes it finds album folders that are new or were replaced, waits until they've been quiet for 30 minutes, tags them with beets against MusicBrainz (writing tags into the files, never moving or renaming them), and tells the Tailfin server. The server then asks Jellyfin to re-read just those albums, and lists albums beets couldn't match on one GitHub issue (if error reports are on).

Why a re-read and not a scan: a normal Jellyfin library scan doesn't replace the artist, album, genre or MusicBrainz values of songs it already knows. Only **Refresh metadata › Replace all metadata** does, and that's what the server asks for, per album.

**Setup is in its own guide: [`LIBRARIAN.md`](LIBRARIAN.md).** It covers installing beets, the one-off tidy-up of your existing library, the timer, every setting of the scripts, and how to turn each part off.

What this server needs for it:

1. `LIBRARIAN_TOKEN`: 32 characters or more, the same value on both machines. Make one with `openssl rand -hex 32`.
2. `JELLYFIN_ADMIN_API_KEY` (Jellyfin › Dashboard › API Keys › **+**).
3. `LIBRARIAN_JELLYFIN_ROOT`, only if Jellyfin sees the music folder at a path other than `/music`.
4. Restart, and check `"librarian":true`.

The scripts should call the server on its **local** address (`http://<server-ip>:8787`), not the public one.

### 8.7 Sound analysis

`tools/beets/analyze.py` measures each song once (tempo, loudness, energy, danceability, timbre) with Essentia, on the beets machine, and sends only the numbers to your Tailfin server. The server then orders shuffles, mixes and the DJ so each song sounds like the one before. Songs are matched to Jellyfin by tags, so run it after the beets tidy-up. It needs only `LIBRARIAN_TOKEN` on the server (no admin key). Extra settings: `ANALYSIS_DIR` (default `/data/analysis`) and `ANALYSIS_WORKERS` (default: as many as CPU and memory allow). Setup is in [`LIBRARIAN.md`](LIBRARIAN.md), section 7.

Licence note: Essentia is licensed under the AGPL-3.0. You install it yourself; Tailfin doesn't ship it.

### 8.8 A separate video address

By default the app streams movies and TV from the same Jellyfin address the user signed in with. If that address goes through something that shouldn't carry video (such as a Cloudflare Tunnel), give Jellyfin a second address that reaches **the same server** directly over **https**, and set it as `JELLYFIN_VIDEO_URL`. The app reads it from the server after sign-in (`/api/me` returns it as `videoUrl`) and uses it only for video streams. Music keeps using the sign-in address. If the address doesn't start with `https://`, the server ignores it and logs a warning.

---

## 9. Turning features off

To turn a feature off, leave its settings empty (or delete the lines) and restart the server. Nothing is deleted from the database.

| Turn off | Leave empty | What users then see |
|---|---|---|
| The whole server | Don't enter a Tailfin server in the app | Search covers your music library only. Requests tab says it needs the Tailfin server. Home has no daily mixes or Discover. Shuffle uses the phone's own artist-spread shuffle. Library › Genres is worked out on the phone. No movie/TV categories or "hide from Next up". No error reports or invites. |
| Movie & TV requests | `SEERR_URL` or `SEERR_API_KEY` | No requestable movies or shows in search. **Known gap:** the Requests tab's "Movies & TV" section shows "Couldn't load requests" instead of hiding. |
| Music requests | `LIDARR_URL` or `LIDARR_API_KEY` | No requestable music in search. **Known gap:** the Requests tab opens on its Music section, which then shows "Couldn't load requests" (the server answers every music-request call with "not set up"). Earlier requests stay in the database. |
| Approval queue | set `MUSIC_AUTO_APPROVE=true` | Music requests go straight to Lidarr. |
| Similar artists | `LASTFM_API_KEY` | Mixes and Discover still work, from play history and genres. |
| Error reports | `GITHUB_TOKEN` or `GITHUB_REPO` | Nothing visible. Reports are accepted and dropped. The last error is still shown on the phone under Settings. |
| Send feedback | `GITHUB_TOKEN` or `GITHUB_REPO` | Settings has no Send feedback row. |
| Invites | `JELLYFIN_ADMIN_API_KEY` | "Invites" disappears from Settings. Existing invite links stop working. (This also turns off the librarian.) |
| Librarian | `LIBRARIAN_TOKEN`, or the admin key | The server refuses librarian reports (`404`); stop its timer on the beets machine too. |
| Sound analysis | `LIBRARIAN_TOKEN` | The server takes no new measurements (`404`). Measurements it already has stay in its database and are still used; songs without one get the normal order. |
| Separate video address | `JELLYFIN_VIDEO_URL` | Video streams from the sign-in address. |
| Moving apps to one address | `JELLYFIN_PUBLIC_URL`, or `PUBLIC_URL` that isn't `https://` | Signed-in apps keep their addresses. A Tailfin server typed directly (not under `/tailfin`) can't be used to sign in. |

---

## 10. Connecting the app

### Signing in

The sign-in screen asks for:

| Field | What to enter |
|---|---|
| **Server address** | Your one address ([7.1](#71-one-address-for-everything-recommended)), e.g. `https://myserver.example.com`, or just the Jellyfin address if you have no Tailfin server. Include the port for local addresses (`http://192.168.1.10:8096`). Without `http://` or `https://`: an IP address, `localhost` or an address with a port is tried as `http://`; a name such as `myserver.example.com` as `https://`, then `http://`. |
| **Username / Password** | The person's normal Jellyfin login. |

The app first finds out what's behind the address (`/tailfin/api/info`, then `/api/info`; see [7.1](#71-one-address-for-everything-recommended)), giving up after a few seconds, then signs in to Jellyfin. If nothing answers at all, it says "Couldn't reach a server at that address".

A Tailfin server on its **own** address (not under `/tailfin` of the Jellyfin address) is found when that address is typed, as long as `JELLYFIN_PUBLIC_URL` is set. A Tailfin server on a different address from the one typed isn't found; add it in **Settings › Tailfin server** after signing in, or build an app with your address built in ([11.2](#112-change-the-built-in-server-address)).

**What the app expects from the Tailfin server**

- It's reachable from the phone at the address entered (and away from home, if people use it away from home).
- It checks tokens against **the same Jellyfin** the phone signed in to. A Tailfin server pointed at a different Jellyfin answers every call with "session expired".
- Who is an admin comes from Jellyfin (the user's "administrator" setting). Admins approve music requests and manage invites.

**Plain `http://` addresses work.** The app allows unencrypted connections so local addresses work at home (iOS `NSAllowsArbitraryLoads`, Android `usesCleartextTraffic`). Passwords and tokens then cross your Wi-Fi unencrypted, so prefer `https://` for anything that leaves your home.

### Jellyfin settings that affect the app

- **Allow media downloading** (Dashboard › Users › a user): controls whether that user sees Download for offline listening.
- **Transcoding**: phones that can't play a file directly get Jellyfin's HLS stream, so Jellyfin's transcoding must work for those files. Music has a quality setting in the app (original / 320 / 192 / 128 kbps).
- **Skip intro / Next episode at the credits** need media segments in Jellyfin (a segment plugin such as the official Chapter Segments Provider or the third-party Intro Skipper, then the "Media segment scan" task). Without them the buttons don't appear.

### Using an app someone else published

There is **no store release yet**. When there is one, it will be the same app as in this repository, so the above applies: tap **Use a different server** on the sign-in screen and enter your own address. Store builds have no built-in address (see [11.2](#112-change-the-built-in-server-address)).

### Casting

Casting to a Chromecast or Google TV uses Google's **Default Media Receiver**, so there's nothing to register. The TV fetches the stream itself, so the Jellyfin (or video) address must be reachable **from the TV**. Casting has been built but, at the time of writing, not yet tried on a real TV.

---

## 11. Building your own app

You only need this if you want your own copy of the app (your name, icon, built-in addresses, or your own store listing). Builds run in Expo's cloud service, EAS, so **no Mac is needed even for iPhone builds**.

### 11.1 What you need

| | Android | iPhone |
|---|---|---|
| A computer with Node.js (22 LTS or newer) and git | Yes | Yes |
| A free [Expo account](https://expo.dev/signup) | Yes | Yes |
| Developer account | **None** to install an APK on phones directly. [Google Play Console](https://play.google.com/console) ($25 once) to publish on Google Play, including internal testing. | **[Apple Developer Program](https://developer.apple.com/programs/) ($99/year)** for any install on a real iPhone, TestFlight or the App Store. A free Apple ID isn't enough. |
| Phone setting | Allow installing unknown apps from your browser | Developer Mode on (for `preview` builds) |

Expo's free plan includes a limited number of cloud builds a month; see [expo.dev/pricing](https://expo.dev/pricing). The app targets Expo SDK 58; use [Expo's SDK 58 docs](https://docs.expo.dev/versions/v58.0.0/) when changing native settings.

### 11.2 Change the built-in server address

A build has no built-in address unless you give it one, so the sign-in screen shows the address field straight away. To build an app where your family only types a username and password, set `EXPO_PUBLIC_BUILT_IN_SERVER` to your [one address](#71-one-address-for-everything-recommended) when you build. Expo writes the value into the app:

- EAS builds: under `env` in the build profile in `app/eas.json`, for example `"EXPO_PUBLIC_BUILT_IN_SERVER": "https://myserver.example.com"`.
- Local builds: on the build command, or in `app/.env.local`.

If a profile in `app/eas.json` already has an `EXPO_PUBLIC_BUILT_IN_SERVER` line with an address that isn't yours, replace it with yours or delete the line. The value `none` (used by the `production` profiles) means no built-in address. With a built-in address, **Use a different server** on the sign-in screen still allows any other.

### 11.3 Make it yours: name, IDs, icons

The name, link scheme and the two store IDs live in `app/brand.json` (`name`, `slug`, `scheme`, `iosBundleId`, `androidPackage`); the rest is in `app/app.config.js`, which reads that file (never edit `ios/` or `android/` by hand; they're generated). The table uses the names Expo gives the settings:

| Setting | Current value | Change to |
|---|---|---|
| `expo.name` | `Tailfin` | The name under the icon |
| `expo.slug` | `twuanflix` | Your project's name on Expo |
| `expo.scheme` | `tailfin` | A unique link scheme for your app |
| `expo.ios.bundleIdentifier` | this project's ID | Your own reverse-domain ID, e.g. `com.yourname.music`. Must be unique on Apple's side. |
| `expo.android.package` | this project's ID | Your own, e.g. `com.yourname.music`. Can't change after you publish on Google Play. |
| `expo.extra.eas.projectId` | empty, or this project's own Expo project | If `app/app.config.js` has an ID that isn't yours, **empty it**. Then run `npx eas-cli@latest init` to link the app to your own Expo account. Builds fail with a permission error otherwise. |
| `expo.icon`, `expo.android.adaptiveIcon.*` | `app/assets/*.png` | Your own images (the source artwork is `docs/brand/icon.svg`) |
| `expo.backgroundColor`, adaptive icon `backgroundColor` | `#0B0B0F` | Your colour |

Also worth changing: the invite message text in `app/src/lib/twuanflix.ts` (`inviteShareText`) and the sign-up page wording in `server/src/routes/invites.ts`, which call Tailfin "a family music app".

### 11.4 Build profiles (`app/eas.json`)

| Profile | What it makes | Use it for |
|---|---|---|
| `development` | A development client (APK on Android) that loads the JavaScript live from your computer (`npx expo start`) | Working on the app's code |
| `preview` | A standalone app for direct install: APK on Android, ad-hoc build on iPhone (registered devices only) | Testing, and sharing with a few people |
| `production` | A store build: Android App Bundle (AAB) for Google Play, iOS build for TestFlight / App Store | TestFlight and the stores |

All three count the build number up automatically, stored on Expo's side (`appVersionSource: remote`). The `submit.production` block is empty, so `eas submit` asks for your store details the first time.

### 11.5 Build

```bash
cd app
npm install
npx eas-cli@latest login
npx eas-cli@latest init
```

`npm install` also applies the patch in `app/patches/` (to expo-audio) automatically.

**Android, direct install (APK):**

```bash
npx eas-cli@latest build --profile preview --platform android
```

Open the link it prints on the phone, download the APK, install. Send the same link to others.

**iPhone, a few registered devices:**

```bash
npx eas-cli@latest device:create
npx eas-cli@latest build --profile preview --platform ios
```

Open the `device:create` link on each iPhone first (up to 100 devices a year). EAS creates the certificates and registers your bundle ID with your Apple account.

**iPhone through TestFlight (easier for more than a few people):**

```bash
npx eas-cli@latest build --profile production --platform ios
npx eas-cli@latest submit --platform ios
```

Then add testers in App Store Connect. There are two steps, and the second is easy to miss:

1. **Users and Access**: invite the person (the "Customer Support" role is enough). They accept the email. This only adds them to your team.
2. **Your app › TestFlight › Internal Testing** › your group › **Testers › +**, and tick them. This is what gives them the app. Make sure the group's **Builds** list includes the latest build.

They then get an invitation email. It should be opened on the iPhone, and it leads to the TestFlight app. Up to 100 internal testers need no Apple review. External testers (up to 10,000) need a beta review first.

**Google Play:**

```bash
npx eas-cli@latest build --profile production --platform android
npx eas-cli@latest submit --platform android
```

New versions need a new build; the app has no over-the-air updates yet.

### 11.6 Native features and what they need

| Feature | Status | What it needs |
|---|---|---|
| Background audio, lock screen, Bluetooth controls | Built in | Set by the `expo-audio` plugin in `app/app.config.js` |
| AirPlay, picture in picture | Built in (video) | Nothing extra |
| Google Cast | Built in | Google's Default Media Receiver: no Cast developer registration. On iPhone the Cast plugin adds the local-network permission and Bonjour entries Cast needs. Casting adds native code, so it needs a full build, not just a JavaScript update. |
| CarPlay | **Not built** | Would need new native code and Apple's CarPlay audio entitlement, which you request from Apple. |
| Android Auto | **Not built** | Would need new native code; Android Auto only lists apps installed from Google Play unless its developer setting allows unknown sources. |

### 11.7 Before publishing to a store

If you publish your own build, the stores will ask for things this repository doesn't provide yet:

- **A privacy policy URL** (both stores) and the **App Privacy** labels / **Data safety** form. Be accurate about what the app sends: the user's sign-in to their own Jellyfin, and, if a Tailfin server is set, search terms, requests and error reports to that server (and from there to GitHub, if enabled).
- **Sign-in details for review.** Both stores need a working account to review an app that requires sign-in. For a "bring your own server" app that means a demo Jellyfin server, reachable from the internet, with content you're allowed to share, and ideally a Tailfin server next to it.
- **Account deletion.** Apple and Google require in-app account deletion when an app lets people create accounts. Tailfin's invites create Jellyfin accounts (through a web page, started from the app); check how the current rules apply before submitting.
- **TMDB attribution.** Movie and TV posters and details come from TMDB through Jellyseerr; TMDB's API terms ask apps to credit TMDB.

---

## 12. Library maintenance tools

`tools/` has one-off scripts the project uses on its own library. Run them with Node 24 from the repository folder on the Tailfin server's machine, for example `node tools/lidarr/live-albums.mjs`. They read `JELLYFIN_URL`, `JELLYFIN_ADMIN_API_KEY`, `LIDARR_URL` and `LIDARR_API_KEY` from `server/.env` (or the file in `TWUANFLIX_ENV_FILE`). **Most of them delete or move files through Lidarr.** Every one lists what it would do first and only changes anything with `--apply`/`--delete` and a typed confirmation. Set a Lidarr Recycling Bin or take a snapshot first.

| Script | What it does | Changes files? |
|---|---|---|
| `tools/jellyfin/resume-check.mjs <user>` | Explains why items stay in a user's Continue watching | No (read-only) |
| `tools/media/check-audio.sh [folder] [report]` | Decodes every song and lists damaged ones | No (read-only) |
| `tools/lidarr/live-albums.mjs` | Lists / deletes albums MusicBrainz marks as Live | With `--delete` |
| `tools/lidarr/drop-live-tracks.mjs` | Switches deluxe editions with live bonus songs to the studio edition | With `--apply` |
| `tools/lidarr/redownload-damaged.mjs <list>` | Deletes, blocklists and re-searches damaged albums | With `--apply` |
| `tools/lidarr/merge-discs.mjs` | Puts multi-disc albums in one folder so Jellyfin shows them once | With `--apply` |

How to use them:

1. Run the script with no option first. It prints what it would do (each album, the totals, and anything it will skip and why) and changes nothing.
2. Read the list. If something shouldn't change, stop there.
3. Run it again with `--delete` or `--apply`. It shows the list again and only goes ahead when you type the exact confirmation it asks for, such as `delete 12 albums`. It works one album at a time and stops at the first error.
4. Afterwards, let Jellyfin scan the music library.

Files deleted through Lidarr go to Lidarr's Recycling Bin if one is set (Lidarr › Settings › Media Management); otherwise they are deleted for good.

Things to know for your own setup:

- `check-audio.sh` is a shell script, not Node. It needs `ffmpeg` and `flac` installed and runs on a machine that sees the music files. Its report is the list `redownload-damaged.mjs` takes; copy the report to the Tailfin server's machine if the two differ.
- `redownload-damaged.mjs` has to turn the paths in that list into the paths Lidarr uses. Its built-in default fits only the project's own setup, so always pass yours: `--path-map <music folder where check-audio.sh ran>=<the same folder as Lidarr sees it>`, for example `--path-map /music=/data/music`.
- `live-albums.mjs` goes by MusicBrainz's release type only, never by name. To stop new live albums arriving, also untick **Live** under Secondary Album Types in each of Lidarr's metadata profiles.
- `merge-discs.mjs` changes Lidarr's **Multi Disc Track Format** and has Lidarr rename the split albums. Files are moved, not deleted. Its output suggests a ZFS snapshot command written for the project's own storage; use your own backup method instead.

These scripts have been run against one real Lidarr only.

---

## 13. Development: preview, tests and checks

### Server

```bash
cd server
npm ci
JELLYFIN_URL=http://192.168.1.10:8096 npm run dev   # reloads on save
npm run typecheck
npm test
```

`npm test` runs the whole suite (`server/test/*.test.mjs`) against fake Jellyfin, Jellyseerr, Lidarr, GitHub and Last.fm servers (`server/test/mock-upstreams.mjs` and friends). It needs no real services and no `.env`. Passing tests mean the code matches those fakes, not that it works with your servers. One test (`lidarr-progress`) can time out when the machine is busy; it passes when run alone.

### App

```bash
cd app
npm install
npm run typecheck
npx expo start          # with a development build on your phone
```

The app uses native audio, so it doesn't run in Expo Go; build the `development` profile once ([11.5](#115-build)). To check that both phone bundles still build without a cloud build:

```bash
cd app && EXPO_OFFLINE=1 CI=1 npx expo export --platform ios --platform android --output-dir ../.preview/export
```

### Web UI preview

`tools/ui-preview` renders the app's web build against fake data (invented artists, albums, users) and screenshots the main screens at phone size. It never needs a real server. From the repository root:

```bash
cd app && EXPO_OFFLINE=1 CI=1 npx expo export --platform web --output-dir ../.preview/web && cd ..
node tools/ui-preview/fixture-server.mjs .preview/web 8100
```

Open `http://localhost:8100`, tap **Use a different server**, enter `localhost:8100` as the address and any username and password (the fixture answers like the one-address setup, with its Tailfin part under `/tailfin`). For screenshots, in a second terminal:

```bash
node tools/ui-preview/capture.cjs http://localhost:8100 .preview/shots
```

`capture.cjs` needs [Playwright](https://playwright.dev) with Chromium where Node can find it, e.g. `npm install --no-save --prefix tools/ui-preview playwright && npx --prefix tools/ui-preview playwright install chromium`. The preview is a browser: audio, gestures, blur, haptics, casting and downloads behave differently on phones, so anything that depends on them needs a real device.

Fixture switches (environment variables for `fixture-server.mjs`): `FIXTURE_NO_DOWNLOAD=1`, `FIXTURE_DOWNLOAD_FAIL_EVERY=<n>`, `FIXTURE_DOWNLOAD_DELAY_MS=<ms>`, `FIXTURE_NO_AUTOPLAY=1`, `FIXTURE_RECAP=empty-month`.

---

## 14. Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| Server exits at start with `Missing required environment variable JELLYFIN_URL` | `.env` not loaded or `JELLYFIN_URL` empty. With `npm start` by hand, load it first (`set -a; . ./.env; set +a`). |
| Server exits with `LIDARR_QUALITY_PROFILE_ID must be a number` (or the metadata one) | Use the profile's numeric ID, or leave it empty. |
| Server exits mentioning `node:sqlite` | Node is too old. Use Node 24 (22.23 is known to work). |
| `/api/health` shows a feature `false` | Its settings are missing; see [section 6](#6-check-its-working-apihealth). `librarian`/`soundAnalysis` also need a token of 32+ characters. Restart after editing `.env`. |
| A feature shows `true` but fails in the app | Wrong key or address. Check the server log while you try again. |
| App: "Couldn't reach a server at that address" | Wrong address or missing port (`:8096`), or the phone isn't on the same network as a local address. |
| App signs in, but search and requests say they need the Tailfin server | The app didn't find it behind the address. Open `<address>/tailfin/api/info` in the phone's browser: it should show `{"app":"twuanflix",…}`. If not, check the proxy's `/tailfin` rule, port `8787`, or a login page (e.g. Cloudflare Access) in front of it. |
| App: "Found the Tailfin server, but it doesn't say where Jellyfin is" | The address typed is the Tailfin server's own. Set `JELLYFIN_PUBLIC_URL` and restart it, or type the Jellyfin (one) address instead. |
| Signed-in apps don't move to the new address | `JELLYFIN_PUBLIC_URL`/`PUBLIC_URL` not set or not `https://`, or one of them doesn't answer from the phone (the app keeps the old addresses then). Check `<address>/System/Info/Public` and `<address>/tailfin/api/info`. |
| Everything from the Tailfin server says the session expired | The server's `JELLYFIN_URL` points at a different Jellyfin than the app, or the server can't reach Jellyfin. |
| Movie/TV request: "no Jellyseerr account" or similar | Import the person in Jellyseerr › Users › Import Jellyfin Users. |
| Movies/shows stay "Requested" though they're downloading | Turn on Enable Scan for each Sonarr/Radarr server in Jellyseerr. Big shows can still be missed (Jellyseerr reads only part of the queue). |
| Requests tab says "Couldn't load requests" | That kind of request is off on the server (Music needs Lidarr, Movies & TV needs Jellyseerr; known gap), or the service is unreachable. |
| Music request stuck as approved, nothing downloads | Check Lidarr › Activity and Wanted; check root folder and profiles. The app shows "Not found yet" when Lidarr searched and found nothing. |
| A music request says "Ready" but the album isn't in Jellyfin yet | Jellyfin hasn't scanned it. Scan the music library, or set up the librarian. |
| Tag changes don't show in Jellyfin after editing files | A normal scan keeps old artist/album/genre values. Use Refresh metadata › **Replace all metadata** on the library. |
| Invite links point at `http://localhost…` or the wrong host | Set `PUBLIC_URL`. |
| Everyone gets "Too many tries" on the invite page | Behind a proxy that isn't Cloudflare, all visitors share the proxy's address for the rate limit. Raise `INVITE_TRIES_PER_HOUR` for now. |
| Librarian: "error code: 1010" | It's calling the public Cloudflare address. Use the server's local address in `TWUANFLIX_URL`. |
| Librarian: 401 "Wrong librarian token" / 404 "not set up" | Tokens differ between the two machines, or the server's token is shorter than 32 characters / the admin key is missing. |
| Video plays at home but not away | Through Cloudflare, video may be blocked or throttled. Set `JELLYFIN_VIDEO_URL` to a direct `https://` address. |
| Video address ignored | `JELLYFIN_VIDEO_URL` must start with `https://`. The server log says so at start. |
| Remote viewers aren't held to remote bitrate limits | Add your proxy or tunnel to Jellyfin's Known proxies. |
| Casting starts but the TV shows an error | The TV can't reach the stream address, or can't play the format. Try an address the TV can reach (ideally https). |
| EAS build fails with a permission or project error | `app/app.config.js` still has another account's `extra.eas.projectId`. Empty it and run `npx eas-cli@latest init`. |
| iPhone won't install a `preview` build | The device wasn't registered before the build (`device:create`), or Developer Mode is off. |

---

## 15. Security notes

- **Keys stay on the server.** Jellyseerr, Lidarr, GitHub, Last.fm and the Jellyfin admin key live only in `server/.env` (`chmod 640`, owned by root and the service's group). The app only ever holds the user's own Jellyfin token.
- **The Jellyfin admin key is full admin.** It can create, change and delete users. Only set it if you use invites or the librarian.
- **Every `/api` call needs a valid Jellyfin token**, checked with Jellyfin on each request. `/api/health` and `/api/info` are the only open API routes (`/api/info` says only that it's Tailfin and, if set, `JELLYFIN_PUBLIC_URL`, which is public anyway). `/invite/<code>` pages are public by design (codes are long and random, single-use and expire after 7 days). `/hooks/*` need `LIBRARIAN_TOKEN`; keep them off the internet anyway.
- **Invite rate limiting trusts the `CF-Connecting-IP` header**, which Cloudflare sets. If the server is reachable without Cloudflare, someone could send that header to dodge the per-address limit (codes are still unguessable), and behind other proxies all visitors share one limit. Expose the server only through your proxy or tunnel.
- **CORS is open** (any web origin may call the API), but every call still needs a Jellyfin token.
- **Error reports** are scrubbed of addresses, IPs, emails, tokens, long IDs and the user's name before they reach GitHub, but they still describe what went wrong on someone's phone. Prefer a private repository.
