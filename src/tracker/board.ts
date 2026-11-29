import { apiIssueRef, identifierIssueRef, type BoardIntakeConfig, type BoardReportingConfig } from '../config/schema.js';
import type { HeartbeatResult, Intake, IntakeFactoryContext } from '../intake/types.js';
import {
  boardExclusion,
  dedupeBoardIssues,
  orderBoardIssues,
  readBoardAssignee,
  stateHash,
  type DedupeContext,
  type EligibilityContext,
} from '../intake/eligibility.js';
import type { Ledger } from '../ledger/db.js';
import { localRunId, newRunId } from '../ledger/runs.js';
import { reportToBoard, type BoardReportContext, type BoardReportExtras } from '../report/board.js';
import type { RunOutcome, RunTask } from '../backends/types.js';
import { AppError } from '../util/errors.js';
import type { Logger } from '../util/log.js';
import { TrackerClient } from './client.js';

/**
 * Board intake: scan `GET /projects/{project}/issues/board` (flat,
 * unpaginated), resolve configured column/label names against the project
 * metadata, and filter to eligible issues. When the board endpoint is
 * unusable, fall back to `GET /projects/{project}/issues?limit=<n>` (no
 * cursor) and report the scan as incomplete — completeness is never assumed.
 */

/** Fallback list page size. The route has no cursor, so a full page may be truncated. */
export const BOARD_FALLBACK_LIMIT = 500;

/** Unknown configured column/label names are a config error, never silently ignored. */
export class BoardConfigError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { code: 'board_config', exitCode: 1, details });
  }
}

/**
 * Normalized board issue row (`GET /projects/{project}/issues/board` and the
 * fallback list). Ids are stringified for matching; `archivedAt` is present
 * only when the row is archived.
 */
export interface BoardIssueRow {
  id: number;
  identifier: string;
  title?: string;
  description?: string;
  columnId?: string;
  labelIds: string[];
  assigneeUserId?: string;
  delegateUserId?: string;
  priority?: string;
  updatedAt?: string;
  statusSince?: string;
  archivedAt?: string;
  parentId?: string;
  links?: unknown;
  [key: string]: unknown;
}

export interface BoardColumnMeta {
  id: string | number;
  name: string;
  stateType?: string;
}

export interface BoardLabelMeta {
  id: string | number;
  name: string;
}

interface NamedMeta {
  id: string | number;
  name: string;
}

function readIdValue(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function readRowId(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isInteger(parsed)) return parsed;
  }
  return undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    const id = readIdValue(item);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

function readColumnMeta(item: unknown): BoardColumnMeta | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const record = item as Record<string, unknown>;
  const id = readIdValue(record.id);
  const name = readNonEmptyString(record.name);
  if (id === undefined || name === undefined) return undefined;
  const stateType = readNonEmptyString(record.stateType);
  return stateType === undefined ? { id, name } : { id, name, stateType };
}

function readLabelMeta(item: unknown): BoardLabelMeta | undefined {
  if (typeof item !== 'object' || item === null) return undefined;
  const record = item as Record<string, unknown>;
  const id = readIdValue(record.id);
  const name = readNonEmptyString(record.name);
  if (id === undefined || name === undefined) return undefined;
  return { id, name };
}

function readMetaList<T>(value: unknown, read: (item: unknown) => T | undefined): T[] {
  if (!Array.isArray(value)) return [];
  const entries: T[] = [];
  for (const item of value) {
    const entry = read(item);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
}

function toBoardIssueRow(row: unknown): BoardIssueRow | undefined {
  if (typeof row !== 'object' || row === null) return undefined;
  const record = row as Record<string, unknown>;
  const id = readRowId(record.id);
  const identifier = readNonEmptyString(record.identifier);
  if (id === undefined || identifier === undefined) return undefined;

  const issue: BoardIssueRow = { id, identifier, labelIds: readIdList(record.labelIds) };
  const title = readNonEmptyString(record.title);
  if (title !== undefined) issue.title = title;
  if (typeof record.description === 'string') issue.description = record.description;
  const columnId = readIdValue(record.columnId);
  if (columnId !== undefined) issue.columnId = columnId;
  const assigneeUserId = readIdValue(record.assigneeUserId);
  if (assigneeUserId !== undefined) issue.assigneeUserId = assigneeUserId;
  const delegateUserId = readIdValue(record.delegateUserId);
  if (delegateUserId !== undefined) issue.delegateUserId = delegateUserId;
  const priority = readNonEmptyString(record.priority);
  if (priority !== undefined) issue.priority = priority;
  const updatedAt = readNonEmptyString(record.updatedAt);
  if (updatedAt !== undefined) issue.updatedAt = updatedAt;
  const statusSince = readNonEmptyString(record.statusSince);
  if (statusSince !== undefined) issue.statusSince = statusSince;
  const parentId = readIdValue(record.parentId);
  if (parentId !== undefined) issue.parentId = parentId;
  const rawArchivedAt = record.archivedAt;
  if (rawArchivedAt !== null && rawArchivedAt !== undefined && rawArchivedAt !== '') {
    issue.archivedAt = String(rawArchivedAt);
  }
  if (record.links !== undefined) issue.links = record.links;
  return issue;
}

function resolveIdsByName(
  names: readonly string[],
  entries: readonly NamedMeta[],
  kind: 'column' | 'label',
): Array<string | number> {
  const missing: string[] = [];
  const resolved: Array<string | number> = [];
  for (const name of names) {
    const match = entries.find((entry) => entry.name === name);
    if (match === undefined) missing.push(name);
    else resolved.push(match.id);
  }
  if (missing.length > 0) {
    const available = entries.map((entry) => entry.name);
    throw new BoardConfigError(
      `unknown ${kind} name(s) in the board intake config: ` +
        `${missing.map((name) => JSON.stringify(name)).join(', ')}; available ${kind} names: ` +
        `${available.map((name) => JSON.stringify(name)).join(', ')}`,
      { kind, missing, available },
    );
  }
  return resolved;
}

function mergeSignals(...signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => signal !== undefined);
  if (present.length === 0) return undefined;
  if (present.length === 1) return present.at(0);
  return AbortSignal.any(present);
}

/**
 * Resolve a board config's column names against project metadata; unknown
 * names throw `BoardConfigError` naming the missing and available ones. The
 * scanner does this on every claim cycle and `doctor` surfaces the same
 * check offline.
 */
export function resolveBoardColumnNames(
  board: Pick<BoardIntakeConfig, 'columns'>,
  meta: Record<string, unknown>,
): void {
  resolveIdsByName(board.columns, readMetaList(meta.columns, readColumnMeta), 'column');
}

export interface BoardScanCounts {
  /** Rows seen by the scan (board or fallback). */
  total: number;
  /** Rows without a usable numeric id and identifier. */
  invalid: number;
  /** Rows with `archivedAt` set. */
  archived: number;
  /** Rows whose column stateType is completed/canceled. */
  done: number;
  /** Rows whose columnId is missing or unknown in the project metadata. */
  unknownColumn: number;
  /** Rows in a known column that is not configured for intake. */
  column: number;
  /** Rows without any configured label (when labels are configured). */
  label: number;
  /** Rows whose assignee/delegate does not match the configured assignee. */
  assignee: number;
  /** Rows that passed every filter. */
  eligible: number;
}

export interface BoardScanResult {
  /** Eligible issues in scan order; the claim loop orders them. */
  issues: BoardIssueRow[];
  /** False when the flat board call was unusable and the fallback list was used. */
  complete: boolean;
  /** True when the fallback returned a full page (no cursor; more rows may exist). */
  truncated: boolean;
  source: 'board' | 'fallback';
  counts: BoardScanCounts;
  /** Present when `complete` is false; safe to log verbatim. */
  reason?: string;
}

export interface BoardScannerOptions {
  client: TrackerClient;
  project: string;
  /**
   * `intake.board` config. Column and label names are resolved against the
   * project metadata; unknown names are an error.
   */
  board: BoardIntakeConfig;
  logger?: Logger;
  /** Fallback list page size; defaults to `BOARD_FALLBACK_LIMIT`. */
  fallbackLimit?: number;
  signal?: AbortSignal;
  /**
   * Live agent user ids (delegation-first). When provided and
   * `board.anyAssignee` is not true, a row is eligible only when its
   * assignee/delegate matches one of these ids, and empty configured columns
   * mean "every column" instead of "nothing". When omitted, the scanner
   * keeps the pre-delegation behavior.
   */
  agentUserIds?: () => ReadonlySet<string>;
}

export class BoardScanner {
  private readonly client: TrackerClient;
  private readonly project: string;
  private readonly board: BoardIntakeConfig;
  private readonly logger?: Logger;
  private readonly fallbackLimit: number;
  private readonly baseSignal?: AbortSignal;
  private readonly agentUserIds?: () => ReadonlySet<string>;

  constructor(options: BoardScannerOptions) {
    this.client = options.client;
    this.project = options.project;
    this.board = options.board;
    this.logger = options.logger;
    this.fallbackLimit = options.fallbackLimit ?? BOARD_FALLBACK_LIMIT;
    this.baseSignal = options.signal;
    this.agentUserIds = options.agentUserIds;
  }

  /**
   * Fetch the board and the project metadata, resolve configured names to
   * ids, and filter to eligible issues. Never assumes completeness: the
   * result carries `complete`, `truncated`, `counts`, and a `reason` for the
   * scheduler log whenever the fallback was used.
   */
  async scan(options: { signal?: AbortSignal } = {}): Promise<BoardScanResult> {
    const signal = mergeSignals(this.baseSignal, options.signal);

    const meta = (await this.client.project(this.project, { signal })) as Record<string, unknown>;
    const columns = readMetaList(meta.columns, readColumnMeta);
    const labels = readMetaList(meta.labels, readLabelMeta);

    // Delegation-first: when agent identities are known and `anyAssignee` has
    // not opted out, unassigned/foreign issues are never eligible, and empty
    // configured columns mean "every column" (done/canceled columns are still
    // excluded below by their stateType).
    const delegationMode = this.agentUserIds !== undefined && this.board.anyAssignee !== true;
    const explicitColumns = this.board.columns.length > 0;
    const columnIds = new Set(
      (delegationMode && !explicitColumns
        ? columns.map((column) => column.id)
        : resolveIdsByName(this.board.columns, columns, 'column')
      ).map(String),
    );
    const labelIds = new Set(resolveIdsByName(this.board.labels, labels, 'label').map(String));
    const assignee = readBoardAssignee(this.board);
    const eligibility: EligibilityContext = {
      columnIds,
      labelIds,
      assignee,
      ...(delegationMode ? { agentUserIds: this.agentUserIds!() } : {}),
    };

    if (this.board.columns.length === 0 && !delegationMode) {
      this.logger?.warn('board intake has no columns configured; no issue will be eligible', {
        project: this.project,
      });
    }
    if (delegationMode && (this.agentUserIds!().size === 0)) {
      this.logger?.warn(
        'no agent user ids resolved; delegation filter makes no issue eligible until /me resolves',
        { project: this.project },
      );
    }

    const stateById = new Map<string, string | undefined>();
    for (const column of columns) stateById.set(String(column.id), column.stateType);

    const { rows, source, truncated, reason } = await this.fetchRows(signal);
    const counts: BoardScanCounts = {
      total: rows.length,
      invalid: 0,
      archived: 0,
      done: 0,
      unknownColumn: 0,
      column: 0,
      label: 0,
      assignee: 0,
      eligible: 0,
    };
    const issues: BoardIssueRow[] = [];

    for (const row of rows) {
      const issue = toBoardIssueRow(row);
      if (issue === undefined) {
        counts.invalid += 1;
        continue;
      }
      if (issue.archivedAt !== undefined) {
        counts.archived += 1;
        continue;
      }
      if (issue.columnId === undefined || !stateById.has(issue.columnId)) {
        counts.unknownColumn += 1;
        continue;
      }
      const stateType = stateById.get(issue.columnId);
      if (stateType === 'completed' || stateType === 'canceled') {
        counts.done += 1;
        continue;
      }
      const exclusion = boardExclusion(issue, eligibility);
      if (exclusion === 'column') {
        counts.column += 1;
        continue;
      }
      if (exclusion === 'label') {
        counts.label += 1;
        continue;
      }
      if (exclusion === 'assignee') {
        counts.assignee += 1;
        continue;
      }
      counts.eligible += 1;
      issues.push(issue);
    }

    // Scan order is the API's; the claim loop applies the deterministic
    // ordering (priority, then oldest, then identifier).
    const result: BoardScanResult = { issues, complete: source === 'board', truncated, source, counts };
    if (reason !== undefined) result.reason = reason;
    return result;
  }

  /**
   * Try the flat board endpoint first. A transport error, an HTTP failure, or
   * a 200 response without an `issues` array makes the board unusable, and the
   * unpaginated-with-limit issue list is used instead, reporting incomplete.
   */
  private async fetchRows(
    signal: AbortSignal | undefined,
  ): Promise<{ rows: unknown[]; source: 'board' | 'fallback'; truncated: boolean; reason?: string }> {
    let boardFailure: unknown;
    try {
      const data = await this.client.board(this.project, { signal });
      if (Array.isArray(data.issues)) {
        return { rows: data.issues, source: 'board', truncated: false };
      }
      boardFailure = new Error('board response did not include an "issues" array');
    } catch (error) {
      boardFailure = error;
    }

    const failureMessage = boardFailure instanceof Error ? boardFailure.message : String(boardFailure);
    this.logger?.warn('board endpoint unusable; falling back to the project issue list', {
      project: this.project,
      error: boardFailure,
    });

    const list = await this.client.issues(this.project, { limit: this.fallbackLimit }, { signal });
    const truncated = list.length >= this.fallbackLimit;
    const reason =
      `board call failed (${failureMessage}); used the fallback list ` +
      `GET /projects/{project}/issues?limit=${this.fallbackLimit} (no cursor)` +
      (truncated ? '; the fallback returned a full page and may be truncated' : '');
    return { rows: list, source: 'fallback', truncated, reason };
  }
}

function buildPrompt(issue: BoardIssueRow): string {
  const lines: string[] = [`Work the It's a Plan issue ${issue.identifier}.`];
  if (issue.title !== undefined) {
    lines.push('', `Title: ${issue.title}`);
  }
  if (issue.description !== undefined && issue.description.trim().length > 0) {
    lines.push('', 'Description:', issue.description.trim());
  }
  return lines.join('\n');
}

/**
 * Context for `createBoardIntake`. Everything beyond `IntakeFactoryContext` is
 * optional so the factory stays assignable to `IntakeFactory`; the board
 * config and the ledger are required at runtime and their absence is a clear
 * wiring error rather than a silent no-op.
 */
export interface BoardIntakeOptions extends IntakeFactoryContext {
  /** `intake.board` config. Required at runtime. */
  board?: BoardIntakeConfig;
  /** `reporting.board` config used by `report()`. */
  reporting?: BoardReportingConfig;
  /** Ledger for dedupe, leases, and run rows. Required at runtime. */
  ledger?: Ledger;
  /** Agent name recorded on claimed runs (single-agent callers). */
  agent?: string;
  /**
   * Configured agent names in order; the claim maps a delegated issue to
   * the matching agent. Without identities, the first name runs it.
   */
  agentNames?: string[];
  /** Live agent name -> user id map (refreshed by the scheduler). */
  identities?: Map<string, string | null>;
  /** Machine label included in report comments. */
  machine?: string;
  logger?: Logger;
  /** Pre-built client; defaults to `TrackerClient(baseUrl, apiKey)`. */
  client?: TrackerClient;
}

export function createBoardIntake(context: BoardIntakeOptions): Intake {
  return new BoardIntake(context);
}

/**
 * Board intake source. `next()` scans, dedupes against the ledger, orders the
 * candidates deterministically, and claims the first issue whose lease is free
 * (issue lease + pending run row; the state hash is recorded at claim time).
 * `heartbeat` renews the issue lease and reports cancel requests;
 * `report()` posts the board comment and moves the issue on success.
 */
export class BoardIntake implements Intake {
  readonly source = 'board' as const;

  private readonly client: TrackerClient;
  private readonly instanceName: string;
  private readonly project: string;
  private readonly projectRefValue: string;
  private readonly board: BoardIntakeConfig;
  private readonly reporting: BoardReportingConfig;
  /** Full configured secret set; comment bodies are redacted with it. */
  private readonly secrets: string[];
  private readonly ledger: Ledger;
  private readonly agent: string;
  private readonly agentNames: string[];
  private readonly identities?: Map<string, string | null>;
  private readonly machine?: string;
  private readonly logger?: Logger;
  private readonly baseSignal?: AbortSignal;
  private readonly scanner: BoardScanner;

  constructor(options: BoardIntakeOptions) {
    if (options.board === undefined || options.ledger === undefined) {
      const missing: string[] = [];
      if (options.board === undefined) missing.push('board intake config');
      if (options.ledger === undefined) missing.push('ledger');
      throw new AppError(
        `board intake requires a ${missing.join(' and ')}; pass the instance's intake.board config ` +
          'and the ledger alongside the factory context',
        { code: 'board_wiring', details: { missing } },
      );
    }

    this.board = options.board;
    this.ledger = options.ledger;
    this.secrets = [...new Set([...(options.secrets ?? []), options.apiKey])];
    this.client = options.client ?? new TrackerClient({ baseUrl: options.baseUrl, apiKey: options.apiKey });
    this.instanceName = options.instanceName;
    this.project = options.project;
    this.projectRefValue = options.projectRef;
    this.agent = options.agent ?? 'unknown';
    this.agentNames = options.agentNames ?? [];
    this.identities = options.identities;
    this.machine = options.machine;
    this.reporting = options.reporting ?? { comment: true, moveTo: null };
    this.logger = options.logger;
    this.baseSignal = options.signal;
    this.scanner = new BoardScanner({
      client: this.client,
      project: this.project,
      board: this.board,
      logger: this.logger,
      signal: this.baseSignal,
      ...(this.identities === undefined
        ? {}
        : {
            agentUserIds: () =>
              new Set(
                [...this.identities!.entries()]
                  .filter(([, id]) => id !== null && id !== undefined)
                  .map(([, id]) => id as string),
              ),
          }),
    });
  }

  async next(signal: AbortSignal): Promise<RunTask | null> {
    let scan: BoardScanResult;
    try {
      scan = await this.scanner.scan({ signal });
    } catch (error) {
      // Config errors must surface; transient API failures wait for the next cycle.
      if (error instanceof BoardConfigError) throw error;
      this.logger?.warn('board scan failed; skipping this cycle', { project: this.project, error });
      return null;
    }

    if (scan.complete) {
      this.logger?.debug('board scan complete', {
        project: this.project,
        total: scan.counts.total,
        eligible: scan.counts.eligible,
      });
    } else {
      this.logger?.warn('board scan incomplete; do not assume the board is fully covered', {
        project: this.project,
        reason: scan.reason,
        truncated: scan.truncated,
        counts: scan.counts,
      });
    }

    if (scan.issues.length === 0) return null;

    const dedupeContext: DedupeContext = {
      ledger: this.ledger,
      instanceName: this.instanceName,
      project: this.project,
    };
    const { eligible, skipped } = dedupeBoardIssues(scan.issues, dedupeContext);
    for (const entry of skipped) {
      // A queue or chat run leaves no hash baseline: record the current one
      // now, so a later change to the issue is seen as `changed`.
      const row = this.ledger.getIssue(entry.issueRef);
      if (entry.reason === 'unchanged' && row !== null && row.stateHash === null) {
        this.ledger.upsertIssue({
          id: entry.issueRef,
          projectRef: row.projectRef,
          issueId: row.issueId,
          identifier: row.identifier,
          stateHash: stateHash(entry.issue),
        });
      }
    }
    if (skipped.length > 0) {
      this.logger?.debug('skipped board issues by dedupe', {
        skipped: skipped.map((entry) => ({ identifier: entry.issue.identifier, reason: entry.reason })),
      });
    }

    for (const candidate of orderBoardIssues(eligible.map((entry) => entry.issue))) {
      const task = this.claim(candidate);
      if (task !== null) return task;
    }
    return null;
  }

  async heartbeat(task: RunTask): Promise<HeartbeatResult> {
    const issueRef = this.issueRefFor(task);
    if (issueRef !== null) {
      const renewed = this.ledger.renewLease(`issue:${issueRef}`, task.runId);
      if (!renewed) {
        this.logger?.warn('issue lease could not be renewed', { runId: task.runId, issueRef });
      }
    }
    return { canceled: this.ledger.runs.isCancelRequested(task.runId) };
  }

  async report(task: RunTask, outcome: RunOutcome, extras?: BoardReportExtras): Promise<void> {
    const issueId = task.issue?.id;
    if (issueId === null || issueId === undefined) {
      this.logger?.warn('board report skipped: task has no issue id', { runId: task.runId });
      return;
    }
    const run = this.ledger.getRun(task.runId);
    const context: BoardReportContext = {
      runId: task.runId,
      agent: run?.agent ?? 'unknown',
      branch: extras?.branch ?? run?.branch ?? 'unknown',
      base: extras?.base ?? 'unknown',
      workspacePath: extras?.workspacePath ?? run?.workspacePath ?? 'unknown',
      pushed: extras?.pushed ?? false,
      commits: extras?.commits ?? outcome.commits,
      client: this.client,
      project: this.project,
      issueId,
      reporting: this.reporting,
      secrets: this.secrets,
      logger: this.logger,
      ...(this.machine === undefined ? {} : { machine: this.machine }),
    };
    const movedStateHash = await reportToBoard(context, outcome);
    // The runner's own move changed the column; baseline the ledger hash so
    // the next scan does not treat the move as a human change and re-run the
    // issue. A later human edit still changes the hash and re-triggers.
    if (movedStateHash !== null && task.issue?.identifier !== undefined) {
      this.ledger.upsertIssue({
        projectRef: this.projectRefValue,
        issueId,
        identifier: task.issue.identifier,
        stateHash: movedStateHash,
      });
    }
  }

  async release(task: RunTask): Promise<void> {
    const issueRef = this.issueRefFor(task);
    if (issueRef === null) return;
    this.ledger.releaseLease(`issue:${issueRef}`, task.runId);
  }

  /** Restore the pre-claim state hash so the next scan sees the change. */
  async unclaim(task: RunTask): Promise<void> {
    const issueRef = this.issueRefFor(task);
    const row = issueRef === null ? null : this.ledger.getIssue(issueRef);
    if (issueRef === null || row === null || task.priorStateHash === undefined) return;
    this.ledger.upsertIssue({
      id: issueRef,
      projectRef: row.projectRef,
      issueId: row.issueId,
      identifier: row.identifier,
      stateHash: task.priorStateHash,
    });
  }

  private issueRefFor(task: RunTask): string | null {
    if (task.issue?.id !== null && task.issue?.id !== undefined) {
      return apiIssueRef(this.instanceName, this.project, task.issue.id);
    }
    if (task.issue?.identifier !== undefined) {
      return identifierIssueRef(this.instanceName, this.project, task.issue.identifier);
    }
    return null;
  }

  private claim(issue: BoardIssueRow): RunTask | null {
    const issueRef = apiIssueRef(this.instanceName, this.project, issue.id);
    // Board run ids have no server counterpart; still namespaced so a board
    // row can never collide with a queue run or chat message id.
    const runId = localRunId('board', this.instanceName, newRunId());
    if (!this.ledger.acquireLease(`issue:${issueRef}`, runId)) {
      this.logger?.debug('issue lease busy; skipping board issue', { issueRef, identifier: issue.identifier });
      return null;
    }

    const agent = this.agentFor(issue);
    const attempt = this.ledger.countRunsFor(issueRef) + 1;
    const priorStateHash = this.ledger.getIssue(issueRef)?.stateHash ?? null;
    try {
      this.ledger.createRun({
        id: runId,
        issueRef,
        source: 'board',
        trigger: 'board',
        agent,
        attempt,
        status: 'pending',
      });
      this.ledger.upsertIssue({
        projectRef: this.projectRefValue,
        issueId: issue.id,
        identifier: issue.identifier,
        title: issue.title ?? null,
        stateHash: stateHash(issue),
      });
    } catch (error) {
      // The claim is not recorded: drop the lease and any pending row, and skip this issue.
      this.ledger.releaseLease(`issue:${issueRef}`, runId);
      this.ledger.deleteRun(runId);
      this.logger?.warn('board claim could not be recorded; skipping issue', { issueRef, error });
      return null;
    }

    return {
      runId,
      source: 'board',
      instanceName: this.instanceName,
      projectRef: this.projectRefValue,
      agent,
      issue: {
        id: issue.id,
        identifier: issue.identifier,
        ...(issue.title === undefined ? {} : { title: issue.title }),
      },
      prompt: buildPrompt(issue),
      trigger: 'board',
      attempt,
      priorStateHash,
    };
  }

  /**
   * The agent that runs a claimed board issue: the configured agent whose
   * resolved user id matches the issue's assignee or delegate. Without a
   * match (anyAssignee mode, unresolved identities) the first configured
   * agent runs it, falling back to the single-agent `agent` name.
   */
  private agentFor(issue: BoardIssueRow): string {
    if (this.agentNames.length === 0) return this.agent;
    const match = this.agentNames.find((name) => {
      const id = this.identities?.get(name);
      return id !== null && id !== undefined && (id === issue.assigneeUserId || id === issue.delegateUserId);
    });
    return match ?? this.agentNames[0]!;
  }
}
