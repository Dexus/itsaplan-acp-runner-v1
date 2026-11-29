import path from 'node:path';
import { expandHome, projectRef } from '../config/schema.js';
import { UsageError } from '../util/errors.js';
import { WorkspaceManager } from '../workspace/worktree.js';
import { parseFlags, stringFlag, booleanFlag } from './args.js';
import { requireInstance, requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

async function branchCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    'print-path': { type: 'boolean', alias: 'p', description: 'print only the worktree path' },
    repo: { type: 'string', description: 'override the configured repository' },
    instance: { type: 'string', description: 'select a configured instance' },
  });

  const identifier = parsed.positionals[0];
  if (!identifier) throw new UsageError('usage: itsaplan-acp branch <IDENTIFIER> [--print-path] [--repo <path>]');
  if (parsed.positionals.length > 1) {
    throw new UsageError(`unexpected argument "${parsed.positionals[1]}"`);
  }

  const instance = requireInstance(context, stringFlag(parsed, 'instance'));
  const ledger = requireLedger(context);
  const repo = path.resolve(context.cwd, expandHome(stringFlag(parsed, 'repo') ?? instance.repo));
  const manager = new WorkspaceManager({
    ledger,
    repo,
    root: path.resolve(context.cwd, expandHome(instance.workspace.root)),
    base: instance.workspace.base,
    branchTemplate: instance.workspace.branchTemplate,
    sync: instance.workspace.sync,
    push: instance.workspace.push,
    logger: context.logger,
  });

  const ref = projectRef(instance.name, instance.project);
  const workspace = await manager.ensure({
    instanceName: instance.name,
    projectRef: ref,
    issueId: null,
    identifier,
  });

  if (booleanFlag(parsed, 'print-path')) {
    return { result: workspace, output: workspace.path };
  }

  const lines = [
    `branch: ${workspace.branch}`,
    `worktree: ${workspace.path} (${workspace.created ? 'created' : 'reused'})`,
    `base: ${workspace.base} (ahead ${workspace.ahead}, behind ${workspace.behind})`,
    `dirty: ${workspace.dirty ? 'yes' : 'no'}`,
    `commits: ${workspace.commits.length}`,
  ];
  if (workspace.syncWarning) lines.push(`warning: ${workspace.syncWarning}`);
  return { result: workspace, output: lines.join('\n') };
}

export const branchCommandDefinition: CommandDefinition = {
  name: 'branch',
  summary: 'ensure a branch and worktree for an issue identifier',
  usage: 'itsaplan-acp branch <IDENTIFIER> [--print-path] [--repo <path>] [--instance <name>]',
  details: [
    'The worktree path is <root>/<instance>/<project>/<IDENTIFIER>.',
    'Existing branches and worktrees are reused; nothing is reset, cleaned, or forced.',
  ],
  run: branchCommand,
};
