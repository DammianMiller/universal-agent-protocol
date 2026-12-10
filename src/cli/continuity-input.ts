/** JSON and direct-CLI input normalization for continuity commands. */
import { readFileSync } from 'node:fs';
import {
  CONTINUITY_SCHEMA_VERSION,
  type ContinuityCheckpoint,
  type ContinuityCheckpointInput,
} from '../memory/continuity.js';

export interface ContinuityOptions {
  input?: string;
  json?: string;
  sessionId?: string;
  objective?: string;
  artifactPath?: string;
  worktree?: string;
  branch?: string;
  requirement?: string | string[];
  verifiedStep?: string | string[];
  pendingJob?: string | string[];
  pendingIntent?: string | string[];
  currentDefect?: string;
  nextAction?: string;
  quiet?: boolean;
}
export type ContinuityWriteAction = 'record' | 'checkpoint';
type InputRecord = Record<string, unknown>;
export type ParsedContinuityStep = { step: string; verdict: string; evidence: string };

function isRecord(value: unknown): value is InputRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function list(value: string | string[] | undefined): string[] {
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}
export function readContinuityInput(options: ContinuityOptions): unknown {
  if (options.input) {
    const text = options.input === '-' ? readFileSync(0, 'utf8') : readFileSync(options.input, 'utf8');
    return JSON.parse(text) as unknown;
  }
  return typeof options.json === 'string' ? JSON.parse(options.json) as unknown : undefined;
}
function parseRequirement(value: string): { id: string; status: string } {
  const match = /^(.+?)(?:=|:)([^:=]+)$/.exec(value);
  return match ? { id: match[1].trim(), status: match[2].trim() } : { id: value, status: 'pending' };
}
function parseStep(value: string): ParsedContinuityStep {
  const parts = value.split('|');
  if (parts.length >= 3) {
    const parsed = { step: parts[0].trim(), verdict: parts[1].trim(), evidence: parts.slice(2).join('|').trim() };
    if (parsed.step && parsed.verdict && parsed.evidence) return parsed;
  }
  const match = /^(.+?)=(pass|fail|passed|failed)=(.+)$/.exec(value);
  if (match) return { step: match[1].trim(), verdict: match[2], evidence: match[3].trim() };
  throw new Error('verified steps require explicit verdict and evidence: <step>|<pass|fail>|<evidence>');
}
export function parseContinuitySteps(options: ContinuityOptions): ParsedContinuityStep[] {
  return list(options.verifiedStep).map(parseStep);
}
export function continuitySessionId(options: ContinuityOptions, supplied: unknown): string | undefined {
  const fromInput = isRecord(supplied) && typeof supplied.sessionId === 'string' ? supplied.sessionId : undefined;
  return options.sessionId ?? fromInput ?? process.env.CLAUDE_SESSION_ID ?? process.env.FACTORY_SESSION_ID ??
    process.env.UAP_SESSION_ID ?? process.env.CURSOR_SESSION_ID;
}
function applyOverrides(base: InputRecord, options: ContinuityOptions, steps: ParsedContinuityStep[]): InputRecord {
  const result = { ...base };
  const scalar: Array<[string, string | undefined]> = [
    ['sessionId', options.sessionId], ['objective', options.objective],
    ['artifactPath', options.artifactPath], ['worktree', options.worktree], ['branch', options.branch],
    ['currentDefect', options.currentDefect], ['nextAction', options.nextAction],
  ];
  for (const [key, value] of scalar) if (value !== undefined) result[key] = value;
  if (options.requirement !== undefined) result.requirements = list(options.requirement).map(parseRequirement);
  if (options.verifiedStep !== undefined) result.verifiedSteps = steps;
  if (options.pendingJob !== undefined) result.pendingJobs = list(options.pendingJob);
  if (options.pendingIntent !== undefined) result.pendingIntents = list(options.pendingIntent);
  return result;
}

/** Build one canonical-input candidate while retaining all verified-step sources. */
export function makeContinuityCheckpoint(
  action: ContinuityWriteAction,
  options: ContinuityOptions,
  supplied: unknown,
  steps: ParsedContinuityStep[],
  previous: ContinuityCheckpoint | null,
): ContinuityCheckpointInput {
  const sessionId = continuitySessionId(options, supplied) ?? previous?.sessionId;
  const base: InputRecord = previous ? { ...previous } : {
    version: CONTINUITY_SCHEMA_VERSION, sessionId, objective: '', requirements: [], verifiedSteps: [],
    pendingJobs: [], pendingIntents: [], nextAction: '',
  };
  const input = isRecord(supplied) ? supplied : {};
  const result = applyOverrides({ ...base, ...input }, options, steps);
  const suppliedSteps = Array.isArray(input.verifiedSteps) ? input.verifiedSteps : [];
  if (action === 'checkpoint' && (input.verifiedSteps !== undefined || options.verifiedStep !== undefined)) {
    result.verifiedSteps = [...(previous?.verifiedSteps ?? []), ...suppliedSteps, ...steps];
  } else if (action === 'record' && options.verifiedStep !== undefined && Array.isArray(input.verifiedSteps)) {
    result.verifiedSteps = [...suppliedSteps, ...steps];
  }
  result.sessionId = sessionId;
  result.updatedAt = new Date().toISOString();
  return result as ContinuityCheckpointInput;
}
