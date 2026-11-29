import type { RunOutcome } from '../backends/types.js';
import type { BoardReportingConfig } from '../config/schema.js';
import { stateHash } from '../intake/eligibility.js';
import { redactSecrets } from '../util/redact.js';
import type { TrackerClient } from '../tracker/client.js';
import type { TrackerRequestOptions } from '../tracker/types.js';
import type { ReportContext } from './types.js';
import type { Logger } from '../util/log.js';

/**
 * Board reporting: structured comments on the issue, plus an optional column
 * move on success. Failure and cancel are comment-only — an issue is never
 * moved to a completed/canceled column and never marked complete.
 *
 * Routes follow the verified API facts: comments are `POST /issues/{id}/comments`,
 * the move is `PATCH /issues/{id}` with `{ columnId }`, and column metadata
 * comes from `GET /projects/{project}`. Comment listing for the idempotency
 * check and the issue re-reads use the matching issue-scoped GET routes.
 */

export const BOARD_RUN_MARKER_PREFIX = 'itsaplan-acp:run';
export const BOARD_RUN_START_MARKER_PREFIX = 'itsaplan-acp:run-start';

/** Column state types that must never be the target of a move. */
export const DONE_COLUMN_STATE_TYPES: readonly string[] = ['completed', 'canceled'];

/** Marker prefixes the doctor scans for cross-machine board detection. */
export const BOARD_MARKER_PREFIXES: readonly string[] = [
  BOARD_RUN_MARKER_PREFIX,
  BOARD_RUN_START_MARKER_PREFIX,
];

const MACHINE_IN_MARKER = /(?:^|\s)machine=([^\s>]+)/;

/**
 * Read the machine name out of an `itsaplan-acp` run marker comment.
 * Returns null for comments without a machine tag (older runners) and for
 * non-marker comments.
 */
export function machineFromMarkerComment(body: string): string | null {
  if (!BOARD_MARKER_PREFIXES.some((prefix) => body.includes(`<!-- ${prefix} `))) return null;
  const match = MACHINE_IN_MARKER.exec(body);
  return match === null ? null : match[1]!;
}

export interface BoardReportContext extends ReportContext {
  /** Client used for comment, move, and metadata calls. */
  client: TrackerClient;
  /** Project key, used to resolve column metadata for the move. */
  project: string;
  /** API issue id that receives the report. */
  issueId: number;
  /** `reporting.board` config. */
  reporting: BoardReportingConfig;
  /**
   * Full configured secret set. Comment bodies quote agent-controlled text
   * (summaries, errors, checks) and are redacted with it before posting.
   */
  secrets?: string[];
  logger?: Logger;
  signal?: AbortSignal;
}

/**
 * Workspace facts the scheduler can pass to `BoardIntake.report` so the comment
 * carries the real branch/push state; the run row is used for any field left
 * out here.
 */
export interface BoardReportExtras {
  branch?: string;
  base?: string;
  workspacePath?: string;
  pushed?: boolean;
  commits?: string[];
}

interface ColumnMeta {
  id: string | number;
  name: string;
  stateType?: string;
}

function issueRoute(issueId: number, suffix = ''): string {
  return `/issues/${encodeURIComponent(String(issueId))}${suffix}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function commentBody(value: unknown): string {
  if (!isRecord(value)) return '';
  if (typeof value.body === 'string') return value.body;
  return typeof value.content === 'string' ? value.content : '';
}

function idText(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'string' && value.length > 0) return value;
  return undefined;
}

function readColumns(value: unknown): ColumnMeta[] {
  if (!Array.isArray(value)) return [];
  const columns: ColumnMeta[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    // Keep the id exactly as the API returns it so the move patch sends the
    // same type the server expects.
    const id = item.id;
    if (typeof id !== 'number' && !(typeof id === 'string' && id.length > 0)) continue;
    const name = item.name;
    if (typeof name !== 'string' || name.length === 0) continue;
    const stateType = item.stateType;
    columns.push(typeof stateType === 'string' ? { id, name, stateType } : { id, name });
  }
  return columns;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

type MarkerLookup = 'found' | 'absent' | 'unknown';

/**
 * Look for an existing comment carrying `<prefix> id=<runId>`. Returns
 * 'unknown' when the comments cannot be listed; callers then prefer
 * delivering the report over skipping it.
 */
async function findMarkerComment(
  client: TrackerClient,
  issueId: number,
  prefix: string,
  runId: string,
  signal?: AbortSignal,
): Promise<MarkerLookup> {
  try {
    // Route-generation tolerant: issue-scoped comments, the issue feed, then
    // the project-scoped shape.
    const list = await client.commentsForIssue(issueId, undefined, { signal });
    const pattern = new RegExp(`${escapeRegExp(prefix)} id=${escapeRegExp(runId)}\\b`);
    return list.some((comment) => pattern.test(commentBody(comment))) ? 'found' : 'absent';
  } catch {
    return 'unknown';
  }
}

/** The `run started` comment posted when a run begins (config `reporting.board.comment`). */
export function formatBoardStartComment(context: ReportContext & { machine?: string }): string {
  const marker =
    `<!-- ${BOARD_RUN_START_MARKER_PREFIX} id=${context.runId} agent=${context.agent}` +
    ` branch=${context.branch}` +
    (context.machine === undefined ? '' : ` machine=${context.machine}`) +
    ' -->';
  let line = `run started — agent **${context.agent}** on branch \`${context.branch}\``;
  if (context.base.length > 0) line += ` (base \`${context.base}\`)`;
  if (context.machine !== undefined) line += ` from ${context.machine}`;
  return [marker, '', line].join('\n');
}

/**
 * The finish comment: an HTML marker with the run id, agent, status, branch,
 * machine, and commits, followed by a human summary, checks, PRs, and pushed
 * yes/no.
 */
export function formatBoardRunComment(context: ReportContext & { machine?: string }, outcome: RunOutcome): string {
  const marker =
    `<!-- ${BOARD_RUN_MARKER_PREFIX} id=${context.runId} agent=${context.agent}` +
    ` status=${outcome.status} branch=${context.branch} commits=${context.commits.join(',')}` +
    (context.machine === undefined ? '' : ` machine=${context.machine}`) +
    ' -->';
  const lines: string[] = [
    marker,
    '',
    `## itsaplan-acp run \`${context.runId}\``,
    '',
    `- **Agent:** ${context.agent}`,
    `- **Status:** ${outcome.status}`,
    `- **Branch:** \`${context.branch}\`${context.base.length > 0 ? ` (base \`${context.base}\`)` : ''}`,
    `- **Commits:** ${
      context.commits.length > 0 ? context.commits.map((sha) => `\`${sha}\``).join(', ') : '_none_'
    }`,
    `- **Pushed:** ${context.pushed ? 'yes' : 'no'}`,
  ];
  if (context.machine !== undefined) lines.push(`- **Machine:** ${context.machine}`);

  lines.push('', '### Summary', '');
  lines.push(
    outcome.summary.trim().length > 0 ? outcome.summary.trim() : `The run ended with status ${outcome.status}.`,
  );
  if (outcome.error !== undefined && outcome.error.length > 0) {
    lines.push('', `**Error:** ${truncate(outcome.error, 400)}`);
  }

  lines.push('', '### Checks', '');
  if (outcome.checks.length === 0) {
    lines.push('_No checks recorded._');
  } else {
    for (const check of outcome.checks) {
      const detail = check.detail !== undefined && check.detail.length > 0 ? ` — ${check.detail}` : '';
      lines.push(`- ${check.status} — ${check.name}${detail}`);
    }
  }

  lines.push('', '### Pull requests', '');
  if (outcome.prs.length === 0) {
    lines.push('_None._');
  } else {
    for (const pr of outcome.prs) {
      lines.push(`- [${pr.title ?? pr.url}](${pr.url})`);
    }
  }

  return lines.join('\n');
}

/**
 * Post the optional `run started` comment. Skipped when
 * `reporting.board.comment` is false or a start comment for the run id
 * already exists.
 */
export async function reportBoardStart(context: BoardReportContext): Promise<void> {
  if (!context.reporting.comment) return;

  const lookup = await findMarkerComment(
    context.client,
    context.issueId,
    BOARD_RUN_START_MARKER_PREFIX,
    context.runId,
    context.signal,
  );
  if (lookup === 'found') {
    context.logger?.debug('board start comment already present; skipping', {
      runId: context.runId,
      issueId: context.issueId,
    });
    return;
  }
  if (lookup === 'unknown') {
    context.logger?.warn('could not list issue comments for the start idempotency check; posting anyway', {
      issueId: context.issueId,
    });
  }

  await context.client.post(
    issueRoute(context.issueId, '/comments'),
    { body: redactSecrets(formatBoardStartComment(context), context.secrets ?? []) },
    { signal: context.signal },
  );
}

/**
 * Report a finished run to its board issue: one structured comment (skipped
 * idempotently when a comment with the same run id already exists), and on
 * success only, a move to the `reporting.board.moveTo` column — never into a
 * completed/canceled column. Failure and cancel never move the issue.
 *
 * Returns the issue's fresh dedupe state hash when the move succeeded, so the
 * caller can baseline the ledger: the runner's own move must not look like a
 * human change on the next scan. Null in every other case.
 */
export async function reportToBoard(context: BoardReportContext, outcome: RunOutcome): Promise<string | null> {
  const logger = context.logger;

  if (context.reporting.comment) {
    const lookup = await findMarkerComment(
      context.client,
      context.issueId,
      BOARD_RUN_MARKER_PREFIX,
      context.runId,
      context.signal,
    );
    if (lookup === 'found') {
      logger?.debug('board run comment already present; skipping duplicate report comment', {
        runId: context.runId,
        issueId: context.issueId,
      });
    } else {
      if (lookup === 'unknown') {
        logger?.warn('could not list issue comments for the report idempotency check; posting anyway', {
          issueId: context.issueId,
        });
      }
      // The body quotes agent-controlled text; redact secrets before POSTing.
      const body = redactSecrets(formatBoardRunComment(context, outcome), context.secrets ?? []);
      await context.client.post(
        issueRoute(context.issueId, '/comments'),
        { body },
        { signal: context.signal },
      );
    }
  } else {
    logger?.debug('reporting.board.comment disabled; skipping the run comment', { runId: context.runId });
  }

  // Failure and cancel are comment-only.
  if (outcome.status !== 'success') return null;
  const target = context.reporting.moveTo;
  if (target === null || target === undefined) return null;
  return await moveIssueToColumn(context, target);
}

async function readIssueColumnId(
  context: BoardReportContext,
  request: TrackerRequestOptions,
): Promise<string | null | undefined> {
  try {
    const issue = (await context.client.get<unknown>(issueRoute(context.issueId), request)) as Record<string, unknown>;
    return idText(issue.columnId) ?? null;
  } catch {
    return undefined;
  }
}

/** Full post-move issue state, for the caller's dedupe-hash baseline. */
async function readIssueState(
  context: BoardReportContext,
  request: TrackerRequestOptions,
): Promise<{ columnId: string | null; updatedAt: string | undefined } | undefined> {
  try {
    const issue = (await context.client.get<unknown>(issueRoute(context.issueId), request)) as Record<string, unknown>;
    const updatedAt = issue.updatedAt;
    return {
      columnId: idText(issue.columnId) ?? null,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : undefined,
    };
  } catch {
    return undefined;
  }
}

async function moveIssueToColumn(context: BoardReportContext, target: string): Promise<string | null> {
  const logger = context.logger;
  const request: TrackerRequestOptions = { signal: context.signal };

  let columns: ColumnMeta[];
  try {
    const project = (await context.client.project(context.project, request)) as Record<string, unknown>;
    columns = readColumns(project.columns);
  } catch (error) {
    logger?.warn('could not load project columns; skipping the board move', {
      project: context.project,
      error,
    });
    return null;
  }

  const match = columns.find((column) => column.name === target);
  if (match === undefined) {
    logger?.warn(
      `reporting.board.moveTo column "${target}" does not exist in project "${context.project}"; refusing to move`,
      { project: context.project, moveTo: target, available: columns.map((column) => column.name) },
    );
    return null;
  }
  if (match.stateType !== undefined && DONE_COLUMN_STATE_TYPES.includes(match.stateType)) {
    logger?.warn(
      `reporting.board.moveTo column "${target}" has stateType "${match.stateType}"; ` +
        'refusing to move (never mark an issue complete)',
      { issueId: context.issueId, moveTo: target, stateType: match.stateType },
    );
    return null;
  }

  const nameById = new Map<string, string>();
  for (const column of columns) nameById.set(String(column.id), column.name);
  const columnName = (id: string | null | undefined): string =>
    id === null || id === undefined ? '(none)' : nameById.get(id) ?? id;

  // The move has no CAS; re-read before patching to log where the issue is.
  const before = await readIssueColumnId(context, request);
  if (before === undefined) {
    logger?.warn('could not re-read the issue before the move; proceeding because the move has no CAS', {
      issueId: context.issueId,
      moveTo: target,
    });
  } else {
    logger?.info(`moving issue ${context.issueId} from column "${columnName(before)}" to "${target}"`, {
      issueId: context.issueId,
      from: before === null ? null : columnName(before),
      to: target,
    });
  }

  try {
    await context.client.patch(issueRoute(context.issueId), { columnId: match.id }, request);
  } catch (error) {
    logger?.warn(`failed to move issue ${context.issueId} to column "${target}"`, {
      issueId: context.issueId,
      moveTo: target,
      error,
    });
    return null;
  }

  // Re-read after the patch and log the actual column.
  const after = await readIssueState(context, request);
  if (after === undefined) {
    logger?.warn('move applied but the issue could not be re-read afterwards', {
      issueId: context.issueId,
      moveTo: target,
    });
    return null;
  }
  if (after.columnId !== String(match.id)) {
    logger?.warn(`issue ${context.issueId} ended up in column "${columnName(after.columnId)}" instead of "${target}"`, {
      issueId: context.issueId,
      actual: after.columnId === null ? null : columnName(after.columnId),
      requested: target,
    });
    return null;
  }
  logger?.info(`moved issue ${context.issueId} to column "${columnName(after.columnId)}"`, {
    issueId: context.issueId,
    columnId: after.columnId,
    column: columnName(after.columnId),
  });
  // The runner's own move becomes the dedupe baseline (column + updatedAt).
  return stateHash({ columnId: after.columnId ?? undefined, updatedAt: after.updatedAt });
}
