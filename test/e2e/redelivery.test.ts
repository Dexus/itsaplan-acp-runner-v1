import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

/**
 * A redelivered run reuses the worktree. Attempt 1's result file must never
 * pass as attempt 2's own result: each attempt has a separate local id and file.
 */
describe('e2e queue redelivery and the stale result file', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let stateDir: string;
  let harnessA: Harness;
  let harnessB: Harness;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
    stateDir = await fs.mkdtemp(path.join(path.dirname(remote.root), 'itsaplan-redelivery-state-'));
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
    await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
  });

  afterEach(async () => {
    for (const harness of [harnessA, harnessB]) {
      try {
        harness?.ledger.close();
      } catch {
        // already closed
      }
    }
    server.queueResults.clear();
    server.worklogs.clear();
    server.requests.length = 0;
  });

  it('a redelivery with no new file does not report attempt 1\u2019s result', async () => {
    // Machine state is shared; only the agent env differs: A writes the
    // result file, B (FAKE_ACP_SKIP_RESULT) never does.
    harnessA = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir,
      enable: { queue: true },
      worktreeRoot: path.join(stateDir, 'worktrees'),
      worklog: false,
    });
    harnessB = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir,
      enable: { queue: true },
      worktreeRoot: path.join(stateDir, 'worktrees'),
      agentEnv: { FAKE_ACP_SKIP_RESULT: '1' },
      worklog: false,
    });

    // Attempt 1: the agent writes a success result file.
    server.enqueueRun({ id: 'run_9', issueId: 1, issueIdentifier: 'APP-1', prompt: 'First delivery.' });
    await harnessA.runOnce();
    const firstRun = harnessA.ledger.getRun('q-work-run_9~1');
    expect(firstRun?.status).toBe('success');
    const firstResult = JSON.parse(firstRun!.resultJson!) as { summary: string };
    expect(firstResult.summary).toContain('Fake agent completed work for APP-1');
    const worktree = firstRun!.workspacePath!;
    const resultFile = path.join(worktree, '.itsaplan', 'runs', 'q-work-run_9~1.json');
    await expect(fs.readFile(resultFile, 'utf8')).resolves.toContain('Fake agent completed work');

    // Attempt 2 (same server run id, same worktree): the agent writes
    // nothing. The previous result file must not be accepted for this attempt.
    server.enqueueRun({ id: 'run_9', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Redelivery.', attempts: 2 });
    await harnessB.runOnce();

    const secondRun = harnessB.ledger.getRun('q-work-run_9~2');
    expect(secondRun?.workspacePath).toBe(worktree);
    expect(secondRun?.status).toBe('success');
    const secondResult = JSON.parse(secondRun!.resultJson!) as { summary: string; checks: Array<{ name: string }> };
    // The stale file was not consumed: no fake-check, and the summary is
    // the agent's own last message, not attempt 1's.
    expect(secondResult.checks).toHaveLength(0);
    expect(secondResult.summary).not.toContain('Fake agent completed work for APP-1');
    expect(secondResult.summary).toContain('without writing a result file');

    // The previous attempt's artifact remains isolated from the new attempt.
    await expect(fs.readFile(resultFile, 'utf8')).resolves.toContain('Fake agent completed work');
    expect(harnessA.ledger.getRun('q-work-run_9~1')?.status).toBe('success');

    // The server result carries no stale result-file path either.
    const reported = server.queueResults.get('run_9')!;
    expect(String(reported['output'])).not.toContain('Result file');
  });
});
