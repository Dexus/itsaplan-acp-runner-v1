import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { FakeItsaplanServer } from './server.js';
import {
  buildHarness,
  makeRemoteRepo,
  spawnCli,
  waitFor,
  type Harness,
  type RemoteRepo,
} from './harness.js';

const CLI = path.resolve('src/cli.ts');

interface Child {
  process: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  exited: Promise<number>;
}

function spawnCliProcess(args: string[], env: Record<string, string | undefined> = {}): Child {
  const child = Bun.spawn([process.execPath, CLI, ...args], {
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return { process: child, exited: child.exited };
}

describe('e2e CLI process lifecycle', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;
  let slowConfig: string;
  let okConfig: string;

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

  it('refuses a second process while a legacy writer is paused before completing lock contents', async () => {
    const dir = await fs.mkdtemp(path.join(remote.root, 'lock-race-'));
    const lockModule = path.resolve('src/workspace/lock.ts');
    let announce: (message: unknown) => void = () => {};
    const created = new Promise<unknown>((resolve) => {
      announce = resolve;
    });
    // The legacy writer creates the lock file with an exclusive `wx` open
    // (node:fs: Bun has no exclusive-create API), then waits for our message.
    const writer = Bun.spawn({
      cmd: [process.execPath, '-e', `
        import { open } from 'node:fs/promises';
        import { StateLock } from ${JSON.stringify(lockModule)};
        const file = await open(${JSON.stringify(path.join(dir, 'runner.lock'))}, 'wx');
        process.send('created');
        await new Promise((resolve) => process.on('message', resolve));
        await file.writeFile(JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
        await file.close();
        const lock = new StateLock(${JSON.stringify(dir)});
        await lock.acquire();
        await lock.release();
        process.disconnect();
      `],
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      ipc: (message) => announce(message),
    });
    const exited = writer.exited;
    try {
      await created;
      const contender = Bun.spawn([process.execPath, '-e', `
        import { StateLock } from ${JSON.stringify(lockModule)};
        try { await new StateLock(${JSON.stringify(dir)}).acquire(); process.exitCode = 1; }
        catch (error) { if (error.code !== 'locked') throw error; }
      `]);
      expect(await contender.exited).toBe(0);
      writer.send('finish');
      expect(await exited).toBe(0);
    } finally {
      if (writer.exitCode === null) writer.kill('SIGKILL');
      await exited;
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('recovers from a SIGKILL: the orphan is failed, the lease reaped, the worktree reused', async () => {
    const stateDir = await fs.mkdtemp(path.join(path.dirname(remote.root), 'itsaplan-crash-state-'));
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
    });
    slowConfig = await harness.configPath();
    server.enqueueRun({ id: 'run_601', issueId: 1, issueIdentifier: 'APP-1' });

    const child = spawnCliProcess(['run', '--config', slowConfig]);
    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    try {
      const running = await waitFor(
        () => ledger.listRuns({ status: 'running', limit: 10 }).find((run) => run.id === 'q-work-run_601~1'),
        30_000,
        100,
      );
      expect(running).toBeDefined();
      const worktreePath = running!.workspacePath!;
      // The worktree is a directory and Bun.file(dir).exists() is false: stat it.
      await waitFor(() => Bun.file(worktreePath).stat().then(() => true, () => false), 30_000, 100);
      // The killed process holds a live issue lease.
      expect(ledger.leases.get('issue:work/APP:1')?.runId).toBe('q-work-run_601~1');

      child.process.kill('SIGKILL');
      const code = await child.exited;
      expect([137, -1]).toContain(code);

      // Restart with a working agent config on the same state dir and repo.
      const okHarness = await buildHarness({
        remote,
        serverUrl: server.baseUrl,
        stateDir,
        enable: { queue: true },
        agentEnv: {},
      });
      // A separate config directory so the slow config file stays intact.
      const okConfigDir = path.join(stateDir, 'ok');
      await fs.mkdir(okConfigDir, { recursive: true });
      okConfig = await okHarness.configPath(okConfigDir);
      try {
        server.enqueueRun({ id: 'run_602', issueId: 1, issueIdentifier: 'APP-1' });

        const { stdout } = await spawnCli(['run', '--once', '--config', okConfig]);
        expect(stdout).toContain('startup recovery: 1 running and 0 pending runs marked failed');

        // The orphan is failed with the restart reason; the lease was swept.
        const orphan = ledger.getRun('q-work-run_601~1');
        expect(orphan?.status).toBe('failed');
        expect(orphan?.error).toBe('runner restarted');
        expect(ledger.leases.get('issue:work/APP:1')?.runId).toBeUndefined();

        // The follow-up run reused the same worktree and branch, not a copy.
        const followUp = ledger.getRun('q-work-run_602~1');
        expect(followUp?.status).toBe('success');
        expect(followUp?.workspacePath).toBe(worktreePath);
        expect(followUp?.branch).toBe('itsaplan/APP-1');
        expect(server.queueResults.get('run_602')!['status']).toBe('success');

        // The slow run's result never reached the server.
        expect(server.queueResults.has('run_601')).toBe(false);
      } finally {
        try {
          okHarness.ledger.close();
        } catch {
          // already closed
        }
      }
    } finally {
      try {
        ledger.close();
      } catch {
        // already closed
      }
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);

  it('local cancel <run> stops the run within 6s', async () => {
    const stateDir = await fs.mkdtemp(path.join(path.dirname(remote.root), 'itsaplan-cancel-state-'));
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
    });
    const configPath = await harness.configPath();
    server.enqueueRun({ id: 'run_701', issueId: 2, issueIdentifier: 'APP-2' });

    const child = spawnCliProcess(['run', '--config', configPath]);
    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    try {
      await waitFor(
        () => ledger.listRuns({ status: 'running', limit: 10 }).find((run) => run.id === 'q-work-run_701~1'),
        30_000,
        100,
      );

      const cancel = await spawnCli(['cancel', 'q-work-run_701~1', '--config', configPath]);
      expect(cancel.code).toBe(0);
      expect(cancel.stdout).toContain('cancel requested for q-work-run_701~1');

      const canceledAt = Date.now();
      await waitFor(() => server.queueResults.has('run_701'), 30_000, 50);
      expect(Date.now() - canceledAt).toBeLessThan(6_000);

      const result = server.queueResults.get('run_701')!;
      expect(result['status']).toBe('failed');
      expect(result['error']).toBe('canceled');
      expect(ledger.getRun('q-work-run_701~1')?.status).toBe('canceled');

      // Graceful shutdown: SIGTERM stops claims and exits cleanly.
      child.process.kill('SIGTERM');
      const code = await child.exited;
      expect(code).toBe(0);
      expect(ledger.leases.get('issue:work/APP:2')).toBeNull();
    } finally {
      try {
        ledger.close();
      } catch {
        // already closed
      }
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    }
  }, 60_000);
});
