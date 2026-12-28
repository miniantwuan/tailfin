# The librarian: tidy music tags with beets

This guide sets up the optional music tools in `tools/beets/`. They run on a machine that can see your music files and they report to the Tailfin server. You don't need any of this to use Tailfin. Set up the server first ([SELF-HOSTING.md](SELF-HOSTING.md)).

> **How far this was checked.** Every setting, path and behaviour below was read from the scripts and unit files in `tools/beets/` and from the server code. The scripts have been run on one real setup only: a Debian 12 container with the music at `/music`, working files in `/data`, and everything run as root. The install commands in step 1 were written for this guide and have not been run by the project in this exact form. Treat other layouts as untested.

Contents

1. [What the parts do](#1-what-the-parts-do)
2. [What you need](#2-what-you-need)
3. [Where things live](#3-where-things-live)
4. [Install beets and the scripts](#4-install-beets-and-the-scripts)
5. [The first tidy-up (once)](#5-the-first-tidy-up-once)
6. [The librarian: tag new downloads](#6-the-librarian-tag-new-downloads)
7. [Sound analysis](#7-sound-analysis)
8. [The beets helper for the admin pages](#8-the-beets-helper-for-the-admin-pages)
9. [Other read-only checks](#9-other-read-only-checks)
10. [Settings reference](#10-settings-reference)
11. [Turning things off](#11-turning-things-off)
12. [Troubleshooting](#12-troubleshooting)

---

## 1. What the parts do

| Part | Files | What it does | Changes music files? |
|---|---|---|---|
| **First tidy-up** | `config.yaml`, `dry-run.sh`, `apply.sh` | Matches every album against MusicBrainz with [beets](https://beets.io) and fixes tags. Run once, by hand. | Tags only, and only when you run `apply.sh` |
| **Librarian** | `librarian.py`, `librarian.yaml`, `twuanflix-librarian.service`, `twuanflix-librarian.timer` | Every 30 minutes, tags album folders that are new or whose files were replaced, then tells the Tailfin server, which makes Jellyfin re-read those albums. | Tags only |
| **Sound analysis** | `analyze.py` | Measures how each song sounds (tempo, loudness, timbre and more) and sends the numbers to the Tailfin server, which uses them to keep similar-sounding songs together in shuffles and mixes. | No |
| **Beets helper** | `agent.py`, `tag-scan.py`, `twuanflix-beets-helper.service` | Lets the Tailfin admin pages in a browser look things up in beets. | No |
| **Extra checks** | `tag-scan.py`, `artist-sweep.py`, `instrumental-scan.py` | Read-only reports about tags, artist names and unlabelled instrumentals. | No |

Rules that hold for all of them, as written in `config.yaml` and the scripts:

- Files are never copied, moved or renamed (`copy: no`, `move: no`). Lidarr and Jellyfin keep finding them at the same paths.
- Only tags are written, and only by `apply.sh` (the first tidy-up) and the librarian (new downloads).
- beets never stops to ask. An album without a confident MusicBrainz match is skipped and listed in a log (`quiet: yes`, `quiet_fallback: skip`).
- No genre plugin is used. beets leaves the genre tags in your files alone.
- Featured artists are moved from the artist name into the title, for example `Outlaw (feat. Dramacydal)` (the `ftintitle` plugin). Without this, Jellyfin's default settings make a separate artist out of the whole "A feat. B" name.
- The year is the original release year, not the year of a re-release (`original_date: yes`).

**beets keeps no copy of the old tags.** Back up or snapshot your music folder before step 5.3.

---

## 2. What you need

- A Linux machine or container with **systemd** that can **read and write your music files**. It can be the Jellyfin machine, the Tailfin server's machine or one of its own. This guide calls it "the beets machine".
- **Python 3** on it. The librarian and the helper use only Python's standard library.
- **beets**, installed so the `beet` command works. `config.yaml` lists `musicbrainz` as a plugin, which needs a recent beets 2.x release. The project has used beets 2.14.1; other versions are untested.
- Internet access from the beets machine to `musicbrainz.org`.
- A running **Tailfin server** that the beets machine can reach on your local network, with these settings in `server/.env`:

| Feature | Server settings needed | `/api/health` shows |
|---|---|---|
| Librarian | `LIBRARIAN_TOKEN` (32 characters or more) **and** `JELLYFIN_ADMIN_API_KEY` | `"librarian":true` |
| Sound analysis | `LIBRARIAN_TOKEN` | `"soundAnalysis":true` |
| Beets helper | `LIBRARIAN_TOKEN` | `"beetsHelper":true` |

`JELLYFIN_ADMIN_API_KEY` is a Jellyfin API key (Jellyfin › Dashboard › API Keys › **+**). The server uses it to ask Jellyfin to re-read the albums the librarian tagged. It has full admin rights over Jellyfin, so keep it only in `server/.env`.

Optional: with `GITHUB_TOKEN` and `GITHUB_REPO` set on the server (error reports, see [SELF-HOSTING.md](SELF-HOSTING.md) section 8.4), albums the librarian could not tag are listed on one GitHub issue titled "Librarian: new albums that need a look", with the label `librarian`. Each later run adds a comment to it. Without those settings the albums are only listed in the librarian's log.

---

## 3. Where things live

The scripts and unit files expect this layout. `dry-run.sh`, `apply.sh`, `config.yaml`, `librarian.yaml` and the unit files have these paths written into them, so the least work is to use the same paths.

| Path on the beets machine | What it is |
|---|---|
| `/music` | Your music folder, laid out as `Artist/Album/songs`. Disc subfolders belong to their album. |
| `/opt/beets/` | The scripts |
| `/data/beets/` | beets' settings (`config.yaml`) and database (`library.db`) |
| `/data/report/` | Reports and logs |
| `/data/librarian/` | The librarian's settings file (`env`) and its list of albums already handled (`seen.json`) |
| `/data/analysis/` | Sound analysis results |
| `/usr/local/bin/beet` | The `beet` command (the scripts' default; change it with `BEET`) |

**If your music is somewhere else**, the simplest fix is to mount it at `/music` on the beets machine (a bind mount, or a container mount point). If you can't, change all of these to your path:

- `directory:` in `/data/beets/config.yaml`
- the `beet import /music` line in `dry-run.sh`
- `RequiresMountsFor=/music` in `twuanflix-librarian.service`
- `MUSIC_DIR` in `/data/librarian/env` ([section 10](#10-settings-reference))

**The path Jellyfin uses.** The librarian reports each album as `Artist/Album`, relative to its music folder. The server puts `LIBRARIAN_JELLYFIN_ROOT` in front (default `/music`) and asks Jellyfin to re-read that folder. If Jellyfin sees your music at another path, for example `/media/music`, set this in `server/.env` and restart the server:

```bash
LIBRARIAN_JELLYFIN_ROOT=/media/music
```

**Which user.** The unit files run as root, because on the project's own machine the music files belong to root. What matters is that one user can write the music files and everything under `/data`. If that is not root on your machine, run the commands in this guide as that user and add a `User=` line to the two `.service` files.

---

## 4. Install beets and the scripts

Run these on the beets machine, as root.

### 4.1 Install beets

Any way of installing beets works, as long as you know where the `beet` command ends up. One way that puts it where the scripts look by default (Debian or Ubuntu; written for this guide, not run by the project in this form):

```bash
apt update && apt install -y python3 python3-venv git tmux
python3 -m venv /opt/beets-venv
/opt/beets-venv/bin/pip install beets
ln -s /opt/beets-venv/bin/beet /usr/local/bin/beet
```

Check it:

```bash
beet version
```

If your `beet` is somewhere else (`command -v beet` shows where), put that path in `BEET=` in `/data/librarian/env` later ([section 10](#10-settings-reference)).

### 4.2 Copy the scripts and settings into place

Get the repository onto the beets machine (or copy the `tools/beets/` folder there your usual way), then:

```bash
git clone <repository URL> /opt/twuanflix
mkdir -p /opt/beets /data/beets /data/report /data/librarian
cp /opt/twuanflix/tools/beets/*.py /opt/twuanflix/tools/beets/*.sh /opt/twuanflix/tools/beets/librarian.yaml /opt/beets/
chmod 755 /opt/beets/*.py /opt/beets/*.sh
cp /opt/twuanflix/tools/beets/config.yaml /data/beets/config.yaml
```

`librarian.yaml` must sit next to `librarian.py` (or set `LIBRARIAN_CONFIG`). `tag-scan.py` and `librarian.py` must sit next to `agent.py` for the beets helper.

After a later `git pull`, run the two `cp` lines that copy into `/opt/beets/` again. Don't copy `config.yaml` again if you have edited yours.

Check that beets reads the settings:

```bash
BEETSDIR=/data/beets beet config
```

The output should include `directory: /music` and `library: /data/beets/library.db`.

---

## 5. The first tidy-up (once)

Do this before turning on the librarian. Both use the same beets database, and the librarian's settings assume you have already seen and accepted what beets does to your tags.

### 5.1 Dry run

The dry run matches your whole library against MusicBrainz and writes a report. It changes no music file (`write: no` in `config.yaml`). beets asks MusicBrainz about once a second, so a big library can take hours. Run it in `tmux` so it survives a dropped connection:

```bash
tmux new -s beets
/opt/beets/dry-run.sh
```

If you get disconnected, `tmux attach -t beets` brings it back. It ends with a summary, also saved as `/data/report/summary.txt`:

| File | What's in it |
|---|---|
| `/data/report/summary.txt` | Albums matched, files that would change, albums skipped |
| `/data/report/tag-changes.txt` | Every tag that would change, song by song |
| `/data/report/import-log.txt` | Albums beets skipped because it had no confident match |

Read `tag-changes.txt`. Nothing has been written yet. If you don't like what you see, stop here. Deleting `/data/beets/library.db` puts you back at the start.

### 5.2 Stop Lidarr writing its own tags over beets'

If you use Lidarr, look at its tag-writing option under **Settings › Metadata**. If Lidarr is set to keep the tags of all files in sync, it can put its own tags back on a later refresh. Set it to write tags for new downloads only, or never. This is Lidarr's own setting; nothing in this repository checks it.

### 5.3 Apply

**Back up or snapshot the music folder first.** There is no undo.

```bash
/opt/beets/apply.sh
```

It asks you to type `yes`, then writes the tag changes from the dry run into the files (`beet write`).

### 5.4 Make Jellyfin re-read the tags

In Jellyfin: **Dashboard › Libraries**, on your music library choose **⋯ › Refresh metadata**, pick **Replace all metadata**, leave **Replace existing images** unticked, and start it. It runs in the background and can take a while.

A normal **Scan All Libraries** is not enough. For songs Jellyfin already has, a scan only fills fields that are empty. Titles and years update, but the old artist, album, genre and MusicBrainz values stay. This was checked in Jellyfin's source for versions 10.9 to 12.2. Know that Replace all metadata also replaces anything you edited by hand in Jellyfin's metadata editor for that library, unless the field is locked.

---

## 6. The librarian: tag new downloads

### 6.1 What each run does

Read from `librarian.py`:

1. Lists album folders under the music folder. An album is the first two levels, `Artist/Album`. Loose files directly in the music folder are left alone.
2. Picks folders it has not seen before, and folders whose newest audio file is newer than last time (for example a Lidarr upgrade).
3. Skips any folder with an audio file changed in the last 30 minutes (`QUIET_MINUTES`), so a download in progress is not touched. It looks again next run.
4. Tags each picked folder with `beet import -q`, writing tags straight into the files. For a folder whose files were replaced, it first removes the old entries from beets' database (database only, no file is deleted).
5. Handles at most 40 albums per run (`MAX_PER_RUN`). The rest wait for the next run.
6. Sends the list of tagged and skipped albums to the Tailfin server (`POST /hooks/librarian`). The server asks Jellyfin to re-read just the tagged albums, with the same effect as Replace all metadata for those albums.
7. Appends a line to `/data/report/librarian.log`.

Things to know:

- **The very first run tags nothing.** It only notes the album folders already there, so they are not treated as new.
- If beets itself fails on an album (network down, a wrong setting), the album is tried again next run and is not reported as skipped.
- If the music folder is missing or suddenly empty, the run stops and changes nothing. This guards against a missing mount.
- Two runs never overlap (a lock file in `/data/librarian`).

### 6.2 Make the shared secret

The beets machine and the server prove who they are to each other with one long random value.

On the **machine that runs the Tailfin server**, make one and add it to `server/.env` without it showing on screen (adjust the path if your server is not in `/opt/twuanflix`):

```bash
echo "LIBRARIAN_TOKEN=$(openssl rand -hex 32)" >> /opt/twuanflix/server/.env
```

If `server/.env` already has an empty `LIBRARIAN_TOKEN=` line (the example file does), delete that line or put the value on it instead, so the setting appears once. Make sure `JELLYFIN_ADMIN_API_KEY` is set too, then restart the server (`systemctl restart twuanflix`, or `docker compose up -d --force-recreate` for Docker) and check:

```bash
curl -s http://localhost:8787/api/health
```

It should include `"librarian":true`. If it shows `false`, the token is shorter than 32 characters or the Jellyfin API key is missing.

### 6.3 Give the beets machine the address and the secret

On the **beets machine**:

```bash
cp /opt/twuanflix/tools/beets/librarian.env.example /data/librarian/env
chmod 600 /data/librarian/env
nano /data/librarian/env
```

Set two lines:

```bash
TWUANFLIX_URL=http://192.168.1.20:8787
LIBRARIAN_TOKEN=<the same value as in the server's .env>
```

`TWUANFLIX_URL` is the Tailfin server's address **on your local network**, with its port and without a path. Don't use your public address: the scripts don't need it, and some services in front of it (Cloudflare's bot protection, for one) block scripts with "error code: 1010". Copy the token between the machines your usual way (for example over SSH). Don't paste it into chats or tickets.

### 6.4 First run and a dry run

```bash
set -a; . /data/librarian/env; set +a
BEETSDIR=/data/beets python3 /opt/beets/librarian.py
```

It should print `First run: noted N album folders already here. New music is tagged from now on.` From then on, this lists what the next real run would tag and changes nothing:

```bash
BEETSDIR=/data/beets python3 /opt/beets/librarian.py --dry-run
```

### 6.5 Turn on the timer

```bash
cp /opt/twuanflix/tools/beets/twuanflix-librarian.service /opt/twuanflix/tools/beets/twuanflix-librarian.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now twuanflix-librarian.timer
systemctl list-timers twuanflix-librarian.timer
```

The timer starts the librarian 10 minutes after boot and then every 30 minutes. The service file expects `/usr/bin/python3`, `/opt/beets/librarian.py`, `/data/beets`, `/data/librarian/env` and a mounted `/music`. Edit your copy in `/etc/systemd/system/` if yours differ.

### 6.6 Check it works

- `journalctl -u twuanflix-librarian -n 30` shows the last runs. A run with nothing to do prints `Nothing new to tag`.
- After a run that tagged something, the log shows `Told the Tailfin server:` followed by the server's answer, such as `{"received":true,"scanned":true,"refreshed":2}`. `refreshed` is how many albums Jellyfin was asked to re-read.
- `/data/report/librarian.log` has one summary line per run, with the albums it could not tag listed under it.

A skipped album still plays, with the tags it came with. You can leave it, or fix its tags by hand with a tag editor or with beets. The server's GitHub issue suggests `beet import /music/<Artist>/<Album>` and picking the right release. That is untested with the settings shipped here: `config.yaml` has `quiet: yes` and `write: no`, so beets may skip the album again without asking, or not write the tags, unless you override those settings for that one run.

---

## 7. Sound analysis

`analyze.py` measures each song once with [Essentia](https://essentia.upf.edu): tempo and how steady the beat is, loudness and how much it moves, how busy the song is, danceability, brightness, noisiness and overall timbre. It sends only those numbers, plus each song's title, album and artist tags, to your own Tailfin server. The server uses them to order shuffles, mixes and the DJ so each song sounds like the one before. Songs not measured yet fall back to the normal order.

- It only reads music files. Results are kept in `/data/analysis/features.jsonl`, and a second run only measures new or changed files.
- Each song is measured from up to 90 seconds in its middle. Songs shorter than 10 seconds are skipped.
- Songs are matched to Jellyfin by their tags, so run it after the first tidy-up ([section 5](#5-the-first-tidy-up-once)).
- It needs only `LIBRARIAN_TOKEN` on the server (`"soundAnalysis":true` in `/api/health`), not the Jellyfin API key. It reads the same `/data/librarian/env` as the librarian ([6.3](#63-give-the-beets-machine-the-address-and-the-secret)).

**Licence note.** Essentia is licensed under the AGPL-3.0. You install it yourself; Tailfin does not ship it.

### 7.1 Install

Essentia goes in its own Python environment at `/opt/analysis`. The librarian's service looks for exactly that path.

```bash
apt install -y python3-venv
python3 -m venv /opt/analysis
/opt/analysis/bin/pip install essentia mutagen
```

The project's own install pinned `essentia==2.1b6.dev1389`. Newer Essentia releases are untested with this script.

### 7.2 Try it on 20 songs

```bash
set -a; . /data/librarian/env; set +a
/opt/analysis/bin/python3 /opt/beets/analyze.py --limit 20
```

It prints how many songs it found, how many workers it uses, and ends with `Done. N songs measured in total`. If the address or token is missing it says `measured, but not sent to the Tailfin server`. To only count what would be measured, use `--dry-run`.

### 7.3 The whole library

Run it in `tmux`, because a first pass over a big library takes a long time:

```bash
set -a; . /data/librarian/env; set +a
/opt/analysis/bin/python3 /opt/beets/analyze.py
```

It uses one worker per CPU core, but no more than memory allows (each worker can need about 350 MB). It prints the number when it starts. Set `ANALYSIS_WORKERS` to choose the number yourself. You can stop it at any time; the next run carries on with what is left.

### 7.4 Keep it up to date

Nothing more to do. Once `/opt/analysis/bin/python3` exists, every librarian timer run also runs `analyze.py` afterwards, which measures new and changed songs. If the analyser is not installed, the service skips that step quietly.

---

## 8. The beets helper for the admin pages

The Tailfin server has admin pages in a browser at `<your Tailfin address>/admin` (sign in with a Jellyfin admin account). Their **Beets** tab shows beets' version and library totals, whether the librarian's timer is on and when it last ran and runs next, and offers a search of the beets library, the tag scan ([section 9](#9-other-read-only-checks)), a preview of what the librarian would tag next, and the librarian's logs.

How it works, read from `agent.py`:

- A small service on the beets machine asks the Tailfin server for work, with the same address and `LIBRARIAN_TOKEN` as the librarian. It always calls the server, never the other way round, so the beets machine opens no port.
- The server can only name one of four jobs: `search`, `tag-scan`, `librarian-preview` and `log`. The command for each is built inside `agent.py`. The server never sends a command to run.
- Every job only reads. None changes a music file, a tag or the beets database.

Set it up after [6.2](#62-make-the-shared-secret) and [6.3](#63-give-the-beets-machine-the-address-and-the-secret). On the beets machine:

```bash
cp /opt/twuanflix/tools/beets/twuanflix-beets-helper.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now twuanflix-beets-helper
systemctl status twuanflix-beets-helper --no-pager | head -15
```

Check it: `journalctl -u twuanflix-beets-helper -n 5` should show `Beets helper 2 started. Asking http://… for work.` and no errors after it. The Beets tab should then show **Connected**.

If the log says the server answered `401`, the two tokens differ. `404` means the server has no `LIBRARIAN_TOKEN` of 32 characters or more, or is an older version.

---

## 9. Other read-only checks

None of these writes anything to your music or to beets' database.

**Tag scan.** Lists tags the app would get wrong: albums with no genre or no year, albums whose genre points a different way than their artist's, songs missing a title, artist or album, duplicate or missing track numbers, albums with fewer songs than their track total, albums MusicBrainz never matched, albums whose songs disagree on the album artist, "feat." left in artist names, junk in titles, and probable instrumentals (from tags only).

```bash
python3 /opt/beets/tag-scan.py /data/beets/library.db
```

**Artist sweep.** Lists artist names that would show oddly: one artist spelled more than one way, spellings that differ only in case or punctuation, album artists that look like several artists joined into one, and album artists with no MusicBrainz ID.

```bash
python3 /opt/beets/artist-sweep.py /data/beets/library.db
```

**Damaged songs.** `tools/media/check-audio.sh` decodes every song and lists the damaged ones (FLAC with the official `flac -t`, other formats with ffmpeg). It needs `ffmpeg` and `flac` installed, runs at low priority on every core (`JOBS=4` to use fewer), and writes a report:

```bash
apt install -y ffmpeg flac
/opt/twuanflix/tools/media/check-audio.sh /music /data/report/audio-check.txt
```

**Unlabelled instrumentals.** `instrumental-scan.py` listens to every song and lists the ones with no singing whose title doesn't say "instrumental". The list goes to `/data/report/instrumentals.txt`. Read this before using it:

- It needs Essentia's TensorFlow build in its own environment, so the sound analysis above is not touched, and two model files from [Essentia's models page](https://essentia.upf.edu/models.html): `discogs-effnet-bs64-1.pb` and `voice_instrumental-discogs-effnet-1.pb`. Put both in `/opt/analysis-models/models` (or set `MODELS_DIR`).
- **The models are licensed CC BY-NC-SA 4.0, which allows non-commercial use only.** You download them yourself; Tailfin does not ship them.
- The script's thresholds are first guesses and have not been tuned. Treat the list as suggestions.
- Each worker can need about 900 MB of memory.

```bash
python3 -m venv /opt/analysis-models
/opt/analysis-models/bin/pip install essentia-tensorflow mutagen
mkdir -p /opt/analysis-models/models
# download the two model files into /opt/analysis-models/models, then:
/opt/analysis-models/bin/python /opt/beets/instrumental-scan.py --limit 20
/opt/analysis-models/bin/python /opt/beets/instrumental-scan.py
```

The first command tries 20 songs. The second does the rest and carries on where it stopped if you interrupt it. `--report` writes the list again without listening to anything. The project's own install pinned `essentia-tensorflow==2.1b6.dev1389`; newer releases are untested.

---

## 10. Settings reference

The Python scripts read these from the environment. The systemd units load them from `/data/librarian/env`. Only the first two are required.

| Variable | Default | Used by | What it is |
|---|---|---|---|
| `TWUANFLIX_URL` | none | librarian, analysis, helper | The Tailfin server's local address, for example `http://192.168.1.20:8787` |
| `LIBRARIAN_TOKEN` | none | librarian, analysis, helper | The same value as in the server's `.env` |
| `MUSIC_DIR` | `/music` | librarian, analysis, instrumental scan | The music folder on the beets machine |
| `BEET` | `/usr/local/bin/beet` | librarian, helper | Path to the `beet` command |
| `BEETSDIR` | `/data/beets` (set in the units; the helper also defaults to it) | beets itself | Folder with beets' `config.yaml` and database |
| `LIBRARIAN_CONFIG` | `librarian.yaml` next to `librarian.py` | librarian | Extra beets settings for new downloads |
| `LIBRARIAN_STATE` | `/data/librarian` | librarian | Where it remembers what it has seen (`seen.json`) |
| `LIBRARIAN_REPORT` | `/data/report` | librarian, helper | Where `librarian.log` is kept |
| `QUIET_MINUTES` | `30` | librarian | How long a folder must be unchanged before it is tagged |
| `MAX_PER_RUN` | `40` | librarian | Most albums tagged per run |
| `ANALYSIS_DIR` | `/data/analysis` | analysis, instrumental scan | Where results are kept |
| `ANALYSIS_WORKERS` | as many as CPU and memory allow | analysis | Number of songs measured at once |
| `LIBRARIAN_TIMER` | `twuanflix-librarian.timer` | helper | The timer whose state the admin page shows |
| `MODELS_DIR` | `/opt/analysis-models/models` | instrumental scan | Folder with the two model files |
| `REPORT_DIR` | `/data/report` | instrumental scan | Where `instrumentals.txt` is written |

Not read from the environment: the paths inside `config.yaml`, `librarian.yaml` (their log files under `/data/report`), `dry-run.sh` and `apply.sh` (`/data/beets`, `/data/report`, `/music`), and the paths in the unit files. Edit your copies if you use other folders.

On the **Tailfin server** (`server/.env`): `LIBRARIAN_TOKEN`, `JELLYFIN_ADMIN_API_KEY`, `LIBRARIAN_JELLYFIN_ROOT` (default `/music`) and `ADMIN_PAGE` (on unless set to `off`). See [SELF-HOSTING.md](SELF-HOSTING.md) section 5.

---

## 11. Turning things off

| Turn off | How |
|---|---|
| The librarian's timer (this also stops the regular sound analysis) | `systemctl disable --now twuanflix-librarian.timer` |
| Sound analysis only | Remove `/opt/analysis`. The librarian's service then skips that step, so new songs are no longer measured. Measurements already sent stay in the server's database and are still used; the server has no setting that removes them. |
| The beets helper | `systemctl disable --now twuanflix-beets-helper` |
| The admin pages | Set `ADMIN_PAGE=off` in `server/.env` and restart the server |
| The instrumental scan | `rm -r /opt/analysis-models` |
| Everything, on the server side | Empty `LIBRARIAN_TOKEN` in `server/.env` and restart. The server then answers the scripts with `404`. Stop the timer and the helper on the beets machine as well. Sound measurements already stored are still used. |

Removing the tools does not change your music files back. Tags that beets wrote stay as they are.

---

## 12. Troubleshooting

| Problem | Likely cause and fix |
|---|---|
| `/music isn't there. Is the music folder mounted?` | The music folder is not mounted on the beets machine, or `MUSIC_DIR` is wrong. |
| `No music found under /music. Not starting until there is some.` | The folder is there but empty, most likely a missing mount. |
| `No TWUANFLIX_URL / LIBRARIAN_TOKEN set` | `/data/librarian/env` was not loaded. By hand, run `set -a; . /data/librarian/env; set +a` first. |
| `The Tailfin server answered 401` ("Wrong librarian token") | The token differs between the two machines. |
| `The Tailfin server answered 404` ("not set up") | The server's `LIBRARIAN_TOKEN` is empty or shorter than 32 characters. For the librarian, `JELLYFIN_ADMIN_API_KEY` must be set too. Restart the server after editing `.env`. |
| "error code: 1010" | The scripts are calling a public address behind Cloudflare. Use the server's local address in `TWUANFLIX_URL`. |
| `Couldn't reach the Tailfin server` | Wrong address or port in `TWUANFLIX_URL`, or a firewall between the machines. Try `curl -s <TWUANFLIX_URL>/api/health` from the beets machine. |
| `beets failed on …, will retry next run` | beets itself could not run: check `BEET`, `BEETSDIR` and the internet connection. Run `BEETSDIR=/data/beets beet version` by hand. |
| Albums are tagged but Jellyfin still shows the old tags | Jellyfin sees the music at a different path than `/music`. Set `LIBRARIAN_JELLYFIN_ROOT` on the server. The server's log has a `librarian run` line with `refreshed` for each report. |
| The librarian tags the same album again and again | The librarian tags a folder again whenever its newest audio file is newer than last time. Something else is rewriting the files after beets does, possibly Lidarr keeping tags in sync ([5.2](#52-stop-lidarr-writing-its-own-tags-over-beets)). |
| Admin page: Beets tab says beets isn't connected | `LIBRARIAN_TOKEN` is missing on the server, or the helper service is not running ([section 8](#8-the-beets-helper-for-the-admin-pages)). |
| Beets tab: the tag scan says `tag-scan.py isn't in /opt/beets` | Copy `tag-scan.py` next to `agent.py` ([4.2](#42-copy-the-scripts-and-settings-into-place)). |
