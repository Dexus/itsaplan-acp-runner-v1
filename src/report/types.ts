import type { RunCheck, RunOutcome, PullRequestRef } from '../backends/types.js';

/**
 * The local result file an agent writes to `.itsaplan/runs/<runId>.json`.
 * `ITSAPLAN_RESULT: <path>` points at it. Reporting modules consume this and
 * enrich it with branch/commit information before sending it upstream.
 */
export interface ResultFile {
  status: 'success' | 'failed';
  summary: string;
  checks: RunCheck[];
  prs: PullRequestRef[];
  commits: string[];
}

export interface ReportContext {
  runId: string;
  agent: string;
  branch: string;
  base: string;
  workspacePath: string;
  pushed: boolean;
  commits: string[];
  /** Machine that executed the run; included in report output when set. */
  machine?: string;
}

export interface ReportTarget {
  readonly name: string;
  report(context: ReportContext, outcome: RunOutcome): Promise<void>;
}
