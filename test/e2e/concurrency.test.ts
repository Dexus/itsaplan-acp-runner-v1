import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

/**
 * Run the scheduler until both runs succeeded and were reported. A run that ends
 * any other way throws its error at once; the scheduler always stops, so it
 * cannot claim the next test's runs.
 */
async function runUntilBothSucceed(
  server: FakeItsaplanServer,
  harness: Harness,
  runA: string,
  runB: string,
): Promise<void> {
  const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 2_000 });
  const done = scheduler.run();
  try {
    // Wait for the results AND the ledger rows: stopping on the report alone
    // races the ledger's status update.
    await waitFor(
      () => {
        const runs = harness.ledger.listRuns({ limit: 10 });
        const bad = runs.find((run) => run.status === 'failed' || run.status === 'canceled');
        if (bad !== undefined) throw new Error(`run ${bad.id} ended ${bad.status}: ${bad.error}`);
        return (
          server.queueResults.has(runA) &&
          server.queueResults.has(runB) &&
          runs.filter((run) => run.status === 'success').length >= 2
        );
      },
      50_000,
      100,
    );
  } finally {
    scheduler.stop();
    await done;
  }
}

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

/**
 * Instance-level cap: `intake.concurrency` bounds total concurrent runs
 * across every agent of the instance, on top of the per-agent limits.
 */
describe('e2e instance-level concurrency cap', () => {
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
    await harness?.cleanup();
    server.queueResults.clear();
    server.queueResultKeys.clear();
    server.queueEvents.clear();
    server.worklogs.clear();
    server.comments.clear();
    server.requests.length = 0;
    server.meByKey.clear();
  });

  function twoAgentHarness(intakeConcurrency: number): Promise<Harness> {
    server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
    server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
    return buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      intakeConcurrency,
      agents: [
        { name: 'claude-primary', preset: 'claude', apiKey: 'key-a', env: { FAKE_ACP_SESSION_ID: 'cap-a' } },
        { name: 'codex-reviewer', preset: 'codex', apiKey: 'key-b', env: { FAKE_ACP_SESSION_ID: 'cap-b' } },
      ],
    });
  }

  async function runTwoDelegatedIssues(
    runA: string,
    runB: string,
    issues: [number, number],
  ): Promise<Array<{ startedAt: number; endedAt: number }>> {
    server.enqueueRun({ id: runA, issueId: issues[0], issueIdentifier: `APP-${issues[0]}`, apiKey: 'key-a' });
    server.enqueueRun({ id: runB, issueId: issues[1], issueIdentifier: `APP-${issues[1]}`, apiKey: 'key-b' });

    await runUntilBothSucceed(server, harness, runA, runB);

    return harness.ledger
      .listRuns({ limit: 10 })
      .filter((run) => run.status === 'success')
      .map((run) => ({ startedAt: run.startedAt ?? 0, endedAt: run.endedAt ?? 0 }));
  }

  it('serializes runs across agents when intake.concurrency is 1', async () => {
    harness = await twoAgentHarness(1);
    process.env.FAKE_ACP_DELAY_MS = '700';
    try {
      const intervals = await runTwoDelegatedIssues('run_cap_a', 'run_cap_b', [1, 2]);
      expect(intervals).toHaveLength(2);
      const [first, second] = intervals.sort((a, b) => a.startedAt - b.startedAt);
      // The second run may only start once the first has ended.
      expect(second!.startedAt).toBeGreaterThanOrEqual(first!.endedAt);
    } finally {
      delete process.env.FAKE_ACP_DELAY_MS;
    }
  });

  it('runs the same two agents in parallel without the cap', async () => {
    harness = await twoAgentHarness(0 + 2);
    process.env.FAKE_ACP_DELAY_MS = '700';
    try {
      const intervals = await runTwoDelegatedIssues('run_cap_c', 'run_cap_d', [3, 4]);
      expect(intervals).toHaveLength(2);
      const [first, second] = intervals.sort((a, b) => a.startedAt - b.startedAt);
      // Uncapped, the two agents overlap (the same delay runs concurrently).
      expect(second!.startedAt).toBeLessThan(first!.endedAt);
    } finally {
      delete process.env.FAKE_ACP_DELAY_MS;
    }
  });
});

/**
 * Per-agent concurrency actually overlaps runs: the queue loop keeps
 * claiming while the agent has free slots and runs claims without awaiting
 * them. Concurrency 1 serializes; `--once` keeps its one-claim semantics.
 */
describe('e2e per-agent queue concurrency', () => {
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
    await harness?.cleanup();
    server.queueResults.clear();
    server.queueResultKeys.clear();
    server.queueEvents.clear();
    server.worklogs.clear();
    server.comments.clear();
    server.requests.length = 0;
    delete process.env.FAKE_ACP_DELAY_MS;
  });

  async function runTwoQueueRuns(runA: string, runB: string, issues: [number, number]): Promise<void> {
    server.enqueueRun({ id: runA, issueId: issues[0], issueIdentifier: `APP-${issues[0]}` });
    server.enqueueRun({ id: runB, issueId: issues[1], issueIdentifier: `APP-${issues[1]}` });

    await runUntilBothSucceed(server, harness, runA, runB);
  }

  function successIntervals(): Array<{ startedAt: number; endedAt: number }> {
    return harness.ledger
      .listRuns({ limit: 10 })
      .filter((run) => run.status === 'success')
      .map((run) => ({ startedAt: run.startedAt ?? 0, endedAt: run.endedAt ?? 0 }));
  }

  it('overlaps two queued runs for ONE agent with concurrency 2', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      concurrency: 2,
    });
    process.env.FAKE_ACP_DELAY_MS = '700';
    await runTwoQueueRuns('run_ov_a', 'run_ov_b', [1, 2]);

    const intervals = successIntervals();
    expect(intervals).toHaveLength(2);
    const [first, second] = intervals.sort((a, b) => a.startedAt - b.startedAt);
    // Both runs held slots at the same time: the second started before the
    // first ended.
    expect(second!.startedAt).toBeLessThan(first!.endedAt);
  });

  it('serializes the same two runs with concurrency 1', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      concurrency: 1,
    });
    process.env.FAKE_ACP_DELAY_MS = '700';
    await runTwoQueueRuns('run_ser_a', 'run_ser_b', [3, 4]);

    const intervals = successIntervals();
    expect(intervals).toHaveLength(2);
    const [first, second] = intervals.sort((a, b) => a.startedAt - b.startedAt);
    expect(second!.startedAt).toBeGreaterThanOrEqual(first!.endedAt);
  });

  it('--once still claims exactly one run per pass', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      concurrency: 2,
    });
    server.enqueueRun({ id: 'run_once_a', issueId: 5, issueIdentifier: 'APP-5' });
    server.enqueueRun({ id: 'run_once_b', issueId: 6, issueIdentifier: 'APP-6' });

    const summary = await harness.runOnce();
    // One claim per enabled intake per pass, fully processed before exit.
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });
    expect(harness.ledger.listRuns({ limit: 10 })).toHaveLength(1);
  });
});
