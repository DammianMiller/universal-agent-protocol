import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireDeliverLock } from '../../src/cli/deliver.js';
import { setDescriptorFsPlatformForTests } from '../../src/delivery/descriptor-fs-platform.js';
import {
  setDescriptorRemoveBarriersForTests,
  type DescriptorRemoveBarrierPhase,
} from '../../src/delivery/descriptor-fs-test-hooks.js';

const waitArray = new Int32Array(new SharedArrayBuffer(4));
const args = process.argv.slice(2);
const [root, registry, directory, rawPhase, platform] = args;
if (!root || !registry || !directory || !rawPhase || !platform) {
  throw new Error('usage: worker <root> <registry> <barrier-dir> <phase> <platform>');
}
if (rawPhase !== 'before-open' && rawPhase !== 'before-unlink') {
  throw new Error(`unknown remove barrier phase: ${rawPhase}`);
}
const phase: DescriptorRemoveBarrierPhase = rawPhase;
mkdirSync(directory, { recursive: true });
process.env.UAP_ACTIVE_RUNS_DIR = registry;
delete process.env.UAP_DELIVER_NO_LOCK;
setDescriptorFsPlatformForTests(platform === 'darwin' ? 'darwin' : 'linux');
setDescriptorRemoveBarriersForTests([{ directory, relativePath: '.uap/deliver.lock', phase }]);

function waitForFile(path: string): void {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path) && Date.now() < deadline) {
    Atomics.wait(waitArray, 0, 0, 5);
  }
  if (!existsSync(path)) throw new Error(`worker timed out waiting for ${path}`);
}

const release = acquireDeliverLock(root);
const acquired = release !== null;
writeFileSync(join(directory, `result-${process.pid}.json`), JSON.stringify({ pid: process.pid, acquired }));
if (release) {
  waitForFile(join(directory, `release-${process.pid}`));
  release();
}
writeFileSync(join(directory, `finished-${process.pid}`), 'finished');
