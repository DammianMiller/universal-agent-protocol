#!/usr/bin/env bash
# ram-gate.sh — ExecStartPre gate for big-RAM fleet units (teachers).
#
# After the 2026-12-01 OOM pair (a 131 GB basalt teacher killed at 11:56,
# user-session kills at 20:54), teacher units must not start into a host
# that cannot hold them: the kernel OOM killer takes whatever it likes, and
# on this box that has been the desktop session. This gate fails the start
# CLOSED when MemAvailable does not cover need + margin, and on success
# applies a dynamic MemoryMax cap (available - margin) so an overreach dies
# inside the unit instead of taking the session with it.
#
# Usage (ExecStartPre drop-in):
#   ExecStartPre=%h/dev/miller-tech/universal-agent-protocol/tools/fleet/ram-gate.sh %n 155
#     %n = the unit name; 155 = required GiB. Optional argv[3] = margin GiB
#     (default 25, matching uap ramwindow's DEFAULT_MARGIN_GIB).
#
# Claim a real window first: `uap ramwindow claim --unit <unit>`.
set -euo pipefail

unit="${1:?usage: ram-gate.sh <unit> <required-gib> [margin-gib]}"
required_gib="${2:?usage: ram-gate.sh <unit> <required-gib> [margin-gib]}"
margin_gib="${3:-25}"

avail_kib="$(awk '/^MemAvailable:/ { print $2 }' /proc/meminfo)"
if [ -z "$avail_kib" ]; then
  echo "ram-gate: cannot read MemAvailable from /proc/meminfo — refusing to gate blind" >&2
  exit 1
fi

required_kib=$(( (required_gib + margin_gib) * 1024 * 1024 ))
avail_gib=$(( avail_kib / 1048576 ))
if [ "$avail_kib" -lt "$required_kib" ]; then
  echo "ram-gate: REFUSED for ${unit} — MemAvailable ${avail_gib}G < required $(( required_gib + margin_gib ))G (need ${required_gib}G + margin ${margin_gib}G)" >&2
  echo "ram-gate: claim a window first: uap ramwindow claim --unit ${unit} (exit 2 = needs operator FN-park confirmation)" >&2
  exit 1
fi

# Dynamic cap: this start may proceed, but only into the headroom that
# actually exists right now minus the margin. An engine that balloons past
# it gets killed INSIDE the unit (OOMPolicy=continue handles the exit)
# instead of triggering a global OOM that hits the desktop.
cap_gib=$(( avail_gib - margin_gib ))
if [ "$cap_gib" -lt "$required_gib" ]; then
  cap_gib="$required_gib"
fi
if systemctl --user set-property "$unit" "MemoryMax=${cap_gib}G" 2>/dev/null; then
  echo "ram-gate: ${unit} admitted — MemAvailable ${avail_gib}G, MemoryMax capped at ${cap_gib}G"
else
  echo "ram-gate: ${unit} admitted — MemAvailable ${avail_gib}G (set-property unavailable, no cap applied)"
fi
