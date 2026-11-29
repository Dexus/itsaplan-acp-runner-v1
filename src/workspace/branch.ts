import { sanitizeBranchName } from '../config/schema.js';
import { UsageError } from '../util/errors.js';

/** Normalize an issue identifier for branch/path use (case preserved). */
export function issueKey(identifier: string): string {
  const key = identifier.trim().replace(/^#/, '').replace(/\s+/g, '-');
  if (key.length === 0) {
    throw new UsageError('issue identifier must not be empty');
  }
  return key;
}

/** Render the configured branch template for an issue identifier. */
export function branchNameFor(template: string, identifier: string): string {
  const key = issueKey(identifier);
  const raw = template.includes('{identifier}')
    ? template.replaceAll('{identifier}', key)
    : `${template}/${key}`;
  const branch = sanitizeBranchName(raw);
  if (branch.length === 0) {
    throw new UsageError(`branch template produced an empty branch name for "${identifier}"`);
  }
  if (branch.endsWith('.lock') || branch.includes('..') || branch.startsWith('-')) {
    throw new UsageError(`invalid branch name "${branch}" for "${identifier}"`);
  }
  return branch;
}

/** Filesystem directory name for an issue identifier. */
export function worktreeDirectoryName(identifier: string): string {
  const key = issueKey(identifier);
  const safe = sanitizeBranchName(key).replace(/\//g, '-').replace(/^[.\-/]+/, '').replace(/[.\-/]+$/, '');
  return safe.length > 0 ? safe : 'issue';
}
