import { vi } from 'bun:test';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Scheduler } from '../../src/intake/scheduler.js';
import { WorkspaceManager } from '../../src/workspace/worktree.js';
import { FakeItsaplanServer, type BoardIssueSpec, type FakeResponse, type RecordedRequest } from './server.js';
import { isProcessAlive } from '../../src/workspace/lock.js';
import * as git from '../../src/workspace/git.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

/**
 * Shutdown semantics: the final result still reaches the server after
 * `stop()` (its own bounded deadline, not the aborted claim signal), a board
 * claim dropped at shutdown is deleted so the next scan re-runs it, and a
 * crash between run start and the report fails the run instead of leaving
 * the row `running` with the issue lease held.
 */
type IssueLeaseMethod = { acquireIssueLease(...args: unknown[]): Promise<boolean> };

describe('e2e shutdown semantics', () => {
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
    vi.restoreAllMocks();
    await harness?.cleanup();
    server.queueResults.clear();
    server.comments.clear();
    server.requests.length = 0;
  });

  it('aborts a stalled worklog and drains every lease before returning', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    const router = server as unknown as { route(path: string, request: RecordedRequest, response: FakeResponse): Promise<void> };
    const route = router.route.bind(server);
    let worklog: FakeResponse | undefined;
    let closed = false;
    vi.spyOn(router, 'route').mockImplementation(async (url, request, response) => {
      if (url.endsWith('/worklogs')) {
        worklog = response;
        // The client goes away (its claim signal is aborted) before any answer.
        request.signal.addEventListener('abort', () => { closed = true; });
        return;
      }
      await route(url, request, response);
    });
    server.enqueueRun({ id: 'stalled-worklog', issueId: 81, issueIdentifier: 'APP-81' });
    const scheduler = harness.buildScheduler({ once: false });
    const done = scheduler.run();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await waitFor(() => worklog !== undefined);
      expect(harness.ledger.leases.list()).toHaveLength(2);
      scheduler.stop();
      await Promise.race([done, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('shutdown did not abort the stalled worklog')), 2_000);
      })]);
      expect(harness.ledger.leases.list()).toEqual([]);
      await waitFor(() => closed);
      expect(server.queueResults.get('stalled-worklog')?.status).toBe('success');
      harness.ledger.close();
    } finally {
      clearTimeout(deadline);
      worklog?.end('{}');
      scheduler.stop();
      await done;
    }
  });

  it('kills a blocked git push and drains the task before returning', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    const hook = path.join(remote.clone, '.git', 'hooks', 'pre-push');
    const pidFile = path.join(harness.stateDir, 'push.pid');
    // The path is passed as data, never interpolated into shell syntax unquoted.
    // node:fs: the hook must be executable, and Bun.write ignores `mode`.
    await fs.writeFile(hook, `#!/bin/sh\necho $$ > '${pidFile.replaceAll("'", "'\\''")}'\nsleep 60\n`, { mode: 0o700 });
    server.enqueueRun({ id: 'stalled-git', issueId: 82, issueIdentifier: 'APP-82' });
    const scheduler = harness.buildScheduler({ once: false });
    const done = scheduler.run();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      const pid = await waitFor(() => Bun.file(pidFile).text().then(Number, () => null));
      expect(isProcessAlive(pid!)).toBe(true);
      scheduler.stop();
      await Promise.race([done, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('shutdown did not abort git')), 3_000);
      })]);
      expect(harness.ledger.leases.list()).toEqual([]);
      await waitFor(() => !isProcessAlive(pid!));
    } finally {
      clearTimeout(deadline);
      if (await Bun.file(hook).exists()) await Bun.file(hook).delete();
      scheduler.stop();
      await done;
    }
  });

  it('keeps overlapping queue attempts in separate active handles while the issue lease serializes them', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true },
      concurrency: 2, agentEnv: { FAKE_ACP_MODE: 'slow' } });
    server.enqueueRun({ id: 'overlap', issueId: 83, issueIdentifier: 'APP-83', attempts: 1 });
    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 60_000 });
    const done = scheduler.run();
    try {
      await waitFor(() => harness.ledger.getRun('q-work-overlap~1')?.status === 'running');
      await waitFor(() => server.requests.some((request) => request.path === '/agent-runs/overlap/heartbeat'));
      server.enqueueRun({ id: 'overlap', issueId: 83, issueIdentifier: 'APP-83', attempts: 2 });
      await waitFor(() => harness.ledger.getRun('q-work-overlap~2')?.status === 'pending');
      expect((scheduler as unknown as { active: Map<string, unknown> }).active.size).toBe(2);
      expect(harness.ledger.leases.get('issue:work/APP:83')?.runId).toBe('q-work-overlap~1');
      expect(harness.ledger.getRun('q-work-overlap~2')?.startedAt).toBeNull();
    } finally {
      scheduler.stop();
      await done;
    }
    const results = server.requests.filter((request) => request.path === '/agent-runs/overlap/result');
    expect(results.map((request) => request.json())).toEqual([expect.objectContaining({ attempt: 1 })]);
    expect(harness.ledger.leases.list()).toEqual([]);
  });

  it('cancels a stalled ACP fallback commit read and drains without pushing or reporting failure', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true },
      agentEnv: { FAKE_ACP_SKIP_RESULT: '1' } });
    const original = git.commitsBetween;
    const release = new AbortController();
    let reads = 0;
    let reading = false;
    vi.spyOn(git, 'commitsBetween').mockImplementation(async (base, branch, cwd, options = {}) => {
      if (++reads === 1) return original(base, branch, cwd, options); // Workspace preparation.
      reading = true;
      await git.git(['-c', 'alias.wait=!sleep 60', 'wait'], {
        ...options, cwd, signal: options.signal ?? release.signal,
      });
      return [];
    });
    const push = vi.spyOn(WorkspaceManager.prototype, 'push');
    server.enqueueRun({ id: 'stalled-commits', issueId: 84, issueIdentifier: 'APP-84' });
    const scheduler = harness.buildScheduler({ once: false });
    const done = scheduler.run();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    try {
      await waitFor(() => reading);
      scheduler.stop();
      await Promise.race([done, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error('shutdown did not abort the ACP commit read')), 2_000);
      })]);
      expect(harness.ledger.getRun('q-work-stalled-commits~1')?.status).toBe('canceled');
      expect(server.queueResults.get('stalled-commits')?.error).toBe('canceled');
      expect(harness.ledger.leases.list()).toEqual([]);
      expect(push).not.toHaveBeenCalled();
    } finally {
      clearTimeout(deadline);
      release.abort();
      scheduler.stop();
      await done;
    }
  });

  it('delivers the canceled result to the server after stop()', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
    });
    server.enqueueRun({ id: 'run_610', issueId: 1, issueIdentifier: 'APP-1' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_610~1'),
      30_000,
      50,
    );

    scheduler.stop();
    await done;

    // The claim signal is aborted here; the final report must still land.
    const result = server.queueResults.get('run_610');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('failed');
    expect(result!['error']).toBe('canceled');
    expect(harness.ledger.getRun('q-work-run_610~1')?.status).toBe('canceled');
  });

  it('deletes a board claim dropped at shutdown so the next scan re-runs it', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, board: true },
      columns: ['To Do'],
      labels: [],
      boardIntervalMs: 50,
      agentEnv: { FAKE_ACP_MODE: 'slow' },
      anyAssignee: true,
    });
    // The queue slow run takes the agent's only slot first.
    server.enqueueRun({ id: 'run_620', issueId: 8, issueIdentifier: 'APP-8' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_620~1'),
      30_000,
      50,
    );

    // Now the board claims a second issue; it parks on the busy gate.
    const boardIssue: BoardIssueSpec = {
      id: 9,
      identifier: 'APP-9',
      title: 'Claimed while the slot is busy',
      columnId: 'col-1',
      updatedAt: '2026-01-01T00:00:00Z',
    };
    server.setBoardIssues([boardIssue]);
    const boardRowId = await waitFor(() => {
      const rows = harness.ledger.listRuns({ source: 'board', limit: 5 });
      return rows.length === 1 ? rows[0]!.id : null;
    }, 30_000, 50);

    scheduler.stop();
    await done;

    // The dropped claim left no canceled row behind: dedupe would skip the
    // issue forever. The pending row is gone, so the next scan re-runs it.
    expect(harness.ledger.getRun(boardRowId!)).toBeNull();
    expect(harness.ledger.listRuns({ source: 'board', limit: 5 })).toHaveLength(0);
    expect(harness.ledger.leases.get('issue:work/APP:9')).toBeNull();
    // The slow queue run was canceled and still reported.
    expect(server.queueResults.get('run_620')!['error']).toBe('canceled');

    // A second scan claims the dropped issue again: its restored state hash
    // differs from the issue's, so dedupe no longer reads it as unchanged.
    const second = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const secondDone = second.run();
    await waitFor(() => harness.ledger.listRuns({ source: 'board', limit: 5 }).length === 1, 30_000, 50);
    second.stop();
    await secondDone;
    expect(harness.ledger.listRuns({ source: 'board', limit: 5 }).map((run) => run.issueRef)).toEqual([
      'work/APP:9',
    ]);
  });

  it('releases a claim whose processing throws before the run starts, and frees its lease', async () => {
    // The issue lease is taken, then processing throws before the run starts.
    const real = (Scheduler.prototype as unknown as IssueLeaseMethod).acquireIssueLease;
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockImplementationOnce(
      async function (this: unknown, ...args: unknown[]) {
        await real.apply(this, args);
        throw new Error('processing exploded before start');
      },
    );

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_640', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    expect(harness.ledger.getRun('q-work-run_640~1')).toBeNull();
    expect(harness.ledger.leases.get('issue:work/APP:21')).toBeNull();
  });

  it('drops a queue claim on a busy issue without leaving a pending row', async () => {
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockResolvedValueOnce(false);

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_641', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    // No phantom pending row: status, latest run and the attempt count agree.
    expect(harness.ledger.getRun('q-work-run_641~1')).toBeNull();
    expect(harness.ledger.listRuns({ status: 'pending' })).toHaveLength(0);
    expect(harness.ledger.latestRunFor('work/APP:21')).toBeNull();
    expect(harness.ledger.countRunsFor('work/APP:21')).toBe(0);
  });

  it('keeps a live run row and its cancel request when a duplicate claim is dropped', async () => {
    vi.spyOn(Scheduler.prototype as unknown as IssueLeaseMethod, 'acquireIssueLease').mockResolvedValueOnce(false);

    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    // The first attempt of this run id is live and holds the issue lease.
    harness.ledger.acquireLease('issue:work/APP:21', 'q-work-run_642~1');
    harness.ledger.createRun({
      id: 'q-work-run_642~1',
      issueRef: 'work/APP:21',
      source: 'queue',
      trigger: 'queue',
      agent: 'claude',
      status: 'running',
    });
    harness.ledger.updateRun('q-work-run_642~1', { error: 'earlier failure' });
    harness.ledger.markCancelRequested('q-work-run_642~1');
    server.enqueueRun({ id: 'run_642', issueId: 21, issueIdentifier: 'APP-21' });

    await harness.runOnce();

    const row = harness.ledger.getRun('q-work-run_642~1');
    expect(row?.status).toBe('running');
    expect(row?.cancelRequested).toBe(true);
    expect(row?.error).toBe('earlier failure');
  });

  it('reconciles more than 1000 orphaned pending runs at startup', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    for (let index = 0; index < 1001; index += 1) {
      harness.ledger.createRun({
        id: `q-work-orphan_${index}`,
        issueRef: `work/APP:${1000 + index}`,
        source: 'queue',
        trigger: 'queue',
        agent: 'claude',
        status: 'pending',
      });
    }

    const recovered = harness.buildScheduler().recover();

    expect(recovered.pendingMarkedFailed).toBe(1001);
    expect(harness.ledger.listRuns({ status: 'pending' })).toHaveLength(0);
  });

  it('counts every prior run of an issue past 1000 when numbering a new attempt', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    for (let index = 0; index < 1001; index += 1) {
      harness.ledger.createRun({
        id: `q-work-history_${index}`,
        issueRef: 'work/APP:22',
        source: 'queue',
        trigger: 'queue',
        agent: 'claude',
        status: 'failed',
      });
    }
    // Chat claims carry no attempt number, so the scheduler computes it.
    const scheduler = harness.buildScheduler() as unknown as { ensureRunRow(...args: unknown[]): { attempt: number } };
    const row = scheduler.ensureRunRow(
      { agentName: 'claude' },
      { runId: 'c-attempt', source: 'chat', trigger: 'chat' },
      'work/APP:22',
    );

    expect(row.attempt).toBe(1002);
  });

  it('reports a canceled run as canceled and never pushes it, even when the agent answers end_turn', async () => {
    const pushSpy = vi.spyOn(WorkspaceManager.prototype, 'push');
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow-end-turn' },
    });
    server.enqueueRun({ id: 'run_660', issueId: 23, issueIdentifier: 'APP-23' });

    const scheduler = harness.buildScheduler({ once: false, heartbeatIntervalMs: 500 });
    const done = scheduler.run();
    await waitFor(
      () => harness.ledger.listRuns({ status: 'running', limit: 10 }).some((run) => run.id === 'q-work-run_660~1'),
      30_000,
      50,
    );

    scheduler.stop();
    await done;

    expect(harness.ledger.getRun('q-work-run_660~1')?.status).toBe('canceled');
    expect(server.queueResults.get('run_660')!['status']).toBe('failed');
    expect(server.queueResults.get('run_660')!['error']).toBe('canceled');
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('fails a run whose post-start processing crashes instead of stranding it running', async () => {
    // A crash between the run's start and its report (here: the push step
    // rejecting) must finish the row as failed and release the issue lease.
    const pushSpy = vi
      .spyOn(WorkspaceManager.prototype, 'push')
      .mockRejectedValue(new Error('git exploded during push'));

    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
    });
    server.enqueueRun({ id: 'run_630', issueId: 2, issueIdentifier: 'APP-2' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.failed).toBe(1);

    const run = harness.ledger.getRun('q-work-run_630~1');
    expect(run?.status).toBe('failed');
    expect(run?.error).toContain('git exploded during push');
    // The issue lease was released, not left behind.
    expect(harness.ledger.leases.get('issue:work/APP:2')).toBeNull();
    // The failure still reached the server.
    expect(server.queueResults.get('run_630')!['status']).toBe('failed');
    expect(String(server.queueResults.get('run_630')!['error'] ?? '')).toContain('git exploded');
    pushSpy.mockRestore();
  });
});
