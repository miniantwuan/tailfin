#!/usr/bin/env python3
"""Read-only sweep of artist names in the beets library, to find anomalies the app would show.

Opens the beets database read-only and prints:
  1. One artist (same MusicBrainz id) spelled more than one way  (e.g. "*NSYNC" / "NSYNC").
  2. Different spellings that collapse to the same name once case and punctuation are ignored.
  3. Album artists that look like several artists joined into one ("A / B", "A, B", "A feat. B").
  4. Album artists with no MusicBrainz id (never matched, so their names and genres come from the download).
Never writes anything. Usage: python3 artist-sweep.py [/data/beets/library.db]
"""
import re
import sqlite3
import sys
import unicodedata
from collections import defaultdict

DB = sys.argv[1] if len(sys.argv) > 1 else "/data/beets/library.db"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)

SEP = re.compile(r"\s*/\s*|\s*;\s*|\s*,\s*|\s+&\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+x\s+|\s+with\s+", re.I)


def key(name: str) -> str:
    s = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode().lower()
    s = s.replace("&", " and ")
    s = re.sub(r"^the\s+", "", s)
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


rows = con.execute(
    "SELECT artist, albumartist, mb_artistid, mb_albumartistid, artist_credit, albumartist_credit FROM items"
).fetchall()
albums = con.execute("SELECT albumartist, mb_albumartistid, album FROM albums").fetchall()

names_by_id = defaultdict(lambda: defaultdict(int))
for artist, albumartist, mb_a, mb_aa, credit, aacredit in rows:
    for name, mbid in ((albumartist, mb_aa), (aacredit, mb_aa)):
        if name and mbid and "/" not in mbid and ";" not in mbid:
            names_by_id[mbid][name] += 1
    if artist and mb_a and "/" not in mb_a and ";" not in mb_a and not SEP.search(artist):
        names_by_id[mb_a][artist] += 1

print("== 1. Same artist (MusicBrainz id), more than one spelling ==")
n = 0
for mbid, names in sorted(names_by_id.items(), key=lambda kv: -sum(kv[1].values())):
    if len(names) > 1:
        n += 1
        print("  " + "  |  ".join(f"{k} ({v} songs)" for k, v in sorted(names.items(), key=lambda kv: -kv[1])))
print(f"  ({n} found)\n")

spellings = defaultdict(lambda: defaultdict(int))
for artist, albumartist, *_ in rows:
    for name in (albumartist, artist):
        if name and not SEP.search(name):
            spellings[key(name)][name] += 1
print("== 2. Spellings that differ only in case or punctuation ==")
n = 0
for k, names in sorted(spellings.items()):
    if k and len(names) > 1:
        n += 1
        print("  " + "  |  ".join(f"{s} ({v})" for s, v in sorted(names.items(), key=lambda kv: -kv[1])))
print(f"  ({n} found)\n")

print("== 3. Album artists that look like several artists joined ==")
joined = sorted({aa for aa, _, _ in albums if aa and SEP.search(aa)})
for aa in joined:
    print(f"  {aa}")
print(f"  ({len(joined)} found)\n")

print("== 4. Album artists never matched to MusicBrainz (album count) ==")
unmatched = defaultdict(int)
for aa, mbid, _ in albums:
    if aa and not mbid:
        unmatched[aa] += 1
for aa, c in sorted(unmatched.items()):
    print(f"  {aa} ({c})")
print(f"  ({len(unmatched)} found)")
