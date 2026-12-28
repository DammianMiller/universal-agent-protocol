/**
 * `uap doctor` — capacity policy report (uplift 0.5).
 *
 * Probes every service declared in the capacity policy against its budgets
 * and prints GREEN/RED/DARK health. Advisory by default (exit 0); --strict
 * exits 1 on RED or DARK so CI and monitor loops can gate on it.
 *
 * Distinct from `uap config doctor`, which diagnoses settings health; this
 * diagnoses running-service capacity against declared policy.
 */
import chalk from 'chalk';
import { loadPolicy, runDoctor, worstHealth, type DoctorDeps } from '../capacity/probe.js';
import { loadUapConfig } from '../utils/config-loader.js';
import { probeRecallHealth, formatRecallBanner, recordRecallHealthEvent } from '../memory/recall-health.js';

export interface DoctorOptions {
  projectDir?: string;
  policy?: string;
  json?: boolean;
  strict?: boolean;
}

const COLORS = { GREEN: chalk.green, RED: chalk.red, DARK: chalk.bgRed.white, UNKNOWN: chalk.yellow } as const;

export async function doctorCommand(options: DoctorOptions, deps?: DoctorDeps): Promise<void> {
  const projectDir = options.projectDir ?? process.cwd();
  let loaded: ReturnType<typeof loadPolicy>;
  try {
    loaded = loadPolicy(projectDir, options.policy);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Machine consumers read stdout even on failure — keep it parseable.
    if (options.json) {
      console.log(JSON.stringify({ reportVersion: 1, error: msg }));
    } else {
      console.log(chalk.red(`capacity doctor: ${msg}`));
    }
    process.exitCode = 1;
    return;
  }

  const reports = runDoctor(loaded.policy, deps);
  const worst = worstHealth(reports);

  // Recall health (loud degradation): a down semantic tier (Docker/Qdrant,
  // embedding server) silently becomes keyword recall at query time. Doctor
  // surfaces it here; --strict treats degraded recall as a RED.
  const recallConfig = loadUapConfig(projectDir);
  const recall = await probeRecallHealth(projectDir, recallConfig ?? null);
  const recallDegraded = recall.degraded.length > 0;
  if (recallDegraded) recordRecallHealthEvent(recall);

  if (options.json) {
    // reportVersion pins the shape before monitors/dashboards start parsing it.
    console.log(JSON.stringify({
      reportVersion: 1,
      policy: loaded.path,
      worst,
      services: reports,
      recall: { degraded: recallDegraded, components: recall.degraded },
    }, null, 2));
  } else {
    console.log(chalk.bold(`capacity doctor: ${loaded.path}`));
    for (const r of reports) {
      console.log(`${COLORS[r.health](r.health.padEnd(7))} ${r.name}`);
      for (const reason of r.reasons) console.log(`  ${chalk.dim(reason)}`);
    }
    console.log('');
    if (recallDegraded) {
      console.log(chalk.yellow('RED    memory-recall'));
      for (const line of formatRecallBanner(recall)) console.log(`  ${chalk.dim(line)}`);
      console.log(`  ${chalk.dim('remedy: systemctl --user enable --now uap-embed-server.service (or re-run: uap setup --systemd-services) — until then recall is keyword-only')}`);
    } else {
      console.log(chalk.green('GREEN  memory-recall (semantic tier reachable)'));
    }
  }
  if (options.strict && (worst === 'RED' || worst === 'DARK' || recallDegraded)) process.exitCode = 1;
}
