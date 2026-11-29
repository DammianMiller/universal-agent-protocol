/**
 * The create-release job's version extraction must be fail-loud.
 *
 * The original one-liner nested escaped double quotes inside single quotes
 * ('require(\"./package.json\")...'). node received invalid JS, the $( )
 * swallowed the error, and the step "succeeded" with VERSION empty — the
 * tag check then queried the bare refs/tags/v refspec, which matches the
 * junk `v` tag (2026-10-09), so EVERY release was skipped as "already
 * existing". The v2.41.0 through v2.43.1 master pushes all no-oped this
 * way and shipped nothing until they were published by hand.
 *
 * These tests pin the properties that made that failure mode possible:
 * the extraction line must be shell-flat (no quote nesting), the step must
 * refuse to continue on an empty result, and the command it embeds must
 * actually return the version.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

const WORKFLOW = join(process.cwd(), '.github', 'workflows', 'deploy-verify.yml');

function getPackageVersion(): string {
  return (JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as { version: string }).version;
}

describe('create-release: version extraction is fail-loud', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');

  it('extracts the version with flat shell quoting (no escaped-quote nesting)', () => {
    // The broken one-liner had require(\" ... \") inside single quotes: node
    // got invalid JS, $( ) swallowed it, VERSION came out empty.
    expect(yml).not.toContain('require(\\"./package.json\\")');
    // The replacement command, verbatim.
    expect(yml).toContain("VERSION=$(node -p \"require('./package.json').version\")");
  });

  it('refuses to continue when the extraction yields nothing', () => {
    // Without this guard an empty VERSION made the tag check degrade to the
    // bare refs/tags/v refspec — which matches the junk `v` tag — and every
    // release then "already existed".
    expect(yml).toContain('if [ -z "$VERSION" ]; then');
    expect(yml).toMatch(/::error::package\.json version extraction failed/);
    expect(yml).toMatch(/echo "VERSION=\$VERSION" >> \$GITHUB_OUTPUT/);
  });

  it('the embedded extraction command returns the real version', () => {
    // Behavioural: run the exact command the workflow embeds and compare
    // with package.json — proves the quoting is valid for node, not just
    // textually different.
    const out = execFileSync('node', ['-p', "require('./package.json').version"], {
      encoding: 'utf8',
    }).trim();
    expect(out).toBe(getPackageVersion());
    expect(out).not.toBe('');
  });
});

describe('create-release: gate on RELEASE existence, not tag existence', () => {
  const yml = readFileSync(WORKFLOW, 'utf8');

  it('the release step skips only when the RELEASE already exists', () => {
    // version:patch tags on the feature branch BEFORE the PR merges, so the
    // tag ALWAYS exists by the time this master job runs — the old tag-only
    // gate skipped every release of the worktree flow (measured 2026-11-29:
    // v2.93.17/19/20/22/23 all needed hand-created releases).
    expect(yml).toContain('if: steps.check_tag.outputs.release_exists != \'true\'');
    expect(yml).toContain('gh release view "v${{ env.VERSION }}"');
    // The old tag-gated condition must be gone from the release step.
    expect(yml).not.toContain("if: steps.check_tag.outputs.exists == 'false'");
  });

  it('the check step authenticates gh (token in step env) and reports both outputs', () => {
    // `gh release view` without a token fails = release_exists=false even
    // when the release exists = duplicate-release attempts on every push.
    expect(yml).toMatch(/Check tag and release state[\s\S]*?GH_TOKEN: \$\{\{ secrets\.GITHUB_TOKEN \}\}/);
    expect(yml).toContain('echo "release_exists=true" >> $GITHUB_OUTPUT');
    expect(yml).toContain('echo "release_exists=false" >> $GITHUB_OUTPUT');
  });

  it('still asks the remote (ls-remote) for tag existence — no shallow-checkout rev-parse', () => {
    // Regression guard for the v2.41.0 class: the shallow checkout mis-
    // resolved a bare version string and skipped the release.
    expect(yml).toContain('git ls-remote --tags origin');
  });
});
