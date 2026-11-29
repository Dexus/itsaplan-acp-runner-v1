import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

/**
 * Concurrency: the queue and the board both have the same issue available.
 * The queue wins; the board scan finds the issue lease held and skips it, so
 * exactly one run happens.
 */
describe('e2e queue wins over board for the same issue', () => {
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
    await harness?.cleanup();
  });

  it('runs the queue task once and never starts a board run for it', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, board: true },
      columns: ['To Do'],
      labels: ['agent'],
      // A long board interval keeps the second scan far away; the first
      // scan is gated behind the queue's first claim pass.
      boardIntervalMs: 60_000,
    });

    server.setBoardIssues([
      {
        id: 1,
        identifier: 'APP-1',
        title: 'Same issue as the queue run',
        columnId: 'col-1',
        labelIds: ['label-1'],
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ]);
    server.enqueueRun({ id: 'run_501', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Queue wins.' });

    // Long-run scheduler; stop as soon as the queue result lands.
    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 2_000 });
    const done = scheduler.run();
    await waitFor(() => server.queueResults.has('run_501'), 30_000, 100);
    scheduler.stop();
    const summary = await done;

    // Exactly one run: the queue's. The board scanned but never claimed.
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });
    const runs = harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 });
    expect(runs.map((run) => run.source).sort()).toEqual(['queue']);
    expect(runs[0]!.status).toBe('success');

    // The board scan happened but produced no claim, comment, or move.
    expect(server.count('/projects/APP/issues/board')).toBeGreaterThanOrEqual(1);
    expect(server.commentBodies(1)).toHaveLength(0);
    expect(server.boardIssue(1)?.columnId).toBe('col-1');
  });
});
