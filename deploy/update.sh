#!/bin/bash
# Pilot updates from GitHub (jstadev/pilot, main), like an app.
#   update.sh check   fetch; offer the signed release in ~/.local/state/pilot/update.json (timer: every 30 min)
#   update.sh apply   install the commit that the signed release manifest names (the Refresh button runs this), then
#                     check again. The installed src/update.js checks the Ed25519 signature with its own key; a
#                     manifest that fails stops the update before anything changes.
set -uo pipefail
ROOT=$HOME/.local/share/pilot SRC=$HOME/.cache/pilot-src STATE=$HOME/.local/state/pilot
# The update channel: $STATE/branch (one line, e.g. v1-int while 1.0 is not on main), else main. Check and the Refresh
# button (apply) read the same file, so they always agree.
REPO=${PILOT_REPO:-jstadev/pilot} BRANCH=${PILOT_BRANCH:-$(head -c 100 "$STATE/branch" 2>/dev/null | tr -cd 'A-Za-z0-9._/-')}
BRANCH=${BRANCH:-main}; [[ $BRANCH == -* ]] && BRANCH=main
VER=$STATE/version OUT=$STATE/update.json
GIT_URL=${PILOT_GIT_URL:-https://github.com/$REPO.git} RELEASES=${PILOT_RELEASES:-https://github.com/$REPO/releases/latest/download}
NODE=${PILOT_NODE:-/usr/bin/node}
mkdir -p "$STATE" "$HOME/.cache"
git_() { git -C "$SRC" "$@"; }
write() { printf '%s\n' "$1" >"$OUT.tmp" && mv "$OUT.tmp" "$OUT"; }

fetch() {
  if [[ ! -d $SRC/.git ]]; then
    rm -rf "$SRC"; git clone -q -b "$BRANCH" "$GIT_URL" "$SRC" || return 1
  fi
  git_ fetch -q origin "$BRANCH" || return 1
}

check() {
  fetch || { write '{"available":false,"error":"fetch failed"}'; return 1; }
  local cur latest n notes commit
  cur=$(cat "$VER" 2>/dev/null || echo unknown)
  # apply installs only the commit of the signed release, so check offers only that commit, never the branch head.
  # No verified release: nothing can be installed, so nothing is offered.
  commit=$(signed 2>/dev/null) || { write "$(result false "$cur" "$cur")"; return 0; }
  git_ cat-file -e "$commit^{commit}" 2>/dev/null || git_ fetch -q origin "$commit" 2>/dev/null
  latest=$(git_ rev-parse --short "$commit") || { write "$(result false "$cur" "$cur")"; return 0; }
  # Installed already, or the installed commit already holds the release (a newer local install): nothing to offer.
  if [[ $cur == "$latest" ]] || { git_ cat-file -e "$cur^{commit}" 2>/dev/null && git_ merge-base --is-ancestor "$commit" "$cur"; }; then
    write "$(result false "$cur" "$latest")"; return 0
  fi
  if git_ cat-file -e "$cur^{commit}" 2>/dev/null; then n=$(git_ rev-list --count "$cur..$commit"); else n=1; fi
  notes=$(git_ log -1 --format=%s "$commit" | head -c 160)
  write "$(result true "$cur" "$latest" "$n" "$notes")"
}

# The check result as JSON. Node builds it, so a quote, tab or backslash in a commit subject keeps the file valid.
result() {
  "$NODE" -e 'const [a, current, latest, count, notes] = process.argv.slice(1);
    process.stdout.write(JSON.stringify(a === "true" ? { available: true, current, latest, count: Number(count), notes } : { available: false, current, latest }));' "$@"
}

# The manifest and its signature into $1 as m and s, over HTTPS from $RELEASES. Both files have a size limit.
manifest() {
  curl -fsSL --max-time 30 --max-filesize 65536 -o "$1/m" "$RELEASES/pilot-update.json" \
    && curl -fsSL --max-time 30 --max-filesize 4096 -o "$1/s" "$RELEASES/pilot-update.json.sig"
}

# The commit of the signed release manifest, or a message on stderr and status 1.
signed() {
  local dir commit; dir=$(mktemp -d) || return 1
  if ! manifest "$dir"; then
    rm -rf "$dir"; echo "The signed release manifest cannot be downloaded. A release must be published on GitHub first." >&2; return 1
  fi
  commit=$("$NODE" "$ROOT/src/update.js" signed-commit "$dir/m" "$dir/s"); local rc=$?
  rm -rf "$dir"
  ((rc == 0)) && [[ $commit =~ ^[0-9a-f]{40}$ ]] && echo "$commit"
}

apply() {
  fetch || exit 1
  local commit; commit=$(signed) || { echo "Pilot was not updated: no verified release. Nothing changed." >&2; exit 1; }
  git_ cat-file -e "$commit^{commit}" 2>/dev/null || git_ fetch -q origin "$commit" \
    || { echo "Pilot was not updated: the signed commit $commit is not in $REPO. Nothing changed." >&2; exit 1; }
  git_ checkout -q --detach "$commit" && git_ reset -q --hard "$commit" || exit 1
  local latest; latest=$(git_ rev-parse --short HEAD)
  write "{\"available\":true,\"applying\":true,\"latest\":\"$latest\"}"
  # A failed step keeps the old $VER, so the badge leaves "applying" and offers the update again.
  failed() { write "{\"available\":true,\"latest\":\"$latest\",\"error\":\"$1\"}"; echo "Pilot was not updated: $1." >&2; exit 1; }
  # Keep this script running even when install.sh restarts the services.
  rsync -a --delete --exclude node_modules --exclude .git "$SRC/" "$ROOT/" || failed "the copy failed"
  FORCE=1 bash "$ROOT/deploy/install.sh" || failed "the install failed"
  echo "$latest" >"$VER"
  check
}

case ${1:-check} in
  check) check ;;
  apply) apply ;;
  *) echo "usage: update.sh check|apply" >&2; exit 2 ;;
esac
