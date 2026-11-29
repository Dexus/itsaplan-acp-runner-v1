import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeAcp } from '../acp/connection.js';
import { probeOrca } from '../backends/orca.js';
import { TrackerClient } from '../tracker/client.js';
import { ensureDir } from '../util/atomic.js';
import { runCommand } from '../util/exec.js';
import { NotImplementedError, UsageError } from '../util/errors.js';
import { isInsideWorkTree } from '../workspace/git.js';
import { parseFlags } from './args.js';
import type { CommandContext, CommandDefinition, CommandResult } from './context.js';

export type DoctorStatus = 'pass' | 'fail' | 'skip';

export interface DoctorCheck {
  name: string;
  status: DoctorStatus;
  detail?: string;
}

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

    try {
      await writableCheck(context.config.stateDir);
      checks.push({ name: 'state-dir', status: 'pass', detail: context.config.stateDir });
    } catch (error) {
      checks.push({ name: 'state-dir', status: 'fail', detail: (error as Error).message });
    }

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

      for (const channel of ['queue', 'board', 'chat'] as const) {
        const apiKey = instance.apiKeys[channel];
        if (!apiKey) continue;
        const apiCheck = `api:${instance.name}:${channel}`;
        try {
          const client = new TrackerClient({ baseUrl: instance.url, apiKey, timeoutMs: 10_000 });
          const me = await client.me();
          const label = typeof me.name === 'string' ? me.name : typeof me.email === 'string' ? me.email : 'ok';
          checks.push({ name: apiCheck, status: 'pass', detail: label });
        } catch (error) {
          checks.push({ name: apiCheck, status: 'fail', detail: (error as Error).message });
        }
      }
    }
  }

  await checkProbe('acp', probeAcp, checks);
  await checkOrca(checks, context.env['ITSAPLAN_ORCA_BINARY']);

  const failed = checks.filter((check) => check.status === 'fail');
  const success = failed.length === 0;
  const machine = context.config?.instances.find((instance) => instance.machine)?.machine ?? os.hostname();
  const lines = checks.map((check) => `[${check.status}] ${check.name}${check.detail ? ` — ${check.detail}` : ''}`);
  lines.push('', success ? 'doctor: ok' : `doctor: ${failed.length} check(s) failed`);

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
  summary: 'check runtime, git, config, repos, state dirs, and API keys',
  usage: 'itsaplan-acp doctor [--json]',
  details: ['Runs API /me for each configured key. ACP and Orca probes are reported as skipped until their phases land.'],
  optionalConfig: true,
  run: doctorCommand,
};
