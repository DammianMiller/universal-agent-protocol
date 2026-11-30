/**
 * Pi coding agent — UAP models list tests
 *
 * Pins the one-contract rule across the two surfaces that build the same
 * `uap` provider entry (src/cli/pi-models.ts for `uap hooks install -t pi`,
 * the pi section of scripts/sync-local-agent-configs.sh): the family pins,
 * display names and caps must be equal, read from the bash sources rather
 * than transcribed. Then exercises the install path itself: merge-safety
 * (foreign providers preserved), idempotence (no change => byte-identical),
 * arm-swap convergence, the hooks install/doctor wiring, and the rule that
 * the default project install loop never touches the global pi config.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  PI_PROVIDER_ID,
  buildPiUapProvider,
  installPiMcpRouter,
  installPiModelsList,
  resolvePiUapSource,
} from '../../src/cli/pi-models.js';
import { ALL_TARGETS, auditPlatform, hooksCommand } from '../../src/cli/hooks.js';

const REPO = process.cwd();

/** Parse a `: "${NAME:=value}"` default out of a bash contract file. */
function bashVar(file: string, name: string): string | null {
  const txt = readFileSync(join(REPO, file), 'utf-8');
  const m = txt.match(new RegExp(`${name}:=([^"\\n]+)`));
  // strip the `}` that closes the ${...:=...} parameter expansion
  return m ? m[1].replace(/\}$/, '') : null;
}

/** Parse a `NAME=<digits>` assignment out of the sync script body. */
function bashNum(file: string, name: string): number | null {
  const m = readFileSync(join(REPO, file), 'utf-8').match(new RegExp(`^${name}=(\\d+)`, 'm'));
  return m ? Number(m[1]) : null;
}

describe('pi models list — one contract with the Droid sync', () => {
  const source = resolvePiUapSource();
  const provider = buildPiUapProvider(source);

  it('family pins and displays equal the droid-sync contract variables', () => {
    const contract = 'scripts/lib/droid-sync-contracts.sh';
    expect(bashVar(contract, 'DROID_LOCAL_27B_PIN')).toBe(source.family27b?.id);
    expect(bashVar(contract, 'DROID_LOCAL_27B_DISPLAY')).toBe(
      provider.models.find((m) => m.id === source.family27b?.id)?.name,
    );
    expect(bashVar(contract, 'DROID_LOCAL_GEMMA_PIN')).toBe(source.gemma?.id);
    expect(bashVar(contract, 'DROID_LOCAL_GEMMA_DISPLAY')).toBe(
      provider.models.find((m) => m.id === source.gemma?.id)?.name,
    );
    expect(bashVar(contract, 'DROID_LOCAL_INKLING2_PIN')).toBe(source.inkling2?.id);
    expect(bashVar(contract, 'DROID_LOCAL_INKLING2_DISPLAY')).toBe(
      provider.models.find((m) => m.id === source.inkling2?.id)?.name,
    );
  });

  it('caps, endpoint and profile headers match the sync script doctrine', () => {
    const sync = 'scripts/sync-local-agent-configs.sh';
    expect(bashNum(sync, 'MAX_OUTPUT')).toBe(source.maxOutput);
    expect(bashNum(sync, 'GEMMA_CTX')).toBe(source.gemma?.ctx);
    expect(bashNum(sync, 'GEMMA_OUT')).toBe(source.gemma?.out);
    // the sync's pi section exists and converges the same agent-dir files
    const syncTxt = readFileSync(join(REPO, sync), 'utf-8');
    expect(syncTxt).toContain('PI_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"');
    expect(syncTxt).toContain('say "6/7  pi coding agent');
    expect(syncTxt).toContain('"UAP local stack (guardrail proxy)"');

    expect(provider.api).toBe('anthropic-messages');
    expect(provider.baseUrl).toBe('http://127.0.0.1:4000'); // ROOT: pi appends /v1/messages
    const aliasEntry = provider.models[0];
    expect(aliasEntry.id).toBe(source.alias);
    expect(aliasEntry.headers).toEqual({ 'x-uap-model-profile': source.profileName });
    // per-session cap read from the profile, never transcribed
    const qwen = JSON.parse(readFileSync(join(REPO, 'config/model-profiles/qwen38.json'), 'utf-8'));
    expect(aliasEntry.contextWindow).toBe(qwen.context_window);
    const inkProfile = JSON.parse(readFileSync(join(REPO, 'config/model-profiles/inkling2.json'), 'utf-8'));
    expect(provider.models.find((m) => m.headers?.['x-uap-model-profile'] === 'inkling2')?.contextWindow)
      .toBe(inkProfile.context_window);
    // gemma: text-only, no profile header (client-side caps, the arm's own geometry)
    const gemma = provider.models.find((m) => m.id === source.gemma?.id);
    expect(gemma?.input).toEqual(['text']);
    expect(gemma?.headers).toBeUndefined();
  });

  it('fails closed: family pins the registry does not advertise are skipped', () => {
    const stripped = { ...source, family27b: null, gemma: null, inkling2: null };
    expect(buildPiUapProvider(stripped).models).toHaveLength(1);
  });
});

describe('pi models list — agent-dir install', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uap-pi-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('converges merge-safely, idempotently, and across arm swaps', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'models.json'), JSON.stringify({
      providers: { openai: { baseUrl: 'https://api.openai.com/v1' } },
    }));
    installPiModelsList(dir);
    const first = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf-8'));
    expect(first.providers.openai).toBeDefined(); // foreign provider preserved
    expect(first.providers[PI_PROVIDER_ID].models.length).toBeGreaterThan(1);
    const bytes = readFileSync(join(dir, 'models.json'), 'utf-8');

    installPiModelsList(dir); // no change => byte-identical
    expect(readFileSync(join(dir, 'models.json'), 'utf-8')).toBe(bytes);

    installPiModelsList(dir, { ...resolvePiUapSource(), alias: 'next-arm-id' }); // arm swap
    const swapped = JSON.parse(readFileSync(join(dir, 'models.json'), 'utf-8'));
    expect(swapped.providers.openai).toBeDefined();
    expect(swapped.providers[PI_PROVIDER_ID].models[0].id).toBe('next-arm-id');
  });

  it('hooks install -t pi wires models + MCP; the project loop never touches the global dir', async () => {
    const prev = process.env.PI_CODING_AGENT_DIR;
    const proj = mkdtempSync(join(tmpdir(), 'uap-piproj-'));
    process.env.PI_CODING_AGENT_DIR = dir;
    try {
      await hooksCommand('install', { target: 'pi', projectDir: proj });
      expect(existsSync(join(dir, 'models.json'))).toBe(true);
      expect(existsSync(join(dir, 'mcp.json'))).toBe(true);
      const mcp = JSON.parse(readFileSync(join(dir, 'mcp.json'), 'utf-8'));
      expect(mcp.mcpServers[PI_PROVIDER_ID].args).toEqual(['mcp-router', 'start']);

      const row = auditPlatform(proj, 'pi');
      expect(row.tier).toBe('mcp');
      expect(row.scriptPresent).toBe(true);
      expect(row.wired).toBe(true);
      expect(ALL_TARGETS).toContain('pi');

      const fresh = mkdtempSync(join(tmpdir(), 'uap-pifresh-'));
      process.env.PI_CODING_AGENT_DIR = fresh;
      await hooksCommand('install', { projectDir: proj }); // default loop: project targets only
      expect(existsSync(join(fresh, 'models.json'))).toBe(false);
      rmSync(fresh, { recursive: true, force: true });
    } finally {
      if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prev;
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('mcp router install is merge-safe and idempotent too', () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'mcp.json'), JSON.stringify({
      mcpServers: { filesystem: { command: 'npx' } },
    }));
    expect(installPiMcpRouter(dir).changed).toBe(true);
    const first = readFileSync(join(dir, 'mcp.json'), 'utf-8');
    expect(JSON.parse(first).mcpServers.filesystem).toBeDefined();
    expect(installPiMcpRouter(dir).changed).toBe(false);
    expect(readFileSync(join(dir, 'mcp.json'), 'utf-8')).toBe(first);
  });
});
