import type { SyncMode } from '../config/schema.js';
import { GitError, fetchBranch, git, isAncestor, remoteExists, revParse, statusPorcelain, type GitOptions } from './git.js';

export interface SyncInput {
  worktreePath: string;
  branch: string;
  sync: SyncMode;
  git?: GitOptions;
  fetch?: typeof fetchBranch;
}

/**
 * Fast-forward a clean worktree from `origin/<branch>` when possible. Returns
 * a warning string for diverged branches; returns null when there is nothing
 * to do. Never resets, never force-updates, never touches a dirty worktree.
 */
export async function syncWithRemote(input: SyncInput): Promise<string | null> {
  if (input.sync !== 'ff') return null;
  const options = input.git ?? {};
  if (!(await remoteExists('origin', input.worktreePath, options))) return null;

  try {
    await (input.fetch ?? fetchBranch)('origin', input.branch, input.worktreePath, options);
  } catch (error) {
    return `fetch failed: ${(error as Error).message}`;
  }

  const remoteRef = `origin/${input.branch}`;
  if (!(await revParse(remoteRef, input.worktreePath, options))) return null;

  const dirty = await statusPorcelain(input.worktreePath, options);
  if (dirty.length > 0) return null;

  const localContainsRemote = await isAncestor(remoteRef, 'HEAD', input.worktreePath, options);
  if (localContainsRemote) return null;

  const remoteContainsLocal = await isAncestor('HEAD', remoteRef, input.worktreePath, options);
  if (!remoteContainsLocal) {
    return `branch ${input.branch} has diverged from ${remoteRef}; leaving it untouched`;
  }

  try {
    await git(['merge', '--ff-only', remoteRef], { ...options, cwd: input.worktreePath });
  } catch (error) {
    if (error instanceof GitError) return `fast-forward failed: ${error.stderr.trim() || error.message}`;
    throw error;
  }
  return null;
}
