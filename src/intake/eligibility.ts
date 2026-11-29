import { apiIssueRef, projectRef, type BoardIntakeConfig } from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';
import type { LeaseRecord } from '../ledger/types.js';

/**
 * Board intake eligibility, dedupe, and ordering.
 *
 * The scanner resolves configured column/label names to ids and applies the
 * static filters (`boardExclusion`/`isEligible`). Dedupe then decides, against
 * the ledger, whether an eligible issue should actually run again.
 */

/** Re-arm a failed issue only after this delay (15 minutes). */
export const FAILED_RETRY_DELAY_MS = 15 * 60 * 1000;

/** Deterministic priority buckets, most urgent first. */
export const PRIORITY_ORDER: readonly string[] = ['urgent', 'high', 'normal', 'low'];
const NORMAL_RANK = 2;

/**
 * Optional `intake.board.assignee` filter. When set, a row is eligible only
 * if its `assigneeUserId` or `delegateUserId` equals this value (id only).
 */
export function readBoardAssignee(board: BoardIntakeConfig): string | number | undefined {
  const value = board.assignee;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) return value.trim();
  return undefined;
}

/** Structural view of a board issue row; every field may be absent. */
export interface BoardIssueLike {
  columnId?: unknown;
  labelIds?: unknown;
  assigneeUserId?: unknown;
  delegateUserId?: unknown;
  [key: string]: unknown;
}

export interface EligibilityContext {
  /** Stringified column ids configured for intake. */
  columnIds: ReadonlySet<string>;
  /** Stringified label ids; an empty set disables the label filter. */
  labelIds: ReadonlySet<string>;
  /** Optional assignee matched against `assigneeUserId`/`delegateUserId`. */
  assignee?: string | number;
  /**
   * Delegation-first filter (present unless `anyAssignee` opts out): a row
   * is eligible only when its `assigneeUserId` or `delegateUserId` is one
   * of the configured agents' user ids. An empty set makes nothing eligible.
   */
  agentUserIds?: ReadonlySet<string>;
}

function idValue(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    const id = idValue(item);
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

/** First unmet board filter for an issue, or undefined when it is eligible. */
export function boardExclusion(
  issue: BoardIssueLike,
  context: EligibilityContext,
): 'column' | 'label' | 'assignee' | undefined {
  const columnId = idValue(issue.columnId);
  if (columnId === undefined || !context.columnIds.has(columnId)) return 'column';
  if (context.labelIds.size > 0) {
    const labels = idList(issue.labelIds);
    if (!labels.some((id) => context.labelIds.has(id))) return 'label';
  }
  if (context.assignee !== undefined) {
    const assignee = idValue(context.assignee);
    if (assignee !== undefined) {
      const own = idValue(issue.assigneeUserId);
      const delegate = idValue(issue.delegateUserId);
      if (own !== assignee && delegate !== assignee) return 'assignee';
    }
  }
  if (context.agentUserIds !== undefined) {
    const own = idValue(issue.assigneeUserId);
    const delegate = idValue(issue.delegateUserId);
    const ownMatch = own !== undefined && context.agentUserIds.has(own);
    const delegateMatch = delegate !== undefined && context.agentUserIds.has(delegate);
    if (!ownMatch && !delegateMatch) return 'assignee';
  }
  return undefined;
}

/** Column + label + assignee eligibility for a scanned board issue. */
export function isEligible(issue: BoardIssueLike, context: EligibilityContext): boolean {
  return boardExclusion(issue, context) === undefined;
}

/** Dedupe hash: `${columnId}:${updatedAt}`. */
export function stateHash(issue: { columnId?: unknown; updatedAt?: unknown }): string {
  const columnId = issue.columnId === undefined || issue.columnId === null ? '' : String(issue.columnId);
  const updatedAt = issue.updatedAt === undefined || issue.updatedAt === null ? '' : String(issue.updatedAt);
  return `${columnId}:${updatedAt}`;
}

export type DedupeReason =
  | 'new'
  | 'changed'
  | 'retry-failed'
  | 'lease'
  | 'unchanged'
  | 'failed-recent'
  | 'canceled'
  | 'no-runs';

export interface DedupeDecision {
  eligible: boolean;
  reason: DedupeReason;
  /** Ledger issue ref (`<instance>/<project>:<issueId>`), also the lease resource key. */
  issueRef: string;
  lease?: LeaseRecord;
}

export interface DedupeIssueInput {
  id: number;
  identifier: string;
  columnId?: unknown;
  updatedAt?: unknown;
}

export interface DedupeContext {
  ledger: Ledger;
  instanceName: string;
  project: string;
  /** Fixed clock for tests. */
  now?: number;
  /** Override for `FAILED_RETRY_DELAY_MS`. */
  failedRetryMs?: number;
}

/**
 * Decide whether a scanned board issue should run now.
 *
 * Eligible when the ledger has no issue row, or a recorded state hash differs
 * from the current one, or the last run failed and is older than
 * `FAILED_RETRY_DELAY_MS`. A null recorded hash (no baseline) is never
 * "unchanged": it is eligible only when nothing ran. An issue with an
 * unchanged hash whose last run is pending/running/success is skipped. An
 * active issue lease makes the issue not-eligible (never an error), so a run
 * in progress or another machine's claim is respected.
 */
export function dedupeIssue(issue: DedupeIssueInput, context: DedupeContext): DedupeDecision {
  const now = context.now ?? Date.now();
  const primaryRef = apiIssueRef(context.instanceName, context.project, issue.id);
  const existing =
    context.ledger.getIssue(primaryRef) ??
    context.ledger.getIssueByIdentifier(projectRef(context.instanceName, context.project), issue.identifier);
  const issueRef = existing?.id ?? primaryRef;

  const lease = context.ledger.leases.get(`issue:${issueRef}`);
  if (lease !== null && lease.expiresAt > now) {
    return { eligible: false, reason: 'lease', issueRef, lease };
  }

  if (existing === null) return { eligible: true, reason: 'new', issueRef };

  const hash = stateHash(issue);
  // A null hash is no baseline (queue or chat runs, or a dropped claim), not
  // "unchanged": only a recorded hash that differs counts as a change.
  if (existing.stateHash !== null && existing.stateHash !== hash) {
    return { eligible: true, reason: 'changed', issueRef };
  }

  const lastRun = context.ledger.latestRunFor(issueRef);
  if (lastRun === null) {
    // Nothing ran and nothing was recorded: run it. A recorded hash with no run is skipped.
    if (existing.stateHash === null) return { eligible: true, reason: 'changed', issueRef };
    return { eligible: false, reason: 'no-runs', issueRef };
  }

  if (lastRun.status === 'failed') {
    const failedAt = lastRun.endedAt ?? lastRun.createdAt;
    if (now - failedAt >= (context.failedRetryMs ?? FAILED_RETRY_DELAY_MS)) {
      return { eligible: true, reason: 'retry-failed', issueRef };
    }
    return { eligible: false, reason: 'failed-recent', issueRef };
  }
  if (lastRun.status === 'canceled') return { eligible: false, reason: 'canceled', issueRef };

  // Unchanged hash with the last run pending, running, or successful.
  return { eligible: false, reason: 'unchanged', issueRef };
}

export interface DedupeBatchResult<T> {
  eligible: Array<{ issue: T; issueRef: string }>;
  skipped: Array<{ issue: T; issueRef: string; reason: DedupeReason }>;
}

/** Apply `dedupeIssue` to a batch of scanned issues. */
export function dedupeBoardIssues<T extends DedupeIssueInput>(
  issues: readonly T[],
  context: DedupeContext,
): DedupeBatchResult<T> {
  const eligible: Array<{ issue: T; issueRef: string }> = [];
  const skipped: Array<{ issue: T; issueRef: string; reason: DedupeReason }> = [];
  for (const issue of issues) {
    const decision = dedupeIssue(issue, context);
    if (decision.eligible) eligible.push({ issue, issueRef: decision.issueRef });
    else skipped.push({ issue, issueRef: decision.issueRef, reason: decision.reason });
  }
  return { eligible, skipped };
}

/** Rank a board priority; unknown or missing values share the normal bucket. */
export function priorityRank(priority: unknown): number {
  if (typeof priority !== 'string') return NORMAL_RANK;
  const index = PRIORITY_ORDER.indexOf(priority.trim().toLowerCase());
  return index === -1 ? NORMAL_RANK : index;
}

export interface BoardOrderIssue {
  priority?: unknown;
  updatedAt?: unknown;
  identifier: string;
}

function updatedAtTime(value: unknown): number {
  if (typeof value !== 'string' || value.trim().length === 0) return 0;
  const time = Date.parse(value);
  return Number.isNaN(time) ? 0 : time;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Priority (urgent first), then oldest `updatedAt`, then identifier. */
export function compareBoardIssues(a: BoardOrderIssue, b: BoardOrderIssue): number {
  const byPriority = priorityRank(a.priority) - priorityRank(b.priority);
  if (byPriority !== 0) return byPriority;
  const byTime = updatedAtTime(a.updatedAt) - updatedAtTime(b.updatedAt);
  if (byTime !== 0) return byTime;
  return compareStrings(a.identifier, b.identifier);
}

/** Deterministic copy of `issues` sorted by `compareBoardIssues`. */
export function orderBoardIssues<T extends BoardOrderIssue>(issues: readonly T[]): T[] {
  return [...issues].sort(compareBoardIssues);
}
