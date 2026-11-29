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
}

export interface IntakeFactoryContext {
  instanceName: string;
  projectRef: string;
  baseUrl: string;
  apiKey: string;
  project: string;
  signal?: AbortSignal;
}

export type IntakeFactory = (context: IntakeFactoryContext) => Intake;
