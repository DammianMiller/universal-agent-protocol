#!/usr/bin/env bash
# se-harness evolution helpers — sourced by evolve.sh (kept separate only to
# respect the write-size gate; the preregistered logic lives in evolve.sh's
# comments and docs/plans/searchevo-benchmark.md).
strip_ansi() { sed 's/\x1b\[[0-9;]*m//g' "$1"; }

# signals <agent.log> <sandbox> — echoes
# "toolCalls repeatReads fixLoops hasPlan evidenceLines"
signals() {
  local clean="/tmp/sevo-clean.$$.log"
  strip_ansi "$1" > "$clean"
  local tools shells reads dups_read dups_shell has_plan=0 ev=0
  tools="$(grep -cE '^←\s' "$clean")"
  shells="$(grep -cE '^\$\s' "$clean")"
  reads=$((tools - shells)); [ "$reads" -lt 0 ] && reads=0
  dups_read="$(grep -E '^←\s' "$clean" | sort | uniq -d | wc -l)"
  dups_shell="$(grep -E '^\$\s' "$clean" | sort | uniq -d | wc -l)"
  rm -f "$clean"
  [ -f "$2/plan.md" ] && has_plan=1
  [ -f "$2/evidence.md" ] && ev="$(wc -l < "$2/evidence.md")"
  echo "$((tools + shells)) $reads $dups_shell $has_plan $ev"
}

ledger() {
  node -e 'require("fs").appendFileSync(process.argv[1], process.argv[2] + "\n")' \
    "$LEDGER" "$1"
}

task_dirs() { find "$PRACTICE" -mindepth 2 -maxdepth 2 -name task.json | sort; }

score_of() {
  node -e 'const r = JSON.parse(process.argv[1]); console.log(r.filter((x) => x.pass).length)' "$1"
}

# diagnose <perTaskJson> <iter> — echoes the layer to edit (preregistered
# rules, first match wins; else the fixed rotation).
diagnose() {
  local agg fix_loops no_plan rereads tools no_evidence
  agg="$(node -e '
    const r = JSON.parse(process.argv[1]);
    const sum = (k) => r.reduce((a, x) => a + (x[k] || 0), 0);
    console.log([
      sum("fixLoops"),
      r.filter((x) => !x.hasPlan).length,
      sum("repeatReads"),
      sum("toolCalls"),
      r.filter((x) => (x.evidenceLines || 0) < 2).length,
    ].join(" "))' "$1")"
  read -r fix_loops no_plan rereads tools no_evidence <<< "$agg"
  if [ "$fix_loops" -ge 2 ]; then echo loop
  elif [ "$no_plan" -ge 1 ]; then echo planning
  elif [ "$rereads" -ge 2 ]; then echo retrieval
  elif [ "$no_evidence" -ge 1 ] && [ "$tools" -ge 8 ]; then echo memory
  else echo "${ROTATION[$(( ($2 - 1) % 4 ))]}"
  fi
}

# pick_edit <layer> — first unused candidate (name order) or empty
pick_edit() {
  local f
  for f in "$HERE"/edits/"$1"-*.md; do
    [ -e "$f" ] || continue
    grep -q "\"$(basename "$f")\"" "$LEDGER" 2>/dev/null && continue
    echo "$f"; return
  done
}
