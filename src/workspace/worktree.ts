import { promises as fs } from 'node:fs';
import path from 'node:path';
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
  GitError,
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

/** Settles with the last queued section per repository; see `inRepoOrder`. Exported for the test that it empties. */
export const repoQueues = new Map<string, Promise<void>>();

/**
 * Run `work` after every earlier section on the same repository. `git worktree
 * add` creates its `commondir` file before filling it, and a concurrent
 * `worktree add`, `worktree list` or `fetch` that reads it empty dies ("failed
 * to read .git/worktrees/<name>/commondir"). A fetch can hang on its remote, so
 * it stays outside and only a lost one is repeated here (`WorkspaceManager.fetch`),
 * where it can hold up the others until its timeout.
 * shortcut: one process only, and a linked worktree or a subfolder given as `repo`
 * counts as another repository; use a lock file in the common git dir if that
 * bites. A hook that leaves a job behind makes every `worktree add` hold the queue
 * until its timeout; read git's exit instead of the end of its output if that does.
 */
async function inRepoOrder<T>(repo: string, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
  // An abort from before the listener below is in place.
  signal?.throwIfAborted();
  const before = repoQueues.get(repo);
  const done = Promise.withResolvers<void>();
  const last = Promise.all([before, done.promise]).then(() => {
    if (repoQueues.get(repo) === last) repoQueues.delete(repo);
  });
  repoQueues.set(repo, last);
  const aborted = Promise.withResolvers<void>();
  const onAbort = (): void => aborted.resolve();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.race([before, aborted.promise]);
    signal?.throwIfAborted();
    return await work();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    done.resolve();
  }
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
      stat = await Bun.file(this.repo).stat();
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
    const runId = leaseOwner ?? `ensure:${process.pid}:${crypto.randomUUID()}`;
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
      const stat = await Bun.file(candidate).stat();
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
    const baseRef = await this.resolveBase();
    // Outside the queue: waiting for another run of this issue must not hold up the other issues.
    const lease = await this.acquireIssueLease(issueId, options.leaseOwner);

    try {
      return await this.ensureWorktree(input, issueId, branch, baseRef);
    } finally {
      // A caller-provided lease owner stays held; the caller releases it when
      // the run finishes.
      if (options.leaseOwner === undefined) {
        this.ledger.releaseLease(lease.resource, lease.runId);
      }
    }
  }

  private async inOrder<T>(work: () => Promise<T>): Promise<T> {
    return inRepoOrder(await fs.realpath(this.repo), this.gitOptions.signal, work);
  }

  /** `fetchBranch`, repeated once in its turn when it ran into another run's `worktree add`. */
  private readonly fetch: typeof fetchBranch = async (...args) => {
    try {
      await fetchBranch(...args);
    } catch (error) {
      // Git's words are translated; the file names are not. Older git writes HEAD late as well.
      if (!(error instanceof GitError && /worktrees\/[^/]+\/(commondir|HEAD)/.test(error.stderr))) throw error;
      await this.inOrder(() => fetchBranch(...args));
    }
  };

  /**
   * Where a new branch starts. Cross-machine: when the branch is already on the
   * remote, start the local branch at the remote tip instead of the base, so a
   * second machine continues the shared branch instead of diverging.
   */
  private async startRef(branch: string, baseRef: string): Promise<string> {
    if (this.sync !== 'ff' || (await branchExists(branch, this.repo, this.gitOptions))) return baseRef;
    if (!(await remoteExists('origin', this.repo, this.gitOptions))) return baseRef;
    try {
      await this.fetch('origin', branch, this.repo, this.gitOptions);
      if (await revParse(`origin/${branch}`, this.repo, this.gitOptions)) {
        this.logger.info('branch exists on the remote; continuing from the remote tip', { branch });
        return `origin/${branch}`;
      }
    } catch (error) {
      this.logger.warn('remote check before branch creation failed; using the base', { branch, error });
    }
    return baseRef;
  }

  /** Adopt the branch's worktree or add one, in the repository's order. */
  private async addWorktree(input: EnsureInput, branch: string, baseRef: string): Promise<{ path: string; created: boolean }> {
    const canonical = this.canonicalWorktreePath(input);
    const startRef = await this.startRef(branch, baseRef);
    return this.inOrder(async () => {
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
        this.logger.info('adopting existing worktree', { branch, path: matching.path });
        return { path: matchingPath, created: false };
      }
      await this.assertPathFree(canonical);
      await fs.mkdir(path.dirname(canonical), { recursive: true });
      if (await branchExists(branch, this.repo, this.gitOptions)) {
        await worktreeAdd(canonical, branch, this.repo, this.gitOptions);
        this.logger.info('created worktree for existing branch', { branch, path: canonical });
      } else {
        await worktreeAddNew(canonical, branch, startRef, this.repo, this.gitOptions);
        this.logger.info('created worktree and branch', { branch, path: canonical, base: startRef });
      }
      return { path: await fs.realpath(canonical), created: true };
    });
  }

  private async ensureWorktree(input: EnsureInput, issueId: string, branch: string, baseRef: string): Promise<EnsureResult> {
    const reusable = await this.validReuse(this.ledger.getIssue(issueId), branch);
    const { path: workspacePath, created } =
      reusable === null ? await this.addWorktree(input, branch, baseRef) : { path: reusable, created: false };

    let syncWarning: string | undefined;
    if (!created && this.sync === 'ff') {
      try {
        const warning = await syncWithRemote({
          worktreePath: workspacePath,
          branch,
          sync: this.sync,
          git: this.gitOptions,
          fetch: this.fetch,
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

    const details = await readWorkspaceDetails(workspacePath, branch, baseRef, !created, this.gitOptions);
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
  }

  private async assertPathFree(candidate: string): Promise<void> {
    try {
      const stat = await Bun.file(candidate).stat();
      if (stat.isDirectory()) {
        throw new WorkspaceError(
          `worktree path already exists but is not a registered git worktree: ${candidate}; refusing to touch it`,
          { path: candidate },
        );
      }
      throw new WorkspaceError(`worktree path is occupied by a file: ${candidate}`, { path: candidate });
    } catch (error) {
      if (error instanceof WorkspaceError) throw error;
      if ((error as { code?: string }).code === 'ENOENT') return;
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
