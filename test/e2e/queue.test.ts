import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { runGit } from '../fixtures/tmp-repo.js';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

describe('e2e queue intake', () => {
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
  });

  it('claims a run, prepares the workspace, runs the agent, reports, and pushes', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
    });
    server.enqueueRun({ id: 'run_101', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Fix the login flow.' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });

    // The queue result carries the attempt fence and workspace facts.
    const result = server.queueResults.get('run_101');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('success');
    const output = String(result!['output']);
    expect(output).toContain('itsaplan/APP-1');
    expect(output).toContain('Pushed**: yes');
    expect(result!['attempt']).toBe(1);

    // The ledger recorded the finished run with its branch and workspace.
    const run = harness.ledger.getRun('q-work-run_101~1');
    expect(run?.status).toBe('success');
    expect(run?.branch).toBe('itsaplan/APP-1');
    expect(run?.workspacePath).toContain(path.join('work', 'APP', 'APP-1'));
    expect(run?.acpSessionId).toMatch(/^fake-sess-/);
    const parsed = JSON.parse(run!.resultJson!) as { summary: string; commits: string[] };
    expect(parsed.summary).toContain('Fake agent completed work for APP-1');
    expect(parsed.commits).toHaveLength(1);

    // The agent wrote its result file inside the worktree.
    const resultFile = path.join(run!.workspacePath!, '.itsaplan', 'runs', 'q-work-run_101~1.json');
    expect(await fs.readFile(resultFile, 'utf8')).toContain('Fake agent completed work');

    // The branch was pushed to the bare remote without force.
    const bareHead = await runGit(remote.bare, ['rev-parse', '--verify', 'refs/heads/itsaplan/APP-1']);
    expect<string | undefined>(bareHead.trim()).toBe(parsed.commits[0]);
  });

  it('reports a failed run when the workspace cannot be prepared', async () => {
    harness = await buildHarness({
      remote,
      repo: path.join(remote.root, 'missing-repo'),
      serverUrl: server.baseUrl,
      enable: { queue: true },
    });

    server.enqueueRun({ id: 'run_102', issueId: 2, issueIdentifier: 'APP-2' });
    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.failed).toBe(1);

    const result = server.queueResults.get('run_102');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('failed');
    expect(String(result!['error'] ?? '')).toContain('repository does not exist');

    const run = harness.ledger.getRun('q-work-run_102~1');
    expect(run?.status).toBe('failed');
  });

  it('lets queue run id 1 and chat message id 1 coexist while the server sees id 1', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, chat: true },
    });
    server.enqueueRun({ id: '1', issueId: 3, issueIdentifier: 'APP-3' });
    server.enqueueChatMessage({ id: 1, threadId: 'thread-1' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 2, started: 2, succeeded: 2 });

    // Two distinct ledger rows: the local ids are namespaced by source, so
    // the same server id never collides.
    const rows = harness.ledger.listRuns({ limit: 10 });
    expect(rows.map((row) => row.source).sort()).toEqual(['chat', 'queue']);
    expect(new Set(rows.map((row) => row.id)).size).toBe(2);

    // The server routes still saw the raw id 1 on both surfaces.
    expect(server.queueResults.get('1')!['status']).toBe('success');
    expect(server.chatResults.get('1')!['status']).toBe('success');
    expect(
      await fs.readFile(
        path.join(harness.ledger.getRun('q-work-1~1')!.workspacePath!, '.itsaplan', 'runs', 'q-work-1~1.json'),
        'utf8',
      ),
    ).toContain('Fake agent completed work');
  });
});
