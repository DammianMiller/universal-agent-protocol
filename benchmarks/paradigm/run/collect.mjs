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

/**
 * Tool calls per run (preregistered definition, docs/plans/searchevo-benchmark.md):
 * after ANSI stripping, a tool-invocation marker line starts with `← ` (tool
 * use) or `$ ` (shell). Frozen before any se-style run.
 */
export function countToolCalls(agentLog) {
  const clean = agentLog.replace(/\x1b\[[0-9;]*m/g, '');
  let n = 0;
  for (const line of clean.split('\n')) if (/^(?:←|\$)\s/.test(line)) n++;
  return n;
}

/** Sum a run's capture.jsonl (exact per-request usage from capture-proxy.mjs). */
export function sumCapture(captureLog) {
  let completion = 0;
  let prompt = 0;
  let requests = 0;
  for (const line of captureLog.split('\n')) {
    if (!line.trim()) continue;
    try {
      const u = JSON.parse(line);
      requests++;
      if (u.prompt_tokens != null) prompt += u.prompt_tokens;
      if (u.completion_tokens != null) completion += u.completion_tokens;
    } catch {
      /* a torn line (killed proxy) counts as one unattributed request */
      requests++;
    }
  }
  return { prompt, completion, requests };
}

/** Fold raw per-run records into one report model. Exported for tests. */
export function aggregate(rows) {
  const byArm = new Map();
  for (const r of rows) {
    const a = byArm.get(r.arm) ?? {
      runs: 0, accepted: 0, blocked: 0, wallMs: 0, lapses: [], failedProbes: [],
      toolCalls: 0, promptTokens: 0, outputTokens: 0, completionTokens: 0, accToolCalls: 0, accCompletion: 0, accOutput: 0, accRuns: 0,
    };
    a.runs++;
    if (r.blocked) a.blocked++;
    if (r.accepted) {
      a.accepted++;
      a.accRuns++;
      a.accToolCalls += r.toolCalls ?? 0;
      a.accCompletion += r.completionTokens ?? 0;
      a.accOutput += r.outputTokensDelta ?? 0;
    }
    // Normalize to wallMs ONCE, here: run-arm.sh writes wallS (seconds — bash
    // EPOCHREALTIME; date +%s%3N is not honored on this box). A wallMs that
    // arrived pre-normalized (tests, verdicts) is already milliseconds.
    a.wallMs += r.wallS != null ? r.wallS * 1000 : (r.wallMs ?? 0);
    a.toolCalls += r.toolCalls ?? 0;
    a.promptTokens += r.promptTokensDelta ?? r.promptTokens ?? 0;
    a.outputTokens += r.outputTokensDelta ?? r.outputTokens ?? 0;
    a.completionTokens += r.completionTokens ?? 0;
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
    avgToolCalls: a.runs ? Math.round((a.toolCalls / a.runs) * 10) / 10 : null,
    toolCallsPerAccepted: a.accRuns ? Math.round((a.accToolCalls / a.accRuns) * 10) / 10 : null,
    avgPromptTokens: a.runs ? Math.round(a.promptTokens / a.runs) : null,
    avgOutputTokens: a.runs ? Math.round(a.outputTokens / a.runs) : null,
    outputTokensPerAccepted: a.accRuns ? Math.round(a.accOutput / a.accRuns) : null,
    avgCompletionTokens: a.runs ? Math.round(a.completionTokens / a.runs) : null,
    completionTokensPerAccepted: a.accRuns ? Math.round(a.accCompletion / a.accRuns) : null,
    intentLapses: a.lapses,
    failedProbes: a.failedProbes,
  }));
  return { task: rows[0]?.task ?? 't4', arms };
}

function parseRun(dir) {
  const metaFile = join(dir, 'meta.json');
  if (!existsSync(metaFile)) return null;
  const meta = JSON.parse(readFileSync(metaFile, 'utf8'));
  // Preregistered efficiency metrics, folded per run when present:
  // - toolCalls: frozen log-marker count (countToolCalls) over agent.log
  // - tokens.json: server-side /metrics deltas (arm-agnostic)
  // - capture.jsonl: exact per-request usage (capture-proxy.mjs); a torn
  //   trailing line (killed proxy) still counts as one request.
  const row = { ...meta };
  const agentLog = join(dir, 'agent.log');
  if (existsSync(agentLog)) row.toolCalls = countToolCalls(readFileSync(agentLog, 'utf8'));
  const tokensFile = join(dir, 'tokens.json');
  if (existsSync(tokensFile)) {
    try {
      Object.assign(row, JSON.parse(readFileSync(tokensFile, 'utf8')));
    } catch {
      /* unparseable tokens.json: leave the deltas absent, never guess */
    }
  }
  const captureFile = join(dir, 'capture.jsonl');
  if (existsSync(captureFile)) {
    const c = sumCapture(readFileSync(captureFile, 'utf8'));
    row.completionTokens = c.completion;
    row.capturePromptTokens = c.prompt;
    row.captureRequests = c.requests;
  }
  const verdictFile = join(dir, 'verdict.json');
  if (existsSync(verdictFile)) return { ...row, ...JSON.parse(readFileSync(verdictFile, 'utf8')) };

  // Fold the raw verify JSON into a verdict: accepted = interaction gate passed.
  const raw = join(dir, 'verify-raw.json');
  if (!existsSync(raw)) return { ...row, accepted: false, blocked: true, reason: 'not evaluated' };
  let v;
  try {
    v = JSON.parse(readFileSync(raw, 'utf8'));
  } catch {
    return { ...row, accepted: false, blocked: true, reason: 'unparseable verify output' };
  }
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
  return { ...row, accepted, failedProbes, lapseRequirements: lapseReqs };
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
    '| arm | runs | accepted | acceptance rate | avg wall | tool calls/run | tok/accepted (in/out) | intent lapses |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const a of report.arms) {
    // Amendment 2: token columns come from the backing engine's totals
    // deltas (prompt_tokens / output_tokens); capture-based completion
    // counts remain in report.json for runs that saw stream usage.
    const tok = `${a.avgPromptTokens ?? 'n/a'}/${a.avgOutputTokens ?? 'n/a'}`;
    lines.push(
      `| ${a.arm} | ${a.runs} | ${a.accepted} | ${a.acceptanceRate === null ? 'n/a' : `${Math.round(a.acceptanceRate * 100)}%`} | ${a.avgWallMs === null ? 'n/a' : `${Math.round(a.avgWallMs / 1000)}s`} | ${a.avgToolCalls ?? 'n/a'} | ${tok} | ${a.intentLapses.join(', ') || 'none'} |`,
    );
  }
  return lines.join('\n') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // Optional run-id prefix filter: `node collect.mjs sevo1-` reports ONLY
  // that campaign's runs. Required whenever older runs sit in results/ —
  // the Dec-06 first pass used a different model endpoint, and mixing
  // endpoints into one per-arm aggregate would corrupt the comparison.
  const prefix = process.argv[2] ?? '';
  const rows = collect().filter((r) => !prefix || String(r.run ?? '').startsWith(prefix));
  const report = aggregate(rows);
  writeFileSync(join(ROOT, 'results', 'report.json'), JSON.stringify(report, null, 2));
  writeFileSync(join(ROOT, 'results', 'report.md'), md(report));
  console.log(md(report));
}
