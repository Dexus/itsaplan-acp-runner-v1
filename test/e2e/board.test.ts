import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeItsaplanServer, type BoardIssueSpec } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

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
});
