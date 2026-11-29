import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer, type BoardIssueSpec } from './server.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

const UPDATED_AT = '2026-01-01T00:00:00Z';

function eligibleIssue(): BoardIssueSpec {
  return {
    id: 1,
    identifier: 'APP-1',
    title: 'Fix the login flow',
    description: 'The login button does nothing on Safari.',
    columnId: 'col-1',
    labelIds: ['label-1'],
    updatedAt: UPDATED_AT,
  };
}

describe('e2e board intake', () => {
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
    server.comments.clear();
    server.requests.length = 0;
  });

  it('runs an eligible issue, comments the marker, moves it to review, and never reruns it', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      columns: ['To Do'],
      labels: ['agent'],
      moveTo: 'In Review',
      // This suite exercises the column/dedupe/move mechanics; the
      // delegation-first eligibility has its own tests.
      anyAssignee: true,
    });
    server.setBoardIssues([eligibleIssue()]);

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });
    // No point-in-time concurrency snapshot: the summary is script-stable.
    expect(summary.instances[0]).not.toHaveProperty('concurrency');

    const runs = harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 });
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(run.source).toBe('board');
    expect(run.status).toBe('success');
    expect(run.branch).toBe('itsaplan/APP-1');

    // The structured comment with the run marker was posted.
    const bodies = server.commentBodies(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`<!-- itsaplan-acp:run id=${run.id} agent=claude status=success`);
    expect(bodies[0]).toContain('itsaplan/APP-1');

    // The issue was moved to the configured review column.
    expect(server.boardIssue(1)?.columnId).toBe('col-2');

    // A second scan does not rerun the unchanged issue.
    await harness.runOnce();
    const runsAfter = harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 });
    expect(runsAfter).toHaveLength(1);
    expect(server.commentBodies(1)).toHaveLength(1);
  });

  it('does not rerun a changed issue after its own successful board run', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      columns: ['To Do'],
      labels: ['agent'],
      anyAssignee: true,
    });
    server.setBoardIssues([eligibleIssue()]);
    await harness.runOnce();

    // The issue changes and the board runs it; that run succeeds.
    server.setBoardIssues([{ ...eligibleIssue(), updatedAt: '2026-02-01T00:00:00Z' }]);
    await harness.runOnce();
    expect(harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 })).toHaveLength(2);

    // Nothing changed since that run: the next scan skips the issue.
    await harness.runOnce();
    expect(harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 })).toHaveLength(2);
  });

  it('claims two eligible issues back-to-back, sleeping the interval only after an empty scan', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      columns: ['To Do'],
      labels: [],
      boardIntervalMs: 60_000,
      anyAssignee: true,
    });
    server.setBoardIssues([
      { id: 21, identifier: 'APP-21', title: 'First', columnId: 'col-1', updatedAt: '2026-01-01T00:00:00Z' },
      { id: 22, identifier: 'APP-22', title: 'Second', columnId: 'col-1', updatedAt: '2026-01-01T00:00:01Z' },
    ]);

    const sleeps: number[] = [];
    const scheduler = harness.buildScheduler({
      once: false,
      heartbeatIntervalMs: 500,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    const done = scheduler.run();
    await waitFor(() => harness.ledger.listRuns({ source: 'board', limit: 10 }).length === 2, 30_000, 50);
    const sleepsBeforeBothClaims = [...sleeps];
    // After the second claim the board drains; the next empty scan waits.
    await waitFor(() => sleeps.includes(60_000), 30_000, 50);

    scheduler.stop();
    await done;

    expect(harness.ledger.listRuns({ source: 'board', limit: 10 })).toHaveLength(2);
    // Both claims happened with no board-interval sleep in between.
    expect(sleepsBeforeBothClaims).not.toContain(60_000);
    // The empty scan after the queue drains still waits out the interval.
    expect(sleeps).toContain(60_000);
  });

  it('reports a failed board run without moving the issue', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      columns: ['To Do'],
      labels: ['agent'],
      agentEnv: { FAKE_ACP_MODE: 'crash' },
      anyAssignee: true,
    });
    server.setBoardIssues([eligibleIssue()]);

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.failed).toBe(1);

    const runs = harness.ledger.listRuns({ issueRef: 'work/APP:1', limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('failed');

    // The failure comment was posted, but the issue never moved.
    const bodies = server.commentBodies(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('status=failed');
    expect(server.boardIssue(1)?.columnId).toBe('col-1');
  });

  it('with default (empty) columns, its own success move does not re-run the issue', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      // Empty columns + delegation-first: every open column is eligible, so
      // only the dedupe hash can stop a re-run of the moved issue.
      columns: [],
      labels: [],
      moveTo: 'In Review',
    });
    // The default agent key resolves to /me user id 1; the issue is assigned
    // to that agent.
    server.setBoardIssues([
      {
        id: 2,
        identifier: 'APP-2',
        title: 'Default columns issue',
        columnId: 'col-1',
        assigneeUserId: '1',
        updatedAt: UPDATED_AT,
      },
    ]);

    const first = await harness.runOnce();
    expect(first.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });
    // The runner moved the issue to the review column.
    expect(server.boardIssue(2)?.columnId).toBe('col-2');

    // The move is baseline in the ledger: the second scan sees an unchanged
    // hash and a successful last run, so the issue runs exactly once even
    // though every open column is eligible.
    const second = await harness.runOnce();
    expect(second.instances[0]!.counts.claimed).toBe(0);
    expect(harness.ledger.listRuns({ issueRef: 'work/APP:2', limit: 10 })).toHaveLength(1);
    expect(server.commentBodies(2)).toHaveLength(1);
  });
});
