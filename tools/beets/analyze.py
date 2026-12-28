#!/usr/bin/env python3
"""Tailfin sound analysis: measures how each song sounds, so shuffle, mixes and the DJ can keep
neighbouring songs alike (no lo-fi between metal songs, no symphonic metal straight into thrash).

Runs inside the beets LXC (see docs/LIBRARIAN.md), using Essentia's built-in measurements (no extra
model downloads):
  - tempo (BPM) and how steady the beat is
  - loudness, how much the loudness moves, and how busy the song is (note onsets per second)
  - danceability
  - brightness and noisiness of the sound, and its overall timbre (MFCC averages)

It only READS music files. Results go to /data/analysis/features.jsonl (one line per song; a re-run
only measures new or changed files) and are sent to the Tailfin server, which stores them in its own
database. Each song is measured from up to 90 seconds in its middle, which is plenty for these values.

Usage:
  python3 analyze.py                 # measure what's new, then send everything not yet sent
  python3 analyze.py --limit 20      # try it on 20 songs first
  python3 analyze.py --dry-run       # count what would be measured, nothing else
Settings come from the environment (same file as the librarian: /data/librarian/env).
"""
from __future__ import annotations

import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from multiprocessing import Pool
from pathlib import Path

AUDIO = {".flac", ".mp3", ".m4a", ".ogg", ".opus", ".wav", ".wma", ".aac", ".alac", ".aiff", ".ape", ".wv"}
MUSIC = Path(os.environ.get("MUSIC_DIR", "/music"))
OUT_DIR = Path(os.environ.get("ANALYSIS_DIR", "/data/analysis"))
FEATURES = OUT_DIR / "features.jsonl"
SENT = OUT_DIR / "sent.json"
SERVER_URL = os.environ.get("TWUANFLIX_URL", "").rstrip("/")
SERVER_TOKEN = os.environ.get("LIBRARIAN_TOKEN", "")
SAMPLE_RATE = 22050
EXCERPT_SECONDS = 90
BATCH = 300
# Bump when the measurements change, so everything is measured again.
VERSION = 1


def log(msg: str) -> None:
    print(f"{time.strftime('%H:%M:%S')} {msg}", flush=True)


def tags(path: str) -> dict:
    """Title, album, artist and album artist, as Jellyfin reads them (used to match the song there)."""
    try:
        import mutagen

        f = mutagen.File(path, easy=True)
        get = lambda k: (f.get(k) or [""])[0] if f else ""
        return {"title": get("title"), "album": get("album"), "artist": get("artist"), "albumArtist": get("albumartist")}
    except Exception:
        return {"title": "", "album": "", "artist": "", "albumArtist": ""}


def measure(path: str) -> dict | None:
    import essentia

    essentia.log.infoActive = False
    essentia.log.warningActive = False
    import essentia.standard as es
    import numpy as np

    try:
        audio = es.MonoLoader(filename=path, sampleRate=SAMPLE_RATE)()
    except Exception as err:  # unreadable or damaged file
        return {"path": path, "error": str(err)[:200]}
    if len(audio) < SAMPLE_RATE * 10:
        return {"path": path, "error": "shorter than 10 seconds"}
    duration = len(audio) / SAMPLE_RATE
    # The middle of the song: intros and outros are often quiet or different.
    n = SAMPLE_RATE * EXCERPT_SECONDS
    if len(audio) > n:
        start = (len(audio) - n) // 2
        audio = audio[start : start + n]

    bpm, _beats, confidence, _, _ = es.RhythmExtractor2013(method="degara")(audio)
    danceability, _ = es.Danceability(sampleRate=SAMPLE_RATE)(audio)
    dynamic_complexity, loudness = es.DynamicComplexity(sampleRate=SAMPLE_RATE)(audio)
    onset_rate = es.OnsetRate()(audio)[1] if SAMPLE_RATE == 44100 else onset_rate_any(es, audio)

    window, spectrum = es.Windowing(type="hann"), es.Spectrum()
    centroid = es.Centroid(range=SAMPLE_RATE / 2)
    flatness = es.Flatness()
    mfcc = es.MFCC(numberCoefficients=13, sampleRate=SAMPLE_RATE, inputSize=1025)
    zcr = es.ZeroCrossingRate()
    rms = es.RMS()
    cents, flats, mfccs, zcrs, energies = [], [], [], [], []
    for frame in es.FrameGenerator(audio, frameSize=2048, hopSize=1024, startFromZero=True):
        spec = spectrum(window(frame))
        if rms(frame) < 1e-4:  # silence tells us nothing about the sound
            continue
        cents.append(centroid(spec))
        flats.append(flatness(spec + 1e-12))
        mfccs.append(mfcc(spec)[1])
        zcrs.append(zcr(frame))
        energies.append(rms(frame))
    if not cents:
        return {"path": path, "error": "silent"}
    m = np.mean(np.array(mfccs), axis=0)
    return {
        "path": path,
        "v": VERSION,
        "mtime": os.path.getmtime(path),
        **tags(path),
        "duration": round(duration, 1),
        "bpm": round(float(bpm), 1),
        "beatConfidence": round(float(confidence), 2),
        "danceability": round(float(danceability), 3),
        "loudness": round(float(loudness), 2),  # dB, louder is closer to 0
        "dynamicComplexity": round(float(dynamic_complexity), 3),
        "onsetRate": round(float(onset_rate), 3),
        "energy": round(float(np.mean(energies)), 4),
        "brightness": round(float(np.mean(cents)), 4),
        "noisiness": round(float(np.mean(flats)), 4),
        "zcr": round(float(np.mean(zcrs)), 4),
        "mfcc": [round(float(x), 2) for x in m[1:13]],  # timbre; the first coefficient is loudness again
    }


def onset_rate_any(es, audio) -> float:
    """Note onsets per second, at any sample rate (OnsetRate itself only works at 44.1 kHz)."""
    window, fft, c2p = es.Windowing(type="hann"), es.FFT(), es.CartesianToPolar()
    detect = es.OnsetDetection(method="hfc", sampleRate=SAMPLE_RATE)
    import essentia
    import numpy as np

    values = []
    for frame in es.FrameGenerator(audio, frameSize=1024, hopSize=512):
        mag, phase = c2p(fft(window(frame)))
        values.append(detect(mag, phase))
    if not values:
        return 0.0
    onsets = es.Onsets(frameRate=SAMPLE_RATE / 512)(essentia.array([values]), [1])
    return len(onsets) / (len(audio) / SAMPLE_RATE)


def safe_measure(path: str) -> dict | None:
    try:
        row = measure(path)
    except Exception as err:
        row = {"path": path, "error": f"analysis failed: {str(err)[:200]}"}
    if row and "error" in row:
        # Remember skipped files too, so they're only tried again when the file changes.
        try:
            row.update({"v": VERSION, "mtime": os.path.getmtime(path)})
        except OSError:
            pass
    return row


def worker_count() -> int:
    """One worker per core this container may use, but no more than its memory allows (each worker
    holds a decoded song: about 350 MB at the most). ANALYSIS_WORKERS overrides."""
    if os.environ.get("ANALYSIS_WORKERS"):
        return max(1, int(os.environ["ANALYSIS_WORKERS"]))
    try:
        cores = len(os.sched_getaffinity(0))  # what the container allows (os.cpu_count can say otherwise in LXC)
    except AttributeError:
        cores = os.cpu_count() or 2
    try:
        with open("/proc/meminfo") as fh:
            avail_mb = next(int(line.split()[1]) for line in fh if line.startswith("MemAvailable:")) / 1024
        by_memory = max(1, int((avail_mb - 300) // 350))
    except (OSError, StopIteration, ValueError):
        by_memory = cores
    return max(1, min(cores, by_memory))


def load_done() -> dict[str, dict]:
    done: dict[str, dict] = {}
    if FEATURES.exists():
        for line in FEATURES.read_text().splitlines():
            try:
                row = json.loads(line)
                done[row["path"]] = row
            except (ValueError, KeyError):
                pass
    return done


def send(rows: list[dict]) -> bool:
    if not SERVER_URL or not SERVER_TOKEN:
        log("No TWUANFLIX_URL / LIBRARIAN_TOKEN set: measured, but not sent to the Tailfin server.")
        return False
    body = json.dumps({"songs": rows}).encode()
    req = urllib.request.Request(
        f"{SERVER_URL}/hooks/analysis",
        data=body,
        headers={"content-type": "application/json", "authorization": f"Bearer {SERVER_TOKEN}", "user-agent": "twuanflix-librarian/1"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            res.read()
            return True
    except urllib.error.HTTPError as err:
        log(f"The Tailfin server answered {err.code}: {err.read().decode()[:200]}")
    except OSError as err:
        log(f"Couldn't reach the Tailfin server: {err}")
    return False


def main() -> int:
    args = sys.argv[1:]
    limit = int(args[args.index("--limit") + 1]) if "--limit" in args else None
    dry = "--dry-run" in args
    if not MUSIC.is_dir():
        log(f"{MUSIC} isn't there. Is the music folder mounted?")
        return 1
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    done = load_done()
    files = sorted(
        str(p) for p in MUSIC.rglob("*") if p.suffix.lower() in AUDIO and p.is_file()
    )
    todo = [
        f
        for f in files
        if f not in done or done[f].get("v") != VERSION or abs(done[f].get("mtime", 0) - os.path.getmtime(f)) > 1
    ]
    if done and not files:
        log("No music found, but there was before. Is the mount missing? Doing nothing.")
        return 1
    if limit:
        todo = todo[:limit]
    log(f"{len(files)} songs, {len(todo)} to measure.")
    if dry:
        return 0

    workers = worker_count()
    log(f"Using {workers} workers.")
    started = time.time()
    with open(FEATURES, "a") as out, Pool(workers) as pool:
        for i, row in enumerate(pool.imap_unordered(safe_measure, todo, chunksize=4), 1):
            if row:
                out.write(json.dumps(row) + "\n")
                out.flush()
                done[row["path"]] = row
            if i % 200 == 0 or i == len(todo):
                rate = i / max(time.time() - started, 1)
                log(f"Measured {i}/{len(todo)} ({rate:.1f} songs/s, about {(len(todo) - i) / max(rate, 0.01) / 60:.0f} min left)")

    # Send what the server hasn't had yet (in batches; skipped files are left out).
    sent: dict[str, float] = json.loads(SENT.read_text()) if SENT.exists() else {}
    unsent = [r for r in done.values() if "error" not in r and sent.get(r["path"]) != r["mtime"] and os.path.exists(r["path"])]
    for start in range(0, len(unsent), BATCH):
        batch = unsent[start : start + BATCH]
        rows = [{**r, "path": str(Path(r["path"]).relative_to(MUSIC))} for r in batch]
        if not send(rows):
            break
        for r in batch:
            sent[r["path"]] = r["mtime"]
        SENT.write_text(json.dumps(sent))
    errors = sum(1 for r in done.values() if "error" in r)
    log(f"Done. {len(done) - errors} songs measured in total, {errors} skipped (damaged, silent or very short). Sent {len([r for r in unsent if sent.get(r['path']) == r['mtime']])} new.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
