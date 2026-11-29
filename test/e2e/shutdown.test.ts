import { vi } from 'vitest';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
