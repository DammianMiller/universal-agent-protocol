/**
 * `uap integrity` — harness integrity-event surface (loss 7 remediation).
 *
 * `session-scan` is the machine-consumable probe session-start.sh calls:
 * it diffs the harness config snapshot, scans the process table for
 * gateless-flag relaunches, appends both as integrity events, and prints the
 * banner. Advisory by definition — it never blocks; exit 1 only signals
 * "events recorded" so hooks and scripts can react.
 */
import chalk from 'chalk';
import { sessionIntegrityScan } from '../integrity/harness-events.js';

export interface IntegrityOptions {
  projectDir?: string;
  /** Print nothing when clean (events still print when found). */
  quiet?: boolean;
  /** Machine-readable event list. */
  json?: boolean;
}

export async function integrityCommand(
  action: string,
  options: IntegrityOptions = {}
): Promise<void> {
  if (action !== 'session-scan') {
    console.log(chalk.red(`Unknown integrity action: ${action}. Use: session-scan`));
    process.exitCode = 1;
    return;
  }
  const root = options.projectDir ?? process.cwd();
  const scan = sessionIntegrityScan(root);
  if (options.json) {
    console.log(JSON.stringify({ events: scan.events }, null, 2));
  } else if (scan.banner.length > 0) {
    for (const line of scan.banner) console.log(line);
  } else if (!options.quiet) {
    console.log(
      chalk.green('No integrity events: harness configs match the last snapshot; no gateless-flag relaunches visible.')
    );
  }
  if (scan.events.length > 0) process.exitCode = 1;
}
