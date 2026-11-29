import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  apiIssueRef,
  identifierIssueRef,
  sanitizePathSegment,
  type PushPolicy,
  type SyncMode,
} from '../config/schema.js';
import type { Workspace } from '../backends/types.js';
import type { Ledger } from '../ledger/db.js';
import type { IssueRecord } from '../ledger/types.js';
import { AppError } from '../util/errors.js';
import { silentLogger, type Logger } from '../util/log.js';
import { sleep } from '../util/sleep.js';
import { pathContains } from '../util/paths.js';
import { branchNameFor, worktreeDirectoryName } from './branch.js';
import {
  aheadBehind,
  branchExists,
  commitsBetween,
  currentBranch,
  diffStat,
  fetchBranch,
  headSha,
  isInsideWorkTree,
  logOneline,
  pushBranch,
  remoteExists,
  revParse,
  statusPorcelain,
  worktreeAdd,
  worktreeAddNew,
  worktreeList,
  type GitOptions,
} from './git.js';
import { syncWithRemote } from './sync.js';

export class WorkspaceError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { code: 'workspace', exitCode: 1, details });
  }
}

export interface WorkspaceManagerOptions {
  ledger: Ledger;
  repo: string;
  root: string;
  base: string;
  branchTemplate: string;
  sync?: SyncMode;
  push?: PushPolicy;
  logger?: Logger;
  leaseTtlMs?: number;
  leaseWaitMs?: number;
  git?: GitOptions;
}

export interface EnsureInput {
  instanceName: string;
  projectRef: string;
  issueId: number | null;
  identifier: string;
}

/**
 * Options for `ensure`.
 *
 * `leaseOwner` lets a caller that already holds the issue lease (the
 * scheduler, or a board intake that claimed the issue) keep it across the
 * call: the internal acquire renews that same lease instead of taking its
 * own, and the lease is left held on return for the caller to release.
 */
export interface EnsureOptions {
  leaseOwner?: string;
}

export interface WorkspaceDetails {
  ahead: number;
  behind: number;
  dirty: boolean;
  /** Full commit SHAs between base and branch (newest first). */
  commits: string[];
  /** `git log --oneline` lines for the handoff pack (max 30). */
  log: string[];
  statusPorcelain: string;
  diffStat: string;
  head: string | null;
  reused: boolean;
  syncWarning?: string;
}

export type EnsureResult = Workspace & WorkspaceDetails;

export interface WorkspaceStatus extends WorkspaceDetails {
  path: string;
  branch: string;
  base: string;
}

export interface PushResult extends Workspace {
  error?: string;
}

function projectKeyFromRef(projectRef: string): string {
  const separator = projectRef.indexOf('/');
  return separator === -1 ? projectRef : projectRef.slice(separator + 1);
}

/**
 * Reusable branch/worktree manager. One issue maps to one branch and one
 * worktree; resolution never resets, cleans, or forces anything.
 */
export class WorkspaceManager {
  private readonly ledger: Ledger;
  private readonly repo: string;
  private readonly root: string;
  private readonly base: string;
  private readonly branchTemplate: string;
  private readonly sync: SyncMode;
  private readonly pushPolicy: PushPolicy;
  private readonly logger: Logger;
  private readonly leaseTtlMs: number;
  private readonly leaseWaitMs: number;
  private readonly gitOptions: GitOptions;

  constructor(options: WorkspaceManagerOptions) {
    this.ledger = options.ledger;
    this.repo = path.resolve(options.repo);
    this.root = path.resolve(options.root);
    this.base = options.base;
    this.branchTemplate = options.branchTemplate;
    this.sync = options.sync ?? 'ff';
    this.pushPolicy = options.push ?? 'on-success';
    this.logger = options.logger ?? silentLogger;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.leaseWaitMs = options.leaseWaitMs ?? 60_000;
    this.gitOptions = options.git ?? {};
  }

  get repositoryPath(): string {
    return this.repo;
  }

  get worktreeRoot(): string {
    return this.root;
  }

  private issueLedgerId(input: EnsureInput): string {
    const separator = input.projectRef.indexOf('/');
    const project = separator === -1 ? input.projectRef : input.projectRef.slice(separator + 1);
    if (input.issueId !== null) {
      return apiIssueRef(input.instanceName, project, input.issueId);
    }
    return identifierIssueRef(input.instanceName, project, input.identifier);
  }

  private canonicalWorktreePath(input: EnsureInput): string {
    return path.join(
      this.root,
      sanitizePathSegment(input.instanceName),
      sanitizePathSegment(projectKeyFromRef(input.projectRef)),
      worktreeDirectoryName(input.identifier),
    );
  }

  private async validateRepo(): Promise<void> {
    let stat;
    try {
      stat = await fs.stat(this.repo);
    } catch {
      throw new WorkspaceError(`repository does not exist: ${this.repo}`, { repo: this.repo });
    }
    if (!stat.isDirectory()) {
      throw new WorkspaceError(`repository is not a directory: ${this.repo}`, { repo: this.repo });
    }
    if (!(await isInsideWorkTree(this.repo, this.gitOptions))) {
      throw new WorkspaceError(`not a git repository: ${this.repo}`, { repo: this.repo });
    }
  }

  private async resolveBase(): Promise<string> {
    if (await revParse(this.base, this.repo, this.gitOptions)) return this.base;
    const remoteRef = `origin/${this.base}`;
    if (await revParse(remoteRef, this.repo, this.gitOptions)) return remoteRef;
    throw new WorkspaceError(`base branch "${this.base}" does not exist in ${this.repo}`, {
      repo: this.repo,
      base: this.base,
    });
  }

  private async acquireIssueLease(issueId: string, leaseOwner?: string): Promise<{ resource: string; runId: string }> {
    const resource = `issue:${issueId}`;
    const runId = leaseOwner ?? `ensure:${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + this.leaseWaitMs;
    for (;;) {
      this.gitOptions.signal?.throwIfAborted();
      if (this.ledger.acquireLease(resource, runId, { ttlMs: this.leaseTtlMs })) {
        return { resource, runId };
      }
      if (Date.now() >= deadline) {
        throw new WorkspaceError(`timed out waiting for the issue lease ${resource}`, { resource });
      }
      await sleep(100, this.gitOptions.signal);
    }
  }

  private async validReuse(issue: IssueRecord | null, branch: string): Promise<string | null> {
    if (!issue?.worktreePath) return null;
    const candidate = issue.worktreePath;
    try {
      const stat = await fs.stat(candidate);
      if (!stat.isDirectory()) return null;
    } catch {
      return null;
    }
    if (!(await isInsideWorkTree(candidate, this.gitOptions))) return null;
    const actualBranch = await currentBranch(candidate, this.gitOptions);
    if (actualBranch !== branch) return null;
    return fs.realpath(candidate);
  }

  async ensure(input: EnsureInput, options: EnsureOptions = {}): Promise<EnsureResult> {
    await this.validateRepo();
    await fs.mkdir(this.root, { recursive: true });

    const issueId = this.issueLedgerId(input);
    const branch = branchNameFor(this.branchTemplate, input.identifier);
    const canonical = this.canonicalWorktreePath(input);
    const baseRef = await this.resolveBase();
    const lease = await this.acquireIssueLease(issueId, options.leaseOwner);

    try {
      const existingIssue = this.ledger.getIssue(issueId);
      const reusable = await this.validReuse(existingIssue, branch);

      let workspacePath: string | null = reusable;
      let created = false;
      let reused = reusable !== null;

      if (!workspacePath) {
        const worktrees = await worktreeList(this.repo, this.gitOptions);
        const matching = worktrees.find((entry) => entry.branch === branch);
        if (matching) {
          const matchingPath = await fs.realpath(matching.path);
          const rootPath = await fs.realpath(this.root);
          // The root itself is not a managed worktree: only paths strictly
          // inside the root may be adopted.
          if (matchingPath === rootPath || !pathContains(rootPath, matchingPath)) {
            throw new WorkspaceError(
              `branch "${branch}" is checked out at ${matching.path}, which is outside the worktree root ${this.root}; refusing to move it`,
              { branch, path: matching.path, root: this.root },
            );
          }
          workspacePath = matchingPath;
          reused = true;
          this.logger.info('adopting existing worktree', { branch, path: matching.path });
        } else if (await branchExists(branch, this.repo, this.gitOptions)) {
          await this.assertPathFree(canonical);
          await fs.mkdir(path.dirname(canonical), { recursive: true });
          await worktreeAdd(canonical, branch, this.repo, this.gitOptions);
          workspacePath = await fs.realpath(canonical);
          created = true;
          this.logger.info('created worktree for existing branch', { branch, path: canonical });
        } else {
          await this.assertPathFree(canonical);
          await fs.mkdir(path.dirname(canonical), { recursive: true });
          // Cross-machine: when the branch is already on the remote, start
          // the local branch at the remote tip instead of the base, so a
          // second machine continues the shared branch instead of diverging.
          let startRef = baseRef;
          if (this.sync === 'ff' && (await remoteExists('origin', this.repo, this.gitOptions))) {
            try {
              await fetchBranch('origin', branch, this.repo, this.gitOptions);
              if (await revParse(`origin/${branch}`, this.repo, this.gitOptions)) {
                startRef = `origin/${branch}`;
                this.logger.info('branch exists on the remote; continuing from the remote tip', { branch });
              }
            } catch (error) {
              this.logger.warn('remote check before branch creation failed; using the base', { branch, error });
            }
          }
          await worktreeAddNew(canonical, branch, startRef, this.repo, this.gitOptions);
          workspacePath = await fs.realpath(canonical);
          created = true;
          this.logger.info('created worktree and branch', { branch, path: canonical, base: startRef });
        }
      }

      if (!workspacePath) {
        throw new WorkspaceError(`failed to resolve a worktree for ${input.identifier}`, { branch });
      }

      let syncWarning: string | undefined;
      if (!created && this.sync === 'ff') {
        try {
          const warning = await syncWithRemote({
            worktreePath: workspacePath,
            branch,
            sync: this.sync,
            git: this.gitOptions,
          });
          if (warning) {
            syncWarning = warning;
            this.logger.warn('worktree sync warning', { branch, warning });
          }
        } catch (error) {
          syncWarning = (error as Error).message;
          this.logger.warn('worktree sync failed', { branch, error });
        }
      }

      const details = await readWorkspaceDetails(workspacePath, branch, baseRef, reused, this.gitOptions);
      const workspace: EnsureResult = {
        path: workspacePath,
        branch,
        base: this.base,
        created,
        pushed: false,
        ...details,
        ...(syncWarning === undefined ? {} : { syncWarning }),
      };

      this.ledger.upsertIssue({
        id: issueId,
        projectRef: input.projectRef,
        issueId: input.issueId,
        identifier: input.identifier,
        branch,
        worktreePath: workspacePath,
      });

      return workspace;
    } finally {
      // A caller-provided lease owner stays held; the caller releases it when
      // the run finishes.
      if (options.leaseOwner === undefined) {
        this.ledger.releaseLease(lease.resource, lease.runId);
      }
    }
  }

  private async assertPathFree(candidate: string): Promise<void> {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        throw new WorkspaceError(
          `worktree path already exists but is not a registered git worktree: ${candidate}; refusing to touch it`,
          { path: candidate },
        );
      }
      throw new WorkspaceError(`worktree path is occupied by a file: ${candidate}`, { path: candidate });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  /**
   * Push the branch without force according to the configured policy. Push
   * failures are returned as `error`, not thrown: a failed push must not turn a
   * successful run into a failed one.
   */
  async push(workspace: Workspace): Promise<PushResult> {
    if (this.pushPolicy === 'never') return { ...workspace };
    if (!(await remoteExists('origin', workspace.path, this.gitOptions))) {
      return { ...workspace, error: 'no origin remote configured' };
    }
    try {
      await pushBranch(workspace.branch, workspace.path, 'origin', this.gitOptions);
      return { ...workspace, pushed: true };
    } catch (error) {
      this.logger.warn('push failed', { branch: workspace.branch, error });
      return { ...workspace, error: (error as Error).message };
    }
  }
}

/**
 * Gather the six-value git snapshot for a worktree: branch counts, porcelain
 * status, commits, log, diff stat, and HEAD. Errors propagate; callers that
 * must not fail pick their own fallback (see `readWorkspaceStatus`).
 */
export async function readWorkspaceDetails(
  workspacePath: string,
  branch: string,
  baseRef: string,
  reused: boolean,
  gitOptions: GitOptions = {},
): Promise<WorkspaceDetails> {
  const [counts, dirtyOutput, commits, log, stat, head] = await Promise.all([
    aheadBehind(baseRef, branch, workspacePath, gitOptions),
    statusPorcelain(workspacePath, gitOptions),
    commitsBetween(baseRef, branch, workspacePath, gitOptions),
    logOneline(`${baseRef}..${branch}`, workspacePath, 30, gitOptions),
    diffStat(`${baseRef}...${branch}`, workspacePath, gitOptions),
    headSha(workspacePath, gitOptions),
  ]);
  return {
    ahead: counts.ahead,
    behind: counts.behind,
    dirty: dirtyOutput.length > 0,
    commits,
    log,
    statusPorcelain: dirtyOutput,
    diffStat: stat,
    head,
    reused,
  };
}

/**
 * Full workspace status via `readWorkspaceDetails`. A missing base ref or an
 * unborn branch must not sink the run; the fallback reports less context.
 */
export async function readWorkspaceStatus(workspace: Workspace, gitOptions: GitOptions = {}): Promise<WorkspaceStatus> {
  const empty: WorkspaceStatus = {
    path: workspace.path,
    branch: workspace.branch,
    base: workspace.base,
    ahead: 0,
    behind: 0,
    dirty: false,
    commits: [],
    log: [],
    statusPorcelain: '',
    diffStat: '',
    head: null,
    reused: !workspace.created,
  };
  try {
    const details = await readWorkspaceDetails(
      workspace.path,
      workspace.branch,
      workspace.base,
      !workspace.created,
      gitOptions,
    );
    return {
      path: workspace.path,
      branch: workspace.branch,
      base: workspace.base,
      ...details,
    };
  } catch {
    gitOptions.signal?.throwIfAborted();
    return empty;
  }
}
