import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import path from 'node:path';
import { runGit } from '../fixtures/tmp-repo.js';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

/**
 * Cross-machine simulation: two state dirs and two clones of the same bare
 * remote. Machine A runs the issue and pushes; machine B fetches and
 * continues the same branch without diverging.
 */
describe('e2e cross-machine branch sharing', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let machineA: Harness;
  let machineB: Harness;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
    await machineA?.cleanup();
    await machineB?.cleanup();
  });

  it('machine B continues the branch machine A pushed', async () => {
    machineA = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      machine: 'machine-a',
      enable: { queue: true },
    });

    server.enqueueRun({ id: 'run_a1', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Machine A starts.' });
    await machineA.runOnce();

    const runA = machineA.ledger.getRun('q-work-run_a1~1');
    expect(runA?.status).toBe('success');
    // Machine A pushed the branch to the shared bare remote.
    await expect(runGit(remote.bare, ['rev-parse', '--verify', 'refs/heads/itsaplan/APP-1'])).resolves.toContain('');

    // Machine B: its own clone of the same bare remote, its own state dir.
    const cloneB = path.join(remote.root, 'repo-b');
    await runGit(remote.root, ['clone', remote.bare, cloneB]);
    machineB = await buildHarness({
      remote,
      repo: cloneB,
      serverUrl: server.baseUrl,
      machine: 'machine-b',
      enable: { queue: true },
    });

    server.enqueueRun({ id: 'run_b1', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Machine B continues.' });
    await machineB.runOnce();

    const runB = machineB.ledger.getRun('q-work-run_b1~1');
    expect(runB?.status).toBe('success');
    expect(runB?.branch).toBe('itsaplan/APP-1');

    // Machine B's worktree contains machine A's commit plus its own; it
    // fast-forwarded instead of starting a divergent branch.
    const log = await runGit(runB!.workspacePath!, ['log', '--oneline', '-n', '10', 'main..itsaplan/APP-1']);
    const lines = log.split('\n').filter((line) => line.length > 0);
    expect(lines.length).toBe(2);
    expect(lines.some((line) => line.includes('fake agent change for APP-1'))).toBe(true);

    // The bare remote advanced to machine B's head (pushed without force).
    const bareTip = (await runGit(remote.bare, ['rev-parse', 'refs/heads/itsaplan/APP-1'])).trim();
    const worktreeTip = (await runGit(runB!.workspacePath!, ['rev-parse', 'HEAD'])).trim();
    expect(bareTip).toBe(worktreeTip);

    // Machine A's own clone can fast-forward to the shared branch.
    await runGit(remote.clone, ['fetch', 'origin', 'itsaplan/APP-1']);
    const fetched = (await runGit(remote.clone, ['rev-parse', 'refs/remotes/origin/itsaplan/APP-1'])).trim();
    expect(fetched).toBe(worktreeTip);

    // Both runs reported success; machine B's report carries its push.
    const resultA = server.queueResults.get('run_a1');
    const resultB = server.queueResults.get('run_b1');
    expect(resultA!['status']).toBe('success');
    expect(resultB!['status']).toBe('success');
    expect(String(resultB!['output'])).toContain('Pushed**: yes');
  });
});
