import type { RunSource } from '../backends/types.js';

export type RunDbStatus = 'pending' | 'running' | 'success' | 'failed' | 'canceled';

export const RUN_DB_STATUSES: readonly RunDbStatus[] = ['pending', 'running', 'success', 'failed', 'canceled'];

export interface IssueRecord {
  id: string;
  projectRef: string;
  issueId: number | null;
  identifier: string;
  title: string | null;
  url: string | null;
  branch: string | null;
  worktreePath: string | null;
  orcaWorktreeId: string | null;
  stateHash: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface IssueUpsert {
  id?: string;
  projectRef: string;
  issueId?: number | null;
  identifier: string;
  title?: string | null;
  url?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  orcaWorktreeId?: string | null;
  stateHash?: string | null;
}

export interface IssueFilter {
  projectRef?: string;
  limit?: number;
  offset?: number;
}

export interface RunRecord {
  id: string;
  issueRef: string;
  source: RunSource;
  trigger: string;
  agent: string;
  attempt: number;
  status: RunDbStatus;
  acpSessionId: string | null;
  workspacePath: string | null;
  branch: string | null;
  startedAt: number | null;
  endedAt: number | null;
  resultJson: string | null;
  cancelRequested: boolean;
  error: string | null;
  createdAt: number;
}

export interface CreateRunInput {
  id?: string;
  issueRef: string;
  source: RunSource;
  trigger: string;
  agent: string;
  attempt?: number;
  status?: RunDbStatus;
  acpSessionId?: string | null;
  workspacePath?: string | null;
  branch?: string | null;
}

export interface UpdateRunPatch {
  status?: RunDbStatus;
  acpSessionId?: string | null;
  workspacePath?: string | null;
  branch?: string | null;
  startedAt?: number | null;
  endedAt?: number | null;
  resultJson?: string | null;
  cancelRequested?: boolean;
  error?: string | null;
}

export interface RunFilter {
  status?: RunDbStatus;
  issueRef?: string;
  source?: RunSource;
  /** Agent entry name that executed the run. */
  agent?: string;
  limit?: number;
  offset?: number;
}

export interface LeaseRecord {
  resource: string;
  ownerPid: number;
  runId: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface LeaseOptions {
  ttlMs?: number;
  ownerPid?: number;
  now?: number;
}

export interface RunEventRecord {
  seq: number;
  runId: string;
  at: number;
  kind: string;
  payload: unknown;
}

export interface ChatThreadRecord {
  threadId: string;
  acpSessionId: string | null;
  agent: string | null;
  updatedAt: number;
}

export interface InstanceRecord {
  name: string;
  url: string;
  project: string;
  repo: string;
  updatedAt: number;
}

export interface ProjectRecord {
  projectRef: string;
  instanceName: string;
  projectKey: string;
  updatedAt: number;
}
