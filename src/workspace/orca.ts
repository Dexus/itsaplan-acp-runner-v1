import { realpath } from 'node:fs/promises';
import { OrcaCli, OrcaError, asRecord, normalizeBranchName, optionalString, probeOrca, type OrcaCliOptions, type OrcaProbe } from '../backends/orca.js';
import type { Workspace } from '../backends/types.js';
import { issueIdFor } from '../ledger/issues.js';
import type { Ledger } from '../ledger/db.js';
import { silentLogger, type Logger } from '../util/log.js';

export interface OrcaEnsureInput {
  /** Absolute path to the project git repository. */
  repo: string;
  /** Desired branch, e.g. `itsaplan/APP-1`. */
  branch: string;
  /** Base branch the worktree is created from. */
  base: string;
  /** Issue identifier used for the Orca worktree name. */
  identifier: string;
  /** Instance name (context for the ledger row). */
  instanceName: string;
  /** Ledger project ref; required to persist the issue row. */
  projectRef?: string;
  /** Numeric API issue id when known. */
  issueId?: number | null;
}

export interface OrcaWorkspaceOptions {
  /** CLI overrides (binary, env, cwd, timeouts). */
  cli?: OrcaCliOptions;
  /** When present, the worktree id/path is persisted on the issue row. */
  ledger?: Ledger;
  logger?: Logger;
}

/** Accept `result.worktree`, `result.worktrees[0]`, or a bare result object. */
export function pickWorktree(result: Record<string, unknown>): Record<string, unknown> | null {
  const direct = asRecord(result.worktree);
  if (direct) return direct;
  const list = result.worktrees;
  if (Array.isArray(list)) {
    for (const item of list) {
      const record = asRecord(item);
      if (record) return record;
    }
  }
  // Some Orca versions return the worktree fields directly on the result.
  if (typeof result.id === 'string' && typeof result.path === 'string') return result;
  return null;
}

function isSelectorNotFound(error: unknown): boolean {
  return (
    error instanceof OrcaError &&
    (error.orcaCode === 'selector_not_found' || error.message.includes('selector_not_found'))
  );
}

/**
 * Optional Orca workspace provider. Looks the branch up with
 * `orca worktree show` first and only creates a worktree when it is absent.
 * It never forces, resets, or removes a worktree, and it uses the actual
 * branch/path Orca reports (a taken name may get a suffix).
 */
export class OrcaWorkspaceProvider {
  readonly name = 'orca';
  private readonly cli: OrcaCli;
  private readonly ledger: Ledger | undefined;
  private readonly logger: Logger;
  private noParentSupported: boolean | undefined;

  constructor(options: OrcaWorkspaceOptions = {}) {
    this.cli = new OrcaCli(options.cli ?? {});
    this.ledger = options.ledger;
    this.logger = options.logger ?? silentLogger;
  }

  async ensure(input: OrcaEnsureInput): Promise<Workspace> {
    const branch = input.branch;

    let worktree: Record<string, unknown> | null = null;
    let created = false;
    try {
      worktree = pickWorktree(await this.cli.call(['worktree', 'show', '--worktree', `branch:${branch}`]));
    } catch (error) {
      if (!isSelectorNotFound(error)) throw error;
    }

    if (!worktree) {
      const createdWorktree = pickWorktree(await this.createWorktree(input));
      if (!createdWorktree) {
        throw new OrcaError('orca worktree create returned no worktree', {
          command: this.cli.commandLabel(['worktree', 'create']),
        });
      }
      worktree = createdWorktree;
      created = true;
    }

    let worktreePath = optionalString(worktree, 'path');
    if (!worktreePath) {
      throw new OrcaError('orca worktree response carried no path', {
        command: this.cli.commandLabel(['worktree', created ? 'create' : 'show']),
      });
    }
    worktreePath = await realpath(worktreePath);

    const actualBranch = normalizeBranchName(optionalString(worktree, 'branch') ?? branch);
    if (actualBranch !== branch) {
      this.logger.warn('orca created a different branch than requested', {
        requested: branch,
        actual: actualBranch,
      });
    }

    const id = optionalString(worktree, 'id');
    this.persist(input, actualBranch, worktreePath, id);

    return {
      path: worktreePath,
      branch: actualBranch,
      base: input.base,
      created,
      pushed: false,
      ...(id ? { orcaWorktreeId: id } : {}),
    };
  }

  private async createWorktree(input: OrcaEnsureInput): Promise<Record<string, unknown>> {
    const args = [
      'worktree',
      'create',
      '--name',
      input.identifier,
      '--branch',
      input.branch,
      '--base-branch',
      input.base,
      '--repo',
      input.repo,
    ];
    if (await this.supportsNoParent()) args.push('--no-parent');
    return this.cli.call(args);
  }

  /** `--no-parent` is only passed when the installed CLI advertises it. */
  private async supportsNoParent(): Promise<boolean> {
    if (this.noParentSupported !== undefined) return this.noParentSupported;
    try {
      const help = await this.cli.text(['worktree', 'create', '--help']);
      this.noParentSupported = /--no-parent/.test(`${help.stdout}\n${help.stderr}`);
    } catch (error) {
      this.logger.warn('could not read "orca worktree create --help"; assuming --no-parent is unsupported', {
        error,
      });
      this.noParentSupported = false;
    }
    return this.noParentSupported;
  }

  /** Best-effort persistence; a ledger hiccup never fails the workspace. */
  private persist(input: OrcaEnsureInput, branch: string, worktreePath: string, id: string | null): void {
    if (!this.ledger || !input.projectRef) return;
    try {
      this.ledger.upsertIssue({
        id: issueIdFor({
          projectRef: input.projectRef,
          issueId: input.issueId ?? null,
          identifier: input.identifier,
        }),
        projectRef: input.projectRef,
        issueId: input.issueId ?? null,
        identifier: input.identifier,
        branch,
        worktreePath,
        ...(id ? { orcaWorktreeId: id } : {}),
      });
    } catch (error) {
      this.logger.warn('failed to persist the orca worktree on the ledger issue', { error });
    }
  }
}

/** Convenience wrapper around `new OrcaWorkspaceProvider(options).ensure`. */
export async function ensureOrcaWorktree(input: OrcaEnsureInput, options: OrcaWorkspaceOptions = {}): Promise<Workspace> {
  return new OrcaWorkspaceProvider(options).ensure(input);
}

export { probeOrca, type OrcaProbe };
