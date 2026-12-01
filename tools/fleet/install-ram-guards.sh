#!/usr/bin/env bash
# install-ram-guards.sh — install the 2026-12-01 OOM guardrails.
#
# Copies tools/fleet/ram-gate.sh to the fleet script home and the repo's
# deploy/systemd/dropins/ drop-ins into ~/.config/systemd/user/, then
# daemon-reloads. Units are NOT restarted: the teacher gate arms on the
# next teacher start, OOMScoreAdjust arms on the next FN/embed restart.
#
# Dry-run (default when UAP_RAM_GUARDS_DRYRUN=1): print actions only.
set -euo pipefail

repo="$(cd "$(dirname "$0")/../.." && pwd)"
script_home="$HOME/.local/lib/inference-panel"
user_units="$HOME/.config/systemd/user"
dryrun="${UAP_RAM_GUARDS_DRYRUN:-0}"

run() {
  if [ "$dryrun" = "1" ]; then echo "DRYRUN: $*"; else "$@"; fi
}

echo "== ram guards install (repo: ${repo}) =="
run mkdir -p "$script_home"
run install -m 0755 "$repo/tools/fleet/ram-gate.sh" "$script_home/ram-gate.sh"
echo "ram-gate.sh -> ${script_home}/ram-gate.sh"

for dropin_dir in "$repo"/deploy/systemd/dropins/*.service.d; do
  unit_dir="${user_units}/$(basename "$dropin_dir")"
  run mkdir -p "$unit_dir"
  for conf in "$dropin_dir"/*.conf; do
    run install -m 0644 "$conf" "$unit_dir/$(basename "$conf")"
    echo "$(basename "$dropin_dir")/$(basename "$conf") -> ${unit_dir}/"
  done
done

run systemctl --user daemon-reload
echo "== done (guards arm at the next unit start/restart; no restart was forced) =="
