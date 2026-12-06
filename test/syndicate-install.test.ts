import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { installCommand } from '../src/cli/syndicate-install.js';
import { connectCommand, mergePlaneEnv } from '../src/cli/connect.js';

// `uap syndicate install` — the local consumer of the plane's share bundle.
// The contract under test: deterministic install paths, sha256 receipt for
// drift checks, idempotence (second install changes 0 files), dry-run writes
// nothing, and waivers are never installable.

const BUNDLE = {
  entries: [
    { type: 'skill', key: 'skill-sec-review', payload: { content: '# Sec review\nbody', path: '.factory/skills/sec-review/SKILL.md' }, decision: { verdict: 'global' } },
    { type: 'droid', key: 'droid-reviewer', payload: { content: '---\nname: reviewer\n---\nbody', path: 'droids/reviewer.md' } },
    { type: 'policy_pack', key: 'policy-naming', payload: { content: '# Naming policy', path: 'naming.md' } },
    { type: 'policy_pack', key: 'policy-waiver', payload: { content: 'EVIL', path: 'waivers/never.md' } },
    { type: 'pattern', key: 'pattern-p1', payload: { content: '# Imported Pattern\nbody', path: 'P99_imported.md' } },
    { type: 'pattern', key: 'pattern-index', payload: { content: JSON.stringify({ patterns: [{ id: 1, file: 'P99_imported.md', title: 'Imported Pattern' }, { id: 2, file: 'P7_existing.md', title: 'Existing' }] }) } },
  ],
};

let server: Server;
let url = '';
let repo: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(BUNDLE));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  url = `http://127.0.0.1:${port}`;
  repo = mkdtempSync(join(tmpdir(), 'uap-install-'));
  mkdirSync(join(repo, '.factory', 'patterns'), { recursive: true });
  writeFileSync(join(repo, '.factory', 'patterns', 'index.json'), JSON.stringify({ patterns: [{ id: 7, file: 'P7_existing.md', title: 'Existing' }] }));
});

afterAll(() => {
  server.close();
  rmSync(repo, { recursive: true, force: true });
});

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

describe('syndicate install', () => {
  it('installs every shareable artifact at its deterministic path and records the receipt', async () => {
    await installCommand({ url, token: 'uapok_test', repo });
    expect(readFileSync(join(repo, '.factory/skills/sec-review/SKILL.md'), 'utf8')).toBe('# Sec review\nbody');
    expect(readFileSync(join(repo, '.factory/droids/reviewer.md'), 'utf8')).toContain('name: reviewer');
    expect(readFileSync(join(repo, 'policies/naming.md'), 'utf8')).toBe('# Naming policy');
    // Waivers are NEVER installable.
    expect(existsSync(join(repo, 'policies/waivers/never.md'))).toBe(false);
    const index = JSON.parse(readFileSync(join(repo, '.factory/patterns/index.json'), 'utf8'));
    expect(index.patterns.some((p: { file: string }) => p.file === 'P99_imported.md')).toBe(true);
    const receipt = JSON.parse(readFileSync(join(repo, '.uap/syndication/last-install.json'), 'utf8'));
    expect(receipt.width).toBe('global');
    const skillRow = receipt.installed.find((r: { key: string }) => r.key === 'skill-sec-review');
    expect(skillRow.sha256).toBe(sha('# Sec review\nbody'));
    expect(skillRow.action).toBe('installed');
  });

  it('is idempotent: a second install changes 0 files', async () => {
    await installCommand({ url, token: 'uapok_test', repo });
    const receipt = JSON.parse(readFileSync(join(repo, '.uap/syndication/last-install.json'), 'utf8'));
    expect(receipt.installed.filter((r: { action: string }) => r.action === 'installed').length).toBe(0);
    expect(receipt.installed.every((r: { action: string }) => r.action === 'unchanged')).toBe(true);
  });

  it('--dry-run prints without writing anything', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'uap-install-dry-'));
    try {
      await installCommand({ url, token: 'uapok_test', repo: fresh, dryRun: true });
      expect(existsSync(join(fresh, '.factory/skills/sec-review/SKILL.md'))).toBe(false);
      expect(existsSync(join(fresh, '.uap/syndication/last-install.json'))).toBe(false);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('--force overwrites matching files and records them as installed', async () => {
    await installCommand({ url, token: 'uapok_test', repo, force: true });
    const receipt = JSON.parse(readFileSync(join(repo, '.uap/syndication/last-install.json'), 'utf8'));
    expect(receipt.installed.some((r: { action: string }) => r.action === 'installed')).toBe(true);
  });

  it('the pattern index merges (union by file) instead of clobbering local entries', async () => {
    const fresh = mkdtempSync(join(tmpdir(), 'uap-install-idx-'));
    mkdirSync(join(fresh, '.factory', 'patterns'), { recursive: true });
    writeFileSync(
      join(fresh, '.factory/patterns/index.json'),
      JSON.stringify({ patterns: [{ id: 5, file: 'P7_existing.md', title: 'Existing' }] }),
    );
    try {
      await installCommand({ url, token: 'uapok_test', repo: fresh });
      const index = JSON.parse(readFileSync(join(fresh, '.factory/patterns/index.json'), 'utf8'));
      const files = index.patterns.map((p: { file: string }) => p.file);
      // local entry kept, incoming entries added once, no duplicates
      expect(files.filter((f: string) => f === 'P7_existing.md').length).toBe(1);
      expect(files).toContain('P99_imported.md');
      await installCommand({ url, token: 'uapok_test', repo: fresh });
      const receipt = JSON.parse(readFileSync(join(fresh, '.uap/syndication/last-install.json'), 'utf8'));
      const idxRow = receipt.installed.find((r: { key: string }) => r.key === 'pattern-index');
      expect(idxRow.action).toBe('unchanged');
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe('uap connect', () => {
  it('merges plane.env preserving unknown lines, and verifies the key against whoami', async () => {
    const who = createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.headers.authorization === 'Bearer uapok_good') {
        res.end(JSON.stringify({ scope: 'agent', agent: 'acme', capabilities: ['syndication:read'] }));
      } else {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'invalid token' }));
      }
    });
    await new Promise<void>((r) => who.listen(0, '127.0.0.1', () => r()));
    const wurl = `http://127.0.0.1:${(who.address() as { port: number }).port}`;
    const fresh = mkdtempSync(join(tmpdir(), 'uap-connect-'));
    try {
      expect(mergePlaneEnv('UAP_PLANE_URL=https://old\nCUSTOM=yes\n', { UAP_PLANE_URL: wurl, UAP_PLANE_TOKEN: 'uapok_good' }))
        .toContain('CUSTOM=yes');
      await connectCommand({ url: wurl, orgKey: 'uapok_good', repo: fresh });
      const env = readFileSync(join(fresh, '.uap/plane.env'), 'utf8');
      expect(env).toContain(`UAP_PLANE_URL=${wurl}`);
      expect(env).toContain('UAP_PLANE_TOKEN=uapok_good');
      process.exitCode = 0;
    } finally {
      who.close();
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it('fails loudly when the plane rejects the key', async () => {
    const who = createServer((_req, res) => {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'invalid token' }));
    });
    await new Promise<void>((r) => who.listen(0, '127.0.0.1', () => r()));
    const fresh = mkdtempSync(join(tmpdir(), 'uap-connect-bad-'));
    try {
      await connectCommand({ url: `http://127.0.0.1:${(who.address() as { port: number }).port}`, orgKey: 'uapok_bad', repo: fresh });
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    } finally {
      who.close();
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});
