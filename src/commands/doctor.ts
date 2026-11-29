import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeAcp } from '../acp/connection.js';
import { probeOrca } from '../backends/orca.js';
import { machineFromMarkerComment } from '../report/board.js';
import { BoardConfigError, resolveBoardColumnNames } from '../tracker/board.js';
import { TrackerClient, meUser } from '../tracker/client.js';
import { ensureDir } from '../util/atomic.js';
import { runCommand } from '../util/exec.js';
import { NotImplementedError, UsageError } from '../util/errors.js';
import { isInsideWorkTree } from '../workspace/git.js';
import { parseFlags } from './args.js';
import type { CommandContext, CommandDefinition, CommandResult } from './context.js';

export type DoctorStatus = 'pass' | 'fail' | 'skip' | 'warn';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail?: string;
}

/** How many board issues doctor scans for foreign machine markers. */
const BOARD_MACHINE_SCAN_LIMIT = 10;

function runtimeInfo(): { name: 'bun' | 'node'; version: string; major: number } {
  const bun = (globalThis as { Bun?: { version?: string } }).Bun;
  if (bun) {
    return { name: 'bun', version: bun.version ?? 'unknown', major: 0 };
  }
  const version = process.versions.node;
  const major = Number(version.split('.')[0] ?? 0);
  return { name: 'node', version, major };
}

async function writableCheck(dir: string): Promise<void> {
  await ensureDir(dir);
  const file = path.join(dir, `.doctor-${process.pid}-${Date.now()}.tmp`);
  await fs.writeFile(file, 'ok', 'utf8');
  await fs.unlink(file);
}

async function checkProbe(name: string, probe: () => Promise<unknown>, checks: DoctorCheck[]): Promise<void> {
  try {
    await probe();
    checks.push({ name, status: 'pass' });
  } catch (error) {
    if (error instanceof NotImplementedError || (error as { code?: string }).code === 'not_implemented') {
      checks.push({ name, status: 'skip', detail: 'not implemented in this phase' });
      return;
    }
    checks.push({ name, status: 'fail', detail: (error as Error).message });
  }
}

/**
 * The Orca probe never throws: a missing CLI must show as a failed check,
 * and an installed one reports its version and running state. Unavailable
 * Orca downgrades to a skip (the git workspace and ACP backends work
 * without it) with the reason in the detail.
 */
async function checkOrca(checks: DoctorCheck[], orcaBinaryOverride?: string): Promise<void> {
  const probe = await probeOrca(orcaBinaryOverride ? { binary: orcaBinaryOverride } : {});
  if (probe.available) {
    const running = probe.running ? 'running' : 'not running';
    checks.push({
      name: 'orca',
      status: 'pass',
      detail: `${probe.version ?? 'unknown version'} (${running})`,
    });
    return;
  }
  checks.push({ name: 'orca', status: 'skip', detail: probe.error ?? 'not installed' });
}

function formatMode(mode: number): string {
  return `0${(mode & 0o777).toString(8)}`;
}

/** Warn when the state dir is readable by group/others (expected 0700). */
async function checkStateDirPermissions(dir: string, checks: DoctorCheck[]): Promise<void> {
  try {
    const stat = await fs.stat(dir);
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      checks.push({
        name: 'state-dir-permissions',
        status: 'warn',
        detail: `${dir} is ${formatMode(stat.mode)}; expected 0700 (the ledger and logs live here)`,
      });
      return;
    }
    checks.push({ name: 'state-dir-permissions', status: 'pass', detail: `${dir} (${formatMode(stat.mode)})` });
  } catch {
    // A missing state dir is reported by the writable check.
  }
}

/** Warn when the config file is readable by group/others (expected 0600). */
async function checkConfigPermissions(configPath: string | null, checks: DoctorCheck[]): Promise<void> {
  if (configPath === null) return;
  try {
    const stat = await fs.stat(configPath);
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      checks.push({
        name: 'config-permissions',
        status: 'warn',
        detail: `${configPath} is ${formatMode(stat.mode)}; expected 0600 (it holds API keys)`,
      });
      return;
    }
    checks.push({ name: 'config-permissions', status: 'pass', detail: `${configPath} (${formatMode(stat.mode)})` });
  } catch {
    // A missing config is reported by the config check.
  }
}

function boardRowId(row: unknown): number | null {
  if (typeof row !== 'object' || row === null) return null;
  const id = (row as Record<string, unknown>).id;
  if (typeof id === 'number' && Number.isInteger(id)) return id;
  return null;
}

/**
 * Board mode has no server-side claim: doctor warns when run markers on the
 * project's issues show a different machine scanning the same project, since
 * exactly one board scanner per project is allowed.
 */
async function checkBoardMachines(
  instance: { name: string; project: string; url: string },
  boardApiKey: string,
  localMachine: string,
  checks: DoctorCheck[],
): Promise<void> {
  const name = `board-machines:${instance.name}`;
  const client = new TrackerClient({ baseUrl: instance.url, apiKey: boardApiKey, timeoutMs: 15_000 });
  try {
    const board = await client.board(instance.project);
    const rows = Array.isArray(board.issues) ? board.issues.slice(0, BOARD_MACHINE_SCAN_LIMIT) : [];
    const foreign = new Set<string>();
    for (const row of rows) {
      const issueId = boardRowId(row);
      if (issueId === null) continue;
      let comments: Awaited<ReturnType<TrackerClient['commentsForIssue']>>;
      try {
        comments = await client.commentsForIssue(issueId, instance.project);
      } catch {
        comments = [];
      }
      for (const comment of comments) {
        const machine = machineFromMarkerComment(String(comment.body ?? comment.content ?? ''));
        if (machine !== null && machine !== localMachine) foreign.add(machine);
      }
    }
    if (foreign.size === 0) {
      checks.push({ name, status: 'pass', detail: `no other machine reported runs on ${instance.project}` });
      return;
    }
    checks.push({
      name,
      status: 'warn',
      detail:
        `machines ${[...foreign].join(', ')} reported board runs on ${instance.project}; ` +
        'run exactly one board scanner per project (queue intake is server-arbitrated and safe to fan out)',
    });
  } catch (error) {
    checks.push({ name, status: 'skip', detail: (error as Error).message });
  }
}

/**
 * Validate `intake.board.columns` against the project's columns: an unknown
 * name is a config error at claim time, so doctor fails the check up front.
 * Empty columns pass (delegation-first: every open column is eligible).
 */
async function checkBoardColumns(
  instance: { name: string; project: string; url: string; intake: { board: { columns: string[] } } },
  boardApiKey: string,
  checks: DoctorCheck[],
): Promise<void> {
  const name = `board-columns:${instance.name}`;
  const client = new TrackerClient({ baseUrl: instance.url, apiKey: boardApiKey, timeoutMs: 15_000 });
  try {
    const meta = (await client.project(instance.project)) as Record<string, unknown>;
    resolveBoardColumnNames(instance.intake.board, meta);
    checks.push({
      name,
      status: 'pass',
      detail:
        instance.intake.board.columns.length === 0
          ? 'no columns configured — every open column is eligible'
          : `columns ok: ${instance.intake.board.columns.join(', ')}`,
    });
  } catch (error) {
    if (error instanceof BoardConfigError) {
      checks.push({ name, status: 'fail', detail: error.message });
      return;
    }
    checks.push({ name, status: 'skip', detail: (error as Error).message });
  }
}

async function doctorCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {});
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }

  const checks: DoctorCheck[] = [];
  const runtime = runtimeInfo();
  if (runtime.name === 'bun') {
    checks.push({ name: 'runtime', status: 'pass', detail: `bun ${runtime.version}` });
  } else if (runtime.major >= 24) {
    checks.push({ name: 'runtime', status: 'pass', detail: `node ${runtime.version}` });
  } else {
    checks.push({ name: 'runtime', status: 'fail', detail: `node ${runtime.version} (need >= 24)` });
  }

  try {
    const result = await runCommand('git', ['--version'], { timeoutMs: 10_000 });
    checks.push({ name: 'git', status: 'pass', detail: result.stdout.trim() });
  } catch (error) {
    checks.push({ name: 'git', status: 'fail', detail: (error as Error).message });
  }

  if (!context.config) {
    checks.push({ name: 'config', status: 'fail', detail: 'no config file found' });
  } else {
    checks.push({ name: 'config', status: 'pass', detail: context.configPath ?? 'loaded' });
    await checkConfigPermissions(context.configPath, checks);

    try {
      await writableCheck(context.config.stateDir);
      checks.push({ name: 'state-dir', status: 'pass', detail: context.config.stateDir });
      await checkStateDirPermissions(context.config.stateDir, checks);
    } catch (error) {
      checks.push({ name: 'state-dir', status: 'fail', detail: (error as Error).message });
    }

    const localMachine = context.config.instances.find((instance) => instance.machine)?.machine ?? os.hostname();

    for (const instance of context.config.instances) {
      const repoCheck = `repo:${instance.name}`;
      try {
        const stat = await fs.stat(instance.repo);
        if (!stat.isDirectory()) throw new Error(`not a directory: ${instance.repo}`);
        if (!(await isInsideWorkTree(instance.repo))) throw new Error(`not a git repository: ${instance.repo}`);
        checks.push({ name: repoCheck, status: 'pass', detail: instance.repo });
      } catch (error) {
        checks.push({ name: repoCheck, status: 'fail', detail: (error as Error).message });
      }

      const rootCheck = `worktree-root:${instance.name}`;
      try {
        await writableCheck(instance.workspace.root);
        checks.push({ name: rootCheck, status: 'pass', detail: instance.workspace.root });
      } catch (error) {
        checks.push({ name: rootCheck, status: 'fail', detail: (error as Error).message });
      }

      // Instance-level personal key (board scanner, trace reads).
      if (instance.personalApiKey) {
        const apiCheck = `api:${instance.name}:personal`;
        try {
          const client = new TrackerClient({ baseUrl: instance.url, apiKey: instance.personalApiKey, timeoutMs: 10_000 });
          const user = meUser(await client.me());
          const label = typeof user.name === 'string' ? user.name : typeof user.email === 'string' ? user.email : 'ok';
          checks.push({ name: apiCheck, status: 'pass', detail: label });
        } catch (error) {
          checks.push({ name: apiCheck, status: 'fail', detail: (error as Error).message });
        }
      }

      // Per-agent key checks: one /me per configured key, named for the
      // agent that claims with it. Also proves the delegation identity
      // resolves.
      for (const agent of instance.agents) {
        const apiKey = agent.apiKey;
        if (!apiKey) continue;
        const apiCheck = `api:${instance.name}:${agent.name}`;
        try {
          const client = new TrackerClient({ baseUrl: instance.url, apiKey, timeoutMs: 10_000 });
          const user = meUser(await client.me());
          const label =
            (typeof user.name === 'string' ? user.name : typeof user.email === 'string' ? user.email : 'ok') +
            (user.id !== undefined ? ` (id ${String(user.id)})` : '');
          checks.push({ name: apiCheck, status: 'pass', detail: label });
        } catch (error) {
          checks.push({ name: apiCheck, status: 'fail', detail: (error as Error).message });
        }
      }

      if (instance.intake.board.enabled && instance.personalApiKey !== undefined) {
        await checkBoardMachines(instance, instance.personalApiKey, localMachine, checks);
        await checkBoardColumns(instance, instance.personalApiKey, checks);
      }
    }
  }

  await checkProbe('acp', probeAcp, checks);
  await checkOrca(checks, context.env['ITSAPLAN_ORCA_BINARY']);

  const failed = checks.filter((check) => check.status === 'fail');
  const warned = checks.filter((check) => check.status === 'warn');
  const success = failed.length === 0;
  const machine = context.config?.instances.find((instance) => instance.machine)?.machine ?? os.hostname();
  const lines = checks.map((check) => `[${check.status}] ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
  lines.push('', success ? 'doctor: ok' : `doctor: ${failed.length} check(s) failed`);
  if (warned.length > 0) lines.push(`doctor: ${warned.length} warning(s)`);

  return {
    result: {
      ok: success,
      runtime: `${runtime.name} ${runtime.version}`,
      machine,
      configPath: context.configPath,
      checks,
    },
    output: lines.join('\n'),
    exitCode: success ? 0 : 1,
    success,
  };
}

export const doctorCommandDefinition: CommandDefinition = {
  name: 'doctor',
  summary: 'check runtime, git, config, repos, state dirs, API keys, and permissions',
  usage: 'itsaplan-acp doctor [--json]',
  details: [
    'Runs API /me for each configured key, validates intake.board.columns against the project, warns when the state dir is not 0700 or the config not 0600, and warns when another machine reported board runs on the same project (board mode allows exactly one scanner per project).',
  ],
  optionalConfig: true,
  run: doctorCommand,
};
