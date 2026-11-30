import path from 'node:path';
import { configSecrets, expandHome, identifierIssueRef, projectRef, type AgentConfig, type InstanceConfig } from '../config/schema.js';
import { redactOutcome, redactSecrets, StreamTextRedactor } from '../util/redact.js';
import { AcpSessionStore } from '../acp/sessions.js';
import { agentFromOverride, resolvePreset } from '../acp/presets.js';
import { localRunId, newRunId } from '../ledger/runs.js';
import {
  DEFAULT_LEASE_TTL_MS,
  LEASE_RENEW_INTERVAL_MS,
} from '../ledger/db.js';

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
import { WorkspaceManager, type EnsureResult } from '../workspace/worktree.js';
import { UsageError, toAppError } from '../util/errors.js';
import { booleanFlag, parseFlags, stringFlag } from './args.js';
import { requireConfig, requireInstance, requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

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
  // An issue the scheduler already knows keeps its canonical reference (API id),
  // so exec shares its history and leases; an unknown one gets the identifier form.
  const known = ledger.getIssueByIdentifier(ref, identifier.trim());
  const issueRef = known?.id ?? identifierIssueRef(instance.name, instance.project, identifier.trim());

  // The run row is created before the workspace so its id can own the issue
  // lease for the whole run, exactly like a scheduler claim; the backend
  // below executes with both leases held. The id is namespaced by source
  // and instance like every other local run id.
  const attempt = ledger.countRunsFor(issueRef) + 1;
  const run = ledger.createRun({
    id: localRunId('manual', instance.name, newRunId()),
    issueRef,
    source: 'manual',
    trigger: 'exec',
    agent: agentName,
    attempt,
    status: 'pending',
  });
  logger.info('created run', { runId: run.id, issueRef, agent: agentName, attempt });

  const sessions = new AcpSessionStore(ledger);
  const priorSessionId = sessions.issueSession(issueRef, agentName);

  let workspace: EnsureResult;
  try {
    workspace = await manager.ensure(
      {
        instanceName: instance.name,
        projectRef: ref,
        issueId: known?.issueId ?? null,
        identifier: identifier.trim(),
      },
      { leaseOwner: run.id },
    );
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    const message = redactSecrets(text, configSecrets(requireConfig(context)));
    logger.error('workspace ensure failed', { runId: run.id, issueRef, error: message });
    ledger.updateRun(run.id, { status: 'failed', endedAt: Date.now(), error: message });
    ledger.releaseLease(`issue:${issueRef}`, run.id);
    throw error;
  }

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

  const backend = new AcpBackend({
    agent: agentConfig,
    permissions: instance.permissions,
    timeoutMs: instance.execution.timeoutMs,
    logger,
    preset,
    handoff: ledgerHandoff(ledger, issueRef),
  });

  const printEvents = !context.json && (booleanFlag(parsed, 'print-events') || (context.stderr as { isTTY?: boolean }).isTTY === true);
  const secrets = configSecrets(requireConfig(context));
  const streamText = new StreamTextRedactor(secrets);
  let outcome: RunOutcome;
  const worktreeResource = `worktree:${workspace.path}`;
  if (!ledger.acquireLease(worktreeResource, run.id, { ttlMs: DEFAULT_LEASE_TTL_MS })) {
    // Mirror the scheduler: a busy worktree lease fails the run, it never
    // waits or collides with the daemon on the same checkout.
    outcome = {
      status: 'failed',
      summary: `the worktree ${workspace.path} is leased by another run`,
      checks: [],
      prs: [],
      commits: [],
      error: 'worktree lease busy',
    };
    logger.warn('worktree lease busy', { runId: run.id, path: workspace.path });
    ledger.appendEvent(run.id, 'error', { text: 'worktree lease busy', at: Date.now() });
  } else {
    process.on('SIGINT', onInterrupt);
    ledger.updateRun(run.id, {
      status: 'running',
      startedAt: Date.now(),
      workspacePath: workspace.path,
      branch: workspace.branch,
    });
    // Hold both leases through a long agent run (mirrors the scheduler's
    // renew-every-20s against the 60s TTL).
    const renewTimer = setInterval(() => {
      ledger.renewLease(`issue:${issueRef}`, run.id, { ttlMs: DEFAULT_LEASE_TTL_MS });
      ledger.renewLease(worktreeResource, run.id, { ttlMs: DEFAULT_LEASE_TTL_MS });
    }, LEASE_RENEW_INTERVAL_MS);
    renewTimer.unref?.();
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
              context.stderr.write(streamText.feed(event.text));
              break;
            case 'tool_call':
              context.stderr.write(`\n[tool] ${redactSecrets(event.title ?? event.toolCallId, secrets)}\n`);
              break;
            case 'tool_result':
              if (event.status !== undefined) {
                context.stderr.write(
                  `\n[tool ${event.status}] ${redactSecrets(event.title ?? event.toolCallId, secrets)}\n`,
                );
              }
              break;
            case 'error':
              context.stderr.write(`\n[error] ${redactSecrets(event.text ?? '', secrets)}\n`);
              break;
            default:
              break;
          }
        },
      });
    } catch (error) {
      const message = redactSecrets(toAppError(error).message, secrets).slice(0, 2_000);
      logger.error('agent run failed', { runId: run.id, error: message });
      outcome = {
        status: 'failed',
        summary: message,
        checks: [],
        prs: [],
        commits: [],
        error: message,
      };
      ledger.appendEvent(run.id, 'error', { text: message, at: Date.now() });
    } finally {
      process.removeListener('SIGINT', onInterrupt);
      // Text the stream redactor held back for a possible secret is released here.
      if (printEvents) context.stderr.write(streamText.flush());
    }
    // Push while the worktree lease and the renewal timer are still held. An
    // aborted run is never pushed; otherwise the push policy decides.
    if (!controller.signal.aborted && !(instance.workspace.push === 'on-success' && outcome.status !== 'success')) {
      const pushed = await manager.push(workspace);
      if (pushed.error) logger.warn('push failed', { runId: run.id, branch: workspace.branch, error: pushed.error });
      else if (pushed.pushed) logger.info('branch pushed', { runId: run.id, branch: workspace.branch });
    }
    clearInterval(renewTimer);
    ledger.releaseLease(worktreeResource, run.id);
  }
  ledger.releaseLease(`issue:${issueRef}`, run.id);

  if (printEvents) context.stderr.write('\n');

  outcome = redactOutcome(outcome, secrets);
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
