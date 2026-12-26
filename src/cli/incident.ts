import chalk from 'chalk';
import {
  blockingIncidents,
  closeIncident,
  declareIncident,
  INCIDENTS_DIR,
  mainRepoRoot,
  readClosedIncidents,
  readOpenIncidents,
  reviewIsComplete,
  reviewPath,
  REVIEW_TEMPLATE,
} from '../coordination/incident-store.js';
import { CoordinationService } from '../coordination/service.js';
import { existsSync, writeFileSync } from 'fs';
import { join } from 'path';

export interface IncidentOptions {
  text?: string;
  id?: string;
  grace?: string;
  json?: boolean;
  force?: boolean;
  _positional?: string[];
}

export async function incidentCommand(action: string, options: IncidentOptions): Promise<void> {
  switch (action) {
    case 'declare':
      await declare(options);
      break;
    case 'review':
      scaffoldReview(options);
      break;
    case 'close':
      close(options);
      break;
    case 'list':
      list(options);
      break;
    default:
      console.error(chalk.red(`Unknown incident action: ${action} (declare|review|close|list)`));
      process.exit(1);
  }
}

function requireText(options: IncidentOptions): string {
  const text = (options.text ?? '').trim() || (options._positional ?? []).join(' ').trim();
  if (!text) {
    console.error(chalk.red('Error: incident title required (uap incident declare "<what went wrong>")'));
    process.exit(1);
  }
  return text;
}

async function declare(options: IncidentOptions): Promise<void> {
  const title = requireText(options);
  const grace = options.grace ? parseInt(options.grace, 10) : 120;
  const incident = declareIncident(title, 'manual', Number.isFinite(grace) ? grace : 120);

  // Best-effort peer notification: an incident peers cannot see is a handoff
  // nobody answers. Never fail the declaration if the board is unavailable.
  try {
    new CoordinationService().postBoard('incident', `[incident ${incident.id}] ${title}`, 'flag');
  } catch {
    /* board unavailable — the incident is still recorded locally */
  }

  console.log(chalk.green(`  ✓ incident declared: ${incident.id}`));
  console.log(chalk.dim(`    ${title}`));
  console.log(chalk.dim(`    store: ${join(mainRepoRoot(), INCIDENTS_DIR)}`));
  console.log(chalk.dim(`    grace window: ${incident.graceMinutes}m — then ship actions block until the review is complete`));
  console.log(chalk.dim(`    scaffold the review: uap incident review ${incident.id}`));
}

function scaffoldReview(options: IncidentOptions): void {
  const id = options.id;
  if (!id) {
    console.error(chalk.red('Error: --id is required'));
    process.exit(1);
  }
  const incident = readOpenIncidents().find((i) => i.id === id);
  const path = reviewPath(id);
  if (existsSync(path)) {
    console.log(chalk.yellow(`  Review already exists: ${path}`));
    console.log(chalk.dim(`  complete: ${reviewIsComplete(id) ? 'yes' : 'no (placeholders must be replaced)'}`));
    return;
  }
  writeFileSync(path, REVIEW_TEMPLATE(id, incident?.title ?? id));
  console.log(chalk.green(`  ✓ review scaffolded: ${path}`));
  console.log(chalk.dim('    Fill the three sections; placeholders keep the gate BLOCKED.'));
}

function close(options: IncidentOptions): void {
  const id = options.id;
  if (!id) {
    console.error(chalk.red('Error: --id is required'));
    process.exit(1);
  }
  if (!reviewIsComplete(id)) {
    if (!options.force) {
      console.error(chalk.red(`  BLOCKED: ${id} has no complete post-incident review.`));
      console.log(chalk.dim(`  Scaffold and fill it: uap incident review ${id}`));
      console.log(chalk.dim('  Force-close (defeats the policy): uap incident close --id <id> --force'));
      process.exit(2);
    }
    console.log(chalk.yellow('  Force-closing without a complete review (UAP_PIR override recorded).'));
  }
  if (closeIncident(id)) {
    console.log(chalk.green(`  ✓ incident closed: ${id}`));
  } else {
    console.error(chalk.red(`  No open incident: ${id}`));
    process.exit(1);
  }
}

function list(options: IncidentOptions): void {
  const open = readOpenIncidents();
  const closed = readClosedIncidents();
  if (options.json) {
    console.log(JSON.stringify({ open, closed }, null, 2));
    return;
  }
  console.log(chalk.bold(`\nIncidents (open: ${open.length}, closed: ${closed.length})\n`));
  if (open.length === 0) {
    console.log(chalk.dim('  No open incidents'));
  }
  const blocked = new Set(blockingIncidents().map((b) => b.id));
  for (const incident of open) {
    const status = reviewIsComplete(incident.id)
      ? chalk.green('review complete')
      : blocked.has(incident.id)
        ? chalk.red('BLOCKING ship actions')
        : chalk.yellow('in grace window');
    console.log(`  ○ ${chalk.cyan(incident.id)} ${incident.title} ${chalk.dim(`(${incident.declaredAt})`)} — ${status}`);
  }
  for (const incident of closed) {
    console.log(`  ✓ ${chalk.dim(incident.id)} ${incident.title} ${chalk.dim(`(closed ${incident.closedAt ?? '?'})`)}`);
  }
  console.log('');
}
