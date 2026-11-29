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

/** Latest ledger run executed by one agent of one instance, or null. */
function lastRunForAgent(
  context: CommandContext,
  instanceName: string,
  agentName: string,
): { status: string; endedAt: number | null } | null {
  const ledger = requireLedger(context);
  const prefix = `${instanceName}/`;
  const runs = ledger.runs.list({ agent: agentName, limit: 1000 });
  const own = runs.find((run) => run.issueRef.startsWith(prefix)) ?? runs[0];
  if (own === undefined) return null;
  return { status: own.status, endedAt: own.endedAt };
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

  const agentStatus = config.instances.map((instance) =>
    instance.agents.map((agent) => ({
      name: agent.name,
      preset: agent.preset,
      queueKey: agent.apiKeys.queue !== undefined,
      chatKey: agent.apiKeys.chat !== undefined,
      lastRun: lastRunForAgent(context, instance.name, agent.name),
    })),
  );

  const result = {
    configPath: context.configPath,
    stateDir: config.stateDir,
    instances: config.instances.map((instance, index) => ({
      name: instance.name,
      url: instance.url,
      project: instance.project,
      repo: instance.repo,
      worktreeRoot: instance.workspace.root,
      agents: agentStatus[index],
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
  ];
  config.instances.forEach((instance, index) => {
    for (const agent of agentStatus[index]!) {
      const keys = [agent.queueKey ? 'queue' : null, agent.chatKey ? 'chat' : null].filter(Boolean).join(',');
      const lastRun = agent.lastRun
        ? `${agent.lastRun.status}${agent.lastRun.endedAt !== null ? ` @ ${new Date(agent.lastRun.endedAt).toISOString()}` : ''}`
        : 'none';
      lines.push(
        `agent ${instance.name}/${agent.name}: preset=${agent.preset} keys=${keys || 'none'} last-run=${lastRun}`,
      );
    }
  });
  lines.push(
    `runs: pending=${runs.pending} running=${runs.running} success=${runs.success} failed=${runs.failed} canceled=${runs.canceled}`,
    `leases: ${leases.length}`,
    `lock: ${lock ? `pid ${lock.pid} since ${lock.startedAt}` : 'free'}`,
  );
  return { result, output: lines.join('\n') };
}

export const statusCommandDefinition: CommandDefinition = {
  name: 'status',
  summary: 'show config, ledger, lease, and lock status',
  usage: 'itsaplan-acp status [--json]',
  run: statusCommand,
};
