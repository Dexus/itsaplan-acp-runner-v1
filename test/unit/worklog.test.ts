import { describe, expect, it } from 'bun:test';
import {
  localDateString,
  WORKLOG_NOTE_MAX_CHARS,
  worklogEntry,
  type WorklogFacts,
} from '../../src/report/worklog.js';

function facts(overrides: Partial<WorklogFacts> = {}): WorklogFacts {
  return {
    runId: 'run_101',
    agent: 'claude',
    status: 'success',
    startedAt: 1_000,
    endedAt: 2_000,
    ...overrides,
  };
}

describe('worklogEntry', () => {
  it('rounds elapsed time up to whole minutes, never below one', () => {
    expect(worklogEntry(facts({ startedAt: 1_000, endedAt: 1_000 })).minutes).toBe(1); // zero elapsed
    expect(worklogEntry(facts({ startedAt: 0, endedAt: 30_000 })).minutes).toBe(1); // 30s
    expect(worklogEntry(facts({ startedAt: 0, endedAt: 60_000 })).minutes).toBe(1); // exactly 1m
    expect(worklogEntry(facts({ startedAt: 0, endedAt: 60_001 })).minutes).toBe(2); // 1m + 1ms
    expect(worklogEntry(facts({ startedAt: 0, endedAt: 90_000 })).minutes).toBe(2); // 1.5m
    expect(worklogEntry(facts({ startedAt: 0, endedAt: 7 * 60_000 + 5_000 })).minutes).toBe(8);
  });

  it('uses one minute when the run never started', () => {
    expect(worklogEntry(facts({ startedAt: null, endedAt: 5_000_000 })).minutes).toBe(1);
  });

  it('derives spentOn from the local calendar date of the run end', () => {
    // 2026-11-29 01:30 local time in a fixed offset zone.
    const at = new Date('2026-11-29T01:30:00').getTime();
    expect(worklogEntry(facts({ startedAt: at - 60_000, endedAt: at })).spentOn).toBe(
      localDateString(at),
    );
    expect(localDateString(new Date('2026-01-02T00:00:00').getTime())).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(localDateString(new Date('2026-12-31T23:59:59').getTime())).toBe('2026-12-31');
  });

  it('labels the note with the agent, run id, and status', () => {
    expect(worklogEntry(facts()).note).toBe('itsaplan-acp: claude run run_101 (success)');
    expect(worklogEntry(facts({ status: 'failed' })).note).toBe('itsaplan-acp: claude run run_101 (failed)');
    expect(worklogEntry(facts({ status: 'canceled', agent: 'codex' })).note).toBe(
      'itsaplan-acp: codex run run_101 (canceled)',
    );
  });

  it('clamps the note to the server limit', () => {
    const entry = worklogEntry(facts({ runId: 'x'.repeat(600), agent: 'a'.repeat(80) }));
    expect(entry.note.length).toBeLessThanOrEqual(WORKLOG_NOTE_MAX_CHARS + 1);
    expect(entry.note.endsWith('…')).toBe(true);
  });
});
