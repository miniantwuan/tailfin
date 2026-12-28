#!/usr/bin/env python3
"""Tailfin librarian: tags newly downloaded albums with beets, then tells the Tailfin server.

Runs on a timer inside the beets LXC (see docs/LIBRARIAN.md). Each run:
  1. lists album folders under the music folder (Artist/Album);
  2. picks the ones it hasn't seen, plus seen ones where files were replaced (Lidarr upgrades);
  3. leaves alone any folder still being written to (a file changed in the last 30 minutes);
  4. tags each one with `beet import -q` (no copy, move or rename; unsure matches are skipped);
  5. reports what it tagged and what it couldn't to the Tailfin server, which rescans Jellyfin
     and files the unsure ones as a GitHub issue.

The first run only takes note of what's already there, so the big first tidy-up stays a
separate, owner-approved step (dry-run.sh / apply.sh).

Python standard library only. Settings come from the environment (see librarian.env.example).
"""
from __future__ import annotations

import fcntl
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

AUDIO = {".flac", ".mp3", ".m4a", ".ogg", ".opus", ".wav", ".wma", ".aac", ".alac", ".aiff", ".ape", ".wv"}

MUSIC = Path(os.environ.get("MUSIC_DIR", "/music"))
STATE = Path(os.environ.get("LIBRARIAN_STATE", "/data/librarian"))
REPORT = Path(os.environ.get("LIBRARIAN_REPORT", "/data/report"))
BEET = os.environ.get("BEET", "/usr/local/bin/beet")
OVERLAY = os.environ.get("LIBRARIAN_CONFIG", str(Path(__file__).resolve().parent / "librarian.yaml"))
QUIET_MINUTES = float(os.environ.get("QUIET_MINUTES", "30"))
# At most this many albums per run, so one huge import can't hold the timer for hours.
MAX_PER_RUN = int(os.environ.get("MAX_PER_RUN", "40"))
SERVER_URL = os.environ.get("TWUANFLIX_URL", "").rstrip("/")
SERVER_TOKEN = os.environ.get("LIBRARIAN_TOKEN", "")
DRY = "--dry-run" in sys.argv

SEEN = STATE / "seen.json"  # {album folder: newest audio file time when it was last handled}


def log(msg: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def album_folders() -> dict[str, float]:
    """Album folder -> newest audio file time. An album is Artist/Album; disc subfolders belong to it."""
    found: dict[str, float] = {}
    for root, _dirs, files in os.walk(MUSIC):
        newest = 0.0
        for name in files:
            if os.path.splitext(name)[1].lower() in AUDIO:
                try:
                    newest = max(newest, os.path.getmtime(os.path.join(root, name)))
                except OSError:
                    pass  # deleted while we were looking
        if not newest:
            continue
        parts = Path(root).relative_to(MUSIC).parts
        if not parts:
            continue  # loose files in the music folder itself: not an album, leave them
        album = str(MUSIC.joinpath(*parts[:2]))
        found[album] = max(found.get(album, 0.0), newest)
    return found


def beet(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run([BEET, "-c", OVERLAY, *args], capture_output=True, text=True, stdin=subprocess.DEVNULL)


def path_query(folder: str) -> str:
    # beets path queries match the folder and everything under it.
    return f"path:{folder}"


def in_library(folder: str) -> list[str]:
    out = beet("ls", "-a", "-f", "$albumartist - $album", path_query(folder))
    return [line for line in out.stdout.splitlines() if line.strip(" -")]


def tag(folder: str, changed: bool) -> tuple[str, str]:
    """Returns ("tagged", album), ("skipped", reason) when beets found no confident match,
    or ("error", detail) when beets itself failed (retried next run)."""
    if changed:
        # Files were replaced. Forget the old entries (database only: no -d, so no file is deleted),
        # then match the folder again.
        beet("remove", "-f", "-a", path_query(folder))
        beet("remove", "-f", path_query(folder))
    # -q: never ask; unsure matches are skipped. -I: don't trust beets' own "already imported" list,
    # ours decides.
    run = beet("import", "-q", "-I", folder)
    if run.returncode == 0 and beet("ls", path_query(folder)).stdout.strip():
        # In the library now. Name it by its tags, or by the folder if it has none.
        albums = in_library(folder)
        return "tagged", albums[0] if albums else str(Path(folder).relative_to(MUSIC))
    if run.returncode != 0 or "error:" in run.stderr.lower():
        tail = (run.stdout + run.stderr).strip().splitlines()[-3:]
        return "error", " ".join(tail)[:200] or "beets failed"
    return "skipped", "no confident MusicBrainz match"


def send(payload: dict) -> None:
    if not SERVER_URL or not SERVER_TOKEN:
        log("No TWUANFLIX_URL / LIBRARIAN_TOKEN set: not reporting to the Tailfin server.")
        return
    req = urllib.request.Request(
        f"{SERVER_URL}/hooks/librarian",
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "authorization": f"Bearer {SERVER_TOKEN}", "user-agent": "twuanflix-librarian/1"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            log(f"Told the Tailfin server: {res.read().decode()[:300]}")
    except urllib.error.HTTPError as err:
        log(f"The Tailfin server answered {err.code}: {err.read().decode()[:200]}")
    except OSError as err:
        log(f"Couldn't reach the Tailfin server: {err}")


def main() -> int:
    STATE.mkdir(parents=True, exist_ok=True)
    REPORT.mkdir(parents=True, exist_ok=True)
    lock = open(STATE / "lock", "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("Another librarian run is still going. Skipping this one.")
        return 0

    if not MUSIC.is_dir():
        log(f"{MUSIC} isn't there. Is the music folder mounted?")
        return 1
    folders = album_folders()

    if not SEEN.exists():
        if not folders:
            # An empty listing on the very first run more likely means a missing mount than no music.
            log(f"No music found under {MUSIC}. Not starting until there is some.")
            return 1
        if not DRY:
            SEEN.write_text(json.dumps(folders, indent=0))
        log(f"First run: noted {len(folders)} album folders already here. New music is tagged from now on.")
        return 0

    seen: dict[str, float] = json.loads(SEEN.read_text())
    if seen and not folders:
        log(f"No music found under {MUSIC}, but there was before. Is the mount missing? Doing nothing.")
        return 1

    now = time.time()
    todo: list[tuple[str, bool]] = []
    waiting = 0
    for folder, newest in sorted(folders.items()):
        if folder in seen and newest <= seen[folder] + 1:
            continue
        if now - newest < QUIET_MINUTES * 60:
            waiting += 1  # still downloading or importing; look again next run
            continue
        todo.append((folder, folder in seen))
    # Forget folders that are gone (deleted or renamed), so the list doesn't grow forever.
    gone = [f for f in seen if f not in folders]

    if not todo:
        if gone and not DRY:
            for f in gone:
                del seen[f]
            SEEN.write_text(json.dumps(seen, indent=0))
        log(f"Nothing new to tag ({waiting} still settling).")
        return 0

    held_back = max(0, len(todo) - MAX_PER_RUN)
    todo = todo[:MAX_PER_RUN]
    tagged: list[dict] = []
    skipped: list[dict] = []
    errors = 0
    for folder, changed in todo:
        short = str(Path(folder).relative_to(MUSIC))
        if DRY:
            log(f"Would tag ({'files replaced' if changed else 'new'}): {short}")
            continue
        result, detail = tag(folder, changed)
        if result == "error":
            # Not the album's fault (beets broke, disk full, a setting is wrong): try again next run.
            errors += 1
            log(f"beets failed on {short}, will retry next run: {detail}")
            continue
        if result == "tagged":
            tagged.append({"folder": short, "album": detail})
            log(f"Tagged: {short}  ->  {detail}")
        else:
            skipped.append({"folder": short, "reason": detail})
            log(f"Couldn't tag: {short} ({detail})")
        # beets has just rewritten the files, so record their new times: otherwise the next run
        # would think they were replaced again.
        seen[folder] = album_folders_newest(folder)
        SEEN.write_text(json.dumps(seen, indent=0))
    if DRY:
        log(f"Dry run: {len(todo)} to tag, {waiting} still settling, {held_back} left for later runs. Nothing changed.")
        return 0

    for f in gone:
        seen.pop(f, None)
    SEEN.write_text(json.dumps(seen, indent=0))

    summary = (
        f"Tagged {len(tagged)}, couldn't tag {len(skipped)}, beets failed on {errors} (retried next run), "
        f"{waiting} still settling, {held_back} left for the next run."
    )
    log(summary)
    with open(REPORT / "librarian.log", "a") as fh:
        fh.write(f"{time.strftime('%Y-%m-%d %H:%M')} {summary}\n")
        for s in skipped:
            fh.write(f"    couldn't tag: {s['folder']} ({s['reason']})\n")
    if tagged or skipped:
        send({"tagged": tagged, "skipped": skipped})
    return 1 if errors and not (tagged or skipped) else 0


def album_folders_newest(folder: str) -> float:
    newest = 0.0
    for root, _dirs, files in os.walk(folder):
        for name in files:
            if os.path.splitext(name)[1].lower() in AUDIO:
                try:
                    newest = max(newest, os.path.getmtime(os.path.join(root, name)))
                except OSError:
                    pass
    return newest


if __name__ == "__main__":
    sys.exit(main())
