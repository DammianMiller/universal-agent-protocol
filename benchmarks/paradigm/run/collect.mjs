/**
 * Paradigm-bench collector — aggregate per-run verdicts into the comparison
 * report. Pure aggregation, unit-testable: `aggregate(rows)` takes parsed
 * verdict/meta records and returns the report model; the CLI reads the
 * results/ tree and prints markdown + JSON.
 *
 * An "attention/intent lapse" is a failed probe whose requirements the BRIEF
 * stated — the requirement was in the brief and dropped by the arm. That is
 * Jain's "executable attention" failure mode, counted per requirement.
 */
import { readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** Fold raw per-run records into one report model. Exported for tests. */
export function aggregate(rows) {
  const byArm = new Map();
  for (const r of rows) {
    const a = byArm.get(r.arm) ?? { runs: 0, accepted: 0, blocked: 0, wallMs: 0, lapses: [], failedProbes: [] };
    a.runs++;
    if (r.blocked) a.blocked++;
    if (r.accepted) a.accepted++;
    // Normalize to wallMs ONCE, here: run-arm.sh writes wallS (seconds — bash
    // EPOCHREALTIME; date +%s%3N is not honored on this box). A wallMs that
    // arrived pre-normalized (tests, verdicts) is already milliseconds.
    a.wallMs += r.wallS != null ? r.wallS * 1000 : (r.wallMs ?? 0);
    for (const p of r.failedProbes ?? []) a.failedProbes.push(p);
    for (const req of r.lapseRequirements ?? []) if (!a.lapses.includes(req)) a.lapses.push(req);
    byArm.set(r.arm, a);
  }
  const arms = [...byArm.entries()].map(([arm, a]) => ({
    arm,
    runs: a.runs,
    accepted: a.accepted,
    blocked: a.blocked,
    acceptanceRate: a.runs - a.blocked > 0 ? a.accepted / (a.runs - a.blocked) : null,
    avgWallMs: a.runs ? Math.round(a.wallMs / a.runs) : null,
    intentLapses: a.lapses,
    failedProbes: a.failedProbes,
  }));
  return { task: rows[0]?.task ?? 't4', arms };
}

function parseRun(dir) {
  const metaFile = join(dir, 'meta.json');
  if (!existsSync(metaFile)) return null;
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  const verdictFile = join(dir, 'verdict.json');
  if (existsSync(verdictFile)) return { ...meta, ...JSON.parse(readFileSync(verdictFile, 'utf8')) };

  // Fold the raw verify JSON into a verdict: accepted = interaction gate passed.
  const raw = join(dir, 'verify-raw.json');
  if (!existsSync(raw)) return { ...meta, accepted: false, blocked: true, reason: 'not evaluated' };
  let v;
  try { v = JSON.parse(readFileSync(raw, 'utf8')); } catch { return { ...meta, accepted: false, blocked: true, reason: 'unparseable verify output' }; }
  // Two emitted shapes, one gate: the legacy interaction wrapper
  // ({interaction:{probes,asserts,passed}}) and the frozen gate's flat shape
  // ({passed,results:[{probeId,assertions}]}). Normalize to one walk.
  const inter = v.interaction ?? v.gates?.interaction ?? null;
  const gate = inter ?? v;
  const probes = gate.probes ?? gate.results ?? [];
  const failedProbes = [];
  const lapseReqs = [];
  for (const p of probes) {
    if (p.skipped) continue;
    const asserts = p.asserts ?? p.assertions ?? [];
    const ok = asserts.length > 0 && asserts.every((x) => x.passed);
    if (!ok) {
      failedProbes.push(p.id ?? p.probeId);
      for (const req of p.requirementIds ?? []) if (!lapseReqs.includes(req)) lapseReqs.push(req);
    }
  }
  const accepted = Boolean(gate.passed) && !gate.skipped;
  return { ...meta, accepted, failedProbes, lapseRequirements: lapseReqs };
}

export function collect(resultsDir = join(ROOT, 'results')) {
  if (!existsSync(resultsDir)) return [];
  const rows = [];
  for (const name of readdirSync(resultsDir).sort()) {
    const dir = join(resultsDir, name);
    if (!existsSync(join(dir, 'meta.json'))) continue;
    const row = parseRun(dir);
    if (row) rows.push({ task: 't4', ...row });
  }
  return rows;
}

function md(report) {
  const lines = [
    `# Paradigm-bench results (${report.task})`,
    '',
    '| arm | runs | accepted | acceptance rate | avg wall | intent lapses |',
    '|---|---|---|---|---|---|',
  ];
  for (const a of report.arms) {
    lines.push(`| ${a.arm} | ${a.runs} | ${a.accepted} | ${a.acceptanceRate === null ? 'n/a' : `${Math.round(a.acceptanceRate * 100)}%`} | ${a.avgWallMs === null ? 'n/a' : `${Math.round(a.avgWallMs / 1000)}s`} | ${a.intentLapses.join(', ') || 'none'} |`);
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const rows = collect();
  const report = aggregate(rows);
  writeFileSync(join(ROOT, 'results', 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(ROOT, 'results', 'report.md'), md(report));
  console.log(md(report));
}
