/** Explicit continuity checkpoint input and fail-open rehydration commands. */
import {
  continuityCheckpointPath,
  parseContinuityCheckpoint,
  rehydrateContinuity,
  saveContinuityCheckpoint,
  updateContinuityCheckpoint,
} from '../memory/continuity.js';
import {
  continuitySessionId,
  makeContinuityCheckpoint,
  parseContinuitySteps,
  readContinuityInput,
  type ContinuityOptions,
} from './continuity-input.js';

export type { ContinuityOptions } from './continuity-input.js';
export type ContinuityAction = 'record' | 'checkpoint' | 'rehydrate';

/** Record or checkpoint explicit state, or print escaped durable state. */
export async function continuityCommand(action: ContinuityAction, options: ContinuityOptions = {}): Promise<void> {
  const cwd = process.cwd();
  if (action === 'rehydrate') {
    try {
      const rendered = rehydrateContinuity(cwd, options.sessionId);
      if (rendered && !options.quiet) console.log(rendered);
    } catch {
      /* Rehydration is deliberately fail-open for every harness hook. */
    }
    return;
  }
  try {
    const supplied = readContinuityInput(options);
    const steps = parseContinuitySteps(options);
    const sessionId = continuitySessionId(options, supplied) ?? '';
    const saved = action === 'checkpoint'
      ? await updateContinuityCheckpoint(cwd, sessionId, (previous) =>
        makeContinuityCheckpoint(action, options, supplied, steps, previous))
      : parseContinuityCheckpoint(makeContinuityCheckpoint(action, options, supplied, steps, null));
    const persisted = saved && (action === 'checkpoint' || saveContinuityCheckpoint(cwd, saved)) ? saved : null;
    if (!persisted) {
      console.error('Continuity checkpoint rejected: supply a valid session id, supported version, objective, bounded fields, explicit verdicts, and evidence.');
      process.exitCode = 1;
      return;
    }
    if (!options.quiet) {
      console.log(`${action === 'record' ? 'Continuity checkpoint recorded' : 'Continuity checkpoint saved'}: ${continuityCheckpointPath(cwd, persisted.sessionId)}`);
    }
  } catch (error) {
    console.error(`Continuity checkpoint input rejected: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
