import type { RunTask, Workspace } from '../backends/types.js';
import type { WorkspaceStatus } from './worktree.js';

export interface HandoffRun {
  id: string;
  status: string;
  startedAt?: number | null;
  endedAt?: number | null;
  resultJson?: string | null;
  error?: string | null;
}

export interface HandoffComment {
  body?: string;
  content?: string;
  author?: string | { name?: string; [key: string]: unknown };
  createdAt?: string;
}

export interface HandoffInput {
  task: RunTask;
  workspace: Workspace;
  status: WorkspaceStatus;
  priorRuns: HandoffRun[];
  comments: HandoffComment[];
}

export function resultFilePath(runId: string): string {
  return `.itsaplan/runs/${runId}.json`;
}

function authorName(author: HandoffComment['author']): string {
  if (typeof author === 'string') return author;
  if (author && typeof author.name === 'string') return author.name;
  return 'unknown';
}

function timestamp(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'n/a';
  return new Date(value).toISOString();
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function parseResultSummary(resultJson: string | null | undefined): string | null {
  if (!resultJson) return null;
  try {
    const parsed = JSON.parse(resultJson) as { summary?: unknown; error?: unknown };
    if (typeof parsed.summary === 'string') return truncate(parsed.summary, 300);
    if (typeof parsed.error === 'string') return truncate(parsed.error, 300);
  } catch {
    return null;
  }
  return null;
}

/** Commit shas recorded in a prior run's result file payload. */
function parseResultCommits(resultJson: string | null | undefined): string[] {
  if (!resultJson) return [];
  try {
    const parsed = JSON.parse(resultJson) as { commits?: unknown };
    if (!Array.isArray(parsed.commits)) return [];
    return parsed.commits
      .filter((sha): sha is string => typeof sha === 'string' && sha.length > 0)
      .slice(0, 10);
  } catch {
    return [];
  }
}

/**
 * Build the markdown handoff pack handed to an agent. It includes workspace
 * state, recent history, issue comments, and the result-file protocol.
 */
export function buildHandoff(input: HandoffInput): string {
  const { task, workspace, status, priorRuns, comments } = input;
  const identifier = task.issue?.identifier ?? 'unknown';
  const resultPath = resultFilePath(task.runId);
  const lines: string[] = [];

  lines.push(`# Agent handoff — ${identifier}`);
  lines.push('');
  lines.push('You are working one It\'s a Plan issue in an isolated git worktree.');
  lines.push('');

  lines.push('## Issue');
  lines.push('');
  lines.push(`- Identifier: \`${identifier}\``);
  if (task.issue?.id !== undefined && task.issue?.id !== null) lines.push(`- Issue id: ${task.issue.id}`);
  if (task.issue?.title) lines.push(`- Title: ${task.issue.title}`);
  if (task.issue?.url) lines.push(`- URL: ${task.issue.url}`);
  lines.push(`- Run: \`${task.runId}\``);
  lines.push(`- Source: ${task.source}`);
  lines.push(`- Trigger: ${task.trigger}`);
  if (task.attempt !== undefined) lines.push(`- Attempt: ${task.attempt}`);
  lines.push('');

  lines.push('## Task');
  lines.push('');
  lines.push(task.prompt.trim().length > 0 ? task.prompt.trim() : '(no prompt supplied; infer the task from the issue)');
  lines.push('');
  if (task.systemPrompt) {
    lines.push('### Additional instructions');
    lines.push('');
    lines.push(task.systemPrompt.trim());
    lines.push('');
  }

  lines.push('## Workspace');
  lines.push('');
  lines.push(`- Path: \`${workspace.path}\``);
  lines.push(`- Branch: \`${workspace.branch}\``);
  lines.push(`- Base: \`${workspace.base}\``);
  lines.push(`- Worktree: ${workspace.created ? 'created for this run' : 'reused'}`);
  lines.push(`- HEAD: \`${status.head ?? 'unknown'}\``);
  lines.push(`- Ahead of base: ${status.ahead}`);
  lines.push(`- Behind base: ${status.behind}`);
  lines.push(`- Dirty: ${status.dirty ? 'yes (existing uncommitted changes are preserved)' : 'no'}`);
  lines.push(`- Pushed: ${workspace.pushed ? 'yes' : 'no'}`);
  if (status.syncWarning) lines.push(`- Sync warning: ${status.syncWarning}`);
  lines.push('');

  lines.push('## Recent commits on this branch (base..branch, max 30)');
  lines.push('');
  const commitLines = status.log.length > 0 ? status.log : status.commits;
  if (commitLines.length === 0) {
    lines.push('_No commits yet._');
  } else {
    lines.push('```text');
    for (const commit of commitLines.slice(0, 30)) lines.push(commit);
    lines.push('```');
  }
  lines.push('');

  lines.push('## Diff stat (base...branch)');
  lines.push('');
  lines.push('```text');
  lines.push(status.diffStat.trim().length > 0 ? status.diffStat.trim() : '(no changes)');
  lines.push('```');
  lines.push('');

  lines.push('## Uncommitted changes');
  lines.push('');
  if (!status.dirty) {
    lines.push('_Clean worktree._');
  } else {
    lines.push('```text');
    lines.push(truncate(status.statusPorcelain, 8000));
    lines.push('```');
  }
  lines.push('');

  lines.push('## Previous runs (last 5)');
  lines.push('');
  if (priorRuns.length === 0) {
    lines.push('_No previous runs for this issue._');
  } else {
    for (const run of priorRuns.slice(0, 5)) {
      const summary = parseResultSummary(run.resultJson);
      const commits = parseResultCommits(run.resultJson);
      const detail = run.error ? ` — error: ${truncate(run.error, 200)}` : summary ? ` — ${summary}` : '';
      lines.push(`- \`${run.id}\` ${run.status} (started ${timestamp(run.startedAt)}, ended ${timestamp(run.endedAt)})${detail}`);
      if (commits.length > 0) {
        lines.push(`  - commits: ${commits.map((sha) => `\`${truncate(sha, 60)}\``).join(', ')}`);
      }
    }
  }
  lines.push('');

  lines.push('## Issue comments');
  lines.push('');
  if (comments.length === 0) {
    lines.push('_No comments._');
  } else {
    for (const comment of comments.slice(-10)) {
      const body = comment.body ?? comment.content ?? '';
      lines.push(`### ${authorName(comment.author)}${comment.createdAt ? ` — ${comment.createdAt}` : ''}`);
      lines.push('');
      lines.push(truncate(body, 4000));
      lines.push('');
    }
  }

  lines.push('## Instructions');
  lines.push('');
  lines.push(`1. Do the work in \`${workspace.path}\` on branch \`${workspace.branch}\`.`);
  lines.push(`2. Commit with the issue key \`${identifier}\` in each commit message. Do not rewrite published history.`);
  lines.push('3. Run the relevant checks and record each one.');
  lines.push(`4. Write the result file \`${resultPath}\` (relative to the worktree) with this shape:`);
  lines.push('');
  lines.push('```json');
  lines.push('{');
  lines.push('  "status": "success",');
  lines.push('  "summary": "what changed and why",');
  lines.push('  "checks": [{ "name": "tests", "status": "pass", "detail": "pnpm test" }],');
  lines.push('  "prs": [],');
  lines.push('  "commits": ["<sha>"]');
  lines.push('}');
  lines.push('```');
  lines.push('');
  lines.push(`5. Print \`ITSAPLAN_RESULT: ${resultPath}\` as the last line of your output.`);
  lines.push(
    '6. Never mark the issue complete yourself. Never force-push, reset --hard, or clean the worktree.',
  );
  lines.push(
    '7. Write the result file atomically: create a sibling temp file first, then rename it onto the path.',
  );
  lines.push('');
  return lines.join('\n');
}
