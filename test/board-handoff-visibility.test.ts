import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { CoordinationService } from '../src/coordination/service.js';
import { CoordinationDatabase } from '../src/coordination/database.js';
import { boardHandoffSection } from '../src/cli/coord.js';
import { existsSync, unlinkSync, mkdirSync } from 'fs';
import { join } from 'path';

const TEST_DB_DIR = '.uap-test-coord';
const TEST_DB_PATH = join(TEST_DB_DIR, 'coordination.db');

describe('board handoff visibility (task list / agent status bridge)', () => {
  let service: CoordinationService;

  beforeEach(() => {
    CoordinationDatabase.resetInstance();
    for (const suffix of ['', '-wal', '-shm']) {
      const p = TEST_DB_PATH + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
    if (!existsSync(TEST_DB_DIR)) mkdirSync(TEST_DB_DIR, { recursive: true });
    service = new CoordinationService({ dbPath: TEST_DB_PATH });
  });

  afterEach(() => {
    CoordinationDatabase.resetInstance();
    for (const suffix of ['', '-wal', '-shm']) {
      const p = TEST_DB_PATH + suffix;
      if (existsSync(p)) unlinkSync(p);
    }
  });

  describe('handoffDigest', () => {
    it('surfaces handoff posts and excludes other board kinds', () => {
      service.postBoard('alice', 'note that should not appear in the digest', 'note');
      service.postBoard('bob', 'HANDOFF: correct main to the cleaned tip', 'handoff');

      const digest = service.handoffDigest();
      expect(digest).toContain('HANDOFF: correct main to the cleaned tip');
      expect(digest).toContain('bob');
      expect(digest).not.toContain('note that should not appear');
    });

    it('returns an empty string when the board has no handoffs', () => {
      service.postBoard('alice', 'just a note', 'note');
      service.postBoard('carol', 'a dead end we hit', 'dead-end');

      expect(service.handoffDigest()).toBe('');
    });

    it('shows only the first line and truncates very long text', () => {
      const longFirstLine = 'x'.repeat(200);
      service.postBoard('dave', `${longFirstLine}\nsecond line must not appear`, 'handoff');

      const digest = service.handoffDigest();
      expect(digest).toContain('...');
      expect(digest).not.toContain('second line must not appear');
      expect(digest.length).toBeLessThan(250);
    });

    it('lists oldest-first so the newest handoff reads last', () => {
      service.postBoard('alice', 'first handoff', 'handoff');
      service.postBoard('bob', 'second handoff', 'handoff');

      const digest = service.handoffDigest();
      expect(digest.indexOf('first handoff')).toBeLessThan(digest.indexOf('second handoff'));
    });
  });

  describe('boardHandoffSection (CLI section)', () => {
    it('renders the section with a header when handoffs exist', () => {
      service.postBoard('liaison', 'HANDOFF to the remediation agent: fix main', 'handoff');

      const section = boardHandoffSection({}, service);
      expect(section).toContain('Board handoffs');
      expect(section).toContain('HANDOFF to the remediation agent: fix main');
    });

    it('renders nothing without handoffs, and honours the --no-board opt-out', () => {
      expect(boardHandoffSection({}, service)).toBe('');
      service.postBoard('liaison', 'HANDOFF: something needs doing', 'handoff');
      expect(boardHandoffSection({ noBoard: true }, service)).toBe('');
    });
  });
});
