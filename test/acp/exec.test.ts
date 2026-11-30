import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'bun:test';
import { main, type CliIo } from '../../src/cli.js';
import { ledgerHandoff } from '../../src/backends/acp.js';
import type { RunOutcome, RunTask } from '../../src/backends/types.js';
import { Ledger } from '../../src/ledger/db.js';
import { WorkspaceManager } from '../../src/workspace/worktree.js';
import { createTempRepo, makeTempDir, type TempRepo } from '../fixtures/tmp-repo.js';
import { FAKE_AGENT } from './helpers.js';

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
  const stdout = {
    write(text: string): void {
      out += text;
    },
  };
  const stderr = {
    write(text: string): void {
      err += text;
    },
  };
  return { io: { stdout, stderr, cwd, env }, stdout: () => out, stderr: () => err };
}

interface TestEnv {
  repo: TempRepo;
  stateDir: string;
  worktreeRoot: string;
  configPath: string;
}

async function setupConfig(agentEnv: Record<string, string>): Promise<TestEnv> {
  const repo = await createTempRepo('itsaplan-exec-');
  const stateDir = await makeTempDir('itsaplan-exec-state-');
  const worktreeRoot = path.join(stateDir, 'worktrees');
  const config = {
    stateDir,
    logLevel: 'error',
    instances: [
      {
        name: 'test',
        url: 'http://127.0.0.1:9',
        project: 'APP',
        repo: repo.path,
        agent: {
          preset: 'custom',
          command: process.execPath,
          args: [FAKE_AGENT],
          model: null,
          effort: null,
          env: agentEnv,
        },
        workspace: {
          provider: 'git',
          branchTemplate: 'itsaplan/{identifier}',
          base: 'main',
          root: worktreeRoot,
          sync: 'none',
          push: 'never',
        },
        execution: {
          provider: 'acp',
          orca: { mode: 'worker' },
          timeoutMs: 60_000,
        },
        permissions: { mode: 'workspace', allow: [], deny: [] },
        reporting: { board: { comment: true, moveTo: null } },
      },
    ],
  };
  const configPath = path.join(stateDir, 'itsaplan-acp.json');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await Bun.write(configPath, JSON.stringify(config, null, 2));
  cleanups.push(() => repo.cleanup());
  cleanups.push(() => fs.rm(stateDir, { recursive: true, force: true }));
  return { repo, stateDir, worktreeRoot, configPath };
}

interface ExecResult {
  code: number;
  json: {
    ok: boolean;
    result: {
      run: {
        id: string;
        status: string;
        summary: string;
        error: string | null;
        attempt: number;
        agent: { preset: string; command: string; args: string[]; source: string };
        branch: string;
        base: string;
        worktree: string;
        created: boolean;
        commits: string[];
        checks: Array<{ name: string; status: string }>;
        prs: Array<{ url: string }>;
        sessionId: string | null;
        priorSessionId: string | null;
      };
    };
  };
}

async function execOnce(env: TestEnv, extraArgs: string[] = []): Promise<ExecResult> {
  const io = capture(env.stateDir, {});
  const code = await main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--json', ...extraArgs], io.io);
  return { code, json: JSON.parse(io.stdout()) as ExecResult['json'] };
}

describe('exec command (E2E with the fake agent)', () => {
  it('creates the workspace, runs the agent, and persists the result', async () => {
    const env = await setupConfig({});
    const { code, json } = await execOnce(env);

    expect(code).toBe(0);
    expect(json.ok).toBe(true);
    const run = json.result.run;
    expect(run.status).toBe('success');
    expect(run.branch).toBe('itsaplan/APP-1');
    expect(run.agent.preset).toBe('custom');
    expect(run.agent.command).toBe(process.execPath);
    expect(run.agent.source).toBe('custom');
    expect(run.sessionId).toMatch(/^fake-sess-\d+$/);

    // The workspace was created and the agent edited and committed a file.
    const worktree = run.worktree;
    expect(worktree.startsWith(await fs.realpath(env.worktreeRoot))).toBe(true);
    const edited = await Bun.file(path.join(worktree, 'fake-agent.txt')).text();
    expect(edited).toContain('fake agent output for APP-1');
    expect(run.commits.length).toBe(1);

    // The result file exists inside the worktree.
    const resultFile = path.join(worktree, '.itsaplan', 'runs', `${run.id}.json`);
    expect(await Bun.file(resultFile).json()).toMatchObject({ status: 'success' });

    // The ledger run is persisted with the outcome and the ACP session.
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    try {
      const record = ledger.getRun(run.id);
      expect(record?.status).toBe('success');
      expect(record?.source).toBe('manual');
      expect(record?.agent).toBe('custom');
      expect(record?.acpSessionId).toBe(run.sessionId);
      expect(record?.resultJson).toContain('Fake agent completed work for APP-1');
      expect(record?.endedAt).toBeGreaterThan(0);

      const events = ledger.listEvents(run.id);
      expect(events.some((event) => event.kind === 'message')).toBe(true);

      const issue = ledger.getIssueByIdentifier('test/APP', 'APP-1');
      expect(issue?.branch).toBe('itsaplan/APP-1');
      expect(issue?.worktreePath).toBe(worktree);
    } finally {
      ledger.close();
    }
  });

  it('reuses the workspace and the prior ACP session on a second run', async () => {
    const env = await setupConfig({});
    const first = await execOnce(env);
    expect(first.json.result.run.status).toBe('success');
    expect(first.json.result.run.created).toBe(true);

    const second = await execOnce(env);
    expect(second.code).toBe(0);
    const run = second.json.result.run;
    expect(run.created).toBe(false);
    expect(run.worktree).toBe(first.json.result.run.worktree);
    expect(run.priorSessionId).toBe(first.json.result.run.sessionId);
    expect(run.sessionId).toBe(first.json.result.run.sessionId);
    expect(run.attempt).toBe(2);
  });

  it('reports a failed run with a clear auth error and exit code 1', async () => {
    const env = await setupConfig({ FAKE_ACP_MODE: 'auth-required' });
    const io = capture(env.stateDir);
    const code = await main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--json'], io.io);
    expect(code).toBe(1);
    const json = JSON.parse(io.stdout()) as ExecResult['json'];
    expect(json.ok).toBe(true);
    expect(json.result.run.status).toBe('failed');
    expect(json.result.run.error).toContain('authentication');

    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    try {
      const record = ledger.getRun(json.result.run.id);
      expect(record?.status).toBe('failed');
      expect(record?.error).toContain('authentication');
    } finally {
      ledger.close();
    }
  });

  it('prints a human summary without --json', async () => {
    const env = await setupConfig({});
    const io = capture(env.stateDir);
    const code = await main(['exec', '--issue', 'APP-1', '--config', env.configPath], io.io);
    expect(code).toBe(0);
    const text = io.stdout();
    expect(text).toContain('status: success');
    expect(text).toContain('branch: itsaplan/APP-1');
    expect(text).toContain(`worktree: ${await fs.realpath(path.join(env.worktreeRoot, 'test', 'APP', 'APP-1'))}`);
    expect(text).toContain('Fake agent completed work for APP-1');
  });

  it('rejects unknown flags and a missing --issue', async () => {
    const env = await setupConfig({});
    const missing = capture(env.stateDir);
    expect(await main(['exec', '--config', env.configPath, '--json'], missing.io)).toBe(2);

    const unknown = capture(env.stateDir);
    expect(await main(['exec', '--issue', 'APP-1', '--wat', '--config', env.configPath], unknown.io)).toBe(2);
  });

  it('streams agent events to stderr with --print-events', async () => {
    const env = await setupConfig({});
    const io = capture(env.stateDir);
    const code = await main(
      ['exec', '--issue', 'APP-1', '--config', env.configPath, '--print-events'],
      io.io,
    );
    expect(code).toBe(0);
    expect(io.stderr()).toContain('Fake agent working');
    expect(io.stdout()).toContain('status: success');
  });

  it('waits for a held issue lease and runs once it expires', async () => {
    const env = await setupConfig({});
    const leaseResource = 'issue:test/APP:ident:APP-1';
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    try {
      // Another live run (this process) holds the issue lease briefly.
      expect(ledger.acquireLease(leaseResource, 'run_blocker', { ttlMs: 1_200 })).toBe(true);
      const startedAt = Date.now();
      const { code, json } = await execOnce(env);
      const elapsed = Date.now() - startedAt;

      // exec waited for the lease, then completed normally.
      expect(code).toBe(0);
      expect(json.ok).toBe(true);
      expect(json.result.run.status).toBe('success');
      expect(elapsed).toBeGreaterThanOrEqual(1_100);
      expect(ledger.leases.get(leaseResource)).toBeNull();
    } finally {
      ledger.close();
    }
  });

  it('cannot bypass a canonical worktree lease through a configured root alias', async () => {
    const env = await setupConfig({});
    await fs.mkdir(env.worktreeRoot);
    const alias = path.join(env.stateDir, 'worktree-alias');
    await fs.symlink(env.worktreeRoot, alias, 'dir');
    const config = await Bun.file(env.configPath).json();
    config.instances[0].workspace.root = alias;
    await Bun.write(env.configPath, JSON.stringify(config));
    const branch = capture(env.stateDir);
    expect(await main(['branch', 'APP-1', '--print-path', '--config', env.configPath], branch.io)).toBe(0);
    const real = await fs.realpath(branch.stdout().trim());
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    try {
      ledger.acquireLease(`worktree:${real}`, 'other-run');
      const blocked = capture(env.stateDir);
      expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath], blocked.io)).toBe(1);
      expect(blocked.stdout()).toContain('leased');
      expect(ledger.leases.get(`worktree:${real}`)?.runId).toBe('other-run');
      ledger.releaseLease(`worktree:${real}`, 'other-run');
      expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath], capture(env.stateDir).io)).toBe(0);
    } finally {
      ledger.close();
    }
  });

  it('holds the issue and worktree leases through backend execution', async () => {
    const env = await setupConfig({ FAKE_ACP_DELAY_MS: '600' });
    const worktree = path.join(await fs.realpath(env.stateDir), 'worktrees', 'test', 'APP', 'APP-1');
    const issueLease = 'issue:test/APP:ident:APP-1';
    const worktreeLease = `worktree:${worktree}`;
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));

    const pending = main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--json'], capture(env.stateDir).io);
    try {
      // While the backend runs, both leases exist and are owned by the
      // exec run id, so the scheduler cannot claim the same issue.
      const deadline = Date.now() + 15_000;
      let seen = false;
      while (Date.now() < deadline) {
        const issue = ledger.leases.get(issueLease);
        const tree = ledger.leases.get(worktreeLease);
        if (issue !== null && tree !== null) {
          expect(issue.runId).toMatch(/^m-test-run_/);
          expect(tree.runId).toMatch(/^m-test-run_/);
          seen = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(seen).toBe(true);
    } finally {
      await pending;
    }

    // Both leases are released once the run settles.
    expect(ledger.leases.get(issueLease)).toBeNull();
    expect(ledger.leases.get(worktreeLease)).toBeNull();
    ledger.close();
  });

  it('redacts configured agent.env secrets from exec output', async () => {
    // The agent echoes the env value into its messages and result summary,
    // exactly like a real agent leaking a token it was given.
    const env = await setupConfig({ LEAKABLE_TOKEN: 'super-secret-token-42', FAKE_ACP_ECHO_ENV: 'LEAKABLE_TOKEN' });

    const json = capture(env.stateDir);
    const code = await main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--json'], json.io);
    expect(code).toBe(0);
    expect(json.stdout()).not.toContain('super-secret-token-42');
    expect(json.stdout()).toContain('[REDACTED]');

    const text = capture(env.stateDir);
    await main(['exec', '--issue', 'APP-2', '--config', env.configPath], text.io);
    expect(text.stdout()).not.toContain('super-secret-token-42');
  });

  it.each(['sekret-0123456789-abcdefghij-0123456789', 'success'])('stores the outcome of a finished run redacted, its status and fields intact: %s', async (value) => {
    const env = await setupConfig({ LEAKABLE_TOKEN: value, FAKE_ACP_ECHO_ENV: 'LEAKABLE_TOKEN' });
    const io = capture(env.stateDir);
    expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath], io.io)).toBe(0);
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    const [run] = ledger.listRuns({ limit: 1 });
    // What the next agent on this issue is given.
    const [handedOn] = ledgerHandoff(ledger, run!.issueRef).priorRuns!({} as RunTask);
    ledger.close();
    const stored = JSON.parse(run!.resultJson!) as RunOutcome;
    expect(run!.status).toBe('success');
    expect(stored).toMatchObject({ status: 'success', checks: [{ name: 'fake-check', status: 'pass' }], commits: [expect.any(String)], sessionId: expect.stringMatching(/^fake-sess-/) });
    expect(stored.summary).toContain('Used [REDACTED].');
    expect(stored.summary).not.toContain(value);
    expect(JSON.parse(handedOn!.resultJson!).summary).toBe(stored.summary);
  });

  it('stores a workspace failure redacted', async () => {
    const secret = 'sekret-0123456789-abcdefghij';
    const env = await setupConfig({ LEAKABLE_TOKEN: secret });
    const config = (await Bun.file(env.configPath).json()) as { instances: Array<{ repo: string }> };
    config.instances[0]!.repo = path.join(env.stateDir, secret);
    await Bun.write(env.configPath, JSON.stringify(config));
    const io = capture(env.stateDir);
    expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath], io.io)).toBe(1);
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    const row = JSON.stringify(ledger.listRuns({ limit: 1 }));
    ledger.close();
    expect(row).toContain('[REDACTED]');
    expect(row).not.toContain(secret);
  });

  it('stores an agent error redacted and no longer than a log can bear', async () => {
    const secret = 'sekret-0123456789-abcdefghij-0123456789';
    const env = await setupConfig({ FAKE_ACP_MODE: 'crash-telling', LEAKABLE_TOKEN: secret, FAKE_ACP_ECHO_ENV: 'LEAKABLE_TOKEN' });
    const io = capture(env.stateDir);
    expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--json'], io.io)).toBe(1);
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    const [run] = ledger.listRuns({ limit: 1 });
    ledger.close();
    expect(run!.error).toContain('[REDACTED]');
    expect(run!.error!.length).toBeLessThanOrEqual(2_000);
    expect(JSON.stringify(run)).not.toContain('sekret-0');
  });

  it('logs to the terminal, with configured secrets redacted', async () => {
    const env = await setupConfig({ LEAKABLE_TOKEN: 'super-secret-token-42' });
    const config = (await Bun.file(env.configPath).json()) as { instances: Array<{ workspace: { base: string } }> };
    config.instances[0]!.workspace.base = 'super-secret-token-42';
    await Bun.write(env.configPath, JSON.stringify(config));
    const io = capture(env.stateDir);
    expect(await main(['exec', '--issue', 'APP-1', '--config', env.configPath], io.io)).toBe(1);
    expect(io.stderr()).toMatch(/ERROR workspace ensure failed .*\[REDACTED\]/);
    expect(io.stderr()).not.toContain('super-secret-token-42');
  });

  it('takes its signal listener down after the run', async () => {
    const env = await setupConfig({});
    const before = process.listenerCount('SIGINT');
    const add = vi.spyOn(process, 'on');
    expect((await execOnce(env)).code).toBe(0);
    expect(add.mock.calls.filter(([event]) => String(event) === 'SIGINT')).toHaveLength(1);
    add.mockRestore();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  it('redacts configured secrets from streamed --print-events output', async () => {
    const env = await setupConfig({ LEAKABLE_TOKEN: 'super-secret-token-42', FAKE_ACP_ECHO_ENV: 'LEAKABLE_TOKEN' });
    const io = capture(env.stateDir);
    const code = await main(['exec', '--issue', 'APP-1', '--config', env.configPath, '--print-events'], io.io);
    expect(code).toBe(0);
    expect(io.stderr()).toContain('[REDACTED]');
    expect(io.stderr()).not.toContain('super-secret-token-42');
  });
});

describe('exec issue identity and push', () => {
  it("records the run under an issue's existing API-id reference", async () => {
    const env = await setupConfig({});
    const seed = new Ledger(path.join(env.stateDir, 'ledger.db'));
    seed.upsertIssue({ projectRef: 'test/APP', issueId: 7, identifier: 'APP-1' });
    seed.close();

    const { code } = await execOnce(env);

    expect(code).toBe(0);
    const ledger = new Ledger(path.join(env.stateDir, 'ledger.db'));
    try {
      expect(ledger.listRuns({ limit: 5 })[0]?.issueRef).toBe('test/APP:7');
    } finally {
      ledger.close();
    }
  });

  it('pushes the branch under workspace.push, as the scheduler does', async () => {
    const env = await setupConfig({});
    const config = (await Bun.file(env.configPath).json()) as {
      instances: Array<{ workspace: { push: string } }>;
    };
    config.instances[0]!.workspace.push = 'always';
    await Bun.write(env.configPath, JSON.stringify(config, null, 2));
    const push = vi
      .spyOn(WorkspaceManager.prototype, 'push')
      .mockImplementation(async (workspace) => ({ ...workspace, pushed: false }));

    const { code } = await execOnce(env);

    expect(code).toBe(0);
    expect(push).toHaveBeenCalledTimes(1);
    push.mockRestore();
  });
});
