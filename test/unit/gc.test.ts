import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'bun:test';
import { main, type CliIo } from '../../src/cli.js';
import { Ledger } from '../../src/ledger/db.js';
import { projectRef } from '../../src/config/schema.js';
import { rejection } from '../fixtures/assertions.js';
import { createTempRepo, makeTempDir, runGit, writeTestConfig, type TempRepo } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

interface Capture {
  io: CliIo;
  stdout(): string;
  stderr(): string;
}

function capture(cwd: string, env: Record<string, string | undefined> = {}): Capture {
  let out = '';
  let err = '';
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      out += chunk.toString();
      callback();
    },
  });
  const stderr = new Writable({
    write(chunk, _encoding, callback) {
      err += chunk.toString();
      callback();
    },
  });
  return { io: { stdout, stderr, cwd, env }, stdout: () => out, stderr: () => err };
}

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-gc-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const REF = projectRef('test', 'APP');

async function addWorktree(
  repo: TempRepo,
  root: string,
  branch: string,
  identifier: string,
): Promise<string> {
  const worktreePath = path.join(root, 'test', 'APP', identifier);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  await runGit(repo.path, ['worktree', 'add', '-b', branch, worktreePath, 'main']);
  return worktreePath;
}

describe('gc', () => {
  it('default: reaps expired leases, clears missing worktree records, prunes stale runs, removes nothing', async () => {
    const base = await tempDir();
    const repo = await createTempRepo('itsaplan-gc-repo-');
    cleanups.push(() => repo.cleanup());
    const stateDir = path.join(base, 'state');
    const root = path.join(base, 'worktrees');
    const configPath = await writeTestConfig(base, { stateDir, worktreeRoot: root, repo: repo.path });

    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    cleanups.push(() => Promise.resolve(ledger.close()));
    ledger.acquireLease('issue:gone', 'run_gone', { ttlMs: -60_000 });
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 1,
      identifier: 'APP-1',
      worktreePath: path.join(root, 'test', 'APP', 'APP-1'),
      branch: 'itsaplan/APP-1',
    });
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 2,
      identifier: 'APP-2',
      worktreePath: path.join(base, 'elsewhere', 'APP-2'),
      branch: 'itsaplan/APP-2',
    });
    const stale = ledger.createRun({
      id: 'run_stale',
      issueRef: `${REF}:1`,
      source: 'queue',
      trigger: 'queue',
      agent: 'claude',
      attempt: 1,
      status: 'success',
    });
    ledger.updateRun(stale.id, { endedAt: Date.now() - 40 * 24 * 60 * 60 * 1000 });
    const fresh = ledger.createRun({
      id: 'run_fresh',
      issueRef: `${REF}:2`,
      source: 'queue',
      trigger: 'queue',
      agent: 'claude',
      attempt: 1,
      status: 'success',
    });
    ledger.updateRun(fresh.id, { endedAt: Date.now() });

    const run = capture(base);
    const code = await main(['gc', '--config', configPath, '--json'], run.io);
    expect(code).toBe(0);
    const envelope = JSON.parse(run.stdout()) as { ok: boolean; result: Record<string, unknown> };
    const result = envelope.result!;
    expect(result['reapedLeases']).toBe(1);
    expect(result['missingWorktrees']).toBe(2);
    expect(result['removedWorktrees']).toBe(0);
    expect(result['branchesDeleted']).toBe(0);
    expect(result['deletedRuns']).toBe(1);
    expect(result['force']).toBe(false);
    expect(ledger.getRun('run_stale')).toBeNull();
    expect(ledger.getRun('run_fresh')).not.toBeNull();
    expect(ledger.leases.get('issue:gone')).toBeNull();
    expect(ledger.getIssue(`${REF}:1`)?.worktreePath).toBeNull();
  });

  it('--force removes clean worktrees under the root and deletes only merged branches', async () => {
    const base = await tempDir();
    const repo = await createTempRepo('itsaplan-gc-force-');
    cleanups.push(() => repo.cleanup());
    const stateDir = path.join(base, 'state');
    const root = path.join(base, 'worktrees');
    const configPath = await writeTestConfig(base, { stateDir, worktreeRoot: root, repo: repo.path });

    // merged: branch sits at the same commit as main
    const mergedPath = await addWorktree(repo, root, 'itsaplan/APP-1', 'APP-1');
    // unmerged: branch carries an extra commit
    const unmergedPath = await addWorktree(repo, root, 'itsaplan/APP-2', 'APP-2');
    await Bun.write(path.join(unmergedPath, 'extra.txt'), 'work\n');
    await runGit(unmergedPath, ['add', '.']);
    await runGit(unmergedPath, ['commit', '-m', 'APP-2 extra work']);
    // dirty: uncommitted change
    const dirtyPath = await addWorktree(repo, root, 'itsaplan/APP-3', 'APP-3');
    await Bun.write(path.join(dirtyPath, 'dirty.txt'), 'uncommitted\n');

    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    cleanups.push(() => Promise.resolve(ledger.close()));
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 1,
      identifier: 'APP-1',
      worktreePath: mergedPath,
      branch: 'itsaplan/APP-1',
    });
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 2,
      identifier: 'APP-2',
      worktreePath: unmergedPath,
      branch: 'itsaplan/APP-2',
    });
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 3,
      identifier: 'APP-3',
      worktreePath: dirtyPath,
      branch: 'itsaplan/APP-3',
    });
    // A worktree outside the configured root: never touched.
    const outsideBase = await tempDir();
    const outsidePath = path.join(outsideBase, 'outside-wt');
    await runGit(repo.path, ['worktree', 'add', '-b', 'itsaplan/APP-4', outsidePath, 'main']);
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 4,
      identifier: 'APP-4',
      worktreePath: outsidePath,
      branch: 'itsaplan/APP-4',
    });

    const run = capture(base);
    const code = await main(['gc', '--force', '--config', configPath, '--json'], run.io);
    expect(code).toBe(0);
    const envelope = JSON.parse(run.stdout()) as { ok: boolean; result: Record<string, unknown> };
    const result = envelope.result!;
    expect(result['removedWorktrees']).toBe(2);
    expect(result['dirtyWorktrees']).toBe(1);
    expect(result['branchesDeleted']).toBe(1);
    expect(result['branchesKeptUnmerged']).toBe(1);

    // merged worktree gone, its branch deleted
    expect(await rejection(Bun.file(mergedPath).stat())).toMatchObject({ code: 'ENOENT' });
    expect(await runGit(repo.path, ['show-ref', '--verify', '--quiet', 'refs/heads/itsaplan/APP-1']).then(
      () => true,
      () => false,
    )).toBe(false);
    // unmerged worktree gone, its branch kept with the commit intact
    expect(await rejection(Bun.file(unmergedPath).stat())).toMatchObject({ code: 'ENOENT' });
    expect(await runGit(repo.path, ['show-ref', '--verify', '--quiet', 'refs/heads/itsaplan/APP-2']).then(
      () => true,
      () => false,
    )).toBe(true);
    expect(await runGit(repo.path, ['rev-list', '--count', 'main..itsaplan/APP-2'])).toBe('1');
    // dirty worktree kept with its content, pointer intact
    expect(await Bun.file(path.join(dirtyPath, 'dirty.txt')).exists()).toBe(true);
    expect(ledger.getIssue(`${REF}:1`)?.worktreePath).toBeNull();
    expect(ledger.getIssue(`${REF}:3`)?.worktreePath).toBe(await fs.realpath(dirtyPath));
    // outside-root worktree untouched. A directory: Bun.file(dir).exists() is
    // false on Bun 1.4.5, so stat it instead.
    expect(await Bun.file(outsidePath).stat().then(() => true)).toBe(true);
    expect(ledger.getIssue(`${REF}:4`)?.worktreePath).toBe(await fs.realpath(outsidePath));

    // the JSON result carries the dirty diff and the kept-branch detail
    expect(result['dirtyDetails']).toEqual(
      expect.arrayContaining([expect.stringContaining('dirty worktree kept'), expect.stringContaining('dirty.txt')]),
    );
    expect(result['keptBranchDetails']).toEqual([
      expect.stringContaining('itsaplan/APP-2 has unmerged commits; kept'),
    ]);

    // the human output names the dirty diff and the kept branch
    const text = capture(base);
    await main(['gc', '--force', '--config', configPath], text.io);
    expect(text.stdout()).toContain('dirty worktrees kept: 1');
    expect(text.stdout()).toContain('dirty.txt');
  });

  it('--force never removes a worktree a live run holds a lease on', async () => {
    const base = await tempDir();
    const repo = await createTempRepo('itsaplan-gc-lease-');
    cleanups.push(() => repo.cleanup());
    const stateDir = path.join(base, 'state');
    const root = path.join(base, 'worktrees');
    const configPath = await writeTestConfig(base, { stateDir, worktreeRoot: root, repo: repo.path });

    const leasedPath = await addWorktree(repo, root, 'itsaplan/APP-1', 'APP-1');
    const worktreeLeasedPath = await addWorktree(repo, root, 'itsaplan/APP-2', 'APP-2');
    const alias = path.join(base, 'root-alias');
    await fs.symlink(root, alias, 'dir');
    const worktreeAlias = path.join(alias, 'test', 'APP', 'APP-2');
    const worktreeLease = `worktree:${await fs.realpath(worktreeLeasedPath)}`;

    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    cleanups.push(() => Promise.resolve(ledger.close()));
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 1,
      identifier: 'APP-1',
      worktreePath: leasedPath,
      branch: 'itsaplan/APP-1',
    });
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 2,
      identifier: 'APP-2',
      worktreePath: worktreeAlias,
      branch: 'itsaplan/APP-2',
    });
    // Live leases: this test process owns them and the TTL is unexpired, the
    // same shape a scheduler run leaves while the backend executes.
    ledger.acquireLease(`issue:${REF}:1`, 'run_live_1', { ttlMs: 60_000 });
    ledger.acquireLease(worktreeLease, 'run_live_2', { ttlMs: 60_000 });

    const run = capture(base);
    const code = await main(['gc', '--force', '--config', configPath, '--json'], run.io);
    expect(code).toBe(0);
    const result = (JSON.parse(run.stdout()) as { result: Record<string, number> }).result!;

    // Both leased worktrees are skipped: kept on disk, pointers intact.
    expect(result['leasedWorktrees']).toBe(2);
    expect(result['removedWorktrees']).toBe(0);
    // Worktrees are directories: Bun.file(dir).exists() is false on Bun 1.4.5, so stat them.
    expect(await Bun.file(leasedPath).stat().then(() => true)).toBe(true);
    expect(await Bun.file(worktreeLeasedPath).stat().then(() => true)).toBe(true);
    expect(ledger.getIssue(`${REF}:1`)?.worktreePath).toBe(leasedPath);
    expect(ledger.getIssue(`${REF}:2`)?.worktreePath).toBe(worktreeAlias);
    // The branches survive too.
    expect(await runGit(repo.path, ['show-ref', '--verify', '--quiet', 'refs/heads/itsaplan/APP-1']).then(
      () => true,
      () => false,
    )).toBe(true);

    // The leases themselves are untouched by gc.
    expect(ledger.leases.get(`issue:${REF}:1`)?.runId).toBe('run_live_1');

    // Once no live lease remains, the same sweep removes the worktrees.
    ledger.releaseLease(`issue:${REF}:1`, 'run_live_1');
    ledger.releaseLease(worktreeLease, 'run_live_2');
    const second = capture(base);
    await main(['gc', '--force', '--config', configPath, '--json'], second.io);
    const secondResult = (JSON.parse(second.stdout()) as { result: Record<string, number> }).result!;
    expect(secondResult['removedWorktrees']).toBe(2);
    expect(await rejection(Bun.file(leasedPath).stat())).toMatchObject({ code: 'ENOENT' });
    expect(await rejection(Bun.file(worktreeLeasedPath).stat())).toMatchObject({ code: 'ENOENT' });
  });

  it('--force refuses to remove a worktree with gitignored files and prints them', async () => {
    const base = await tempDir();
    const repo = await createTempRepo('itsaplan-gc-ignored-');
    await repo.write('.gitignore', 'ignored.txt\n');
    await repo.commit('.gitignore', 'ignored.txt\n', 'add gitignore');
    cleanups.push(() => repo.cleanup());
    const stateDir = path.join(base, 'state');
    const root = path.join(base, 'worktrees');
    const configPath = await writeTestConfig(base, { stateDir, worktreeRoot: root, repo: repo.path });

    const ignoredPath = await addWorktree(repo, root, 'itsaplan/APP-1', 'APP-1');
    await Bun.write(path.join(ignoredPath, 'ignored.txt'), 'precious local state\n');

    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    cleanups.push(() => Promise.resolve(ledger.close()));
    ledger.upsertIssue({
      projectRef: REF,
      issueId: 1,
      identifier: 'APP-1',
      worktreePath: ignoredPath,
      branch: 'itsaplan/APP-1',
    });

    const run = capture(base);
    const code = await main(['gc', '--force', '--config', configPath, '--json'], run.io);
    expect(code).toBe(0);
    const result = (JSON.parse(run.stdout()) as { result: Record<string, unknown> }).result!;

    // `git worktree remove` would delete ignored.txt; gc refuses.
    expect(result['ignoredWorktrees']).toBe(1);
    expect(result['removedWorktrees']).toBe(0);
    expect(await Bun.file(path.join(ignoredPath, 'ignored.txt')).text()).toContain('precious local state');
    expect(ledger.getIssue(`${REF}:1`)?.worktreePath).toBe(await fs.realpath(ignoredPath));
    expect(result['ignoredDetails']).toEqual(
      expect.arrayContaining([expect.stringContaining('ignored files kept'), expect.stringContaining('ignored.txt')]),
    );

    // The human output prints the refused entries too.
    const text = capture(base);
    await main(['gc', '--force', '--config', configPath], text.io);
    expect(text.stdout()).toContain('worktrees with ignored files kept: 1');
    expect(text.stdout()).toContain('!! ignored.txt');
  });

  it('sweeps every issue row, not only the first 100', async () => {
    const base = await tempDir();
    const repo = await createTempRepo('itsaplan-gc-pages-');
    cleanups.push(() => repo.cleanup());
    const stateDir = path.join(base, 'state');
    const root = path.join(base, 'worktrees');
    const configPath = await writeTestConfig(base, { stateDir, worktreeRoot: root, repo: repo.path });

    // 105 stale pointers: the repository's default 100-row limit must not
    // stop the sweep at the first page.
    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    cleanups.push(() => Promise.resolve(ledger.close()));
    for (let index = 1; index <= 105; index += 1) {
      ledger.upsertIssue({
        projectRef: REF,
        issueId: index,
        identifier: `APP-${index}`,
        worktreePath: path.join(root, 'test', 'APP', `APP-${index}`),
        branch: `itsaplan/APP-${index}`,
      });
    }

    const run = capture(base);
    const code = await main(['gc', '--config', configPath, '--json'], run.io);
    expect(code).toBe(0);
    const result = (JSON.parse(run.stdout()) as { result: Record<string, number> }).result!;
    expect(result['missingWorktrees']).toBe(105);
    expect(ledger.listIssues({ limit: 1000 }).every((issue) => issue.worktreePath === null)).toBe(true);
  });
});
