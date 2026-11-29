import { promises as fs } from 'node:fs';
import { UsageError } from '../util/errors.js';
import { isInsideWorkTree, statusPorcelain } from '../workspace/git.js';
import { parseFlags, booleanFlag } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

const TERMINAL_STATUSES = "('success', 'failed', 'canceled')";

interface WorktreeSweepResult {
  /** Ledger issue rows whose worktree path no longer exists (cleared). */
  missingWorktrees: number;
  /** Dirty worktrees left untouched; cleared only with --force. */
  dirtyWorktrees: number;
}

/**
 * Clear stale worktree pointers on ledger issue rows. Never deletes a
 * worktree directory from disk and never touches a dirty worktree's record
 * unless `force` is set: the worktree itself is always left in place.
 */
async function sweepWorktreeRecords(
  ledger: ReturnType<typeof requireLedger>,
  force: boolean,
): Promise<WorktreeSweepResult> {
  let missingWorktrees = 0;
  let dirtyWorktrees = 0;

  for (const issue of ledger.listIssues({})) {
    if (!issue.worktreePath) continue;
    let exists = true;
    try {
      const stat = await fs.stat(issue.worktreePath);
      exists = stat.isDirectory();
    } catch {
      exists = false;
    }
    if (!exists) {
      ledger.upsertIssue({ ...issue, worktreePath: null, orcaWorktreeId: null });
      missingWorktrees += 1;
      continue;
    }
    if (!(await isInsideWorkTree(issue.worktreePath))) {
      // Not a git worktree anymore (pruned elsewhere); the pointer is stale.
      ledger.upsertIssue({ ...issue, worktreePath: null, orcaWorktreeId: null });
      missingWorktrees += 1;
      continue;
    }
    const dirty = (await statusPorcelain(issue.worktreePath)).length > 0;
    if (!dirty) continue;
    if (!force) {
      dirtyWorktrees += 1;
      continue;
    }
    ledger.upsertIssue({ ...issue, worktreePath: null, orcaWorktreeId: null });
    dirtyWorktrees += 1;
  }

  return { missingWorktrees, dirtyWorktrees };
}

async function gcCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    force: { type: 'boolean', alias: 'f', description: 'also clear dirty-worktree records and prune old rows' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  const force = booleanFlag(parsed, 'force');
  const ledger = requireLedger(context);

  const reapedLeases = ledger.reapExpiredLeases();
  let deletedRuns = 0;
  let deletedChatThreads = 0;

  if (force) {
    const runCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const runResult = ledger.db
      .prepare(
        `DELETE FROM runs
         WHERE status IN ${TERMINAL_STATUSES}
           AND COALESCE(ended_at, created_at) < ?`,
      )
      .run(runCutoff);
    deletedRuns = Number(runResult.changes);

    const chatCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const chatResult = ledger.db.prepare('DELETE FROM chat_threads WHERE updated_at < ?').run(chatCutoff);
    deletedChatThreads = Number(chatResult.changes);
  }

  const sweep = await sweepWorktreeRecords(ledger, force);

  const result = {
    reapedLeases,
    missingWorktrees: sweep.missingWorktrees,
    dirtyWorktrees: sweep.dirtyWorktrees,
    deletedRuns,
    deletedChatThreads,
    force,
  };
  const lines = [
    `reaped leases: ${reapedLeases}`,
    `cleared missing worktree records: ${sweep.missingWorktrees}`,
    force
      ? `cleared dirty worktree records: ${sweep.dirtyWorktrees}`
      : `dirty worktrees: kept (use --force)`,
    force ? `deleted finished runs older than 30d: ${deletedRuns}` : 'old runs: kept (use --force)',
    force ? `deleted chat sessions older than 90d: ${deletedChatThreads}` : 'chat sessions: kept (use --force)',
    'worktree directories are never deleted by gc',
  ];
  return { result, output: lines.join('\n') };
}

export const gcCommandDefinition: CommandDefinition = {
  name: 'gc',
  summary: 'reap expired leases and clear stale worktree records',
  usage: 'itsaplan-acp gc [--force]',
  details: [
    'Clears the worktree pointer on issue rows whose worktree no longer exists so the next run recreates it.',
    'Never deletes worktree directories or branches; dirty worktree records are kept unless --force is set.',
  ],
  run: gcCommand,
};
