#!/usr/bin/env bash
# Writes the approved tag changes into the music files. Only run after reading the dry-run report.
set -euo pipefail
export BEETSDIR=/data/beets
read -rp "Write the tag changes from the dry run into your music files? Type yes: " ok
[ "$ok" = "yes" ] || { echo "Nothing changed."; exit 1; }
beet write
echo "Done. Now make Jellyfin re-read the tags: Dashboard > Libraries > your music library > ... >"
echo "Refresh metadata > Replace all metadata (leave 'Replace existing images' unticked)."
echo "A normal library scan is not enough: it keeps the old artist, album and genre for songs it already has."
