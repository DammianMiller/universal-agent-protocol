/**
 * Memory recall eval (loss 4 remediation, COMPARISON.md option 4:A — step 1).
 *
 * Loss 4: every competitor publishes memory-benchmark numbers; UAP's memory
 * had none. This harness gives recall its first measured, CI-enforced
 * baseline, using the same discipline as the routing eval (planted cases,
 * rank-1 threshold, deterministic, exit nonzero on regression).
 *
 * Honest scope label: this is the RECALL-PIPELINE eval — seeded corpus,
 * controlled ground truth, exercising the real degraded-mode path
 * (`keywordRecallLongTerm` over the daily-log store) that runs whenever the
 * semantic tier is down. It is NOT yet a LoCoMo/LongMemEval subset: those
 * need the embedding backend healthy end to end (loss 12's prerequisite) and
 * are the named follow-up. Publish nothing from this file as a
 * vendor-comparable number.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureDailyLogSchema } from '../memory/daily-log.js';
import { keywordRecallLongTerm } from '../memory/recall-health.js';
import { AgentContextConfigSchema } from '../types/config.js';

export interface MemoryRecallCase {
  id: string;
  query: string;
  /** Seeded corpus for this case (its own isolated store). */
  corpus: Array<{ id: string; content: string; type?: string }>;
  /** Corpus ids a correct recall returns in the top-k. */
  expect: string[];
}

export interface MemoryRecallCaseResult {
  caseId: string;
  rank1: boolean;
  recallAtK: boolean;
  hits: Array<{ id: string; rank: number }>;
}

export interface MemoryRecallReport {
  evalVersion: 1;
  backend: 'keyword-fallback (deterministic pipeline eval)';
  cases: number;
  rank1Accuracy: number;
  recallAtK: number;
  k: number;
  threshold: number;
  meetsThreshold: boolean;
  perCase: MemoryRecallCaseResult[];
}

export const DEFAULT_MEMORY_EVAL_THRESHOLD = 0.9;
export const DEFAULT_MEMORY_EVAL_K = 3;

function loadCases(root: string): MemoryRecallCase[] {
  const path = join(root, 'evals', 'memory', 'cases.json');
  if (!existsSync(path)) return [];
  const parsed = JSON.parse(readFileSync(path, 'utf-8'));
  return Array.isArray(parsed) ? (parsed as MemoryRecallCase[]) : [];
}

function seedStore(dir: string, corpus: MemoryRecallCase['corpus']): string {
  const dbPath = join(dir, 'short_term.db');
  const db = new Database(dbPath);
  try {
    ensureDailyLogSchema(db);
    const insert = db.prepare(
      "INSERT INTO daily_log (date, timestamp, content, type) VALUES ('2026-12-08', ?, ?, ?)"
    );
    corpus.forEach((entry, i) => {
      insert.run(`2026-12-08T00:00:${String(i).padStart(2, '0')}Z`, entry.content, entry.type ?? 'observation');
    });
  } finally {
    db.close();
  }
  return dbPath;
}

/** Run one case against its isolated seeded store. Pure w.r.t. the repo. */
export function runMemoryRecallCase(
  k: number,
  $case: MemoryRecallCase
): MemoryRecallCaseResult {
  const dir = mkdtempSync(join(tmpdir(), 'uap-mem-eval-'));
  try {
    const dbPath = seedStore(dir, $case.corpus);
    const config = AgentContextConfigSchema.parse({
      project: { name: 'memory-recall-eval', defaultBranch: 'main' },
      memory: { shortTerm: { path: dbPath } },
    });
    const results = keywordRecallLongTerm(dir, config, $case.query, k);
    const byContent = new Map($case.corpus.map((c) => [c.content, c.id]));
    const hits = results
      .map((r, i) => ({ id: byContent.get(r.content) ?? '', rank: i + 1 }))
      .filter((h) => h.id !== '');
    const rank1 = hits.length > 0 && hits[0].rank === 1 && $case.expect.includes(hits[0].id);
    const recallAtK = $case.expect.every((id) => hits.some((h) => h.id === id && h.rank <= k));
    return { caseId: $case.id, rank1, recallAtK, hits };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runMemoryRecallEval(
  root: string,
  opts: { threshold?: number; k?: number } = {}
): MemoryRecallReport {
  const threshold = opts.threshold ?? DEFAULT_MEMORY_EVAL_THRESHOLD;
  const k = opts.k ?? DEFAULT_MEMORY_EVAL_K;
  const cases = loadCases(root);
  const perCase = cases.map((c) => runMemoryRecallCase(k, c));
  const cases_n = perCase.length || 1;
  const rank1Accuracy = perCase.filter((r) => r.rank1).length / cases_n;
  const recallAtK = perCase.filter((r) => r.recallAtK).length / cases_n;
  return {
    evalVersion: 1,
    backend: 'keyword-fallback (deterministic pipeline eval)',
    cases: perCase.length,
    rank1Accuracy,
    recallAtK,
    k,
    threshold,
    meetsThreshold: perCase.length > 0 && rank1Accuracy >= threshold && recallAtK >= threshold,
    perCase,
  };
}

export function formatMemoryRecallReport(report: MemoryRecallReport): string {
  const lines = [
    `memory recall eval — ${report.cases} case(s), backend: ${report.backend}`,
    `rank-1 accuracy: ${(report.rank1Accuracy * 100).toFixed(1)}%  recall@${report.k}: ${(report.recallAtK * 100).toFixed(1)}%  (threshold ${(report.threshold * 100).toFixed(0)}%)`,
  ];
  for (const r of report.perCase) {
    const mark = r.rank1 ? '✅' : '❌';
    lines.push(`  ${mark} ${r.caseId}${r.rank1 ? '' : ` — top hits: ${r.hits.map((h) => `${h.id}@${h.rank}`).join(', ') || 'none'}`}`);
  }
  return lines.join('\n');
}
