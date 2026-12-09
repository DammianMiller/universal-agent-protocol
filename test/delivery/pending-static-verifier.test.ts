import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyPendingWeb } from '../../src/delivery/pending-web-verification.js';

describe('pending static verifier module semantics', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pending-static-verifier-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, content: string): void {
    const absolute = join(root, file);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }

  it('collects string-literal CommonJS require dependencies', () => {
    write('main.cjs', "const missing = require('./missing.cjs');\nmodule.exports = missing;\n");
    const result = verifyPendingWeb(root, ['main.cjs']);
    expect(result.passed).toBe(false);
    expect(result.errors.join('\n')).toContain("missing local module ./missing.cjs");
  });

  it('rejects a local named export with no declaration or import', () => {
    write('main.js', 'export { missing };\n');
    const result = verifyPendingWeb(root, ['main.js']);
    expect(result.passed).toBe(false);
    expect(result.errors.join('\n')).toContain("exported binding 'missing' is not declared or imported");
  });

  it('accepts a local export whose declaration appears later', () => {
    write('main.js', 'export { later };\nconst later = 1;\n');
    expect(verifyPendingWeb(root, ['main.js']).passed).toBe(true);
  });

  it('does not expose the class name as a named export for export default class', () => {
    write('dep.js', 'export default class Foo {}\n');
    write('main.js', "import { Foo } from './dep.js';\nconsole.log(Foo);\n");
    const result = verifyPendingWeb(root, ['main.js']);
    expect(result.passed).toBe(false);
    expect(result.errors.join('\n')).toContain("named 'Foo' export missing from dep.js");
  });

  it('accepts a default import from export default class', () => {
    write('dep.js', 'export default class Foo {}\n');
    write('main.js', "import Foo from './dep.js';\nconsole.log(Foo);\n");
    expect(verifyPendingWeb(root, ['main.js']).passed).toBe(true);
  });

  it('rejects import/export syntax in an inline classic HTML script', () => {
    write('index.html', '<script>export const ready = true;</script>\n');
    const result = verifyPendingWeb(root, ['index.html']);
    expect(result.passed).toBe(false);
    expect(result.errors.join('\n')).toContain('classic HTML scripts cannot contain import/export declarations');
  });

  it('rejects import/export syntax in an external classic HTML script', () => {
    write('dep.js', 'export const ready = true;\n');
    write('main.js', "import { ready } from './dep.js';\nconsole.log(ready);\n");
    write('index.html', '<script src="./main.js"></script>\n');
    const result = verifyPendingWeb(root, ['index.html']);
    expect(result.passed).toBe(false);
    expect(result.errors.join('\n')).toContain('main.js: classic HTML scripts cannot contain import/export declarations');
  });

  it('accepts the same external script when type=module', () => {
    write('dep.js', 'export const ready = true;\n');
    write('main.js', "import { ready } from './dep.js';\nconsole.log(ready);\n");
    write('index.html', '<script type="module" src="./main.js"></script>\n');
    expect(verifyPendingWeb(root, ['index.html']).passed).toBe(true);
  });

  it('counts unique modules once against the 200-file budget', () => {
    write('main.ts', "import './m0.js';\n");
    for (let i = 0; i < 100; i += 1) {
      write(`m${i}.ts`, i === 99 ? 'export const done = true;\n' : `import './m${i + 1}.js';\n`);
    }
    const result = verifyPendingWeb(root, ['main.ts']);
    expect(result.errors).toEqual([]);
    expect(result.checkedFiles).toHaveLength(101);
  });
});
