import { promises as fs } from 'node:fs';
import path from 'node:path';
import { projectRef, type InstanceConfig } from '../config/schema.js';
import { branchExists, isAncestor, isInsideWorkTree, revParse, statusPorcelain, gitTry } from '../workspace/git.js';
import { UsageError } from '../util/errors.js';
import { parseFlags, booleanFlag } from './args.js';
import { requireConfig, requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

const TERMINAL_STATUSES = "('success', 'failed', 'canceled')";
const RUN_CUTOFF_DAYS = 30;
const CHAT_CUTOFF_DAYS = 90;

interface InstanceScope {
  instance: InstanceConfig;
  repo: string;
  root: string;
  base: string;
}

interface WorktreeReport {
  /** Ledger issue rows whose worktree path no longer exists (cleared). */
  missingWorktrees: number;
  /** Dirty worktrees kept in place; their status diff is in `dirtyDetails`. */
  dirtyWorktrees: number;
  /** Clean worktrees removed from disk (only with --force, under the root). */
  removedWorktrees: number;
  /** Branches deleted after their worktree was removed (only with --force). */
  branchesDeleted: number;
  /** Branches kept because they contain commits not merged into base/remote. */
  branchesKeptUnmerged: number;
  /** Clean worktrees left in place because --force was not given. */
  cleanWorktreesKept: number;
  /** One line per dirty worktree plus its `git status --porcelain` diff. */
  dirtyDetails: string[];
  /** One line per branch kept with unmerged commits (or kept on error). */
  keptBranchDetails: string[];
}

/**
 * `git worktree remove` refuses a dirty worktree; the runner never overrides
 * that with --force. Returns an error message instead of throwing so gc can
 * continue with the remaining worktrees.
 */
async function removeWorktree(worktreePath: string, repo: string): Promise<string | null> {
  const result = await gitTry(['worktree', 'remove', worktreePath], { cwd: repo });
  if (result.code === 0) return null;
  return result.stderr.trim() || `git worktree remove exited ${result.code}`;
}

/**
 * Delete a branch only when its commits are fully merged: reachable from the
 * configured base, or already pushed to `origin/<branch>`. `git branch -d`
 * (never -D) provides git's own refusal as a second guard.
 */
async function deleteMergedBranch(branch: string, scope: InstanceScope): Promise<'deleted' | 'unmerged' | 'error'> {
  const { repo, base } = scope;
  if (!(await branchExists(branch, repo))) return 'deleted';

  let merged = false;
  try {
    merged = await isAncestor(branch, base, repo);
    if (!merged && (await revParse(`origin/${branch}`, repo)) !== null) {
      merged = await isAncestor(branch, `origin/${branch}`, repo);
    }
  } catch {
    return 'error';
  }
  if (!merged) return 'unmerged';

  const result = await gitTry(['branch', '-d', branch], { cwd: repo });
  return result.code === 0 ? 'deleted' : 'unmerged';
}

function isUnder(worktreePath: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(worktreePath));
  return relative === '' || (relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative));
}

async function sweepWorktreeRecords(
  ledger: ReturnType<typeof requireLedger>,
  scopes: Map<string, InstanceScope>,
  force: boolean,
): Promise<WorktreeReport> {
  const report: WorktreeReport = {
    missingWorktrees: 0,
    dirtyWorktrees: 0,
    removedWorktrees: 0,
    branchesDeleted: 0,
    branchesKeptUnmerged: 0,
    cleanWorktreesKept: 0,
    dirtyDetails: [],
    keptBranchDetails: [],
  };

  for (const issue of ledger.listIssues({})) {
    if (!issue.worktreePath) continue;
    const scope = scopes.get(issue.projectRef);

    let exists = true;
    try {
      const stat = await fs.stat(issue.worktreePath);
      exists = stat.isDirectory();
    } catch {
      exists = false;
    }
    if (!exists || !(await isInsideWorkTree(issue.worktreePath))) {
      // Missing or pruned elsewhere: the pointer is stale, clear it so the
      // next run recreates the worktree.
      ledger.upsertIssue({ ...issue, worktreePath: null, orcaWorktreeId: null });
      report.missingWorktrees += 1;
      continue;
    }

    const status = await statusPorcelain(issue.worktreePath).catch(() => '');
    if (status.length > 0) {
      // Dirty worktrees are never removed and never lose their pointer.
      report.dirtyWorktrees += 1;
      if (force) {
        report.dirtyDetails.push(`dirty worktree kept: ${issue.worktreePath}`);
        for (const line of status.split('\n')) {
          if (line.length > 0) report.dirtyDetails.push(`  ${line}`);
        }
      }
      continue;
    }

    if (!force || scope === undefined || !isUnder(issue.worktreePath, scope.root)) {
      // Without --force nothing is removed; an unknown projectRef (config
      // changed) or a worktree outside the configured root is never touched.
      report.cleanWorktreesKept += 1;
      continue;
    }

    const error = await removeWorktree(issue.worktreePath, scope.repo);
    if (error !== null) {
      report.dirtyWorktrees += 1;
      report.dirtyDetails.push(`could not remove ${issue.worktreePath}: ${error}`);
      continue;
    }
    report.removedWorktrees += 1;

    let branch: string | null = issue.branch;
    if (branch !== null) {
      const outcome = await deleteMergedBranch(branch, scope);
      if (outcome === 'deleted') {
        report.branchesDeleted += 1;
        branch = null;
      } else if (outcome === 'unmerged') {
        report.branchesKeptUnmerged += 1;
        report.keptBranchDetails.push(
          `branch ${branch} has unmerged commits; kept (never removed without --force)`,
        );
      } else {
        report.branchesKeptUnmerged += 1;
        report.keptBranchDetails.push(`could not verify branch ${branch} is merged; kept`);
      }
    }

    ledger.upsertIssue({
      ...issue,
      worktreePath: null,
      orcaWorktreeId: null,
      ...(branch === null ? { branch: null } : {}),
    });
  }

  return report;
}

async function gcCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    force: { type: 'boolean', alias: 'f', description: 'also remove clean worktrees under the root and delete merged branches' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  const force = booleanFlag(parsed, 'force');
  const config = requireConfig(context);
  const ledger = requireLedger(context);

  const scopes = new Map<string, InstanceScope>();
  for (const instance of config.instances) {
    scopes.set(projectRef(instance.name, instance.project), {
      instance,
      repo: instance.repo,
      root: instance.workspace.root,
      base: instance.workspace.base,
    });
  }

  const reapedLeases = ledger.reapExpiredLeases();

  const runCutoff = Date.now() - RUN_CUTOFF_DAYS * 24 * 60 * 60 * 1000;
  const runResult = ledger.db
    .prepare(
      `DELETE FROM runs
       WHERE status IN ${TERMINAL_STATUSES}
         AND COALESCE(ended_at, created_at) < ?`,
    )
    .run(runCutoff);
  const deletedRuns = Number(runResult.changes);

  const chatCutoff = Date.now() - CHAT_CUTOFF_DAYS * 24 * 60 * 60 * 1000;
  const chatResult = ledger.db.prepare('DELETE FROM chat_threads WHERE updated_at < ?').run(chatCutoff);
  const deletedChatThreads = Number(chatResult.changes);

  const sweep = await sweepWorktreeRecords(ledger, scopes, force);

  const result = {
    reapedLeases,
    missingWorktrees: sweep.missingWorktrees,
    removedWorktrees: sweep.removedWorktrees,
    dirtyWorktrees: sweep.dirtyWorktrees,
    cleanWorktreesKept: sweep.cleanWorktreesKept,
    branchesDeleted: sweep.branchesDeleted,
    branchesKeptUnmerged: sweep.branchesKeptUnmerged,
    dirtyDetails: sweep.dirtyDetails,
    keptBranchDetails: sweep.keptBranchDetails,
    deletedRuns,
    deletedChatThreads,
    force,
  };
  const lines = [
    `reaped leases: ${reapedLeases}`,
    `cleared missing worktree records: ${sweep.missingWorktrees}`,
    force
      ? `removed clean worktrees under the root: ${sweep.removedWorktrees}`
      : `clean worktrees kept: ${sweep.cleanWorktreesKept} (use --force to remove)`,
    `dirty worktrees kept: ${sweep.dirtyWorktrees}`,
    force
      ? `deleted merged branches: ${sweep.branchesDeleted}, kept unmerged branches: ${sweep.branchesKeptUnmerged}`
      : 'branches: kept (use --force to delete merged branches)',
    `deleted finished runs older than ${RUN_CUTOFF_DAYS}d: ${deletedRuns}`,
    `deleted chat sessions older than ${CHAT_CUTOFF_DAYS}d: ${deletedChatThreads}`,
    'dirty worktree directories and unmerged branches are never deleted by gc',
  ];
  if (sweep.dirtyDetails.length > 0) lines.push('', ...sweep.dirtyDetails);
  if (sweep.keptBranchDetails.length > 0) lines.push('', ...sweep.keptBranchDetails);
  return { result, output: lines.join('\n') };
}

export const gcCommandDefinition: CommandDefinition = {
  name: 'gc',
  summary: 'reap leases, clear stale records, and with --force remove clean worktrees',
  usage: 'itsaplan-acp gc [--force]',
  details: [
    'Always: reaps expired leases, clears worktree pointers whose directory is gone, prunes finished runs older than 30d and chat sessions older than 90d.',
    '--force additionally removes clean (git-clean) worktrees under the configured workspace root via `git worktree remove`, prints the status diff for dirty ones, and deletes a removed worktree\'s branch only when every commit is merged into the base branch or already on the remote.',
    'A branch with unmerged commits is never deleted, with or without --force; dirty worktree directories are never deleted.',
  ],
  requiresConfig: true,
  run: gcCommand,
};
