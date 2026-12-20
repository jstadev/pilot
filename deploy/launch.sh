#!/bin/bash
# App menu entry: start Pilot (after "Quit Pilot" too) and open the microphone in agent mode, so speech runs as
# commands even when the saved "Mode at start" is dictate.
set -e
systemctl --user start pilot-desk.service pilot.service pilot-shell.service
for _ in 1 2 3 4 5 6 7 8 9 10; do "$HOME/.local/bin/pilot" status >/dev/null 2>&1 && break; sleep 0.3; done
exec "$HOME/.local/bin/pilot" listen on --mode agent
