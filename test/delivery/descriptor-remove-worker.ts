import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteSecure, removeSecureFile } from '../../src/delivery/descriptor-fs.js';
import { setDescriptorFsPlatformForTests } from '../../src/delivery/descriptor-fs-platform.js';
import {
  setDescriptorRemoveBarriersForTests, type DescriptorRemoveBarrier,
} from '../../src/delivery/descriptor-fs-test-hooks.js';

type Scenario = 'before-unlink' | 'restore-mismatch' | 'restore-occupied' | 'restore-quarantine-substitution';
interface WorkerResult {
  error: string | null;
  quarantinePath?: string;
  restorationError?: string;
}

function resultError(caught: unknown): WorkerResult {
  const record = caught && typeof caught === 'object' ? caught as Record<string, unknown> : {};
  const restoration = record.restorationError;
  return {
    error: caught instanceof Error ? caught.message : String(caught),
    quarantinePath: typeof record.quarantinePath === 'string' ? record.quarantinePath : undefined,
    restorationError: restoration instanceof Error
      ? restoration.message
      : typeof restoration === 'string' ? restoration : undefined,
  };
}

const [root, rel, directory, platform, scenario = 'before-unlink'] = process.argv.slice(2);
if (
  !root || !rel || !directory
  || (platform !== 'linux' && platform !== 'darwin')
  || !['before-unlink', 'restore-mismatch', 'restore-occupied', 'restore-quarantine-substitution'].includes(scenario)
) {
  throw new Error('usage: descriptor-remove-worker <root> <rel> <directory> <linux|darwin> [scenario]');
}
const selectedScenario = scenario as Scenario;
setDescriptorFsPlatformForTests(platform);
const expected = atomicWriteSecure(root, rel, 'original-bytes');
const barriers: DescriptorRemoveBarrier[] = ['restore-occupied', 'restore-quarantine-substitution'].includes(selectedScenario)
  ? [
      { directory, relativePath: rel, phase: 'before-move' },
      { directory, relativePath: rel, phase: 'before-restore' },
    ]
  : [{
      directory,
      relativePath: rel,
      phase: selectedScenario === 'restore-mismatch' ? 'before-move' : 'before-unlink',
    }];
setDescriptorRemoveBarriersForTests(barriers);
let result: WorkerResult = { error: null };
try {
  removeSecureFile(root, rel, expected);
} catch (caught) {
  result = resultError(caught);
}
writeFileSync(join(directory, `result-${process.pid}.json`), JSON.stringify(result));
