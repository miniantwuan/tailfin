#!/usr/bin/env bash
# Sets up a small, separate demo server: its own Jellyfin and its own Tailfin server, for people who
# need to try the app without seeing a real library (for example app store reviewers).
#
# Run as root inside a NEW, empty Debian 12 or 13 machine or container, from a copy of this
# repository at /opt/twuanflix:
#
#   DEMO_URL=https://myserver.example.com bash /opt/twuanflix/tools/demo/setup.sh
#
# DEMO_URL is the public https address that will serve it (see docs/SELF-HOSTING.md, section 7.1).
# Leave it out to set that later in /opt/twuanflix/server/.env.
#
# What it does:
#   1. installs Jellyfin (from Jellyfin's own package repository) and Node.js 24
#   2. finishes Jellyfin's first-run steps with an admin account, adds three empty libraries
#      (Music, Movies, Shows under /srv/demo-media) and a "reviewer" account that is not an admin
#   3. builds the Tailfin server and starts it with requests, invites, reports and mixes' outside
#      services all off
# The two passwords are made here and written to /root/demo-accounts.txt (only root can read it).
# Media is not downloaded by this script: run tools/demo/fetch-media.sh afterwards.
#
# Safe to run again: finished steps are skipped.
set -euo pipefail

[ "$(id -u)" = 0 ] || { echo "Run this as root."; exit 1; }
REPO=/opt/twuanflix
[ -f "$REPO/server/package.json" ] || { echo "Put a copy of the repository at $REPO first."; exit 1; }
DEMO_URL="${DEMO_URL:-}"
MEDIA=/srv/demo-media
ACCOUNTS=/root/demo-accounts.txt
JF=http://127.0.0.1:8096
AUTH='MediaBrowser Client="demo-setup", Device="setup", DeviceId="demo-setup", Version="1"'

. /etc/os-release
say() { printf '\n== %s\n' "$*"; }

say "Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q curl ca-certificates gnupg jq openssl unzip

if ! command -v jellyfin >/dev/null && [ ! -x /usr/bin/jellyfin ]; then
  say "Jellyfin"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://repo.jellyfin.org/jellyfin_team.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/jellyfin.gpg
  cat > /etc/apt/sources.list.d/jellyfin.sources <<EOF
Types: deb
URIs: https://repo.jellyfin.org/${ID}
Suites: ${VERSION_CODENAME}
Components: main
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/jellyfin.gpg
EOF
  apt-get update -q
  apt-get install -y -q jellyfin
fi

if ! command -v node >/dev/null; then
  say "Node.js 24"
  curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
  apt-get install -y -q nodejs
fi

say "Media folders"
mkdir -p "$MEDIA/music" "$MEDIA/movies" "$MEDIA/shows"
chown -R jellyfin:jellyfin "$MEDIA"

say "Waiting for Jellyfin"
systemctl enable --now jellyfin
for _ in $(seq 1 60); do
  curl -fsS "$JF/System/Info/Public" >/dev/null 2>&1 && break
  sleep 2
done
INFO=$(curl -fsS "$JF/System/Info/Public")

if [ ! -f "$ACCOUNTS" ]; then
  ( umask 077
    printf 'Jellyfin admin:  admin / %s\nReviewer:        reviewer / %s\n' \
      "$(openssl rand -base64 18 | tr -d '/+=')" "$(openssl rand -base64 12 | tr -d '/+=')" > "$ACCOUNTS" )
fi
ADMIN_PW=$(awk '/^Jellyfin admin/ {print $NF}' "$ACCOUNTS")
REVIEWER_PW=$(awk '/^Reviewer/ {print $NF}' "$ACCOUNTS")

post() { # post <path> <json> [token]
  curl -fsS -X POST "$JF$1" -H 'Content-Type: application/json' \
    -H "Authorization: $AUTH${3:+, Token=\"$3\"}" -d "$2"
}

if [ "$(jq -r '.StartupWizardCompleted' <<<"$INFO")" != true ]; then
  say "Jellyfin first-run steps"
  post /Startup/Configuration '{"ServerName":"Tailfin demo","UICulture":"en-US","MetadataCountryCode":"US","PreferredMetadataLanguage":"en"}' >/dev/null
  curl -fsS "$JF/Startup/User" -H "Authorization: $AUTH" >/dev/null   # Jellyfin makes its first user here
  post /Startup/User "$(jq -n --arg p "$ADMIN_PW" '{Name:"admin",Password:$p}')" >/dev/null
  post /Startup/Complete '{}' >/dev/null
fi

say "Libraries and the reviewer account"
TOKEN=$(post /Users/AuthenticateByName "$(jq -n --arg p "$ADMIN_PW" '{Username:"admin",Pw:$p}')" | jq -r '.AccessToken')
[ -n "$TOKEN" ] && [ "$TOKEN" != null ] || { echo "Could not sign in to Jellyfin as admin."; exit 1; }
get() { curl -fsS "$JF$1" -H "Authorization: $AUTH, Token=\"$TOKEN\""; }

HAVE=$(get /Library/VirtualFolders | jq -r '.[].Name')
add_library() { # add_library <name> <type> <folder>
  grep -qx "$1" <<<"$HAVE" && return 0
  curl -fsS -X POST -G "$JF/Library/VirtualFolders" -H 'Content-Type: application/json' \
    -H "Authorization: $AUTH, Token=\"$TOKEN\"" \
    --data-urlencode "name=$1" --data-urlencode "collectionType=$2" --data-urlencode "paths=$3" \
    --data-urlencode "refreshLibrary=false" -d '{}' >/dev/null
}
add_library Music music "$MEDIA/music"
add_library Movies movies "$MEDIA/movies"
add_library Shows tvshows "$MEDIA/shows"

if ! get /Users | jq -e '.[] | select(.Name=="reviewer")' >/dev/null; then
  post /Users/New "$(jq -n --arg p "$REVIEWER_PW" '{Name:"reviewer",Password:$p}')" "$TOKEN" >/dev/null
fi

say "Tailfin server"
id twuanflix >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin twuanflix
cd "$REPO/server"
npm ci
npm run build
if [ ! -f .env ]; then
  {
    echo "# Demo server: Jellyfin only. No requests, invites, reports or outside services."
    echo "JELLYFIN_URL=$JF"
    if [ -n "$DEMO_URL" ]; then
      echo "JELLYFIN_PUBLIC_URL=$DEMO_URL"
      echo "PUBLIC_URL=$DEMO_URL/tailfin"
    fi
  } > .env
fi
chown root:twuanflix .env && chmod 640 .env
mkdir -p /var/lib/twuanflix && chown twuanflix:twuanflix /var/lib/twuanflix
cp deploy/twuanflix.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable twuanflix
systemctl restart twuanflix

say "Check"
for _ in $(seq 1 20); do
  curl -fsS http://127.0.0.1:8787/api/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:8787/api/health | jq -c . || { echo "The Tailfin server did not answer. See: journalctl -u twuanflix -n 50"; exit 1; }
echo
echo "Done. Accounts are in $ACCOUNTS (cat it; do not paste it anywhere public)."
echo "Next: bash $REPO/tools/demo/fetch-media.sh, then in Jellyfin: Dashboard, Scan All Libraries."
