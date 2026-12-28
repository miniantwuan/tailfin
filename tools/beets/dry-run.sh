#!/usr/bin/env bash
# Dry run: match the library and write a report of every change. Changes no music files.
# Run inside the beets LXC as the music user, ideally in tmux (large libraries take hours).
set -euo pipefail
export BEETSDIR=/data/beets
mkdir -p /data/beets /data/report

echo "Matching albums against MusicBrainz (database only, files untouched)..."
beet import /music

echo "Writing the report..."
beet write --pretend > /data/report/tag-changes.txt 2>&1 || true

# Each changed file is one unindented "Artist - Album - Title" line, followed by its indented changes.
changed=$(grep -cv -e '^[[:space:]]' -e '^error:' -e '^$' /data/report/tag-changes.txt || true)
skipped=$(grep -ciE '^skip' /data/report/import-log.txt 2>/dev/null || true)
albums=$(beet ls -a | wc -l)
{
  echo "Tailfin library dry run, $(date)"
  echo "Albums matched: $albums"
  echo "Files that would change: $changed"
  echo "Albums skipped (no confident match, left alone): $skipped"
  echo
  echo "Full list of changes:  /data/report/tag-changes.txt"
  echo "Skipped albums:        /data/report/import-log.txt"
} | tee /data/report/summary.txt
