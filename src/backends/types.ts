/**
 * Stable contracts shared by intake sources, execution backends, reporting,
 * and the ledger. Later workers code against these types; do not break them.
 */

import type { WorkspaceDetails } from '../workspace/worktree.js';

export type RunSource = 'queue' | 'board' | 'chat' | 'manual';

export const RUN_SOURCES: readonly RunSource[] = ['queue', 'board', 'chat', 'manual'];

export interface RunIssue {
  /** Numeric API issue id when known; null for identifier-only work. */
  id: number | null;
  identifier: string;
  title?: string;
  url?: string;
}

export interface RunChatContext {
  threadId: string;
  sessionId: string | null;
}

export interface RunTask {
  /**
   * Local run id (`q-<instance>-<serverId>~<attempt>` for queue): the ledger primary key,
   * the active-run map key, the lease owner, and the result-file name.
   */
  runId: string;
  /**
   * The raw server-side run/message id for queue and chat claims. Every
   * server route (result, heartbeat, events, cancel, trace) uses it;
   * absent sources (board, manual) have no server id and use `runId`.
   */
  serverId?: string;
  source: RunSource;
  instanceName: string;
  projectRef: string;
  issue?: RunIssue;
  prompt: string;
  systemPrompt?: string;
  trigger: string;
  readonly attempt?: number;
  /**
   * Agent entry name that executes this task. The board intake sets it when
   * the claim maps an issue to a configured agent; queue and chat loops
   * already know their agent from the loop they run in.
   */
  agent?: string;
  /**
   * Queue runs only: the claimed run asked for AG-UI trace events
   * (`traceEvents` on the claim response). Progress events are streamed to
   * `POST /agent-runs/{id}/events` only when this is true.
   */
  traceEvents?: boolean;
  chat?: RunChatContext;
  /**
   * Board claims only: the issue's recorded state hash before the claim. A
   * claim dropped before it starts restores it so the next scan sees the change.
   */
  priorStateHash?: string | null;
}

export interface Workspace {
  path: string;
  branch: string;
  base: string;
  created: boolean;
  pushed: boolean;
  orcaWorktreeId?: string;
}

export type RunEvent =
  | { type: 'message' | 'thought'; text: string; at: number }
  | {
      type: 'tool_call' | 'tool_result';
      toolCallId: string;
      title?: string;
      status?: string;
      data?: unknown;
      at: number;
    }
  | { type: 'plan' | 'usage' | 'status' | 'error'; data?: unknown; text?: string; at: number };

export type RunStatus = 'success' | 'failed' | 'canceled';

export interface RunCheck {
  name: string;
  status: 'pass' | 'fail' | 'skip';
  detail?: string;
}

export interface PullRequestRef {
  url: string;
  title?: string;
}

export interface RunOutcome {
  status: RunStatus;
  summary: string;
  checks: RunCheck[];
  prs: PullRequestRef[];
  commits: string[];
  error?: string;
  sessionId?: string;
}

export interface BackendRunInput {
  task: RunTask;
  /**
   * The worktree for this run. When produced by `WorkspaceManager.ensure`
   * (`EnsureResult`), the workspace-detail fields are the git snapshot for
   * handoff; otherwise consumers re-read git.
   */
  workspace: Workspace & Partial<WorkspaceDetails>;
  /** Ledger issue ref for handoff history and session lookup, when known. */
  issueRef?: string;
  priorSessionId?: string;
  signal: AbortSignal;
  onEvent: (event: RunEvent) => void;
}

export interface Backend {
  readonly name: string;
  run(input: BackendRunInput): Promise<RunOutcome>;
}
