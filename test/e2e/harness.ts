import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig } from '../../src/config/load.js';
import type { InstanceConfig } from '../../src/config/schema.js';
import { Ledger } from '../../src/ledger/db.js';
import { Scheduler, type SchedulerSummary } from '../../src/intake/scheduler.js';
import { silentLogger } from '../../src/util/log.js';
import { runGit } from '../fixtures/tmp-repo.js';

export const fakeAgentPath = fileURLToPath(new URL('../fixtures/fake-acp-agent.mjs', import.meta.url));
export const fakeOrcaSource = fileURLToPath(new URL('../orca/fake-orca.mjs', import.meta.url));

/** Copy the fake orca CLI to an executable `orca` binary path for $PATH-free use. */
export async function materializeFakeOrca(stateDir: string): Promise<string> {
  const binDir = path.join(stateDir, 'bin');
  await fs.mkdir(binDir, { recursive: true });
  const binary = path.join(binDir, 'orca');
  await fs.copyFile(fakeOrcaSource, binary);
  await fs.chmod(binary, 0o755);
  return binary;
}

export interface RemoteRepo {
  /** Bare repository acting as the shared origin. */
  bare: string;
  /** Clone whose `origin` points at the bare remote. */
  clone: string;
  root: string;
  cleanup(): Promise<void>;
}

/** A bare remote plus a clone of it, for push/fetch flows. */
export async function makeRemoteRepo(prefix = 'itsaplan-e2e-remote-'): Promise<RemoteRepo> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const bare = path.join(root, 'origin.git');
  const clone = path.join(root, 'repo');
  await runGit(root, ['init', '--bare', '-b', 'main', bare]);
  // Cloning an empty bare warns but succeeds; seed main and push once.
  await runGit(root, ['clone', bare, clone]);
  await fs.writeFile(path.join(clone, 'README.md'), '# e2e\n', 'utf8');
  await runGit(clone, ['add', '.']);
  await runGit(clone, ['commit', '-m', 'initial']);
  await runGit(clone, ['push', '-u', 'origin', 'main']);
  return {
    bare,
    clone,
    root,
    async cleanup() {
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

export interface HarnessAgentOptions {
  name: string;
  preset?: 'claude' | 'codex';
  /** Agent-scoped queue key; required per agent when queue intake is on. */
  queueKey?: string;
  chatKey?: string;
  concurrency?: number;
  env?: Record<string, string>;
}

export interface HarnessOptions {
  name?: string;
  remote: RemoteRepo;
  /** Overrides the instance repo (defaults to `remote.clone`). */
  repo?: string;
  serverUrl: string;
  stateDir?: string;
  worktreeRoot?: string;
  machine?: string;
  /** Instance-level intake.concurrency cap (total runs across all agents). */
  intakeConcurrency?: number;
  enable?: { queue?: boolean; board?: boolean; chat?: boolean };
  /** Per-channel API key overrides; distinct keys enable fallback tests. */
  apiKeys?: { queue?: string; board?: string; chat?: string };
  /**
   * Explicit agents array. When set, the instance uses per-agent entries
   * (per-agent queue/chat keys) instead of the single-agent shorthand.
   */
  agents?: HarnessAgentOptions[];
  concurrency?: number;
  agentPreset?: 'claude' | 'codex';
  /** ACP agent script run via the Node binary (defaults to the fake agent). */
  agentScript?: string;
  agentEnv?: Record<string, string>;
  boardIntervalMs?: number;
  push?: 'on-success' | 'never' | 'always';
  executionProvider?: 'acp' | 'orca';
  workspaceProvider?: 'git' | 'orca';
  timeoutMs?: number;
  columns?: string[];
  labels?: string[];
  /** Board escape hatch: restore the pre-delegation any-assignee behavior. */
  anyAssignee?: boolean;
  moveTo?: string | null;
  worklog?: boolean;
}

export interface Harness {
  raw: Record<string, unknown>;
  instance: InstanceConfig;
  stateDir: string;
  worktreeRoot: string;
  ledger: Ledger;
  buildScheduler(options?: { once?: boolean; heartbeatIntervalMs?: number; env?: NodeJS.ProcessEnv }): Scheduler;
  runOnce(options?: { heartbeatIntervalMs?: number; env?: NodeJS.ProcessEnv }): Promise<SchedulerSummary>;
  configPath(dir?: string): Promise<string>;
  cleanup(): Promise<void>;
}

/** Build a full raw config object plus a parsed instance for in-process use. */
export async function buildHarness(options: HarnessOptions): Promise<Harness> {
  const stateDir = options.stateDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'itsaplan-e2e-state-')));
  const worktreeRoot = options.worktreeRoot ?? path.join(stateDir, 'worktrees');
  const enable = options.enable ?? { queue: true, board: false, chat: false };
  const apiKey = 'e2e-key';
  const keys = options.apiKeys ?? {};
  const queueKey = keys.queue ?? (enable.queue ? apiKey : undefined);
  const boardKey = keys.board ?? (enable.board ? apiKey : undefined);
  const chatKey = keys.chat ?? (enable.chat ? apiKey : undefined);

  const raw = {
    stateDir,
    logLevel: 'error',
    instances: [
      {
        name: options.name ?? 'work',
        url: options.serverUrl,
        project: 'APP',
        repo: options.repo ?? options.remote.clone,
        ...(options.machine ? { machine: options.machine } : {}),
        ...(options.agents
          ? {
              // Board scanner key stays instance-level in multi-agent mode.
              ...(boardKey !== undefined ? { apiKeys: { board: boardKey } } : {}),
              agents: options.agents.map((agent) => ({
                name: agent.name,
                preset: agent.preset ?? 'claude',
                command: process.execPath,
                args: [options.agentScript ?? fakeAgentPath],
                model: null,
                effort: null,
                concurrency: agent.concurrency ?? 1,
                env: agent.env ?? {},
                // Omit `apiKeys` entirely when the entry has no key of its
                // own (an empty object is a config error by design).
                ...(agent.queueKey === undefined && agent.chatKey === undefined
                  ? {}
                  : {
                      apiKeys: {
                        ...(agent.queueKey !== undefined ? { queue: agent.queueKey } : {}),
                        ...(agent.chatKey !== undefined ? { chat: agent.chatKey } : {}),
                      },
                    }),
              })),
            }
          : {
              apiKeys: {
                ...(queueKey !== undefined ? { queue: queueKey } : {}),
                ...(boardKey !== undefined ? { board: boardKey } : {}),
                ...(chatKey !== undefined ? { chat: chatKey } : {}),
                ...(queueKey === undefined && boardKey === undefined && chatKey === undefined
                  ? { board: apiKey }
                  : {}),
              },
              agent: {
                preset: options.agentPreset ?? 'claude',
                // The fake agent is a Node script: run it through process.execPath
                // (the fixture is not committed with the executable bit).
                command: process.execPath,
                args: [options.agentScript ?? fakeAgentPath],
                model: null,
                effort: null,
                env: options.agentEnv ?? {},
              },
            }),
        intake: {
          ...(options.intakeConcurrency !== undefined ? { concurrency: options.intakeConcurrency } : {}),
          queue: { enabled: enable.queue ?? false, concurrency: options.concurrency ?? 1 },
          board: {
            enabled: enable.board ?? false,
            columns: options.columns ?? ['To Do'],
            labels: options.labels ?? [],
            intervalMs: options.boardIntervalMs ?? 30_000,
            ...(options.anyAssignee ? { anyAssignee: true } : {}),
          },
          chat: { enabled: enable.chat ?? false },
        },
        workspace: {
          provider: options.workspaceProvider ?? 'git',
          branchTemplate: 'itsaplan/{identifier}',
          base: 'main',
          root: worktreeRoot,
          sync: 'ff',
          push: options.push ?? 'on-success',
        },
        execution: {
          provider: options.executionProvider ?? 'acp',
          orca: { mode: 'worker', runPerProject: true },
          timeoutMs: options.timeoutMs ?? 120_000,
        },
        permissions: { mode: 'workspace', allow: [], deny: [] },
        reporting: {
          queue: true,
          board: { comment: true, moveTo: options.moveTo ?? 'In Review' },
          chat: true,
          worklog: options.worklog ?? true,
        },
      },
    ],
  };

  const config = parseConfig(structuredClone(raw));
  const instance = config.instances[0]!;
  const ledger = new Ledger(path.join(stateDir, 'ledger.db'));

  const harness: Harness = {
    raw,
    instance,
    stateDir,
    worktreeRoot,
    ledger,
    buildScheduler(schedulerOptions) {
      return new Scheduler({
        ledger,
        instances: [instance],
        once: schedulerOptions?.once ?? true,
        logger: silentLogger,
        env: { ...process.env, ...(schedulerOptions?.env ?? {}) },
        stateDir,
        heartbeatIntervalMs: schedulerOptions?.heartbeatIntervalMs ?? 500,
        cancelPollMs: 200,
        leaseRenewMs: 250,
      });
    },
    async runOnce(runOptions) {
      const scheduler = harness.buildScheduler({
        once: true,
        heartbeatIntervalMs: runOptions?.heartbeatIntervalMs,
        env: runOptions?.env,
      });
      return scheduler.run();
    },
    async configPath(dir = stateDir) {
      const file = path.join(dir, 'itsaplan-acp.json');
      await fs.writeFile(file, JSON.stringify(raw, null, 2), 'utf8');
      return file;
    },
    async cleanup() {
      try {
        ledger.close();
      } catch {
        // already closed
      }
      await fs.rm(stateDir, { recursive: true, force: true }).catch(() => {});
    },
  };
  return harness;
}

/** Resolve HEAD of a branch in a repo (short sha). */
export async function headOf(repo: string, branch?: string): Promise<string> {
  const ref = branch === undefined ? 'HEAD' : `refs/heads/${branch}`;
  return (await runGit(repo, ['rev-parse', ref])).trim();
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await runGit(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function gitLog(repo: string, ref: string, limit = 20): Promise<string[]> {
  const out = await runGit(repo, ['log', '--oneline', '-n', String(limit), ref]);
  return out.split('\n').filter((line) => line.length > 0);
}

/** Spawn the compiled CLI (`dist/cli.js`); throws when it exits non-zero. */
export function spawnCli(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; expectFailure?: boolean } = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [path.resolve('dist/cli.js'), ...args],
      {
        cwd: options.cwd ?? process.cwd(),
        env: { ...process.env, ...(options.env ?? {}) },
        maxBuffer: 16 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error && error.code === undefined) {
          reject(error);
          return;
        }
        const code = typeof error?.code === 'number' ? error.code : 0;
        resolve({ stdout, stderr, code });
      },
    );
  });
}

/** Wait until `probe` resolves truthy, rejecting after `timeoutMs`. */
export async function waitFor<T>(
  probe: () => T | Promise<T>,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** A temp directory with a cleanup helper. */
export async function tempDir(prefix = 'itsaplan-e2e-'): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return { dir, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}
