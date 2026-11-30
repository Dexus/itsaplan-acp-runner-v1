import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { branchNameFor, worktreeDirectoryName } from '../../src/workspace/branch.js';
import { buildHandoff } from '../../src/workspace/handoff.js';
import { WorkspaceManager, WorkspaceError, readWorkspaceStatus } from '../../src/workspace/worktree.js';
import { commitsBetween, gitTry } from '../../src/workspace/git.js';
import type { RunTask, Workspace } from '../../src/backends/types.js';
import { rejection } from '../fixtures/assertions.js';
import { createTempRepo, makeTempDir, type TempRepo } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];
const ledgers: Ledger[] = [];

afterEach(async () => {
  for (const ledger of ledgers.splice(0)) {
    try {
      ledger.close();
    } catch {
      // already closed
    }
  }
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

interface Fixture {
  repo: TempRepo;
  dir: string;
  root: string;
  ledger: Ledger;
  manager: WorkspaceManager;
}

async function fixture(options: { branchTemplate?: string; root?: string; ledger?: Ledger } = {}): Promise<Fixture> {
  const repo = await createTempRepo();
  const dir = await makeTempDir('itsaplan-workspace-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const ledger = options.ledger ?? new Ledger(path.join(dir, 'ledger.db'));
  if (!options.ledger) ledgers.push(ledger);
  const root = options.root ?? path.join(dir, 'worktrees');
  const manager = new WorkspaceManager({
    ledger,
    repo: repo.path,
    root,
    base: 'main',
    branchTemplate: options.branchTemplate ?? 'itsaplan/{identifier}',
    sync: 'none',
    push: 'never',
    leaseWaitMs: 15_000,
  });
  return { repo, dir, root, ledger, manager };
}

function ensureInput(identifier: string, issueId: number | null = null) {
  return { instanceName: 'test', projectRef: 'test/APP', issueId, identifier };
}

describe('branch naming', () => {
  it('renders and sanitizes templates', () => {
    expect(branchNameFor('itsaplan/{identifier}', 'APP-1')).toBe('itsaplan/APP-1');
    expect(branchNameFor('itsaplan/{identifier}', 'APP 1')).toBe('itsaplan/APP-1');
    expect(branchNameFor('feature/{identifier}', 'a/b')).toBe('feature/a/b');
    expect(worktreeDirectoryName('APP/1')).toBe('APP-1');
  });
});

describe('WorkspaceManager.ensure', () => {
  it('stores the same real path when creating, reusing a legacy alias, and adopting', async () => {
    const { repo, root, dir, ledger } = await fixture();
    await fs.mkdir(root);
    const alias = path.join(dir, 'alias');
    await fs.symlink(root, alias, 'dir');
    const manager = new WorkspaceManager({ ledger, repo: repo.path, root: alias,
      base: 'main', branchTemplate: 'itsaplan/{identifier}', sync: 'none', push: 'never' });
    const created = await manager.ensure(ensureInput('APP-10'));
    expect(created.path).toBe(await fs.realpath(created.path));
    const row = ledger.getIssueByIdentifier('test/APP', 'APP-10')!;
    ledger.upsertIssue({ ...row, worktreePath: path.join(alias, 'test/APP/APP-10') });
    expect((await manager.ensure(ensureInput('APP-10'))).path).toBe(created.path);
    expect(ledger.getIssue(row.id)?.worktreePath).toBe(created.path);
    ledger.upsertIssue({ ...row, worktreePath: null });
    expect((await manager.ensure(ensureInput('APP-10'))).path).toBe(created.path);
  });

  it('creates a new branch and worktree, then reuses it', async () => {
    const { repo, root, manager, ledger } = await fixture();
    const first = await manager.ensure(ensureInput('APP-1'));
    expect(first.created).toBe(true);
    expect(first.reused).toBe(false);
    expect(first.branch).toBe('itsaplan/APP-1');
    expect(first.path).toBe(await fs.realpath(path.join(root, 'test', 'APP', 'APP-1')));
    expect(await repo.git(['show-ref', '--verify', 'refs/heads/itsaplan/APP-1'])).toContain('refs/heads/itsaplan/APP-1');
    expect(await repo.git(['-C', first.path, 'rev-parse', '--abbrev-ref', 'HEAD'])).toBe('itsaplan/APP-1');
    expect(await Bun.file(path.join(first.path, 'README.md')).text()).toContain('temp repo');

    const second = await manager.ensure(ensureInput('APP-1'));
    expect(second.created).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.path).toBe(first.path);
    expect(second.dirty).toBe(false);

    const issue = ledger.getIssueByIdentifier('test/APP', 'APP-1');
    expect(issue?.branch).toBe('itsaplan/APP-1');
    expect(issue?.worktreePath).toBe(first.path);
    const worktrees = await repo.git(['worktree', 'list', '--porcelain']);
    expect(worktrees.match(/^worktree /gm)).toHaveLength(2);
  });

  it('adds an existing branch to a new worktree', async () => {
    const { repo, manager, root } = await fixture({ branchTemplate: 'feature/{identifier}' });
    await repo.git(['branch', 'feature/APP-2', 'main']);
    const workspace = await manager.ensure(ensureInput('APP-2'));
    expect(workspace.created).toBe(true);
    expect(workspace.branch).toBe('feature/APP-2');
    expect(workspace.path).toBe(await fs.realpath(path.join(root, 'test', 'APP', 'APP-2')));
    expect(await repo.git(['-C', workspace.path, 'rev-parse', '--abbrev-ref', 'HEAD'])).toBe('feature/APP-2');
  });

  it('adopts a matching worktree under the root instead of creating another', async () => {
    const { repo, manager, root } = await fixture();
    await repo.git(['branch', 'itsaplan/APP-3', 'main']);
    const manualPath = path.join(root, 'manual', 'APP-3');
    await fs.mkdir(path.dirname(manualPath), { recursive: true });
    await repo.git(['worktree', 'add', manualPath, 'itsaplan/APP-3']);

    const workspace = await manager.ensure(ensureInput('APP-3'));
    // git reports the resolved path on macOS (/private/var vs /var symlink).
    expect(workspace.path).toBe(await fs.realpath(manualPath));
    expect(workspace.created).toBe(false);
    expect(workspace.reused).toBe(true);
  });

  it('fails with the exact path when the branch is checked out outside the root', async () => {
    const { repo, manager, dir } = await fixture();
    await repo.git(['branch', 'itsaplan/APP-4', 'main']);
    const outsidePath = path.join(dir, 'outside', 'APP-4');
    await fs.mkdir(path.dirname(outsidePath), { recursive: true });
    await repo.git(['worktree', 'add', outsidePath, 'itsaplan/APP-4']);

    expect(await rejection(manager.ensure(ensureInput('APP-4')))).toMatchObject({
      name: 'WorkspaceError',
      message: expect.stringContaining(outsidePath),
    });
  });

  it('reuses a dirty worktree without resetting or cleaning it', async () => {
    const { manager } = await fixture();
    const first = await manager.ensure(ensureInput('APP-5'));
    const dirtyFile = path.join(first.path, 'uncommitted.txt');
    await Bun.write(dirtyFile, 'keep me\n');

    const second = await manager.ensure(ensureInput('APP-5'));
    expect(second.path).toBe(first.path);
    expect(second.dirty).toBe(true);
    expect(second.statusPorcelain).toContain('uncommitted.txt');
    expect(await Bun.file(dirtyFile).text()).toBe('keep me\n');
  });

  it('reports how far the branch is behind an advanced base', async () => {
    const { repo, manager } = await fixture();
    const first = await manager.ensure(ensureInput('APP-6'));
    expect(first.behind).toBe(0);

    await repo.commit('base-advance.txt', 'base moved\n', 'advance base');
    const second = await manager.ensure(ensureInput('APP-6'));
    expect(second.behind).toBe(1);
    expect(second.ahead).toBe(0);
    expect(second.commits).toEqual([]);
  });

  it('serializes concurrent ensure calls so both callers share one worktree', async () => {
    const { repo, dir } = await fixture();
    const ledgerA = new Ledger(path.join(dir, 'ledger.db'));
    const ledgerB = new Ledger(path.join(dir, 'ledger.db'));
    ledgers.push(ledgerA, ledgerB);
    const root = path.join(dir, 'concurrent');
    const makeManager = (ledger: Ledger) =>
      new WorkspaceManager({
        ledger,
        repo: repo.path,
        root,
        base: 'main',
        branchTemplate: 'itsaplan/{identifier}',
        sync: 'none',
        push: 'never',
        leaseWaitMs: 15_000,
      });

    const [a, b] = await Promise.all([
      makeManager(ledgerA).ensure(ensureInput('APP-7')),
      makeManager(ledgerB).ensure(ensureInput('APP-7')),
    ]);
    expect(a.path).toBe(b.path);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    const worktrees = await repo.git(['worktree', 'list', '--porcelain']);
    expect(worktrees.match(/^worktree /gm)).toHaveLength(2);
  });
});

describe('readWorkspaceStatus', () => {
  it('rejects stalled Git reads promptly with the caller abort instead of the Git timeout', async () => {
    const dir = await makeTempDir('itsaplan-abort-read-');
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
    // node:fs: the fake git must be executable, and Bun.write ignores `mode`.
    await fs.writeFile(path.join(dir, 'git'), '#!/bin/sh\nexec sleep 60\n', { mode: 0o700 });
    const controller = new AbortController();
    const reason = new DOMException('stop reading', 'AbortError');
    const options = { signal: controller.signal, timeoutMs: 10_000, env: { PATH: `${dir}:${process.env.PATH}` } };
    const status = readWorkspaceStatus({ path: dir, branch: 'main', base: 'main', created: false, pushed: false }, options);
    const commits = commitsBetween('main', 'main', dir, options);
    // Both handlers attach before the first await: `commits` waits for one git
    // process, `status` for six, so it can reject while nothing handles it yet.
    const statusCheck = rejection(status);
    const commitsCheck = rejection(commits);
    const started = Date.now();
    const timer = setTimeout(() => controller.abort(reason), 100);
    try {
      expect(await statusCheck).toBe(reason);
      expect(await commitsCheck).toBe(reason);
      expect(Date.now() - started).toBeLessThan(2_000);
    } finally {
      clearTimeout(timer);
      controller.abort(reason);
    }
  });

  it('keeps Git failures, output limits and timeouts observable', async () => {
    const missing = await gitTry(['--version'], { env: { PATH: '' } });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain('ENOENT');
    const limited = await gitTry(['--version'], { maxBuffer: 1 });
    expect(limited.code).not.toBe(0);
    expect(limited.stderr).toContain('maxBuffer');
    const timed = await gitTry(['-c', 'alias.wait=!sleep 60', 'wait'], { timeoutMs: 50 });
    expect(timed.code).not.toBe(0);
    expect(timed.stderr).toContain('timed out');
  });

  it('falls back to an empty snapshot on a missing base ref or non-git directory', async () => {
    const dir = await makeTempDir('itsaplan-no-git-');
    const status = await readWorkspaceStatus({ path: dir, branch: 'main', base: 'no-such-base', created: false, pushed: false });
    expect(status).toEqual({
      path: dir,
      branch: 'main',
      base: 'no-such-base',
      ahead: 0,
      behind: 0,
      dirty: false,
      commits: [],
      log: [],
      statusPorcelain: '',
      diffStat: '',
      head: null,
      reused: true,
    });
  });
});

describe('WorkspaceManager.push', () => {
  it('does not push when the policy is never', async () => {
    const { manager } = await fixture();
    const workspace = await manager.ensure(ensureInput('APP-9'));
    const result = await manager.push(workspace);
    expect(result.pushed).toBe(false);
    expect(result.error).toBeUndefined();
  });
});

describe('handoff pack', () => {
  it('includes workspace history, comments, and the result-file protocol', () => {
    const task: RunTask = {
      runId: 'run_123',
      source: 'board',
      instanceName: 'test',
      projectRef: 'test/APP',
      issue: { id: 1, identifier: 'APP-1', title: 'Fix the thing', url: 'https://example.test/APP-1' },
      prompt: 'Please fix the thing.',
      trigger: 'board-scan',
      attempt: 1,
    };
    const workspace: Workspace = {
      path: '/tmp/worktrees/test/APP/APP-1',
      branch: 'itsaplan/APP-1',
      base: 'main',
      created: false,
      pushed: false,
    };
    const markdown = buildHandoff({
      task,
      workspace,
      status: {
        path: workspace.path,
        branch: workspace.branch,
        base: workspace.base,
        ahead: 2,
        behind: 0,
        dirty: true,
        commits: ['abc123', 'def456'],
        log: ['abc123 first', 'def456 second'],
        statusPorcelain: ' M file.txt',
        diffStat: ' file.txt | 2 ++',
        head: 'def456',
        reused: true,
      },
      priorRuns: [
        {
          id: 'run_old',
          status: 'failed',
          startedAt: 1_700_000_000_000,
          endedAt: 1_700_000_100_000,
          resultJson: JSON.stringify({ summary: 'previous attempt failed' }),
        },
      ],
      comments: [{ author: { name: 'Ada' }, body: 'Please add tests.', createdAt: '2026-01-01T00:00:00Z' }],
    });

    expect(markdown).toContain('# Agent handoff — APP-1');
    expect(markdown).toContain('itsaplan/APP-1');
    expect(markdown).toContain('abc123 first');
    expect(markdown).toContain('previous attempt failed');
    expect(markdown).toContain('Please add tests.');
    expect(markdown).toContain('.itsaplan/runs/run_123.json');
    expect(markdown).toContain('ITSAPLAN_RESULT: .itsaplan/runs/run_123.json');
    expect(markdown).toContain('"checks"');
    expect(markdown).toContain('Never mark the issue complete');
    expect(markdown).toContain('Never force-push');
  });
});

describe('WorkspaceError', () => {
  it('is an AppError with the workspace code', () => {
    const error = new WorkspaceError('nope', { path: '/tmp/x' });
    expect(error.code).toBe('workspace');
    expect(error.details).toEqual({ path: '/tmp/x' });
  });
});
