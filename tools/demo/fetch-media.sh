#!/usr/bin/env bash
# Fills a demo server (tools/demo/setup.sh) with media that is free to share: the Blender Foundation's
# open films, three Caminandes shorts as a small series, and freely licensed albums from the Internet
# Archive's netlabels collection. Writes CREDITS.txt with each item's source and licence, because the
# licences ask for credit.
#
#   bash /opt/twuanflix/tools/demo/fetch-media.sh          download what is missing (about 3 GB)
#   CHECK=1 bash tools/demo/fetch-media.sh                 only check that every address still answers
#   MEDIA=/some/folder bash tools/demo/fetch-media.sh      another folder (default /srv/demo-media)
#
# Safe to run again: files already there are kept. An item that fails is reported and skipped.
set -uo pipefail

MEDIA="${MEDIA:-/srv/demo-media}"
CHECK="${CHECK:-}"
BLENDER=https://download.blender.org
IA=https://archive.org
FAILED=()

# Albums: Internet Archive item names. Each item's own licence is read when it is downloaded, and an
# item is skipped unless that licence is Creative Commons Attribution or Attribution-ShareAlike.
ALBUMS=(
  breaknorth
  BLUnderwood_Geo_Sync_Deluxe
  Escape_From_Lhasa
  mt012
  post009
  enrmp262_rolemusic_-_straw_fields
  yarn014
  bof060
  dmitriy-samoylenko-apple-juice-in-my-mixer
  alma-sententia
  JOAT022
  MNF022_DCM--Elevacion
)

for tool in curl jq unzip; do
  command -v "$tool" >/dev/null || { echo "Install $tool first (apt-get install -y curl jq unzip)."; exit 1; }
done
[ -n "$CHECK" ] || mkdir -p "$MEDIA/movies" "$MEDIA/shows" "$MEDIA/music"
CREDITS="$MEDIA/CREDITS.txt"
credit() { [ -n "$CHECK" ] || grep -qxF "$1" "$CREDITS" 2>/dev/null || echo "$1" >> "$CREDITS"; }

# fetch <address> <file to end up with>. A .zip address is unpacked and its one video kept.
fetch() {
  local url="$1" dest="$2"
  if [ -n "$CHECK" ]; then
    local code; code=$(curl -s -o /dev/null -L -I -m 30 -w '%{http_code}' "$url")
    [ "$code" = 200 ] && echo "ok    $url" || { echo "FAIL $code $url"; FAILED+=("$url"); }
    return 0
  fi
  [ -s "$dest" ] && return 0
  mkdir -p "$(dirname "$dest")"
  echo "get   $(basename "$dest")"
  local tmp="$dest.part"
  if ! curl -fL --retry 3 -C - -o "$tmp" "$url"; then FAILED+=("$url"); return 0; fi
  if [[ "$url" == *.zip ]]; then
    local dir; dir=$(mktemp -d "$(dirname "$dest")/unzip.XXXX")
    if unzip -q "$tmp" -d "$dir"; then
      local inner; inner=$(find "$dir" -type f \( -name '*.mp4' -o -name '*.mkv' -o -name '*.mov' \) -size +1M | head -1)
      [ -n "$inner" ] && mv "$inner" "$dest" || FAILED+=("$url (no video inside)")
    else
      FAILED+=("$url (bad zip)")
    fi
    rm -rf "$dir" "$tmp"
  else
    mv "$tmp" "$dest"
  fi
}

echo "== Films"
M="$MEDIA/movies"
fetch "$BLENDER/demo/movies/BBB/bbb_sunflower_1080p_30fps_normal.mp4.zip" "$M/Big Buck Bunny (2008)/Big Buck Bunny (2008).mp4"
fetch "$BLENDER/demo/movies/Sintel.2010.720p.mkv.zip"                      "$M/Sintel (2010)/Sintel (2010).mkv"
fetch "$BLENDER/demo/movies/ToS/tears_of_steel_720p.mov"                   "$M/Tears of Steel (2012)/Tears of Steel (2012).mov"
fetch "$BLENDER/ED/elephantsdream-720-h264-st-aac.mov"                     "$M/Elephants Dream (2006)/Elephants Dream (2006).mov"
credit "Big Buck Bunny (2008). (c) Blender Foundation, peach.blender.org. CC BY 3.0. $BLENDER/demo/movies/BBB/"
credit "Sintel (2010). (c) Blender Foundation, durian.blender.org. CC BY 3.0. $BLENDER/demo/movies/"
credit "Tears of Steel (2012). (CC) Blender Foundation, mango.blender.org. CC BY 3.0. $BLENDER/demo/movies/ToS/"
credit "Elephants Dream (2006). (c) Blender Foundation, Netherlands Media Art Institute, elephantsdream.org. CC BY 2.5. $BLENDER/ED/"

echo "== A short series"
S="$MEDIA/shows/Caminandes/Season 01"
fetch "$IA/download/Caminandes1LlamaDrama/01_llama_drama_1080p.mp4"                    "$S/Caminandes S01E01 Llama Drama.mp4"
fetch "$BLENDER/demo/movies/caminandes_gran_dillama.mp4.zip"                           "$S/Caminandes S01E02 Gran Dillama.mp4"
fetch "$IA/download/CaminandesLlamigos/Caminandes_%20Llamigos-1080p.mp4"               "$S/Caminandes S01E03 Llamigos.mp4"
credit "Caminandes 1-3 (2013-2016). (CC) Blender Foundation, caminandes.com. CC BY 3.0. $IA/details/Caminandes1LlamaDrama, $BLENDER/demo/movies/, $IA/details/CaminandesLlamigos"
# Every video must have a picture. (An earlier copy of episode 1 was an Ogg file whose video ffmpeg could
# not read, and the converted file played as a black screen.) Checked with the ffprobe that comes with Jellyfin.
FFPROBE=/usr/lib/jellyfin-ffmpeg/ffprobe
if [ -z "$CHECK" ] && [ -x "$FFPROBE" ]; then
  while IFS= read -r -d '' f; do
    "$FFPROBE" -v error -select_streams v:0 -show_entries stream=codec_name -of csv=p=0 "$f" | grep -q . \
      || FAILED+=("no picture in $f")
  done < <(find "$M" "$MEDIA/shows" -type f \( -name '*.mp4' -o -name '*.mkv' -o -name '*.mov' \) -print0)
fi

echo "== Albums"
A="$MEDIA/music"
ED="$A/Jan Morgenstern/Elephants Dream (soundtrack)"
for t in 1-TheWires 2-TypewriterDance 3-TheSafestPlace 4-EmoCreates 5-EndTitle 6-TeaserMusic 7-Ambience; do
  fetch "$BLENDER/ED/$t.mp3" "$ED/$t.mp3"
done
credit "Elephants Dream soundtrack. Jan Morgenstern. CC BY 2.5. $BLENDER/ED/"

for item in "${ALBUMS[@]}"; do
  meta=$(curl -fsS -m 60 "$IA/metadata/$item") || { FAILED+=("$IA/metadata/$item"); continue; }
  licence=$(jq -r '.metadata.licenseurl // ""' <<<"$meta")
  title=$(jq -r '.metadata.title // "" | if type=="array" then .[0] else . end' <<<"$meta")
  creator=$(jq -r '.metadata.creator // "Various Artists" | if type=="array" then .[0] else . end' <<<"$meta")
  if ! [[ "$licence" =~ creativecommons\.org/licenses/(by|by-sa)/ ]]; then
    echo "skip  $item (licence is '$licence')"; FAILED+=("$item: licence not CC BY or BY-SA"); continue
  fi
  # The item's own MP3s (not the smaller copies the Archive makes), else whatever MP3s it has.
  files=$(jq -r '[.files[] | select(.name | test("\\.mp3$"; "i"))] as $all
    | ([$all[] | select(.source=="original")] | if length>0 then . else $all end) | .[].name' <<<"$meta")
  [ -n "$files" ] || { FAILED+=("$item: no MP3 files"); continue; }
  if [ -n "$CHECK" ]; then
    echo "ok    $item ($(wc -l <<<"$files") tracks, $licence)"; continue
  fi
  dir="$A/$(tr -d '/\\:*?"<>|' <<<"$creator")/$(tr -d '/\\:*?"<>|' <<<"$title")"
  while IFS= read -r name; do
    enc=$(jq -rn --arg n "$name" '$n | split("/") | map(@uri) | join("/")')
    fetch "$IA/download/$item/$enc" "$dir/$(basename "$name")"
  done <<<"$files"
  credit "$title. $creator. $licence $IA/details/$item"
done

if [ -z "$CHECK" ]; then
  id jellyfin >/dev/null 2>&1 && chown -R jellyfin:jellyfin "$MEDIA"
  echo; du -sh "$MEDIA"/* 2>/dev/null
fi
echo
if [ "${#FAILED[@]}" -gt 0 ]; then
  echo "These did not work (everything else is fine):"; printf '  %s\n' "${FAILED[@]}"; exit 1
fi
echo "All done. Credits: $CREDITS"
