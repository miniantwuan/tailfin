#!/usr/bin/env python3
"""Read-only scan of the beets library for tags the app would get wrong.

Opens the beets database read-only and prints:
  Genres
    1. Albums with no genre at all.
    2. Albums whose own genres point to a different family than their artist's (e.g. one Rock album
       by a Hip-Hop artist). These are the albums that would play in another genre stretch if the
       DJ ever went by album instead of by artist.
    3. Genre tags that fit no family (they show as Other in the app).
  Other tag errors
    4. Songs missing a title, artist or album.
    5. Albums where two songs share one disc and track number, or songs are missing a track number.
    6. Albums with fewer songs than their track total says (missing songs).
    7. Albums with no year.
    8. Albums MusicBrainz never matched (names, years and genres came from the download as is).
    9. Albums whose songs disagree on the album artist (Jellyfin splits these into two albums).
   10. "feat." left in the artist name, and junk in titles ("(Official Video)", "[Explicit]", "01 - ").
  Instrumentals
   11. Songs that are probably instrumentals but whose title doesn't say so. Tags only: MusicBrainz
       marks the song, its album or its release as instrumental, or the album's language is
       "no words" (zxx). An instrumental on an ordinary album with nothing in its tags can only be
       found by listening (a sound model); this scan can't see those.

The genre families are a copy of server/src/genres.ts (keep the two the same). The owner's
corrections in server/genre-corrections.json live on the app's server, so this scan doesn't
apply them: an artist fixed there can still show up in section 2.

Never writes anything. Usage: python3 tag-scan.py [/data/beets/library.db]
"""
import re
import sqlite3
import sys
from collections import Counter, defaultdict

DB = sys.argv[1] if len(sys.argv) > 1 else "/data/beets/library.db"
con = sqlite3.connect(f"file:{DB}?mode=ro", uri=True)
con.row_factory = sqlite3.Row

# ---- genre families: copy of server/src/genres.ts ---------------------------------------------
RULES = [
    ("soundtrack", r"soundtrack|\bscore\b|video game|musical|show ?tunes|anime"),
    ("holiday", r"christmas|holiday|xmas"),
    ("chill", r"lo-?fi|chill|ambient|downtempo|trip[ -]?hop|new age|meditation|sleep|\bdrone\b"),
    ("metal", r"rap metal|rapcore|electronicore|neue deutsche h(ä|a)rte"),
    ("rock", r"industrial rock|^industrial$|rap rock|funk rock|blues rock|latin rock|reggae rock|british rhythm|merseybeat|beat music|\bmod\b|\bglam\b|psychedelic$|^progressive$"),
    ("latin", r"latin|reggaeton|trap latino|salsa|bachata|cumbia|regional mexican|corrido|banda"),
    ("hiphop", r"hip[ -]?hop|\brap\b|trap|drill|grime|boom bap|g-funk|horrorcore|dirty south"),
    ("metal", r"metal|deathcore|grindcore|mathcore|djent|\bdoom\b|sludge"),
    ("indie", r"post-punk|new wave|dark ?wave|coldwave|neo-psychedelia|dark cabaret|baroque pop"),
    ("punk", r"punk|(?<!happy )\bhardcore\b(?! techno)|\bemo|screamo|\bska\b|easycore|swancore"),
    ("pop", r"pop rock|dance[ -]?pop|synth[ -]?pop|electro[ -]?pop|k-?pop|j-?pop|teen pop|europop|\bballad|easy listening|music hall|brill building|schlager"),
    ("rnb", r"new jack swing|r&b|r ?n ?b|rhythm and blues|soul|funk|motown|(?<!country )gospel"),
    ("electronic", r"electro|edm|\bebm\b|house|techno|trance|dubstep|drum (and|&|n) bass|\bdnb\b|synthwave|darksynth|idm|glitch|breakbeat|uk garage|hardstyle|happy hardcore|\bdance\b(?!hall)|dance-rock|disco|industrial|eurodance|club|freestyle|new rave|^wave$"),
    ("jazz", r"jazz|blues|swing|bebop|bossa|big band|lounge|^vocal$"),
    ("country", r"country|folk|bluegrass|americana|tropical rock|singer-songwriter|acoustic|honky tonk|red dirt|urban cowboy|celtic"),
    ("classical", r"classical|orchestra|symphony|(?<!rock )\bopera\b|baroque|chamber music|choral|solo piano|piano sonata|concerto|minimalism"),
    ("reggae", r"reggae|dancehall|\bdub\b|afrobeat"),
    ("indie", r"indie|alternative|alt[ -]|shoegaze|post-rock|grunge|britpop|dream pop"),
    ("rock", r"rock|guitar|\bgarage\b|psychedelic|progressive"),
    ("pop", r"pop|boy band|girl group"),
]
RULES = [(k, re.compile(p)) for k, p in RULES]
NAMES = {
    "soundtrack": "Soundtracks", "holiday": "Holiday", "chill": "Chill & Lo-fi", "metal": "Metal",
    "rock": "Rock", "latin": "Latin", "hiphop": "Hip-Hop", "indie": "Alternative & Indie",
    "punk": "Punk & Hardcore", "pop": "Pop", "rnb": "R&B & Soul", "electronic": "Electronic",
    "jazz": "Jazz & Blues", "country": "Country & Folk", "classical": "Classical", "reggae": "Reggae",
    "other": "Other",
}
BROAD = re.compile(r"^(rock|pop|alternative|indie|metal|electronic|dance|hip[ -]?hop|rap|country|jazz|punk|r&b|soul|folk)$", re.I)


def family_of(tag: str) -> str:
    g = tag.strip().lower()
    for key, rx in RULES:
        if rx.search(g):
            return key
    return "other"


def score_tags(tags, score, offset=0):
    for i, t in enumerate(tags):
        fam = family_of(t)
        if fam == "other":
            continue
        broad = bool(BROAD.match(t.strip()))
        n, first = score.get(fam, (0.0, offset + i))
        n += (1 if broad else 1.5) if i == 0 else (0.4 if broad else 1)
        score[fam] = (n, first)


def best(score) -> str:
    if not score:
        return "other"
    return sorted(score.items(), key=lambda kv: (-kv[1][0], kv[1][1]))[0][0]


def main_family(tags) -> str:
    s = {}
    score_tags(tags, s)
    return best(s)


def artist_family(album_tags) -> str:
    s = {}
    for i, tags in enumerate(album_tags):
        score_tags(tags, s, i * 100)
    return best(s)


# ---- reading the library (works with old beets "genre" and new beets "genres") -----------------
def columns(table):
    return {r[1] for r in con.execute(f"PRAGMA table_info({table})")}


ICOLS, ACOLS = columns("items"), columns("albums")


def col(cols, name, alias=None):
    return f"{name}" if name in cols else f"'' AS {alias or name}"


def genre_col(cols):
    return "genres AS g" if "genres" in cols else ("genre AS g" if "genre" in cols else "'' AS g")


def split_genres(value) -> list:
    if not value:
        return []
    return [t.strip() for t in re.split(r"\\␀|;|,", str(value)) if t.strip()]


albums = con.execute(
    "SELECT id, album, albumartist, year, "
    + ", ".join(col(ACOLS, c) for c in ("mb_albumid", "albumdisambig", "language", "albumtypes", "albumtype", "releasegroupdisambig"))
    + ", " + genre_col(ACOLS) + " FROM albums"
).fetchall()
items = con.execute(
    "SELECT id, album_id, title, artist, album, albumartist, track, tracktotal, disc, "
    + ", ".join(col(ICOLS, c) for c in ("trackdisambig", "language"))
    + ", " + genre_col(ICOLS) + " FROM items"
).fetchall()
items_by_album = defaultdict(list)
for it in items:
    items_by_album[it["album_id"]].append(it)


def name(a) -> str:
    return f"{a['albumartist'] or '?'} – {a['album'] or '?'}"


def section(title, lines, limit=None):
    print(f"== {title} ==")
    shown = lines if limit is None else lines[:limit]
    for line in shown:
        print("  " + line)
    if limit is not None and len(lines) > limit:
        print(f"  … and {len(lines) - limit} more")
    print(f"  ({len(lines)} found)\n")


def artist_key(s) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


print(f"Tag scan of {DB}: {len(albums)} albums, {len(items)} songs. Nothing is changed.\n")

# ---- genres ------------------------------------------------------------------------------------
album_tags = {a["id"]: split_genres(a["g"]) for a in albums}
for a in albums:  # an album with no album-level genre falls back to its songs' genres
    if not album_tags[a["id"]]:
        album_tags[a["id"]] = [t for it in items_by_album[a["id"]][:1] for t in split_genres(it["g"])]

section("1. Albums with no genre", sorted(name(a) for a in albums if not album_tags[a["id"]]))

by_artist = defaultdict(list)
for a in albums:
    by_artist[artist_key(a["albumartist"])].append(a)
odd = []
for key, its in by_artist.items():
    tagged = [a for a in its if album_tags[a["id"]]]
    if len(tagged) < 2:
        continue
    fam = artist_family([album_tags[a["id"]] for a in tagged])
    for a in tagged:
        own = main_family(album_tags[a["id"]])
        if own not in (fam, "other"):
            odd.append((a["albumartist"] or "", f"{name(a)}: album says {NAMES[own]}, artist is {NAMES[fam]}  [{'; '.join(album_tags[a['id']])}]"))
section("2. Albums whose genres point away from their artist's family", [l for _, l in sorted(odd, key=lambda x: x[0].lower())])

other = Counter()
for a in albums:
    for t in album_tags[a["id"]]:
        if family_of(t) == "other":
            other[t] += 1
section("3. Genre tags that fit no family (shown as Other)", [f"{t} ({n} albums)" for t, n in other.most_common()])

# ---- other tag errors --------------------------------------------------------------------------
section(
    "4. Songs missing a title, artist or album",
    sorted(
        f"{it['artist'] or '(no artist)'} – {it['album'] or '(no album)'} – {it['title'] or '(no title)'}"
        for it in items
        if not (it["title"] or "").strip() or not (it["artist"] or "").strip() or not (it["album"] or "").strip()
    ),
)

dupes, nonum, missing = [], [], []
for a in albums:
    its = items_by_album[a["id"]]
    seen = defaultdict(list)
    for it in its:
        if not it["track"]:
            nonum.append(f"{name(a)}: {it['title']}")
        else:
            seen[(it["disc"] or 1, it["track"])].append(it["title"])
    for (disc, track), titles in sorted(seen.items()):
        if len(titles) > 1:
            dupes.append(f"{name(a)}: disc {disc} track {track} is {' / '.join(titles)}")
    discs = defaultdict(list)
    for it in its:
        discs[it["disc"] or 1].append(it)
    totals = {disc: max((it["tracktotal"] or 0) for it in d) for disc, d in discs.items()}
    # Many releases put the whole album's song count on every disc: complete when the discs together reach it.
    if len(discs) > 1 and len(set(totals.values())) == 1 and len(its) >= max(totals.values()):
        continue
    for disc, d in sorted(discs.items()):
        total = totals[disc]
        if total and len(d) < total:
            label = f" disc {disc}" if len(discs) > 1 else ""
            missing.append(f"{name(a)}{label}: {len(d)} of {total} songs")
section("5. Two songs with the same disc and track number, or no track number", dupes + nonum)
section("6. Albums missing songs (fewer songs than the track total)", sorted(missing))
section("7. Albums with no year", sorted(name(a) for a in albums if not a["year"]))
section("8. Albums MusicBrainz never matched", sorted(name(a) for a in albums if not (a["mb_albumid"] or "").strip()))

mixed = []
for a in albums:
    aas = Counter((it["albumartist"] or "") for it in items_by_album[a["id"]])
    if len(aas) > 1:
        mixed.append(f"{a['album']}: " + " | ".join(f"{k or '(blank)'} ({n})" for k, n in aas.most_common()))
section("9. Albums whose songs disagree on the album artist", sorted(mixed))

FEAT = re.compile(r"\s(feat\.?|ft\.?|featuring)\s", re.I)
JUNK = re.compile(
    r"\((official|lyric|audio|music video|visuali[sz]er|hq|hd)[^)]*\)|\[(official|lyric|audio|explicit|clean|hq|hd)[^\]]*\]|official (music )?video|^\d{1,3}\s*[-.]\s+\S",
    re.I,
)
junk = []
for it in items:
    if FEAT.search(it["artist"] or ""):
        junk.append(f"artist: {it['artist']} – {it['title']}")
    if JUNK.search(it["title"] or ""):
        junk.append(f"title: {it['artist']} – {it['title']}  ({it['album']})")
section("10. \"feat.\" in the artist, or junk in the title", sorted(junk))

# ---- instrumentals -----------------------------------------------------------------------------
INSTR = re.compile(r"instrumental|karaoke|backing track|\boff vocal\b|\binst\.?\)", re.I)
album_by_id = {a["id"]: a for a in albums}
likely = []
for it in items:
    title = it["title"] or ""
    if INSTR.search(title):
        continue  # already labelled
    a = album_by_id.get(it["album_id"])
    why = []
    if INSTR.search(it["trackdisambig"] or ""):
        why.append(f"MusicBrainz calls the song \"{it['trackdisambig']}\"")
    if a is not None:
        for field, label in (("album", "album title"), ("albumdisambig", "release note"), ("releasegroupdisambig", "album note")):
            if INSTR.search(a[field] or ""):
                why.append(f"{label} says \"{a[field]}\"")
        if (a["language"] or "") == "zxx":
            why.append("album's language is no words (zxx)")
    if why:
        likely.append(f"{it['artist']} – {title}  ({it['album']}): {'; '.join(why)}")
section("11. Probably instrumental, title doesn't say so (from tags only)", sorted(likely))

print("Instrumentals with nothing in their tags (an instrumental track on an ordinary album) need a")
print("sound model to find; this scan can't see them.")
