#!/usr/bin/env bash
# Finds damaged songs: decodes every audio file under a folder and lists the ones with errors
# (like Point North's "Brand New Vision", which stopped partway through every song).
#
# Read-only: music files are only read, never changed. Runs at low priority so streaming isn't
# affected. Uses every CPU core by default (JOBS=4 to use fewer).
#
#   check-audio.sh [music folder] [report file]
#   check-audio.sh /music /data/report/audio-check.txt
set -uo pipefail

ROOT="${1:-/music}"
OUT="${2:-/data/report/audio-check.txt}"
JOBS="${JOBS:-$(nproc)}"
FFMPEG="${FFMPEG:-$(command -v ffmpeg || echo /usr/lib/jellyfin-ffmpeg/ffmpeg)}"
FLAC="${FLAC:-$(command -v flac || true)}"

[ -d "$ROOT" ] || { echo "No folder at $ROOT"; exit 1; }
[ -x "$FFMPEG" ] || { echo "ffmpeg not found. Install it with: apt install -y ffmpeg flac"; exit 1; }
[ -n "$FLAC" ] || { echo "flac not found. Install it with: apt install -y ffmpeg flac"; exit 1; }
mkdir -p "$(dirname "$OUT")"

# FLAC: the official flac tool checks every frame's checksum and the whole song's MD5 fingerprint
# (ffmpeg quietly plays through damaged FLAC frames, so it can't be trusted for this).
# Other formats: ffmpeg decodes the first audio stream (cover art ignored) and reports errors.
check_one() {
  local err status
  case "${1,,}" in
    *.flac)
      # Files saved without the optional MD5 fingerprint print a warning but are fine: ignore it.
      err=$("$FLAC" -t -s "$1" 2>&1)
      status=$?
      err=$(printf '%s\n' "$err" | grep -v 'cannot check MD5 signature since it was unset' | grep -v '^[[:space:]]*$')
      [ $status -ne 0 ] && [ -z "$err" ] && err="flac test failed (exit $status)"
      ;;
    *)
      # "Incorrect BOM value" is a text-encoding quirk in the tags, not the audio: ignore it.
      err=$("$FFMPEG" -nostdin -hide_banner -v error -err_detect crccheck+bitstream+buffer -i "$1" -map 0:a:0 -f null - 2>&1 | grep -v 'Incorrect BOM value' | head -n 3)
      ;;
  esac
  if [ -n "$err" ]; then
    printf 'DAMAGED\t%s\t%s\n' "$1" "$(printf '%s' "$err" | head -n 1 | tr '\t' ' ')"
  fi
  printf '.' >&2
}
export -f check_one
export FFMPEG FLAC

list_files() {
  find "$ROOT" -type f \( -iname '*.flac' -o -iname '*.mp3' -o -iname '*.m4a' -o -iname '*.aac' \
    -o -iname '*.ogg' -o -iname '*.opus' -o -iname '*.wav' -o -iname '*.alac' -o -iname '*.wma' \) -print0
}

total=$(list_files | tr -cd '\0' | wc -c)
echo "Checking $total songs in $ROOT, $JOBS at a time (one dot per song)..."
start=$(date +%s)

list_files | nice -n 19 xargs -0 -P "$JOBS" -I{} bash -c 'check_one "$1"' _ {} > "$OUT.tmp"
echo >&2

damaged=$(grep -c '^DAMAGED' "$OUT.tmp" || true)
{
  echo "Tailfin audio check, $(date)"
  echo "Songs checked: $total"
  echo "Damaged songs: $damaged"
  echo "Took: $(( ($(date +%s) - start) / 60 )) minutes"
  echo
  if [ "$damaged" -gt 0 ]; then
    echo "Albums with damaged songs (damaged / total in folder):"
    cut -f2 "$OUT.tmp" | xargs -d '\n' -n1 dirname | sort | uniq -c | while read -r n dir; do
      all=$(find "$dir" -maxdepth 1 -type f | grep -ciE '\.(flac|mp3|m4a|aac|ogg|opus|wav|alac|wma)$')
      echo "  $n / $all  $dir"
    done
    echo
    echo "Damaged songs:"
    sort -t$'\t' -k2 "$OUT.tmp" | cut -f2,3 | sed 's/\t/  <-  /'
  else
    echo "No damaged songs found."
  fi
} > "$OUT"
rm -f "$OUT.tmp"
head -n 4 "$OUT"
echo "Full report: $OUT"
