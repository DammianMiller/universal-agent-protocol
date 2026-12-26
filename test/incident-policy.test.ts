import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CoordinationService } from '../src/coordination/service.js';
import { CoordinationDatabase } from '../src/coordination/database.js';
import {
  blockingIncidents,
  declareIncident,
  INCIDENTS_DIR,
  readOpenIncidents,
  reviewIsComplete,
  reviewPath,
  REVIEW_TEMPLATE,
} from '../src/coordination/incident-store.js';
import { mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = '.uap-test-incident';

describe('Post Incident Review policy — replay of the 2026-12-27 stale-main incident', () => {
  beforeEach(() => {
    CoordinationDatabase.resetInstance();
    rmSync(ROOT, { recursive: true, force: true });
    mkdirSync(join(ROOT, INCIDENTS_DIR), { recursive: true });
    // Pretend this throwaway dir is the repo root for the incident store.
    process.env.UAP_REPO_ROOT = process.cwd() + '/' + ROOT;
    mkdirSync(join(ROOT, '.git'), { recursive: true });
  });

  afterEach(() => {
    delete process.env.UAP_REPO_ROOT;
    CoordinationDatabase.resetInstance();
    rmSync(ROOT, { recursive: true, force: true });
  });

  it('declare → grace allows the corrective push → gate blocks without review → complete review reopens shipping', () => {
    // The mistake: a push replaced shared history with a stale lineage,
    // silently dropping 383 changed files from main.
    const incident = declareIncident(
      'History-rewrite push used the stale local refs/heads/main instead of the remote tip; main lost 383 changed files',
      'replay-of-stale-main-incident',
      120
    );
    expect(readOpenIncidents()).toHaveLength(1);
    expect(reviewIsComplete(incident.id)).toBe(false);

    // Immediately after: no review yet, but inside the grace window — the
    // corrective push (moving main to e1c8202d) must NOT be gated.
    expect(blockingIncidents()).toHaveLength(0);

    // Time passes; the team keeps shipping without writing the review.
    const hoursLater = Date.now() + 3 * 60 * 60 * 1000;
    const blocked = blockingIncidents(hoursLater);
    expect(blocked).toHaveLength(1);
    expect(blocked[0].id).toBe(incident.id);
    expect(blocked[0].reason).toContain('no complete post-incident review');

    // The scaffold alone does not satisfy the policy.
    writeFileSync(reviewPath(incident.id), REVIEW_TEMPLATE(incident.id, incident.title));
    expect(reviewIsComplete(incident.id)).toBe(false);
    expect(blockingIncidents(hoursLater)).toHaveLength(1);

    // The real review: root cause + preventive policy + validation against
    // THIS incident.
    writeFileSync(
      reviewPath(incident.id),
      [
        `# Post-incident review: ${incident.id}`,
        '',
        '## Root cause',
        '',
        'The purge refspec builder preferred the stale local refs/heads/main over the remote-tracking origin/main tip, so the rewritten STALE lineage was pushed as main, dropping 383 changed files.',
        '',
        '## Preventive policy',
        '',
        'When rewriting shared branches, always map the REMOTE tip via the filter-repo commit-map (cmap[old-remote-tip]); never take a local branch ref that may be stale. Verify with git diff --name-only <old-remote-tip> <rewritten-tip> and require the change set to be exactly the redaction targets before pushing.',
        '',
        '## Validation against this incident',
        '',
        'Replayed in this test: declareIncident with the real root cause, blockingIncidents blocks after the grace window with no review, and reopens once this review file is complete.',
        '',
      ].join('\n')
    );
    expect(reviewIsComplete(incident.id)).toBe(true);
    expect(blockingIncidents(hoursLater)).toHaveLength(0);
  });

  it('a board flag auto-opens an incident (peers escalate, policy engages)', () => {
    const service = new CoordinationService({ dbPath: join(ROOT, 'coordination.db') });
    const before = readOpenIncidents().length;
    service.postBoard('liaison-199', 'FACT TO CORRECT: main on the remote points at the 5 December commit', 'flag');
    const open = readOpenIncidents();
    expect(open.length).toBe(before + 1);
    expect(open[0].source).toContain('board-flag by liaison-199');
    // The flag itself stays readable on the board feed for peers.
    expect(service.readBoard({ kind: 'flag' })[0].text).toContain('FACT TO CORRECT');
  });

  it('flag auto-open is disabled by UAP_PIR_OFF', () => {
    process.env.UAP_PIR_OFF = '1';
    try {
      const service = new CoordinationService({ dbPath: join(ROOT, 'coordination.db') });
      service.postBoard('someone', 'flag without incident', 'flag');
      expect(readOpenIncidents()).toHaveLength(0);
    } finally {
      delete process.env.UAP_PIR_OFF;
    }
  });
});
