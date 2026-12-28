import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { installSystemdUserServices } from '../../src/cli/systemd-services.js';
import {
  ensureEmbedServiceRunning,
  resolveEmbedBinary,
  resolveEmbedModel,
} from '../../src/cli/embed-service.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe('installSystemdUserServices', () => {
  it('creates launcher scripts, unit files, and env files', async () => {
    const projectDir = makeTempDir('uap-systemd-project-');
    const homeDir = makeTempDir('uap-systemd-home-');

    const result = await installSystemdUserServices(projectDir, {
      homeDir,
      startServices: false,
    });

    expect(result.installed.length).toBeGreaterThanOrEqual(6);
    expect(result.userServiceDir).toBe(join(homeDir, '.config', 'systemd', 'user'));
    expect(result.envDir).toBe(join(homeDir, '.config', 'uap'));

    const proxyService = readFileSync(
      join(homeDir, '.config', 'systemd', 'user', 'uap-anthropic-proxy.service'),
      'utf-8'
    );
    const llamaService = readFileSync(
      join(homeDir, '.config', 'systemd', 'user', 'uap-llama-server.service'),
      'utf-8'
    );

    expect(proxyService).toContain('ExecStart=' + join(projectDir, 'scripts/run-anthropic-proxy-continuity.sh'));
    expect(llamaService).toContain('ExecStart=' + join(projectDir, 'scripts/run-llama-server-continuity.sh'));
  });

  it('preserves existing env file values unless force is enabled', async () => {
    const projectDir = makeTempDir('uap-systemd-project-');
    const homeDir = makeTempDir('uap-systemd-home-');

    await installSystemdUserServices(projectDir, { homeDir, startServices: false });

    const proxyEnvPath = join(homeDir, '.config', 'uap', 'anthropic-proxy.env');
    writeFileSync(proxyEnvPath, 'PROXY_PORT=4999\n');

    const second = await installSystemdUserServices(projectDir, {
      homeDir,
      startServices: false,
    });
    expect(second.skipped).toContain(proxyEnvPath);
    expect(readFileSync(proxyEnvPath, 'utf-8')).toContain('PROXY_PORT=4999');

    await installSystemdUserServices(projectDir, {
      homeDir,
      force: true,
      startServices: false,
    });
    expect(readFileSync(proxyEnvPath, 'utf-8')).toContain('PROXY_PORT=4000');
  });

  it('writes an orchestrator script whose node/cli assignments evaluate to the RAW paths (regression: inner single quotes made exec exit 127)', async () => {
    const projectDir = makeTempDir('uap-systemd-project-');
    const homeDir = makeTempDir('uap-systemd-home-');

    await installSystemdUserServices(projectDir, { homeDir, startServices: false });

    const script = readFileSync(
      join(projectDir, 'scripts', 'run-orch-poll-continuity.sh'),
      'utf-8'
    );
    // The `:-` defaults must be UNQUOTED: inside a double-quoted assignment,
    // single quotes become literal characters and the exec fails with 127.
    expect(script).not.toMatch(/:-'/);

    // Functional check: bash must resolve the assignments to the exact paths.
    // Only the UAP_* assignment lines are evaluated — the script's exec line
    // must never run inside a test.
    const assignments = script.split('\n').filter((l) => l.startsWith('UAP_')).join('\n');
    const evalNode = execFileSync('bash', ['-c', assignments + '\necho "$UAP_NODE"'], { encoding: 'utf-8' });
    expect(evalNode.trim()).toBe(process.execPath);
    const evalCli = execFileSync('bash', ['-c', assignments + '\necho "$UAP_CLI"'], { encoding: 'utf-8' });
    expect(evalCli.trim()).toBe(join(projectDir, 'dist', 'bin', 'cli.js'));
  });

  it('honors the UAP_ORCH_* override variables in the orchestrator script', async () => {
    const projectDir = makeTempDir('uap-systemd-project-');
    const homeDir = makeTempDir('uap-systemd-home-');

    await installSystemdUserServices(projectDir, { homeDir, startServices: false });

    const script = readFileSync(
      join(projectDir, 'scripts', 'run-orch-poll-continuity.sh'),
      'utf-8'
    );
    const assignments = script.split('\n').filter((l) => l.startsWith('UAP_')).join('\n');
    const evalOverride = execFileSync(
      'bash',
      ['-c', `UAP_ORCH_NODE=/custom/node\n${assignments}\necho "$UAP_NODE"`],
      { encoding: 'utf-8' }
    );
    expect(evalOverride.trim()).toBe('/custom/node');
  });

  it('installs the embedding server unit, env file, launcher, and OOM drop-in', async () => {
    const projectDir = makeTempDir('uap-systemd-project-');
    const homeDir = makeTempDir('uap-systemd-home-');

    const result = await installSystemdUserServices(projectDir, {
      homeDir,
      startServices: false,
    });

    const unit = readFileSync(
      join(homeDir, '.config', 'systemd', 'user', 'uap-embed-server.service'),
      'utf-8'
    );
    const launcherPath = join(projectDir, 'scripts', 'run-embed-server-continuity.sh');
    expect(unit).toContain('ExecStart=' + launcherPath);
    expect(unit).toContain(
      'EnvironmentFile=' + join(homeDir, '.config', 'uap', 'embed-server.env')
    );
    expect(unit).toContain('WantedBy=default.target');

    // The launcher ships from the package and must be executable.
    expect(existsSync(launcherPath)).toBe(true);
    expect(statSync(launcherPath).mode & 0o111).toBeTruthy();

    // OOM protection lives in a drop-in so reinstalls never lose it.
    const dropin = readFileSync(
      join(homeDir, '.config', 'systemd', 'user', 'uap-embed-server.service.d', '10-resources.conf'),
      'utf-8'
    );
    expect(dropin).toContain('OOMScoreAdjust=-600');
    expect(dropin).toContain('MemoryMax=2G');

    expect(result.installed.some((p) => p.endsWith('embed-server.env'))).toBe(true);
  });
});

describe('ensureEmbedServiceRunning', () => {
  function fakeRun(calls: string[][]) {
    return (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === 'loginctl' && args.includes('Linger')) return 'Linger=yes\n';
      return '';
    };
  }

  it('reports not-ready WITHOUT touching systemctl when binary/model are absent', async () => {
    const homeDir = makeTempDir('uap-embed-home-');
    const calls: string[][] = [];
    const result = await ensureEmbedServiceRunning({ homeDir, run: fakeRun(calls) });
    expect(result.status).toBe('not-ready');
    expect(result.detail).toContain('UAP_EMBED_BIN');
    expect(calls.filter((c) => c[0] === 'systemctl')).toEqual([]);
  });

  it('enables and starts the unit when the env file pins a resolvable binary+model', async () => {
    const homeDir = makeTempDir('uap-embed-home-');
    const bin = join(homeDir, 'llama-server');
    const model = join(homeDir, 'nomic-embed-text-v2-moe.gguf');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
    writeFileSync(model, 'gguf\n');
    mkdirSync(join(homeDir, '.config', 'uap'), { recursive: true });
    writeFileSync(
      join(homeDir, '.config', 'uap', 'embed-server.env'),
      `UAP_EMBED_BIN=${bin}\nUAP_EMBED_MODEL=${model}\nUAP_EMBED_PORT=8081\n`
    );

    const calls: string[][] = [];
    const result = await ensureEmbedServiceRunning({ homeDir, run: fakeRun(calls) });

    expect(calls).toContainEqual(['systemctl', '--user', 'daemon-reload']);
    expect(calls).toContainEqual(['systemctl', '--user', 'enable', '--now', 'uap-embed-server.service']);
    // No server is actually listening in the test env: started-but-unhealthy.
    expect(['started', 'enabled']).toContain(result.status);
  });

  it('discovers a pinned-free binary+GGUF from the temp home (positive path)', async () => {
    const homeDir = makeTempDir('uap-embed-home-');
    const binDir = join(homeDir, '.local', 'share', 'llama-embed-server', 'llama-b9999');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, 'llama-server');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
    const modelDir = join(homeDir, 'models', 'embeddings');
    mkdirSync(modelDir, { recursive: true });
    const model = join(modelDir, 'nomic-embed-text-v2-moe.Q4_K_M.gguf');
    writeFileSync(model, 'gguf\n');

    expect(resolveEmbedBinary(homeDir, () => '')).toBe(bin);
    expect(resolveEmbedModel(homeDir)).toBe(model);

    const calls: string[][] = [];
    const result = await ensureEmbedServiceRunning({
      homeDir,
      run: (cmd, args) => {
        calls.push([cmd, ...args]);
        if (cmd === 'loginctl' && args.includes('Linger')) return 'Linger=yes\n';
        if (cmd === 'bash') return '';
        return '';
      },
    });
    expect(calls).toContainEqual(['systemctl', '--user', 'enable', '--now', 'uap-embed-server.service']);
    expect(['started', 'enabled']).toContain(result.status);
  });

  it('reports failed (never throws) when systemctl rejects the enable', async () => {
    const homeDir = makeTempDir('uap-embed-home-');
    const bin = join(homeDir, 'llama-server');
    const model = join(homeDir, 'model.gguf');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
    writeFileSync(model, 'gguf\n');
    mkdirSync(join(homeDir, '.config', 'uap'), { recursive: true });
    writeFileSync(
      join(homeDir, '.config', 'uap', 'embed-server.env'),
      `UAP_EMBED_BIN=${bin}\nUAP_EMBED_MODEL=${model}\n`
    );

    const result = await ensureEmbedServiceRunning({
      homeDir,
      run: (cmd, args) => {
        if (cmd === 'systemctl' && args.includes('enable')) throw new Error('boom');
        if (cmd === 'loginctl' && args.includes('Linger')) return 'Linger=yes\n';
        return '';
      },
    });
    expect(result.status).toBe('failed');
    expect(result.detail).toContain('boom');
  });
});
