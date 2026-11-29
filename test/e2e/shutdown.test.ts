import { vi } from 'vitest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Scheduler } from '../../src/intake/scheduler.js';
import { WorkspaceManager } from '../../src/workspace/worktree.js';
import { FakeItsaplanServer, type BoardIssueSpec } from './server.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

/**
 * Shutdown semantics: the final result still reaches the server after
 * `stop()` (its own bounded deadline, not the aborted claim signal), a board
 * claim dropped at shutdown is deleted so the next scan re-runs it, and a
 * crash between run start and the report fails the run instead of leaving
 * the row `running` with the issue lease held.
 */
type IssueLeaseMethod = { acquireIssueLease(...args: unknown[]): Promise<boolean> };

describe('e2e shutdown semantics', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await harness?.cleanup();
    server.queueResults.clear();
    server.comments.clear();
    server.requests.length = 0;
  });

  it('delivers the canceled result to the server after stop()', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
    });
    server.enqueueRun({ id: 'run_610', issueId: 1, issueIdentifier: 'APP-1' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_610'),
      30_000,
      50,
    );

    scheduler.stop();
    await done;

    // The claim signal is aborted here; the final report must still land.
    const result = server.queueResults.get('run_610');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('failed');
    expect(result!['error']).toBe('canceled');
    expect(harness.ledger.getRun('q-work-run_610')?.status).toBe('canceled');
  });

  it('deletes a board claim dropped at shutdown so the next scan re-runs it', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, board: true },
      columns: ['To Do'],
      labels: [],
      boardIntervalMs: 50,
      agentEnv: { FAKE_ACP_MODE: 'slow' },
      anyAssignee: true,
    });
    // The queue slow run takes the agent's only slot first.
    server.enqueueRun({ id: 'run_620', issueId: 8, issueIdentifier: 'APP-8' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_620'),
      30_000,
      50,
    );

    // Now the board claims a second issue; it parks on the busy gate.
    const boardIssue: BoardIssueSpec = {
      id: 9,
      identifier: 'APP-9',
      title: 'Claimed while the slot is busy',
      columnId: 'col-1',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    server.setBoardIssues([boardIssue]);
    const boardRowId = await waitFor(() => {
      const rows = harness.ledger.listRuns({ source: 'board', limit: 5 });
      return rows.length === 1 ? rows[0]!.id : null;
    }, 30_000, 50);

    scheduler.stop();
    await done;

    // The dropped claim left no canceled row behind: dedupe would skip the
    // issue forever. The pending row is gone, so the next scan re-runs it.
    expect(harness.ledger.getRun(boardRowId!)).toBeNull();
    expect(harness.ledger.listRuns({ source: 'board', limit: 5 })).toHaveLength(0);
    expect(harness.ledger.leases.get('issue:work/APP:9')).toBeNull();
    // The slow queue run was canceled and still reported.
    expect(server.queueResults.get('run_620')!['error']).toBe('canceled');

    // A second scan claims the dropped issue again: its restored state hash
    // differs from the issue's, so dedupe no longer reads it as unchanged.
    const second = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const secondDone = second.run();
    await waitFor(() => harness.ledger.listRuns({ source: 'board', limit: 5 }).length === 1, 30_000, 50);
    second.stop();
    await secondDone;
    expect(harness.ledger.listRuns({ source: 'board', limit: 5 }).map((run) => run.issueRef)).toEqual([
      'work/APP:9',
    ]);
  });

  it('releases a claim whose processing throws before the run starts, and frees its lease', async () => {
    // The issue lease is taken, then processing throws before the run starts.
    const real = (Scheduler.prototype as unknown as IssueLeaseMethod).acquireIssueLease;
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockImplementationOnce(
      async function (this: unknown, ...args: unknown[]) {
        await real.apply(this, args);
        throw new Error('processing exploded before start');
      },
    );

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_640', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    expect(harness.ledger.getRun('q-work-run_640')).toBeNull();
    expect(harness.ledger.leases.get('issue:work/APP:21')).toBeNull();
  });

  it('drops a queue claim on a busy issue without leaving a pending row', async () => {
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockResolvedValueOnce(false);

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_641', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    // No phantom pending row: status, latest run and the attempt count agree.
    expect(harness.ledger.getRun('q-work-run_641')).toBeNull();
    expect(harness.ledger.listRuns({ status: 'pending' })).toHaveLength(0);
    expect(harness.ledger.latestRunFor('work/APP:21')).toBeNull();
    expect(harness.ledger.countRunsFor('work/APP:21')).toBe(0);
  });

  it('keeps a live run row and its cancel request when a duplicate claim is dropped', async () => {
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockResolvedValueOnce(false);

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    // The first attempt of this run id is live and holds the issue lease.
    harness.ledger.acquireLease('issue:work/APP:21', 'q-work-run_642');
    harness.ledger.createRun({
      id: 'q-work-run_642',
      issueRef: 'work/APP:21',
      source: 'queue',
      trigger: 'queue',
      agent: 'claude',
      status: 'running',
    });
    harness.ledger.updateRun('q-work-run_642', { error: 'earlier failure' });
    harness.ledger.markCancelRequested('q-work-run_642');
    server.enqueueRun({ id: 'run_642', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    const row = harness.ledger.getRun('q-work-run_642');
    expect(row?.status).toBe('running');
    expect(row?.cancelRequested).toBe(true);
    expect(row?.error).toBe('earlier failure');
  });

  it('reconciles more than 1000 orphaned pending runs at startup', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    for (let index = 0; index < 1001; index += 1) {
      harness.ledger.createRun({
        id: `q-work-orphan_${index}`,
        issueRef: `work/APP:${1000 + index}`,
        source: 'queue',
        trigger: 'queue',
        agent: 'claude',
        status: 'pending',
      });
    }

    const recovered = harness.buildScheduler().recover();

    expect(recovered.pendingMarkedFailed).toBe(1001);
    expect(harness.ledger.listRuns({ status: 'pending' })).toHaveLength(0);
  });

  it('counts every prior run of an issue past 1000 when numbering a new attempt', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    for (let index = 0; index < 1001; index += 1) {
      harness.ledger.createRun({
        id: `q-work-history_${index}`,
        issueRef: 'work/APP:22',
        source: 'queue',
        trigger: 'queue',
        agent: 'claude',
        status: 'failed',
      });
    }
    // Chat claims carry no attempt number, so the scheduler computes it.
    const scheduler = harness.buildScheduler() as unknown as { ensureRunRow(...args: unknown[]): { attempt: number } };
    const row = scheduler.ensureRunRow(
      { agentName: 'claude' },
      { runId: 'c-attempt', source: 'chat', trigger: 'chat' },
      'work/APP:22',
    );

    expect(row.attempt).toBe(1002);
  });

  it('reports a canceled run as canceled and never pushes it, even when the agent answers end_turn', async () => {
    const pushSpy = vi.spyOn(WorkspaceManager.prototype, 'push');
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow-end-turn' },
    });
    server.enqueueRun({ id: 'run_660', issueId: 23, issueIdentifier: 'APP-23' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_660'),
      30_000,
      50,
    );

    scheduler.stop();
    await done;

    expect(harness.ledger.getRun('q-work-run_660')?.status).toBe('canceled');
    expect(server.queueResults.get('run_660')!['status']).toBe('failed');
    expect(server.queueResults.get('run_660')!['error']).toBe('canceled');
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('fails a run whose post-start processing crashes instead of stranding it running', async () => {
    // A crash between the run's start and its report (here: the push step
    // rejecting) must finish the row as failed and release the issue lease.
    const pushSpy = vi
      .spyOn(WorkspaceManager.prototype, 'push')
      .mockRejectedValue(new Error('git exploded during push'));

    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
    });
    server.enqueueRun({ id: 'run_630', issueId: 2, issueIdentifier: 'APP-2' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.failed).toBe(1);

    const run = harness.ledger.getRun('q-work-run_630');
    expect(run?.status).toBe('failed');
    expect(run?.error).toContain('git exploded during push');
    // The issue lease was released, not left behind.
    expect(harness.ledger.leases.get('issue:work/APP:2')).toBeNull();
    // The failure still reached the server.
    expect(server.queueResults.get('run_630')!['status']).toBe('failed');
    expect(String(server.queueResults.get('run_630')!['error'] ?? '')).toContain('git exploded');
    pushSpy.mockRestore();
  });
});
