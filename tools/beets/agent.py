#!/usr/bin/env python3
"""The beets helper: lets the Tailfin admin page (/admin, Beets) look things up in beets.

Runs next to beets (the beets LXC) as a small service. It asks the Tailfin server for the next
job, runs it and sends back what was printed. It always calls the server, never the other way
round, so this machine needs no open port. Same address and shared secret as the librarian
(TWUANFLIX_URL, LIBRARIAN_TOKEN in /data/librarian/env).

Safety:
  - Only the jobs in JOBS below exist. The server sends a job's name and a few checked values;
    the command line is built here, from this file, and never passed through a shell. A job
    name this file doesn't know is refused.
  - Every job only reads. None changes a music file, a tag or the beets database. (The
    librarian preview runs librarian.py --dry-run, which tags nothing.)

Python standard library only.
"""
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

VERSION = "2"
HERE = Path(__file__).resolve().parent
SERVER_URL = os.environ.get("TWUANFLIX_URL", "").rstrip("/")
SERVER_TOKEN = os.environ.get("LIBRARIAN_TOKEN", "")
BEET = os.environ.get("BEET", "/usr/local/bin/beet")
BEETSDIR = os.environ.get("BEETSDIR", "/data/beets")
REPORT = Path(os.environ.get("LIBRARIAN_REPORT", "/data/report"))
TIMER = os.environ.get("LIBRARIAN_TIMER", "twuanflix-librarian.timer")
PYTHON = sys.executable or "python3"
MAX_OUTPUT = 300_000  # characters sent back per job
MAX_LINES = 500  # search results shown
ONCE = "--once" in sys.argv  # tests: handle one job (or one empty wait), then stop


def log(msg: str) -> None:
    print(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}", flush=True)


def run(argv: list[str], timeout: int) -> tuple[bool, str]:
    """Runs one fixed command (a list, no shell). Returns (worked, everything it printed)."""
    env = {**os.environ, "BEETSDIR": BEETSDIR}
    try:
        done = subprocess.run(argv, capture_output=True, text=True, errors="replace", timeout=timeout, env=env, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        return False, f"{argv[0]} isn't installed here."
    except subprocess.TimeoutExpired:
        return False, f"It took longer than {timeout // 60} minutes and was stopped."
    out = done.stdout + (("\n" + done.stderr) if done.stderr.strip() else "")
    return done.returncode == 0, out


# ---- jobs --------------------------------------------------------------------------------------


def job_search(args: dict) -> tuple[bool, str]:
    query = str(args.get("query", "")).strip()[:200]
    if not query:
        return False, "Nothing to search for."
    albums = args.get("kind") != "songs"
    fmt = "$albumartist - $album ($year) [$genre]" if albums else "$artist - $album - $title [$genre]"
    try:
        words = shlex.split(query)
    except ValueError:
        words = query.split()
    # "--" ends beet's own options, so a search word starting with "-" is read as a search word.
    ok, out = run([BEET, "ls", *(["-a"] if albums else []), "-f", fmt, "--", *words], 120)
    lines = out.splitlines()
    if ok and not lines:
        return True, "Nothing in the beets library matches that."
    more = f"\n… and {len(lines) - MAX_LINES} more. Narrow the search to see them." if len(lines) > MAX_LINES else ""
    count = f"{len(lines)} {'album' if albums else 'song'}{'' if len(lines) == 1 else 's'}\n\n" if ok else ""
    return ok, count + "\n".join(lines[:MAX_LINES]) + more


def job_tag_scan(_: dict) -> tuple[bool, str]:
    script = HERE / "tag-scan.py"
    if not script.exists():
        return False, f"tag-scan.py isn't in {HERE}. Copy it there (docs/LIBRARIAN.md, Beets in the browser)."
    library = Path(BEETSDIR) / "library.db"
    if not library.exists():
        return False, f"There is no beets library at {library} yet."
    return run([PYTHON, str(script), str(library)], 600)


def job_librarian_preview(_: dict) -> tuple[bool, str]:
    script = HERE / "librarian.py"
    if not script.exists():
        return False, f"librarian.py isn't in {HERE}."
    return run([PYTHON, str(script), "--dry-run"], 600)


LOGS = {"librarian": "librarian.log", "import": "librarian-import-log.txt"}


def tail(path: Path, lines: int) -> str:
    with open(path, "rb") as fh:
        fh.seek(0, os.SEEK_END)
        fh.seek(max(0, fh.tell() - 200_000))
        return "\n".join(fh.read().decode(errors="replace").splitlines()[-lines:])


def job_log(args: dict) -> tuple[bool, str]:
    name = LOGS.get(str(args.get("name", "librarian")))
    if not name:
        return False, "No such log."
    path = REPORT / name
    if not path.exists():
        return True, f"{path} doesn't exist yet. Nothing has been written to it."
    return True, tail(path, 300) or "The log is empty."


JOBS = {"search": job_search, "tag-scan": job_tag_scan, "librarian-preview": job_librarian_preview, "log": job_log}


# ---- status ------------------------------------------------------------------------------------

SPAN_UNITS = {"y": 31557600, "month": 2629800, "w": 604800, "d": 86400, "h": 3600, "min": 60, "s": 1, "ms": 0.001, "us": 0.000001}


def span_seconds(text: str) -> float | None:
    """systemd's way of writing a length of time ("2d 3h 12min 4.5s") as seconds."""
    total, found = 0.0, False
    for number, unit in re.findall(r"([0-9]+(?:\.[0-9]+)?)\s*([a-zμ]+)", text):
        if unit not in SPAN_UNITS:
            return None
        total, found = total + float(number) * SPAN_UNITS[unit], True
    return total if found else None


def iso(epoch: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def timer_status() -> dict:
    """The librarian timer: on or off, and when it last ran and runs next, as UTC times the page turns
    into the viewer's own time. A value systemd writes in a way this can't read is passed on as it is."""
    ok, text = run(["systemctl", "show", TIMER, "--timestamp=unix", "--property=ActiveState,LastTriggerUSec,NextElapseUSecRealtime,NextElapseUSecMonotonic"], 15)
    if not ok:
        return {}
    props = dict(line.split("=", 1) for line in text.splitlines() if "=" in line)
    timer = {"active": props.get("ActiveState", "")[:40]}

    def stamp(value: str) -> str:
        value = value.strip()
        if value.startswith("@") and value[1:].isdigit():
            return iso(int(value[1:])) if int(value[1:]) > 0 else ""
        return "" if value in ("", "n/a", "0", "infinity") else value[:80]

    timer["last"] = stamp(props.get("LastTriggerUSec", ""))
    timer["next"] = stamp(props.get("NextElapseUSecRealtime", ""))
    if not timer["next"]:
        # A timer set by "every 30 minutes" has its next run as time since boot, on the clock that
        # time.monotonic() reads too, so the gap between them is how long from now.
        since_boot = span_seconds(props.get("NextElapseUSecMonotonic", ""))
        ahead = None if since_boot is None else since_boot - time.monotonic()
        if ahead is not None and -60 < ahead < 8 * 86400:  # anything else was misread: say nothing
            timer["next"] = iso(time.time() + ahead)
    return {k: v for k, v in timer.items() if v}



def status() -> dict:
    """What the page shows about beets and the librarian. Quick commands only."""
    out: dict = {"agent": VERSION, "host": socket.gethostname(), "problems": []}
    ok, text = run([BEET, "version"], 30)
    if ok and text.strip():
        out["beets"] = text.strip().splitlines()[0][:200]
    else:
        out["problems"].append(f"beets didn't answer: {text.strip()[:200]}")
    ok, text = run([BEET, "stats"], 120)
    if ok:
        out["stats"] = {k.strip()[:60]: v.strip()[:200] for k, v in (line.split(":", 1) for line in text.splitlines() if ":" in line)}
    timer = timer_status()
    if timer:
        out["timer"] = timer
    try:
        runs = [line for line in tail(REPORT / LOGS["librarian"], 200).splitlines() if line and not line.startswith(" ")]
        if runs:
            out["lastRun"] = runs[-1][:500]
    except OSError:
        pass
    return out


# ---- talking to the server ---------------------------------------------------------------------


def post(path: str, payload: dict, timeout: int) -> dict:
    req = urllib.request.Request(
        f"{SERVER_URL}{path}",
        data=json.dumps(payload).encode(),
        headers={"content-type": "application/json", "authorization": f"Bearer {SERVER_TOKEN}", "user-agent": f"twuanflix-beets-helper/{VERSION}"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode() or "{}")


def handle(job: dict) -> None:
    name, started = str(job.get("action")), time.time()
    fn = JOBS.get(name)
    if fn is None:
        ok, out = False, "This helper doesn't know that job. It may be older than the server: copy the new agent.py over."
    else:
        try:
            args = job.get("args")
            ok, out = fn(args if isinstance(args, dict) else {})
        except Exception as err:  # a job must never take the helper down
            ok, out = False, f"The helper hit an error: {err}"
    log(f"Job {job.get('id')} ({name}): {'done' if ok else 'failed'} in {time.time() - started:.0f} s")
    if len(out) > MAX_OUTPUT:
        out = out[:MAX_OUTPUT] + "\n… (cut here: the full output was longer)"
    for attempt in range(5):
        try:
            post("/hooks/beets/result", {"id": job["id"], "ok": ok, "output": out}, 30)
            return
        except urllib.error.HTTPError as err:
            log(f"The Tailfin server wouldn't take the result ({err.code}).")
            return
        except OSError as err:
            log(f"Couldn't send the result ({err}). Trying again.")
            time.sleep(5 * (attempt + 1))


def main() -> int:
    if not SERVER_URL or not SERVER_TOKEN:
        log("TWUANFLIX_URL and LIBRARIAN_TOKEN must be set (see librarian.env.example).")
        return 1
    log(f"Beets helper {VERSION} started. Asking {SERVER_URL} for work.")
    current, checked, wait = status(), time.time(), 5
    while True:
        if time.time() - checked > 600:
            current, checked = status(), time.time()
        try:
            job = post("/hooks/beets/next", current, 40).get("job")
            wait = 5
        except urllib.error.HTTPError as err:
            # 404: the server has no LIBRARIAN_TOKEN (or is older). 401: the two tokens differ.
            why = {401: "the token here doesn't match the server's LIBRARIAN_TOKEN", 404: "the server has no LIBRARIAN_TOKEN set, or needs updating"}.get(err.code, "")
            log(f"The Tailfin server answered {err.code}{': ' + why if why else ''}. Trying again in {wait} s.")
            job = None
            if ONCE:
                return 1
            time.sleep(wait)
            wait = min(wait * 2, 300)
            continue
        except OSError as err:
            log(f"Couldn't reach the Tailfin server ({err}). Trying again in {wait} s.")
            if ONCE:
                return 1
            time.sleep(wait)
            wait = min(wait * 2, 300)
            continue
        if job:
            handle(job)
            current, checked = status(), time.time()
        if ONCE:
            return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
