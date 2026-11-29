import path from 'node:path';
import { expandHome, identifierIssueRef, projectRef, type AgentConfig, type InstanceConfig } from '../config/schema.js';
import { AcpSessionStore } from '../acp/sessions.js';
import { agentFromOverride, resolvePreset } from '../acp/presets.js';

/**
 * Resolve `--agent`: a configured `agents[]` entry name wins (so multi-agent
 * configs can be exec'd by name); otherwise the legacy reading — a preset
 * name or an explicit command overriding the default agent.
 */
export function resolveAgentSelection(
  instance: InstanceConfig,
  override: string | undefined,
): { agent: AgentConfig; name: string } {
  const value = override?.trim();
  const entry = value ? instance.agents.find((candidate) => candidate.name === value) : undefined;
  if (entry) return { agent: entry, name: entry.name };
  const agent = agentFromOverride(instance.agent, override);
  return { agent, name: agent.preset };
}
import { AcpBackend, ledgerHandoff } from '../backends/acp.js';
import type { RunOutcome, RunTask } from '../backends/types.js';
import { WorkspaceManager } from '../workspace/worktree.js';
import { UsageError, toAppError } from '../util/errors.js';
import { booleanFlag, parseFlags, stringFlag } from './args.js';
import { requireInstance, requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

function summarizeOutcome(outcome: RunOutcome, workspace: { path: string; branch: string; base: string }): string[] {
  const lines = [
    `status: ${outcome.status}`,
    `summary: ${outcome.summary || '(none)'}`,
    `branch: ${workspace.branch} (base ${workspace.base})`,
    `worktree: ${workspace.path}`,
    `commits: ${outcome.commits.length === 0 ? 'none' : outcome.commits.join(' ')}`,
  ];
  if (outcome.checks.length > 0) {
    lines.push(
      `checks: ${outcome.checks.map((check) => `${check.name}=${check.status}`).join(', ')}`,
    );
  }
  if (outcome.prs.length > 0) {
    lines.push(`prs: ${outcome.prs.map((pr) => pr.url).join(', ')}`);
  }
  if (outcome.error !== undefined) lines.push(`error: ${outcome.error}`);
  return lines;
}

async function execCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    issue: { type: 'string', description: 'issue identifier (e.g. APP-42)' },
    agent: { type: 'string', description: 'agent entry name from agents[], a preset (claude, codex, opencode), or an explicit command' },
    prompt: { type: 'string', description: 'additional task prompt' },
    instance: { type: 'string', description: 'select a configured instance' },
    'print-events': { type: 'boolean', description: 'stream agent events to stderr' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }

  const identifier = stringFlag(parsed, 'issue');
  if (identifier === undefined || identifier.trim().length === 0) {
    throw new UsageError('usage: itsaplan-acp exec --issue <IDENTIFIER> [--agent <name>] [--prompt <text>]');
  }

  const instance = requireInstance(context, stringFlag(parsed, 'instance'));
  const ledger = requireLedger(context);
  const logger = context.logger;
  const selection = resolveAgentSelection(instance, stringFlag(parsed, 'agent'));
  const agentConfig = selection.agent;
  const agentName = selection.name;
  const preset = await resolvePreset(agentConfig, { env: context.env });

  const repo = path.resolve(context.cwd, expandHome(instance.repo));
  const manager = new WorkspaceManager({
    ledger,
    repo,
    root: path.resolve(context.cwd, expandHome(instance.workspace.root)),
    base: instance.workspace.base,
    branchTemplate: instance.workspace.branchTemplate,
    sync: instance.workspace.sync,
    push: instance.workspace.push,
    logger,
  });

  const ref = projectRef(instance.name, instance.project);
  const issueRef = identifierIssueRef(instance.name, instance.project, identifier.trim());
  const workspace = await manager.ensure({
    instanceName: instance.name,
    projectRef: ref,
    issueId: null,
    identifier: identifier.trim(),
  });

  const attempt = ledger.listRuns({ issueRef, limit: 1000 }).length + 1;
  const run = ledger.createRun({
    issueRef,
    source: 'manual',
    trigger: 'exec',
    agent: agentName,
    attempt,
    status: 'running',
    workspacePath: workspace.path,
    branch: workspace.branch,
  });
  logger.info('created run', { runId: run.id, issueRef, agent: agentName, attempt });

  const sessions = new AcpSessionStore(ledger);
  const priorSessionId = sessions.issueSession(issueRef, agentName);

  const userPrompt = stringFlag(parsed, 'prompt')?.trim();
  const task: RunTask = {
    runId: run.id,
    source: 'manual',
    instanceName: instance.name,
    projectRef: ref,
    issue: { id: null, identifier: identifier.trim(), ...(instance.url ? { url: `${instance.url}/projects/${instance.project}/issues/${encodeURIComponent(identifier.trim())}` } : {}) },
    prompt:
      userPrompt !== undefined && userPrompt.length > 0
        ? userPrompt
        : `Complete issue ${identifier.trim()} as described in the handoff below.`,
    trigger: 'exec',
    attempt,
  };

  const controller = new AbortController();
  let interrupts = 0;
  const onInterrupt = (): void => {
    interrupts += 1;
    if (interrupts > 1) {
      context.stderr.write('\nforcing exit\n');
      process.exit(130);
    }
    context.stderr.write('\ncanceling agent run (ctrl-c again to force)...\n');
    controller.abort();
  };
  process.once('SIGINT', onInterrupt);

  const backend = new AcpBackend({
    agent: agentConfig,
    permissions: instance.permissions,
    timeoutMs: instance.execution.timeoutMs,
    logger,
    preset,
    handoff: ledgerHandoff(ledger, issueRef),
  });

  const printEvents = !context.json && (booleanFlag(parsed, 'print-events') || (context.stderr as { isTTY?: boolean }).isTTY === true);
  let outcome: RunOutcome;
  try {
    outcome = await backend.run({
      task,
      workspace: {
        path: workspace.path,
        branch: workspace.branch,
        base: workspace.base,
        created: workspace.created,
        pushed: false,
      },
      ...(priorSessionId === null ? {} : { priorSessionId }),
      signal: controller.signal,
      onEvent: (event) => {
        ledger.appendEvent(run.id, event.type, event);
        if (!printEvents) return;
        switch (event.type) {
          case 'message':
            context.stderr.write(event.text);
            break;
          case 'tool_call':
            context.stderr.write(`\n[tool] ${event.title ?? event.toolCallId}\n`);
            break;
          case 'tool_result':
            if (event.status !== undefined) {
              context.stderr.write(`\n[tool ${event.status}] ${event.title ?? event.toolCallId}\n`);
            }
            break;
          case 'error':
            context.stderr.write(`\n[error] ${event.text ?? ''}\n`);
            break;
          default:
            break;
        }
      },
    });
  } catch (error) {
    const appError = toAppError(error);
    logger.error('agent run failed', { runId: run.id, error: appError.message });
    outcome = {
      status: 'failed',
      summary: appError.message,
      checks: [],
      prs: [],
      commits: [],
      error: appError.message,
    };
    ledger.appendEvent(run.id, 'error', { text: appError.message, at: Date.now() });
  } finally {
    process.removeListener('SIGINT', onInterrupt);
  }

  if (printEvents) context.stderr.write('\n');

  ledger.updateRun(run.id, {
    status: outcome.status,
    endedAt: Date.now(),
    acpSessionId: outcome.sessionId ?? null,
    ...(outcome.error === undefined ? {} : { error: outcome.error }),
    resultJson: JSON.stringify(outcome),
  });

  const result = {
    run: {
      id: run.id,
      issue: identifier.trim(),
      status: outcome.status,
      summary: outcome.summary,
      error: outcome.error ?? null,
      attempt,
      agent: {
        preset: preset.preset,
        command: preset.command,
        args: preset.args,
        source: preset.source,
      },
      branch: workspace.branch,
      base: workspace.base,
      worktree: workspace.path,
      created: workspace.created,
      commits: outcome.commits,
      checks: outcome.checks,
      prs: outcome.prs,
      sessionId: outcome.sessionId ?? null,
      priorSessionId,
    },
  };

  const lines = [
    `run: ${run.id} (attempt ${attempt}, agent ${agentName})`,
    `agent: ${preset.command}${preset.args.length > 0 ? ` ${preset.args.join(' ')}` : ''} (${preset.source})`,
    `worktree: ${workspace.path} (${workspace.created ? 'created' : 'reused'})`,
    ...summarizeOutcome(outcome, workspace),
  ];
  if (outcome.sessionId !== undefined) lines.push(`acp session: ${outcome.sessionId}`);

  return {
    result,
    output: lines.join('\n'),
    exitCode: outcome.status === 'success' ? 0 : 1,
  };
}

export const execCommandDefinition: CommandDefinition = {
  name: 'exec',
  summary: 'run one agent against one issue',
  usage:
    'itsaplan-acp exec --issue <IDENTIFIER> [--agent <agents-entry|preset|command>] [--prompt <text>] [--instance <name>] [--print-events]',
  details: [
    'Resolves the instance and workspace, creates a manual ledger run, executes the ACP backend, and persists the result.',
    '--agent: a configured agents[] entry name (recommended), a preset name (claude, codex, opencode), or an explicit command overriding the default.',
    'Exit code is 0 on success, 1 on failure or cancellation.',
  ],
  run: execCommand,
};
