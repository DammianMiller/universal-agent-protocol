/**
 * Loss 10:C remediation — generation-time requirement contracts.
 *
 * The P6 lesson (paradigm-bench T4): fn11's own gate asserted the exact
 * no-input-death contract, yet the artifact shipped gameState=STATE_MENU on
 * load — the requirement existed only as a verification check, so the builder
 * never built for it. These tests pin the two directions of the fix:
 * declared criteria compile into build-now contracts the builder sees BEFORE
 * the first build turn, and acceptance checks with no declared criterion are
 * flagged at generation time instead of discovered at acceptance.
 */
import { describe, it, expect } from 'vitest';
import {
  compileRequirementContracts,
  formatRequirementContractBlock,
  findUndeclaredRequirements,
} from '../../src/delivery/requirement-contracts.js';

describe('compileRequirementContracts (generation-time compilation)', () => {
  it('compiles every declared criterion into a build-now contract', () => {
    const contracts = compileRequirementContracts([
      'the game starts on load with no input required',
    ]);
    expect(contracts).toHaveLength(1);
    expect(contracts[0].gate).toContain('starts on load');
    expect(contracts[0].howVerified).toContain('acceptance gate');
  });

  it('behavioral criteria get the executable-evidence clause at GENERATION time', () => {
    const contracts = compileRequirementContracts(['the UI updates when the score changes']);
    expect(contracts[0].requirement).toContain('ACCEPTANCE EVIDENCE REQUIRED');
  });

  it('already-executable criteria keep their anchor and gain no duplicate clause', () => {
    const criterion = 'vitest suite passes with exit code 0';
    const contracts = compileRequirementContracts([criterion]);
    expect(contracts[0].requirement).toBe(criterion);
  });

  it('is idempotent on already-linted criteria (marker is the idempotence guard)', () => {
    const once = compileRequirementContracts(['the UI updates when the score changes']);
    const twice = compileRequirementContracts([once[0].requirement]);
    expect(twice[0].requirement.match(/ACCEPTANCE EVIDENCE REQUIRED/g)).toHaveLength(1);
  });

  it('the formatted block tells the builder to build NOW, not verify later', () => {
    const block = formatRequirementContractBlock(
      compileRequirementContracts(['the game starts on load with no input required'])
    );
    expect(block).toContain('REQUIREMENT CONTRACTS (generation-time');
    expect(block).toContain('build these in NOW');
  });

  it('an empty criteria list renders an empty block (zero ceremony on undeclared work)', () => {
    expect(formatRequirementContractBlock([])).toBe('');
  });
});

describe('findUndeclaredRequirements (the P6 contract)', () => {
  it('flags an acceptance check no declared criterion covers', () => {
    const gaps = findUndeclaredRequirements(
      ['the game auto-starts on load with no input required'],
      ['the ship renders at the center of the screen', 'asteroids wrap around the edges']
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0].check).toContain('auto-starts');
    expect(gaps[0].bestCoverage).toBeLessThan(0.5);
  });

  it('a covered check is not flagged', () => {
    const gaps = findUndeclaredRequirements(
      ['the game auto-starts on load with no input required'],
      ['the game auto-starts on load with no input required (start screen skipped)']
    );
    expect(gaps).toHaveLength(0);
  });

  it('both empty inputs yield no gaps', () => {
    expect(findUndeclaredRequirements([], [])).toEqual([]);
  });
});
