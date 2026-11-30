import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import {
  OrcaBackend,
  OrcaCli,
  OrcaError,
  buildSpec,
  classifyTranscriptLine,
  ensureOrcaRun,
  extractRunId,
  isTerminalDispatch,
  parseDispatchView,
  probeOrca,
  resolveOrcaAgent,
  type OrcaBackendOptions,
} from '../../src/backends/orca.js';
import { ensureOrcaWorktree, OrcaWorkspaceProvider, pickWorktree } from '../../src/workspace/orca.js';
import { Ledger } from '../../src/ledger/db.js';
import { issueIdFor } from '../../src/ledger/issues.js';
import { silentLogger, type Logger } from '../../src/util/log.js';
import type { BackendRunInput, RunEvent, RunTask, Workspace } from '../../src/backends/types.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

interface FakeCall {
  argv: string[];
  stdin: string;
}

interface FakeOrca {
  dir: string;
  binDir: string;
  stateFile: string;
  /** Environment with the fake `bin` dir prepended to PATH. */
  env(extra?: Record<string, string | undefined>): Record<string, string | undefined>;
  calls(): Promise<FakeCall[]>;
}

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await Bun.write(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Install the fake `orca` executable in a temp bin dir. */
async function setupFakeOrca(baked: Record<string, string | undefined> = {}): Promise<FakeOrca> {
  const dir = await makeTempDir('itsaplan-orca-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const source = path.join(import.meta.dir, 'fake-orca.mjs');
  const binary = path.join(binDir, 'orca');
  await Bun.write(binary, Bun.file(source));
  await fs.chmod(binary, 0o755);
  const logFile = path.join(dir, 'calls.log');
  const stateFile = path.join(dir, 'state.json');
  const baseEnv: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
    FAKE_ORCA_LOG: logFile,
    FAKE_ORCA_STATE: stateFile,
    FAKE_ORCA_ROOT: path.join(dir, 'worktrees'),
    ...baked,
  };
  return {
    dir,
    binDir,
    stateFile,
    env: (extra: Record<string, string | undefined> = {}) => ({ ...baseEnv, ...extra }),
    calls: async () => {
      try {
        const text = await Bun.file(logFile).text();
        return text
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as FakeCall);
      } catch {
        return [];
      }
    },
  };
}

function runTask(overrides: Partial<RunTask> = {}): RunTask {
  return {
    runId: 'run_local_1',
    source: 'manual',
    instanceName: 'test',
    projectRef: 'test/APP',
    issue: { id: 7, identifier: 'APP-1', title: 'Fix the widget' },
    prompt: 'Fix the widget per the issue.',
    trigger: 'exec',
    ...overrides,
  };
}

function workspaceAt(dir: string): Workspace {
  return { path: dir, branch: 'itsaplan/APP-1', base: 'main', created: false, pushed: false };
}

function backendOptions(fake: FakeOrca, extra: Partial<OrcaBackendOptions> = {}, fakeEnv: Record<string, string | undefined> = {}): OrcaBackendOptions {
  return {
    agent: 'claude',
    stateDir: path.join(fake.dir, 'state'),
    pollIntervalMs: 10,
    timeoutMs: 2_000,
    logger: silentLogger,
    cli: { env: fake.env(fakeEnv) },
    ...extra,
  };
}

async function runBackend(
  options: OrcaBackendOptions,
  overrides: Partial<BackendRunInput> = {},
): Promise<{ outcome: Awaited<ReturnType<OrcaBackend['run']>>; events: RunEvent[] }> {
  const backend = new OrcaBackend(options);
  const events: RunEvent[] = [];
  const input: BackendRunInput = {
    task: runTask(),
    workspace: workspaceAt(path.join(os.tmpdir(), 'itsaplan-orca-worktree')),
    signal: new AbortController().signal,
    onEvent: (event) => events.push(event),
    ...overrides,
  };
  const outcome = await backend.run(input);
  return { outcome, events };
}

// ---------------------------------------------------------------------------
// Unit-level behavior
// ---------------------------------------------------------------------------

describe('resolveOrcaAgent', () => {
  it('maps presets and lets an explicit orca agent win', () => {
    expect(resolveOrcaAgent('claude', undefined)).toBe('claude');
    expect(resolveOrcaAgent('codex', undefined)).toBe('codex');
    expect(resolveOrcaAgent('opencode', undefined)).toBe('opencode2');
    expect(resolveOrcaAgent('codex', 'zcode')).toBe('zcode');
    expect(resolveOrcaAgent(undefined, undefined)).toBe('claude');
  });

  it('refuses unknown presets', () => {
    expect(() => resolveOrcaAgent('custom', undefined)).toThrow(/cannot map agent "custom"/);
  });
});

describe('dispatch view parsing', () => {
  it('reads the concise worker-show shape', () => {
    const view = parseDispatchView({ dispatchId: 'ctx_1', state: 'ready', stage: 'input_accepted', liveness: 'live' });
    expect(view.state).toBe('ready');
    expect(view.stage).toBe('input_accepted');
    expect(isTerminalDispatch(view)).toBe(false);
  });

  it('reads the --full shape and terminal markers', () => {
    const view = parseDispatchView({
      dispatch: { id: 'ctx_1', status: 'completed', completedAt: '2026-01-01T00:00:00Z' },
      worker: { state: 'succeeded', stage: 'settled' },
    });
    expect(view.state).toBe('completed');
    expect(view.stage).toBe('settled');
    expect(isTerminalDispatch(view)).toBe(true);
  });

  it('treats settled and endedAt as terminal', () => {
    expect(isTerminalDispatch(parseDispatchView({ state: 'working', settled: true }))).toBe(true);
    expect(isTerminalDispatch(parseDispatchView({ state: 'working', endedAt: 'x' }))).toBe(true);
    expect(isTerminalDispatch(parseDispatchView({ dispatch: { state: 'stopped' } }))).toBe(true);
  });
});

describe('transcript classification', () => {
  it('classifies tool-ish lines', () => {
    expect(classifyTranscriptLine('⏺ Ran: pnpm build')).toBe('tool_call');
    expect(classifyTranscriptLine('tool Bash(ls)')).toBe('tool_call');
    expect(classifyTranscriptLine('⎿ exit 0')).toBe('tool_result');
    expect(classifyTranscriptLine('plain update for the user')).toBe('message');
  });
});

describe('spec building', () => {
  it('embeds the prompt, workspace, and result protocol', () => {
    const spec = buildSpec(runTask(), workspaceAt('/wt'));
    expect(spec).toContain('Fix the widget per the issue.');
    expect(spec).toContain('- Path: `/wt`');
    expect(spec).toContain('- Branch: `itsaplan/APP-1`');
    expect(spec).toContain('ITSAPLAN_RESULT: .itsaplan/runs/run_local_1.json');
    expect(spec).toContain('never force-push');
  });
});

describe('OrcaError', () => {
  it('carries command, exit code, and stderr', () => {
    const error = new OrcaError('boom', { command: 'orca status', exitCode: 3, stderr: 'nope', orcaCode: 'x' });
    expect(error.command).toBe('orca status');
    expect(error.processExitCode).toBe(3);
    expect(error.stderr).toBe('nope');
    expect(error.orcaCode).toBe('x');
    expect(error.code).toBe('orca');
  });
});

describe('extractRunId', () => {
  it('supports the known result shapes', () => {
    expect(extractRunId({ runId: 'run_1' })).toBe('run_1');
    expect(extractRunId({ run: { id: 'run_2' } })).toBe('run_2');
    expect(extractRunId({ run: { runId: 'run_3' } })).toBe('run_3');
    expect(extractRunId({})).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// probeOrca
// ---------------------------------------------------------------------------

describe('probeOrca', () => {
  it('reports a healthy orca', async () => {
    const fake = await setupFakeOrca();
    const probe = await probeOrca({ env: fake.env() });
    expect(probe).toEqual({ available: true, running: true, version: '1.4.282-fake' });
  });

  it('never throws for a missing binary', async () => {
    const probe = await probeOrca({ binary: path.join(os.tmpdir(), 'itsaplan-missing-orca-bin') });
    expect(probe.available).toBe(false);
    expect(probe.running).toBe(false);
    expect(probe.version).toBeNull();
    expect(typeof probe.error).toBe('string');
    expect(probe.error?.length).toBeGreaterThan(0);
  });

  it('maps a failing status command to unavailable', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_STATUS: 'broken' });
    const probe = await probeOrca({ env: fake.env() });
    expect(probe.available).toBe(false);
    expect(probe.error).toBeTruthy();
  });

  it('maps non-JSON output to unavailable', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_STATUS: 'garbage' });
    const probe = await probeOrca({ env: fake.env() });
    expect(probe.available).toBe(false);
    expect(probe.error).toBeTruthy();
  });
});

describe('pickWorktree', () => {
  it('accepts every known result shape', () => {
    const single = { id: 'w1', path: '/a', branch: 'refs/heads/b' };
    expect(pickWorktree({ worktree: single })).toEqual(single);
    expect(pickWorktree({ worktrees: [single] })).toEqual(single);
    expect(pickWorktree(single)).toEqual(single);
    expect(pickWorktree({})).toBeNull();
    expect(pickWorktree({ worktrees: [] })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Workspace provider
// ---------------------------------------------------------------------------

describe('OrcaWorkspaceProvider.ensure', () => {
  it('reuses an existing worktree without creating one', async () => {
    const fake = await setupFakeOrca();
    const existingPath = await fs.realpath(fake.dir);
    const existing = {
      id: 'repo-fake::/existing/wt',
      path: existingPath,
      branch: 'refs/heads/itsaplan/APP-9',
      baseRef: 'main',
    };
    await writeJson(fake.stateFile, { worktrees: { 'itsaplan/APP-9': existing } });

    const ledger = new Ledger(':memory:');
    const provider = new OrcaWorkspaceProvider({ cli: { env: fake.env() }, ledger, logger: silentLogger });
    const workspace = await provider.ensure({
      repo: '/repo',
      branch: 'itsaplan/APP-9',
      base: 'main',
      identifier: 'APP-9',
      instanceName: 'test',
      projectRef: 'test/APP',
      issueId: 9,
    });

    expect(workspace.created).toBe(false);
    expect(workspace.path).toBe(existingPath);
    expect(workspace.branch).toBe('itsaplan/APP-9');
    expect(workspace.pushed).toBe(false);
    expect(workspace.orcaWorktreeId).toBe('repo-fake::/existing/wt');

    const calls = await fake.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(['worktree', 'show', '--worktree', 'branch:itsaplan/APP-9', '--json']);
    expect(calls.filter((call) => call.argv.includes('create'))).toHaveLength(0);

    const row = ledger.getIssue(issueIdFor({ projectRef: 'test/APP', issueId: 9, identifier: 'APP-9' }));
    expect(row?.branch).toBe('itsaplan/APP-9');
    expect(row?.worktreePath).toBe(existingPath);
    expect(row?.orcaWorktreeId).toBe('repo-fake::/existing/wt');
    ledger.close();
  });

  it('creates a missing worktree with --no-parent and a suffix-renamed branch', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_SUFFIX: '1' });
    const warnings: string[] = [];
    const logger: Logger = { ...silentLogger, warn: (message) => warnings.push(message) };

    const ledger = new Ledger(':memory:');
    const provider = new OrcaWorkspaceProvider({ cli: { env: fake.env() }, ledger, logger });
    const workspace = await provider.ensure({
      repo: '/repo',
      branch: 'itsaplan/APP-2',
      base: 'main',
      identifier: 'APP-2',
      instanceName: 'test',
      projectRef: 'test/APP',
      issueId: 2,
    });

    expect(workspace.created).toBe(true);
    expect(workspace.branch).toBe('itsaplan/APP-2-2');
    const createdPath = path.join(fake.dir, 'worktrees', 'APP-2');
    expect(workspace.path).toBe(await fs.realpath(createdPath));
    expect(workspace.orcaWorktreeId).toBe(`repo-fake::${createdPath}`);
    expect(warnings.join(' ')).toContain('different branch');

    const calls = await fake.calls();
    const help = calls.find((call) => call.argv.includes('--help'));
    expect(help?.argv).toEqual(['worktree', 'create', '--help']);
    const create = calls.find((call) => call.argv.includes('create') && !call.argv.includes('--help'));
    expect(create?.argv).toEqual([
      'worktree',
      'create',
      '--name',
      'APP-2',
      '--branch',
      'itsaplan/APP-2',
      '--base-branch',
      'main',
      '--repo',
      '/repo',
      '--no-parent',
      '--json',
    ]);

    const row = ledger.getIssue(issueIdFor({ projectRef: 'test/APP', issueId: 2, identifier: 'APP-2' }));
    expect(row?.branch).toBe('itsaplan/APP-2-2');
    expect(row?.worktreePath).toBe(workspace.path);
    expect(row?.orcaWorktreeId).toBe(`repo-fake::${createdPath}`);
    ledger.close();

    // A later ensure for the actual branch reuses the worktree.
    const reused = await provider.ensure({
      repo: '/repo',
      branch: 'itsaplan/APP-2-2',
      base: 'main',
      identifier: 'APP-2',
      instanceName: 'test',
      projectRef: 'test/APP',
      issueId: 2,
    });
    expect(reused.created).toBe(false);
    expect(reused.branch).toBe('itsaplan/APP-2-2');
    expect((await fake.calls()).filter((call) => call.argv.includes('create') && !call.argv.includes('--help'))).toHaveLength(1);
  });

  it('still returns the workspace when no ledger is configured', async () => {
    const fake = await setupFakeOrca();
    const workspace = await ensureOrcaWorktree(
      {
        repo: '/repo',
        branch: 'itsaplan/APP-3',
        base: 'main',
        identifier: 'APP-3',
        instanceName: 'test',
      },
      { cli: { env: fake.env() }, logger: silentLogger },
    );
    expect(workspace.created).toBe(true);
    expect(workspace.branch).toBe('itsaplan/APP-3');
    expect(workspace.path).toBe(await fs.realpath(path.join(fake.dir, 'worktrees', 'APP-3')));
  });
});

// ---------------------------------------------------------------------------
// Execution backend
// ---------------------------------------------------------------------------

describe('OrcaBackend.run', () => {
  it('maps a succeeded worker with a result file to success and commits', async () => {
    const fake = await setupFakeOrca();
    const workDir = path.join(fake.dir, 'worktree');
    await writeJson(path.join(workDir, '.itsaplan', 'runs', 'run_local_1.json'), {
      status: 'success',
      summary: 'Fixed the widget',
      checks: [{ name: 'tests', status: 'pass', detail: 'pnpm test' }],
      prs: [],
      commits: ['abc123', 'def456'],
    });

    const { outcome, events } = await runBackend(backendOptions(fake), { workspace: workspaceAt(workDir) });

    expect(outcome.status).toBe('success');
    expect(outcome.summary).toBe('Fixed the widget');
    expect(outcome.commits).toEqual(['abc123', 'def456']);
    expect(outcome.checks).toEqual([{ name: 'tests', status: 'pass', detail: 'pnpm test' }]);
    expect(outcome.error).toBeUndefined();

    const calls = await fake.calls();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.argv.includes('--json'))).toBe(true);

    const taskCreate = calls.find((call) => call.argv.includes('task-create'));
    expect(taskCreate?.argv).toEqual(expect.arrayContaining([
      'task-create',
      '--environment',
      'local',
      '--run',
      'run_fake_1',
      '--spec-file',
      '-',
      '--task-title',
      'APP-1',
      '--display-name',
      'APP-1: Fix the widget',
    ]));
    expect(taskCreate?.stdin).toContain('Fix the widget per the issue.');
    expect(taskCreate?.stdin).toContain('ITSAPLAN_RESULT: .itsaplan/runs/run_local_1.json');

    const workerStart = calls.find((call) => call.argv.includes('worker-start'));
    expect(workerStart?.argv).toEqual(expect.arrayContaining([
      'worker-start',
      '--environment',
      'local',
      '--run',
      'run_fake_1',
      '--task',
      'task_fake_1',
      '--worktree',
      `path:${workDir}`,
      '--agent',
      'claude',
      '--name',
      'APP-1',
      '--timeout-ms',
      '2000',
    ]));

    const shows = calls.filter((call) => call.argv.includes('worker-show'));
    expect(shows.length).toBeGreaterThanOrEqual(2);
    expect(shows.every((call) => call.argv.includes('--dispatch') && call.argv.includes('ctx_fake_1'))).toBe(true);
    expect(calls.find((call) => call.argv.includes('worker-stop'))).toBeUndefined();

    const dispatched = events.find((event) => event.type === 'status' && JSON.stringify(event).includes('dispatched'));
    expect(dispatched).toBeDefined();
    expect(events.some((event) => event.type === 'status' && JSON.stringify(event).includes('succeeded'))).toBe(true);
    expect(events.some((event) => event.type === 'tool_call' && JSON.stringify(event).includes('pnpm build'))).toBe(true);
    // The transcript sends the result only of a call that is over.
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({ status: 'completed' });
    expect(events.some((event) => event.type === 'message' && JSON.stringify(event).includes('worker finished'))).toBe(true);
  });

  it('passes model and effort to worker-start when configured', async () => {
    const fake = await setupFakeOrca();
    const workDir = path.join(fake.dir, 'worktree');
    await writeJson(path.join(workDir, '.itsaplan', 'runs', 'run_local_1.json'), {
      status: 'success',
      summary: 'ok',
      checks: [],
      prs: [],
      commits: [],
    });
    const { outcome } = await runBackend(
      backendOptions(fake, { agent: 'opencode', model: 'glm-5.3', effort: 'high' }),
      { workspace: workspaceAt(workDir) },
    );
    expect(outcome.status).toBe('success');
    const workerStart = (await fake.calls()).find((call) => call.argv.includes('worker-start'));
    expect(workerStart?.argv).toEqual(expect.arrayContaining(['--agent', 'opencode2', '--model', 'glm-5.3', '--effort', 'high']));
  });

  it('maps a failed worker to failed with a transcript summary', async () => {
    const fake = await setupFakeOrca();
    const workDir = path.join(fake.dir, 'worktree');
    const { outcome } = await runBackend(
      backendOptions(fake, {}, { FAKE_ORCA_OUTCOME: 'failed' }),
      { workspace: workspaceAt(workDir) },
    );

    expect(outcome.status).toBe('failed');
    expect(outcome.summary).toBe('worker blew up: boom');
    expect(outcome.error).toBeTruthy();
    expect(outcome.commits).toEqual([]);
    expect(outcome.checks).toEqual([]);
  });

  it('keeps polling after a failed worker-show and still settles', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_POLL_ERROR_ONCE: '1' });
    const workDir = path.join(fake.dir, 'worktree');
    await writeJson(path.join(workDir, '.itsaplan', 'runs', 'run_local_1.json'), {
      status: 'success',
      summary: 'recovered from a poll failure',
      checks: [],
      prs: [],
      commits: [],
    });

    const { outcome, events } = await runBackend(
      backendOptions(fake, {}, { FAKE_ORCA_POLL_ERROR_ONCE: '1' }),
      { workspace: workspaceAt(workDir) },
    );

    // One failed poll, then success: the run still yields the final answer.
    expect(outcome.status).toBe('success');
    expect(outcome.summary).toBe('recovered from a poll failure');
    // A retryable poll failure is not an error event (RUN_ERROR would end
    // the AG-UI answer) and not terminal.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const shows = (await fake.calls()).filter((call) => call.argv.includes('worker-show'));
    expect(shows.length).toBeGreaterThanOrEqual(3);
    expect(events.some((event) => event.type === 'status' && JSON.stringify(event).includes('succeeded'))).toBe(true);
  });

  it('stops the worker and cancels on timeout', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_OUTCOME: 'hang' });
    const workDir = path.join(fake.dir, 'worktree');
    const { outcome } = await runBackend(
      backendOptions(fake, { timeoutMs: 150 }, { FAKE_ORCA_OUTCOME: 'hang' }),
      { workspace: workspaceAt(workDir) },
    );

    expect(outcome.status).toBe('canceled');
    expect(outcome.error).toContain('timed out after 150ms');
    const calls = await fake.calls();
    const stop = calls.find((call) => call.argv.includes('worker-stop'));
    expect(stop?.argv).toEqual(expect.arrayContaining(['worker-stop', '--dispatch', 'ctx_fake_1', '--json']));
  });

  it('stops the worker and cancels when the run is aborted', async () => {
    const fake = await setupFakeOrca({ FAKE_ORCA_OUTCOME: 'hang' });
    const workDir = path.join(fake.dir, 'worktree');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60);
    try {
      const { outcome } = await runBackend(
        backendOptions(fake, {}, { FAKE_ORCA_OUTCOME: 'hang' }),
        { workspace: workspaceAt(workDir), signal: controller.signal },
      );
      expect(outcome.status).toBe('canceled');
      expect(outcome.error).toContain('canceled');
      const calls = await fake.calls();
      expect(calls.find((call) => call.argv.includes('worker-stop'))).toBeDefined();
    } finally {
      clearTimeout(timer);
    }
  });

  it('persists one orchestration run per project and reuses it', async () => {
    const fake = await setupFakeOrca();
    const workDir = path.join(fake.dir, 'worktree');
    await writeJson(path.join(workDir, '.itsaplan', 'runs', 'run_local_1.json'), {
      status: 'success',
      summary: 'first pass',
      checks: [],
      prs: [],
      commits: ['c1'],
    });
    await writeJson(path.join(workDir, '.itsaplan', 'runs', 'run_local_2.json'), {
      status: 'success',
      summary: 'second pass',
      checks: [],
      prs: [],
      commits: ['c2'],
    });

    const options = backendOptions(fake);
    const first = await runBackend(options, { workspace: workspaceAt(workDir) });
    expect(first.outcome.status).toBe('success');
    expect(first.outcome.commits).toEqual(['c1']);

    const second = await runBackend(options, {
      task: runTask({ runId: 'run_local_2' }),
      workspace: workspaceAt(workDir),
    });
    expect(second.outcome.status).toBe('success');
    expect(second.outcome.commits).toEqual(['c2']);

    const calls = await fake.calls();
    expect(calls.filter((call) => call.argv.includes('run-create'))).toHaveLength(1);
    const taskCreates = calls.filter((call) => call.argv.includes('task-create'));
    expect(taskCreates).toHaveLength(2);
    expect(taskCreates.every((call) => call.argv.includes('--run') && call.argv.includes('run_fake_1'))).toBe(true);

    const registry = (await Bun.file(path.join(fake.dir, 'state', 'orca', 'runs.json')).json()) as {
      runs: Record<string, { runId: string }>;
    };
    expect(registry.runs['test/APP']?.runId).toBe('run_fake_1');
  });

  it('reuses an orchestration run id through ensureOrcaRun', async () => {
    const fake = await setupFakeOrca();
    const cli = new OrcaCli({ env: fake.env() });
    const stateDir = path.join(fake.dir, 'state');
    const first = await ensureOrcaRun(cli, stateDir, 'test/APP', silentLogger);
    const second = await ensureOrcaRun(cli, stateDir, 'test/APP', silentLogger);
    const third = await ensureOrcaRun(cli, stateDir, 'other/APP', silentLogger);
    expect(first).toBe('run_fake_1');
    expect(second).toBe('run_fake_1');
    expect(third).toBe('run_fake_2');
    expect((await fake.calls()).filter((call) => call.argv.includes('run-create'))).toHaveLength(2);
  });
});
