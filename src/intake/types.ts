import type { RunOutcome, RunSource, RunTask } from '../backends/types.js';

export interface HeartbeatResult {
  canceled: boolean;
}

/**
 * An intake source claims work, keeps the claim alive, and reports the result.
 * Queue, board, and chat implement this contract.
 */
export interface Intake {
  readonly source: RunSource;
  next(signal: AbortSignal): Promise<RunTask | null>;
  heartbeat(task: RunTask): Promise<HeartbeatResult>;
  report(task: RunTask, outcome: RunOutcome): Promise<void>;
  release?(task: RunTask): Promise<void>;
  /** A claim dropped before its run started: undo what the claim recorded. */
  unclaim?(task: RunTask): Promise<void>;
}

export interface IntakeFactoryContext {
  instanceName: string;
  projectRef: string;
  baseUrl: string;
  apiKey: string;
  project: string;
  signal?: AbortSignal;
  /** Final reporting may outlive claims, but must stop at the shutdown drain deadline. */
  reportSignal?: AbortSignal;
  /**
   * Full configured secret set (every agent key, the personal key, all
   * `agent.env` values). Intakes redact event payloads and results with it
   * before anything is sent to the server.
   */
  secrets?: string[];
}

export type IntakeFactory = (context: IntakeFactoryContext) => Intake;

/**
 * Deadline for a final result POST. The claim signal is aborted on shutdown,
 * so the last report gets this bounded signal of its own instead — the
 * server still receives the canceled/failed result while the runner exits.
 */
export const FINAL_REPORT_DEADLINE_MS = 10_000;
/** Optional activity must not consume the authoritative result's deadline. */
export const FINAL_TRACE_DEADLINE_MS = 1_000;
