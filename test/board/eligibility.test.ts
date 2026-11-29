import { afterEach, describe, expect, it } from 'bun:test';
import type { BoardIntakeConfig } from '../../src/config/schema.js';
import {
  FAILED_RETRY_DELAY_MS,
  PRIORITY_ORDER,
  compareBoardIssues,
  dedupeBoardIssues,
  dedupeIssue,
  isEligible,
  orderBoardIssues,
  priorityRank,
  readBoardAssignee,
  stateHash,
} from '../../src/intake/eligibility.js';
import type { DedupeContext } from '../../src/intake/eligibility.js';
import { Ledger } from '../../src/ledger/db.js';

const ledgers: Ledger[] = [];

afterEach(() => {
  for (const ledger of ledgers.splice(0)) {
    ledger.close();
  }
});

function makeLedger(): Ledger {
  const ledger = new Ledger(':memory:');
  ledgers.push(ledger);
  return ledger;
}

function boardConfig(overrides: Partial<BoardIntakeConfig> & { assignee?: unknown } = {}) {
  return {
    enabled: true,
    columns: ['To Do'],
    labels: ['agent'],
    intervalMs: 30_000,
    ...overrides,
  };
}

const NOW = 1_000_000_000_000;

function dedupeContext(ledger: Ledger, overrides: Partial<DedupeContext> = {}): DedupeContext {
  return { ledger, instanceName: 'work', project: 'APP', now: NOW, ...overrides };
}

const scanned = { id: 1, identifier: 'APP-1', columnId: '3', updatedAt: '2026-11-01T10:00:00Z' };

describe('readBoardAssignee', () => {
  it('reads the optional assignee structurally from the board config', () => {
    expect(readBoardAssignee(boardConfig())).toBeUndefined();
    expect(readBoardAssignee(boardConfig({ assignee: '' }))).toBeUndefined();
    expect(readBoardAssignee(boardConfig({ assignee: null }))).toBeUndefined();
    expect(readBoardAssignee(boardConfig({ assignee: 7 }))).toBe(7);
    expect(readBoardAssignee(boardConfig({ assignee: ' 42 ' }))).toBe('42');
  });
});

describe('isEligible', () => {
  const context = { columnIds: new Set(['1']), labelIds: new Set(['10']), assignee: 7 };

  it('requires the column to be configured', () => {
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: 7 }, context)).toBe(true);
    expect(isEligible({ columnId: 2, labelIds: [10], assigneeUserId: 7 }, context)).toBe(false);
    expect(isEligible({ labelIds: [10], assigneeUserId: 7 }, context)).toBe(false);
  });

  it('requires one configured label only when labels are configured', () => {
    expect(isEligible({ columnId: 1, labelIds: [11, 10], assigneeUserId: 7 }, context)).toBe(true);
    expect(isEligible({ columnId: 1, labelIds: [11], assigneeUserId: 7 }, context)).toBe(false);
    expect(isEligible({ columnId: 1, assigneeUserId: 7 }, context)).toBe(false);
    expect(isEligible({ columnId: 1, labelIds: [11] }, { columnIds: new Set(['1']), labelIds: new Set<string>() })).toBe(
      true,
    );
  });

  it('matches the assignee or the delegate', () => {
    expect(isEligible({ columnId: 1, labelIds: [10], delegateUserId: 7 }, context)).toBe(true);
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: 8 }, context)).toBe(false);
    expect(isEligible({ columnId: 1, labelIds: [10] }, context)).toBe(false);
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: '7' }, context)).toBe(true);
  });
});

describe('delegation-first eligibility (agentUserIds)', () => {
  const base = { columnIds: new Set<string>(['1']), labelIds: new Set<string>() };

  it('accepts an issue assigned or delegated to a configured agent', () => {
    const context = { ...base, agentUserIds: new Set(['u-a', 'u-b']) };
    expect(isEligible({ columnId: 1, assigneeUserId: 'u-a' }, context)).toBe(true);
    expect(isEligible({ columnId: 1, delegateUserId: 'u-b' }, context)).toBe(true);
  });

  it('rejects unassigned issues and foreign users', () => {
    const context = { ...base, agentUserIds: new Set(['u-a']) };
    expect(isEligible({ columnId: 1 }, context)).toBe(false);
    expect(isEligible({ columnId: 1, assigneeUserId: 'someone-else' }, context)).toBe(false);
    expect(isEligible({ columnId: 1, delegateUserId: 'someone-else' }, context)).toBe(false);
  });

  it('an empty identity set makes nothing eligible (safe default)', () => {
    const context = { ...base, agentUserIds: new Set<string>() };
    expect(isEligible({ columnId: 1, assigneeUserId: 'u-a' }, context)).toBe(false);
    expect(isEligible({ columnId: 1 }, context)).toBe(false);
  });

  it('stacks with an explicit assignee filter and column/label filters', () => {
    const context = {
      columnIds: new Set(['1']),
      labelIds: new Set(['10']),
      assignee: 7,
      agentUserIds: new Set(['u-a']),
    };
    // Assigned to the explicit assignee AND delegated to a configured agent.
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: 7, delegateUserId: 'u-a' }, context)).toBe(true);
    // Explicit assignee matches but the issue is not delegated to an agent.
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: 7 }, context)).toBe(false);
    // Delegated to the agent but the explicit assignee filter rejects it.
    expect(isEligible({ columnId: 1, labelIds: [10], assigneeUserId: 'u-a' }, context)).toBe(false);
  });

  it('no agentUserIds keeps the pre-delegation behavior', () => {
    const context = { ...base };
    expect(isEligible({ columnId: 1 }, context)).toBe(true);
    expect(isEligible({ columnId: 1, assigneeUserId: 'anyone' }, context)).toBe(true);
  });
});

describe('stateHash', () => {
  it('is `${columnId}:${updatedAt}`', () => {
    expect(stateHash({ columnId: 3, updatedAt: '2026-01-01T00:00:00Z' })).toBe('3:2026-01-01T00:00:00Z');
    expect(stateHash({ columnId: 'c1', updatedAt: 'x' })).toBe('c1:x');
    expect(stateHash({})).toBe(':');
  });
});

describe('dedupeIssue', () => {
  it('is eligible when the ledger has no issue row', () => {
    const ledger = makeLedger();
    const decision = dedupeIssue(scanned, dedupeContext(ledger));
    expect(decision).toEqual({ eligible: true, reason: 'new', issueRef: 'work/APP:1' });
  });

  it('skips when the hash is unchanged and the last run succeeded', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({
      projectRef: 'work/APP',
      issueId: 1,
      identifier: 'APP-1',
      stateHash: stateHash(scanned),
    });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'success',
    });

    const decision = dedupeIssue(scanned, dedupeContext(ledger));
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toBe('unchanged');
  });

  it('skips when the hash is unchanged and the last run is running', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: stateHash(scanned) });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'running',
    });

    expect(dedupeIssue(scanned, dedupeContext(ledger)).reason).toBe('unchanged');
  });

  it('skips when the hash is unchanged and no run exists', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: stateHash(scanned) });

    expect(dedupeIssue(scanned, dedupeContext(ledger)).reason).toBe('no-runs');
  });

  it('is eligible when no hash was recorded and nothing ran (a dropped claim restored to no baseline)', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1' });

    expect(dedupeIssue(scanned, dedupeContext(ledger))).toMatchObject({ eligible: true, reason: 'changed' });
  });

  it('does not re-claim a queue-run issue with no recorded hash after its success', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1' });
    ledger.createRun({
      id: 'q-work-run_1',
      issueRef: 'work/APP:1',
      source: 'queue',
      trigger: 'queue',
      agent: 'claude',
      status: 'success',
    });

    expect(dedupeIssue(scanned, dedupeContext(ledger)).reason).toBe('unchanged');
  });

  it('is eligible when the hash changed', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({
      projectRef: 'work/APP',
      issueId: 1,
      identifier: 'APP-1',
      stateHash: '2:old',
    });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'success',
    });

    const decision = dedupeIssue(scanned, dedupeContext(ledger));
    expect(decision.eligible).toBe(true);
    expect(decision.reason).toBe('changed');
  });

  it('retries a failed run only after the retry delay', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: stateHash(scanned) });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'failed',
    });

    // A fresh failure is skipped.
    ledger.updateRun('run_1', { endedAt: NOW - 5 * 60_000 });
    expect(dedupeIssue(scanned, dedupeContext(ledger)).reason).toBe('failed-recent');

    // A failure older than 15 minutes re-arms the issue.
    ledger.updateRun('run_1', { endedAt: NOW - FAILED_RETRY_DELAY_MS });
    const decision = dedupeIssue(scanned, dedupeContext(ledger));
    expect(decision.eligible).toBe(true);
    expect(decision.reason).toBe('retry-failed');

    // The delay is configurable.
    ledger.updateRun('run_1', { endedAt: NOW - 60_000 });
    expect(dedupeIssue(scanned, dedupeContext(ledger, { failedRetryMs: 30_000 })).reason).toBe('retry-failed');
  });

  it('skips a canceled last run with an unchanged hash', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: stateHash(scanned) });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'canceled',
    });

    expect(dedupeIssue(scanned, dedupeContext(ledger)).reason).toBe('canceled');
  });

  it('returns not-eligible, not an error, while an issue lease is active', () => {
    const ledger = makeLedger();
    ledger.acquireLease('issue:work/APP:1', 'run_other', { now: NOW, ttlMs: 60_000 });

    // Even a changed hash does not claim a leased issue.
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: '2:old' });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'success',
    });

    const decision = dedupeIssue(scanned, dedupeContext(ledger));
    expect(decision.eligible).toBe(false);
    expect(decision.reason).toBe('lease');
    expect(decision.lease).toMatchObject({ resource: 'issue:work/APP:1', runId: 'run_other' });
  });

  it('ignores an expired lease', () => {
    const ledger = makeLedger();
    ledger.acquireLease('issue:work/APP:1', 'run_other', { now: NOW, ttlMs: 60_000 });

    const decision = dedupeIssue(scanned, dedupeContext(ledger, { now: NOW + 61_000 }));
    expect(decision.eligible).toBe(true);
    expect(decision.reason).toBe('new');
  });

  it('dedupes a batch and reports skipped reasons', () => {
    const ledger = makeLedger();
    ledger.upsertIssue({ projectRef: 'work/APP', issueId: 1, identifier: 'APP-1', stateHash: stateHash(scanned) });
    ledger.createRun({
      id: 'run_1',
      issueRef: 'work/APP:1',
      source: 'board',
      trigger: 'test',
      agent: 'claude',
      status: 'success',
    });

    const batch = dedupeBoardIssues(
      [
        scanned,
        { id: 2, identifier: 'APP-2', columnId: '3', updatedAt: '2026-11-01T11:00:00Z' },
      ],
      dedupeContext(ledger),
    );

    expect(batch.eligible.map((entry) => entry.issue.identifier)).toEqual(['APP-2']);
    expect(batch.eligible[0]?.issueRef).toBe('work/APP:2');
    expect(batch.skipped).toEqual([
      { issue: scanned, issueRef: 'work/APP:1', reason: 'unchanged' },
    ]);
  });
});

describe('ordering', () => {
  it('ranks priorities urgent, high, normal, low; unknown shares normal', () => {
    expect(PRIORITY_ORDER).toEqual(['urgent', 'high', 'normal', 'low']);
    expect(priorityRank('urgent')).toBe(0);
    expect(priorityRank('HIGH')).toBe(1);
    expect(priorityRank('Normal')).toBe(2);
    expect(priorityRank('low')).toBe(3);
    expect(priorityRank('weird')).toBe(2);
    expect(priorityRank(undefined)).toBe(2);
    expect(priorityRank(3)).toBe(2);
  });

  it('orders by priority, then oldest updatedAt, then identifier', () => {
    const issues = [
      { identifier: 'APP-3', priority: 'normal', updatedAt: '2026-01-03T00:00:00Z' },
      { identifier: 'APP-1', priority: 'low', updatedAt: '2026-01-01T00:00:00Z' },
      { identifier: 'APP-9', priority: 'urgent', updatedAt: '2026-01-05T00:00:00Z' },
      { identifier: 'APP-2', priority: 'high', updatedAt: '2026-01-02T00:00:00Z' },
      { identifier: 'APP-8', priority: 'urgent', updatedAt: '2026-01-04T00:00:00Z' },
      { identifier: 'APP-7', priority: 'urgent', updatedAt: '2026-01-04T00:00:00Z' },
      { identifier: 'APP-0', priority: 'weird', updatedAt: '2026-01-06T00:00:00Z' },
    ];

    expect(orderBoardIssues(issues).map((issue) => issue.identifier)).toEqual([
      'APP-7',
      'APP-8',
      'APP-9',
      'APP-2',
      'APP-3',
      'APP-0',
      'APP-1',
    ]);
  });

  it('treats a missing or unparsable updatedAt as oldest', () => {
    const issues = [
      { identifier: 'APP-2', priority: 'normal', updatedAt: '2026-01-02T00:00:00Z' },
      { identifier: 'APP-1', priority: 'normal', updatedAt: 'not-a-date' },
    ];
    expect(orderBoardIssues(issues).map((issue) => issue.identifier)).toEqual(['APP-1', 'APP-2']);

    expect(compareBoardIssues(issues[0]!, issues[1]!)).toBeGreaterThan(0);
  });

  it('does not mutate the input array', () => {
    const issues = [
      { identifier: 'APP-2', priority: 'low' },
      { identifier: 'APP-1', priority: 'urgent' },
    ];
    const ordered = orderBoardIssues(issues);
    expect(ordered.map((issue) => issue.identifier)).toEqual(['APP-1', 'APP-2']);
    expect(issues.map((issue) => issue.identifier)).toEqual(['APP-2', 'APP-1']);
  });
});
