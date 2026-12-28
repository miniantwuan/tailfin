#!/usr/bin/env python3
"""Finds songs that are probably instrumentals but whose title doesn't say so, by listening to them.

Read-only for music: it opens the files under /music, never writes to them, and changes no tags.
Results are kept in /data/analysis/instrumentals.jsonl (a re-run only listens to new or changed files)
and a readable list is written to /data/report/instrumentals.txt.

How: Essentia's Discogs-EffNet model turns each few seconds of sound into numbers, and its
voice/instrumental classifier scores them. The whole song is listened to, because one verse of singing
makes it not an instrumental: a song is listed only when nearly all of it scores instrumental.
Models: https://essentia.upf.edu/models.html (Music Technology Group, Universitat Pompeu Fabra), licensed
CC BY-NC-SA 4.0, so for non-commercial use. Each server downloads them itself; Tailfin doesn't ship them.

Usage (see docs/LIBRARIAN.md, "Finding unlabelled instrumentals"):
  instrumental-scan.py --limit 20     try 20 songs first
  instrumental-scan.py                everything not listened to yet, then the list
  instrumental-scan.py --report       only write the list again
  instrumental-scan.py FILE...        score these files and print them, saving nothing
"""
import argparse
import json
import os
import re
import sys
import time
from multiprocessing import Pool
from pathlib import Path

os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
# One thread per worker: the workers already use every core.
for k in ("TF_NUM_INTRAOP_THREADS", "TF_NUM_INTEROP_THREADS", "OMP_NUM_THREADS"):
    os.environ.setdefault(k, "1")

AUDIO = {".flac", ".mp3", ".m4a", ".ogg", ".opus", ".wav", ".aac", ".aiff", ".wma"}
MUSIC = Path(os.environ.get("MUSIC_DIR", "/music"))
MODELS = Path(os.environ.get("MODELS_DIR", "/opt/analysis-models/models"))
RESULTS = Path(os.environ.get("ANALYSIS_DIR", "/data/analysis")) / "instrumentals.jsonl"
REPORT = Path(os.environ.get("REPORT_DIR", "/data/report")) / "instrumentals.txt"
EMBEDDING = "discogs-effnet-bs64-1.pb"
HEAD = "voice_instrumental-discogs-effnet-1.pb"
# Listed when at least this share of the song scores instrumental. First guesses, not yet tuned: the
# report scores songs already labelled instrumental too, which shows how far to trust them.
SURE_SHARE = 0.97
MAYBE_SHARE = 0.90
MIN_SECONDS = 45  # shorter ones are interludes and skits
MB_PER_WORKER = 900
LABELLED = re.compile(r"instrumental|karaoke|backing track|\boff vocal\b|\binst\b", re.I)
_nets = None


def nets():
    global _nets
    if _nets is None:
        import essentia

        essentia.log.infoActive = False
        essentia.log.warningActive = False
        import essentia.standard as es

        _nets = (
            es,
            es.TensorflowPredictEffnetDiscogs(graphFilename=str(MODELS / EMBEDDING), output="PartitionedCall:1"),
            es.TensorflowPredict2D(graphFilename=str(MODELS / HEAD), output="model/Softmax"),
        )
    return _nets


def listen(path: str) -> dict:
    out = {"path": path}
    try:
        st = os.stat(path)
        out.update(mtime=int(st.st_mtime), size=st.st_size)
        import mutagen

        tags = mutagen.File(path, easy=True) or {}
        get = lambda k: (tags.get(k) or [""])[0]
        out.update(artist=get("artist"), title=get("title") or Path(path).stem, album=get("album"))
        es, embed, head = nets()
        audio = es.MonoLoader(filename=path, sampleRate=16000, resampleQuality=4)()
        scores = head(embed(audio))[:, 0]  # the model's classes: instrumental, voice
        out.update(seconds=round(len(audio) / 16000), share=round(float((scores >= 0.5).mean()), 3), mean=round(float(scores.mean()), 3))
    except Exception as e:
        out["error"] = str(e)[:200]
    return out


def load() -> dict:
    done = {}
    if RESULTS.exists():
        for line in RESULTS.read_text().splitlines():
            try:
                r = json.loads(line)
                done[r["path"]] = r
            except ValueError:
                pass  # a line cut short when the scan was stopped
    return done


def report(done: dict) -> None:
    rows = [r for r in done.values() if "share" in r and r["seconds"] >= MIN_SECONDS and os.path.exists(r["path"])]
    labelled, unlabelled = [], []
    for r in rows:
        (labelled if LABELLED.search(f"{r['title']} {r['album']}") else unlabelled).append(r)
    line = lambda r: f"  {r['share']:.0%}  {r['artist']} - {r['title']}  ({r['album']})"
    key = lambda r: (-r["share"], r["artist"].lower(), r["title"].lower())
    sure = sorted((r for r in unlabelled if r["share"] >= SURE_SHARE), key=key)
    maybe = sorted((r for r in unlabelled if MAYBE_SHARE <= r["share"] < SURE_SHARE), key=key)
    errors = [r for r in done.values() if "error" in r]
    text = [
        f"{len(rows)} songs listened to; {len(errors)} could not be read.",
        f"Check on songs already labelled instrumental: {sum(r['share'] >= SURE_SHARE for r in labelled)} of {len(labelled)} score as instrumental.",
        "The percentage is how much of the song has no voice.",
        "", f"Probably instrumental, title doesn't say so ({len(sure)}):", *map(line, sure),
        "", f"Maybe ({len(maybe)}):", *map(line, maybe),
        "", f"Could not be read ({len(errors)}):", *(f"  {r['path']}: {r['error']}" for r in errors),
    ]
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text("\n".join(text) + "\n")
    print("\n".join(text[:3]))
    print(f"{len(sure)} probably instrumental, {len(maybe)} maybe. Full list: {REPORT}")
    if errors:
        print(f"First error: {errors[0]['error']}")


def main() -> None:
    ap = argparse.ArgumentParser(description="Finds unlabelled instrumentals. Reads music, changes nothing.")
    ap.add_argument("files", nargs="*")
    ap.add_argument("--limit", type=int, default=0)
    ap.add_argument("--workers", type=int, default=0)
    ap.add_argument("--report", action="store_true")
    args = ap.parse_args()
    if args.report:
        return report(load())
    missing = [m for m in (EMBEDDING, HEAD) if not (MODELS / m).is_file()]
    if missing:
        sys.exit(f"Missing model files in {MODELS}: {', '.join(missing)}. See docs/LIBRARIAN.md.")
    if args.files:
        for f in args.files:
            print(json.dumps(listen(f), ensure_ascii=False), flush=True)
        return
    done = load()
    todo = []
    for folder, _, names in os.walk(MUSIC):
        for n in sorted(names):
            if Path(n).suffix.lower() not in AUDIO or n.startswith("."):
                continue
            p = os.path.join(folder, n)
            st = os.stat(p)
            old = done.get(p)
            if not old or "error" in old or (old.get("mtime"), old.get("size")) != (int(st.st_mtime), st.st_size):
                todo.append(p)
    if args.limit:
        todo = todo[: args.limit]
    free = int(next(l for l in open("/proc/meminfo") if l.startswith("MemAvailable")).split()[1]) // 1024
    workers = args.workers or max(1, min(len(os.sched_getaffinity(0)), free // MB_PER_WORKER))
    print(f"{len(todo)} songs to listen to, {workers} at a time", flush=True)
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    began = time.time()
    with open(RESULTS, "a") as f, Pool(workers, maxtasksperchild=200) as pool:
        for i, r in enumerate(pool.imap_unordered(listen, todo), 1):
            f.write(json.dumps(r, ensure_ascii=False) + "\n")
            f.flush()
            done[r["path"]] = r
            if i % 100 == 0 or i == len(todo):
                left = (time.time() - began) / i * (len(todo) - i)
                print(f"{i}/{len(todo)}, about {left / 60:.0f} min left", flush=True)
    report(done)


if __name__ == "__main__":
    main()
