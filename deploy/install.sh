#!/bin/bash
# Install or update Pilot from source on this Linux machine, as your user. Run it from the install root
# (~/.local/share/pilot, the path that the systemd user units use):
#   bash ~/.local/share/pilot/deploy/install.sh
# It installs the dependencies, links the `pilot` command, installs and starts the three user units, and adds the
# Hyprland hotkeys inside a marked block of ~/.config/hypr/bindings.lua (src/settings.js writes it).
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/.." && pwd)
[[ $ROOT == "$HOME/.local/share/pilot" ]] || { echo "Run this from ~/.local/share/pilot, not $ROOT" >&2; exit 1; }
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
# The units run /usr/bin/node: a version manager shim can fail in the clean environment of a user unit.
[[ -x /usr/bin/node && -x /usr/bin/npm ]] || { echo "Install Node.js 24 or later and npm from your distribution first (/usr/bin/node)." >&2; exit 1; }

# Never cut off a running task: refuse while the agent runs a turn or the mic is open (FORCE=1 overrides).
if [[ ${FORCE:-0} != 1 ]] && state=$("$HOME/.local/bin/pilot" status 2>/dev/null); then
  if grep -q '"agent": "\(thinking\|acting\)"\|"listening": true' <<<"$state"; then
    echo "Pilot is busy (the agent works or the mic is open). Try again when it is idle, or set FORCE=1." >&2; exit 3
  fi
fi

cd "$ROOT"
/usr/bin/npm ci --omit=dev --silent --no-audit --no-fund
chmod 755 bin/pilot
mkdir -p "$HOME/.local/bin" "$HOME/.config/systemd/user" "$HOME/.local/state/pilot"
chmod 700 "$HOME/.local/state/pilot"
ln -sfn "$ROOT/bin/pilot" "$HOME/.local/bin/pilot"
# App launcher entry, so Pilot shows in the app menu (Walker, GNOME, KDE).
chmod 755 deploy/launch.sh
mkdir -p "$HOME/.local/share/applications"
sed "s|@LAUNCH@|$ROOT/deploy/launch.sh|" deploy/pilot.desktop > "$HOME/.local/share/applications/pilot.desktop"
install -D -m 644 build/icon.png "$HOME/.local/share/icons/hicolor/512x512/apps/pilot.png"

for unit in pilot-desk pilot pilot-shell pilot-update; do install -m 644 "deploy/$unit.service" "$HOME/.config/systemd/user/"; done
install -m 644 deploy/pilot-update.timer "$HOME/.config/systemd/user/"
chmod 755 deploy/update.sh
systemctl --user daemon-reload
systemctl --user enable pilot-desk.service pilot.service pilot-shell.service >/dev/null 2>&1
systemctl --user enable --now pilot-update.timer >/dev/null 2>&1
systemctl --user restart pilot-desk.service pilot.service pilot-shell.service

# The hotkeys follow the saved keys (pilot set keys.talk ...). The file is renamed into place, which Hyprland's file
# watch does not see, so a changed block needs a reload.
binds=$(/usr/bin/node src/settings.js --write-binds)
if [[ $binds == written ]] && sig=$(ls -t "$XDG_RUNTIME_DIR/hypr" 2>/dev/null | head -1) && [[ -n $sig ]]; then
  HYPRLAND_INSTANCE_SIGNATURE=$sig hyprctl reload >/dev/null || echo "Hyprland did not reload. Run: hyprctl reload" >&2
fi

sleep 1
systemctl --user --no-pager --lines=0 status pilot-desk.service pilot.service pilot-shell.service | grep -E '●|Active:'
