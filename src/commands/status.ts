import { UsageError } from '../util/errors.js';
import { readLock } from '../workspace/lock.js';
import { requireConfig, requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';
import { parseFlags } from './args.js';

function countByStatus(context: CommandContext): Record<string, number> {
  const ledger = requireLedger(context);
  const result: Record<string, number> = {
    pending: ledger.runs.count('pending'),
    running: ledger.runs.count('running'),
    success: ledger.runs.count('success'),
    failed: ledger.runs.count('failed'),
    canceled: ledger.runs.count('canceled'),
  };
  return result;
}

async function statusCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {});
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  const config = requireConfig(context);
  const ledger = requireLedger(context);
  const runs = countByStatus(context);
  const leases = ledger.listLeases();
  const lock = await readLock(config.stateDir);
  const issues = ledger.listIssues({ limit: 20 });

  const result = {
    configPath: context.configPath,
    stateDir: config.stateDir,
    instances: config.instances.map((instance) => ({
      name: instance.name,
      url: instance.url,
      project: instance.project,
      repo: instance.repo,
      worktreeRoot: instance.workspace.root,
      agent: instance.agent.preset,
      execution: instance.execution.provider,
      workspace: instance.workspace.provider,
    })),
    runs,
    leases: leases.length,
    lock,
    issues: issues.map((issue) => ({
      id: issue.id,
      identifier: issue.identifier,
      branch: issue.branch,
      worktreePath: issue.worktreePath,
      updatedAt: issue.updatedAt,
    })),
  };

  const lines = [
    `state: ${config.stateDir}`,
    `config: ${context.configPath ?? 'none'}`,
    `instances: ${config.instances.map((instance) => `${instance.name}/${instance.project}`).join(', ') || 'none'}`,
    `runs: pending=${runs.pending} running=${runs.running} success=${runs.success} failed=${runs.failed} canceled=${runs.canceled}`,
    `leases: ${leases.length}`,
    `lock: ${lock ? `pid ${lock.pid} since ${lock.startedAt}` : 'free'}`,
  ];
  return { result, output: lines.join('\n') };
}

export const statusCommandDefinition: CommandDefinition = {
  name: 'status',
  summary: 'show config, ledger, lease, and lock status',
  usage: 'itsaplan-acp status [--json]',
  run: statusCommand,
};
