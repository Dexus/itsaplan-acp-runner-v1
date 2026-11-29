import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { runGit } from '../fixtures/tmp-repo.js';
import { FakeItsaplanServer } from './server.js';
import {
  buildHarness,
  materializeFakeOrca,
  makeRemoteRepo,
  type Harness,
  type RemoteRepo,
} from './harness.js';

interface OrcaState {
  worktrees?: Record<string, { path?: string; branch?: string; usedNoParent?: boolean }>;
  dispatches?: Record<string, { agent?: string; worktree?: string; name?: string | null; taskId?: string }>;
  tasks?: Record<string, { spec?: string; taskTitle?: string | null }>;
}

async function readOrcaState(file: string): Promise<OrcaState> {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8')) as OrcaState;
  } catch {
    return {};
  }
}

/**
 * Orca backend combos with the fake `orca` executable: git+acp (control),
 * orca+acp (Orca workspace, ACP agent), and orca+orca (Orca workspace and
 * execution).
 */
describe('e2e orca providers', () => {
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
  });

  async function orcaEnv(stateDir: string, orcaRoot: string): Promise<NodeJS.ProcessEnv> {
    const stateFile = path.join(stateDir, 'fake-orca-state.json');
    await fs.writeFile(stateFile, '{}', 'utf8');
    return {
      ITSAPLAN_ORCA_BINARY: await materializeFakeOrca(stateDir),
      FAKE_ORCA_STATE: stateFile,
      FAKE_ORCA_ROOT: orcaRoot,
    };
  }

  /** The fake orca reports worktrees at `<root>/<name>`; create a real one. */
  async function precreateWorktree(orcaRoot: string, identifier: string, branch: string): Promise<string> {
    await fs.mkdir(orcaRoot, { recursive: true });
    const worktreePath = path.join(orcaRoot, identifier);
    // Earlier tests in this file removed their worktree directories without
    // unregistering them; prune those stale entries first.
    await runGit(remote.clone, ['worktree', 'prune']);
    let branchPresent = false;
    try {
      await runGit(remote.clone, ['rev-parse', '--verify', `refs/heads/${branch}`]);
      branchPresent = true;
    } catch {
      branchPresent = false;
    }
    if (branchPresent) {
      await runGit(remote.clone, ['worktree', 'add', worktreePath, branch]);
    } else {
      await runGit(remote.clone, ['worktree', 'add', worktreePath, '-b', branch, 'main']);
    }
    return worktreePath;
  }

  it('git+acp remains the working control path', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_801', issueId: 1, issueIdentifier: 'APP-1' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.succeeded).toBe(1);
    expect(server.queueResults.get('run_801')!['status']).toBe('success');
    const run = harness.ledger.getRun('q-work-run_801~1');
    expect(run?.workspacePath).toContain(path.join('work', 'APP', 'APP-1'));
  });

  it('orca workspace + acp execution runs in the orca-provided worktree', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      workspaceProvider: 'orca',
    });
    const orcaRoot = path.join(harness.stateDir, 'orca-worktrees');
    const worktreePath = await precreateWorktree(orcaRoot, 'APP-1', 'itsaplan/APP-1');

    server.enqueueRun({ id: 'run_802', issueId: 1, issueIdentifier: 'APP-1' });
    const summary = await harness.runOnce({ env: await orcaEnv(harness.stateDir, orcaRoot) });
    expect(summary.instances[0]!.counts.succeeded).toBe(1);

    const result = server.queueResults.get('run_802');
    expect(result!['status']).toBe('success');

    const run = harness.ledger.getRun('q-work-run_802~1');
    expect(run?.workspacePath).toBe(await fs.realpath(worktreePath));
    expect(run?.branch).toBe('itsaplan/APP-1');

    // The ACP agent committed inside the orca-provided worktree and the
    // branch was pushed through it.
    const log = await runGit(worktreePath, ['log', '--oneline', '-n', '5', 'main..itsaplan/APP-1']);
    expect(log).toContain('fake agent change for APP-1');
    const bareTip = (await runGit(remote.bare, ['rev-parse', 'refs/heads/itsaplan/APP-1'])).trim();
    const head = (await runGit(worktreePath, ['rev-parse', 'HEAD'])).trim();
    expect(bareTip).toBe(head);

    // The issue row keeps the orca worktree id for reuse.
    const issue = harness.ledger.getIssue('work/APP:1');
    expect(issue?.worktreePath).toBe(await fs.realpath(worktreePath));
    expect(issue?.orcaWorktreeId).toContain('repo-fake::');
  });

  it('orca workspace + orca execution dispatches a worker with the handoff in the spec', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      workspaceProvider: 'orca',
      executionProvider: 'orca',
    });
    const orcaRoot = path.join(harness.stateDir, 'orca-worktrees');
    const worktreePath = await precreateWorktree(orcaRoot, 'APP-1', 'itsaplan/APP-1');

    server.enqueueRun({ id: 'run_803', issueId: 1, issueIdentifier: 'APP-1' });
    const env = await orcaEnv(harness.stateDir, orcaRoot);
    const summary = await harness.runOnce({ env });
    expect(summary.instances[0]!.counts.succeeded).toBe(1);

    const result = server.queueResults.get('run_803');
    expect(result!['status']).toBe('success');

    // The worker was dispatched with the agent mapping and the worktree.
    const state = await readOrcaState(env['FAKE_ORCA_STATE']!);
    const dispatches = Object.values(state.dispatches ?? {});
    expect(dispatches.length).toBeGreaterThanOrEqual(1);
    expect(dispatches[0]!.agent).toBe('claude');
    expect(dispatches[0]!.worktree).toBe(`path:${await fs.realpath(worktreePath)}`);

    // The task spec embeds the handoff pack (gap: run wiring must fold the
    // handoff into task.prompt for the orca backend) plus workspace facts.
    const tasks = Object.values(state.tasks ?? {});
    const spec = tasks[0]?.spec ?? '';
    expect(spec).toContain('# Agent handoff — APP-1');
    expect(spec).toContain('q-work-run_803~1');
    expect(spec).toContain(`Path: \`${await fs.realpath(worktreePath)}\``);
    expect(spec).toContain('ITSAPLAN_RESULT: .itsaplan/runs/q-work-run_803~1.json');

    // The orca run registry pinned one orchestration run for the project.
    const registry = JSON.parse(
      await fs.readFile(path.join(harness.stateDir, 'orca', 'runs.json'), 'utf8'),
    ) as { runs: Record<string, { runId: string }> };
    expect(registry.runs['work/APP']?.runId).toMatch(/^run_fake_/);
  });

  it('reuses the ledger-persisted branch when orca renamed it (no duplicate worktree)', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      workspaceProvider: 'orca',
    });
    const orcaRoot = path.join(harness.stateDir, 'orca-worktrees');
    await precreateWorktree(orcaRoot, 'APP-1', 'itsaplan/APP-1');
    const env: NodeJS.ProcessEnv = {
      ...(await orcaEnv(harness.stateDir, orcaRoot)),
      FAKE_ORCA_SUFFIX: '1',
    };

    server.enqueueRun({ id: 'run_804', issueId: 1, issueIdentifier: 'APP-1' });
    await harness.runOnce({ env });
    const first = harness.ledger.getRun('q-work-run_804~1');
    expect(first?.status).toBe('success');
    // The fake orca suffixed the branch; the ledger keeps the actual name.
    expect(first?.branch).toBe('itsaplan/APP-1-2');

    server.enqueueRun({ id: 'run_805', issueId: 1, issueIdentifier: 'APP-1' });
    await harness.runOnce({ env });
    const second = harness.ledger.getRun('q-work-run_805~1');
    expect(second?.status).toBe('success');
    expect(second?.branch).toBe('itsaplan/APP-1-2');

    // The second ensure found the persisted branch and created no duplicate.
    const state = await readOrcaState(env['FAKE_ORCA_STATE']!);
    expect(Object.keys(state.worktrees ?? {})).toEqual(['itsaplan/APP-1-2']);
  });
});
