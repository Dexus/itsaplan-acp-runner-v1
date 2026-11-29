import type { RunCheck, RunOutcome } from '../backends/types.js';
import type { ReportContext } from './types.js';

/**
 * Queue result reporting (phase 3).
 *
 * `outcomeToQueueResult` builds the exact payload for
 * `POST /agent-runs/{id}/result`: `{ attempt, status, output, error?,
 * usage? }` minus the attempt fence, which belongs to the queue intake (it
 * stores the claimed attempt). The output leads with the agent's final answer
 * text when it was captured from the stream, followed by a compact markdown
 * block — status, branch/base/commits, a checks table, PR links, pushed
 * yes/no, and the result-file path when known. It never embeds full logs;
 * free-text fields are clamped.
 */

/** Allowed `status` values on the queue result wire payload. */
export type QueueResultStatus = 'success' | 'failed';

/** Token totals the server accepts on the queue result (`usage`). */
export interface QueueResultUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Body posted to `POST /agent-runs/{id}/result` (without the attempt fence). */
export interface QueueResult {
  status: QueueResultStatus;
  output: string;
  error?: string;
  /** Captured from the ACP `usage_update` events when the agent reports any. */
  usage?: QueueResultUsage;
}

/**
 * Run facts folded into the markdown output. `RunOutcome` carries the checks,
 * PRs, and commits; the branch/base/push state comes from the workspace and
 * the result-file path from the run, so both are passed alongside.
 */
export interface QueueResultContext {
  branch?: string;
  base?: string;
  pushed?: boolean;
  /** Path to `.itsaplan/runs/<runId>.json` when the agent wrote one. */
  resultPath?: string;
  /** Machine that executed the run; included in the output facts. */
  machine?: string;
  /**
   * The agent's final answer text (the concatenated stream messages). When
   * present it leads the output, exactly as the official runner reports the
   * stream answer; the compact facts and checks follow.
   */
  answer?: string;
}

const MAX_SUMMARY_CHARS = 2_000;
/** The stream answer gets more room than a summary, but stays bounded. */
const MAX_ANSWER_CHARS = 4_000;
const MAX_ERROR_CHARS = 500;
const MAX_CHECK_NAME_CHARS = 120;
const MAX_CHECK_DETAIL_CHARS = 200;
const MAX_COMMIT_CHARS = 60;
const MAX_COMMITS = 30;
const MAX_OUTPUT_CHARS = 8_000;

function clamp(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}…`;
}

/** Keep a markdown table cell on one line and escape pipe characters. */
function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function formatCheckStatus(status: RunCheck['status']): string {
  return status === 'pass' ? 'pass' : status === 'fail' ? 'fail' : 'skip';
}

function prLink(url: string, title: string | undefined): string {
  return title && title.trim() !== '' ? `[${clamp(title, 120)}](${url})` : url;
}

/** Render the compact markdown result block for a queue run. */
export function formatQueueOutput(outcome: RunOutcome, context?: QueueResultContext): string {
  const lines: string[] = [];
  const statusWord =
    outcome.status === 'success' ? 'succeeded' : outcome.status === 'canceled' ? 'canceled' : 'failed';
  lines.push(`**Agent run ${statusWord}**`);
  lines.push('');
  // The stream answer (the agent's own final text) leads when known; without
  // one the outcome summary is the best description of the run.
  const answer = context?.answer !== undefined ? context.answer.trim() : '';
  const summary = clamp(outcome.summary ?? '', MAX_SUMMARY_CHARS);
  const body = answer !== '' ? clamp(answer, MAX_ANSWER_CHARS) : summary;
  lines.push(body === '' ? '(no summary)' : body);

  const facts: string[] = [];
  if (context?.branch !== undefined && context.branch.trim() !== '') {
    const base = context.base !== undefined && context.base.trim() !== '' ? ` (base \`${context.base}\`)` : '';
    facts.push(`- **Branch**: \`${context.branch}\`${base}`);
  }
  if (context?.pushed !== undefined) {
    facts.push(`- **Pushed**: ${context.pushed ? 'yes' : 'no'}`);
  }
  if (outcome.commits.length > 0) {
    const shown = outcome.commits.slice(0, MAX_COMMITS);
    const extra = outcome.commits.length - shown.length;
    const list = shown.map((sha) => `\`${clamp(sha, MAX_COMMIT_CHARS)}\``).join(', ');
    facts.push(`- **Commits**: ${list}${extra > 0 ? ` (+${extra} more)` : ''}`);
  }
  if (outcome.prs.length > 0) {
    facts.push(`- **PRs**: ${outcome.prs.map((pr) => prLink(pr.url, pr.title)).join(', ')}`);
  }
  if (context?.resultPath !== undefined && context.resultPath.trim() !== '') {
    facts.push(`- **Result file**: \`${context.resultPath}\``);
  }
  if (context?.machine !== undefined && context.machine.trim() !== '') {
    facts.push(`- **Machine**: ${context.machine}`);
  }
  if (facts.length > 0) {
    lines.push('');
    lines.push(...facts);
  }

  if (outcome.checks.length > 0) {
    lines.push('');
    lines.push('- **Checks**:');
    lines.push('');
    lines.push('  | Check | Status |');
    lines.push('  | --- | --- |');
    for (const check of outcome.checks) {
      const name = escapeCell(clamp(check.name, MAX_CHECK_NAME_CHARS));
      let cell = formatCheckStatus(check.status);
      if (check.detail !== undefined && check.detail.trim() !== '') {
        cell += ` — ${escapeCell(clamp(check.detail, MAX_CHECK_DETAIL_CHARS))}`;
      }
      lines.push(`  | ${name} | ${cell} |`);
    }
  }

  let output = lines.join('\n');
  if (output.length > MAX_OUTPUT_CHARS) {
    output = `${output.slice(0, MAX_OUTPUT_CHARS)}\n…(output truncated)`;
  }
  return output;
}

/**
 * Map a `RunOutcome` to the queue result payload. `canceled` maps to
 * `status: 'failed'` with `error: 'canceled'`; a failed outcome keeps its
 * error text (clamped, single line).
 */
export function outcomeToQueueResult(outcome: RunOutcome, context?: QueueResultContext): QueueResult {
  const status: QueueResultStatus = outcome.status === 'success' ? 'success' : 'failed';
  const result: QueueResult = { status, output: formatQueueOutput(outcome, context) };

  let error: string | undefined;
  if (outcome.status === 'canceled') {
    error = 'canceled';
  } else if (typeof outcome.error === 'string' && outcome.error.trim() !== '') {
    error = clamp(outcome.error, MAX_ERROR_CHARS).replace(/\r?\n/g, ' ');
  }
  if (error !== undefined) result.error = error;
  return result;
}

/**
 * Build the queue result payload from a full `ReportContext`.
 *
 * The POST to `POST /agent-runs/{id}/result` stays in `QueueIntake.report`,
 * which owns the HTTP client and the attempt fence; this helper bridges the
 * workspace facts (branch/base/pushed) into the payload.
 */
export async function reportToQueue(context: ReportContext, outcome: RunOutcome): Promise<QueueResult> {
  return outcomeToQueueResult(outcome, {
    branch: context.branch,
    base: context.base,
    pushed: context.pushed,
    machine: context.machine,
  });
}
