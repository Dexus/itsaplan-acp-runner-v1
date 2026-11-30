/** Wire types for the It's a Plan HTTP API. Fields are intentionally lenient. */

export interface TrackerUser {
  id?: number | string;
  name?: string;
  email?: string;
  [key: string]: unknown;
}

export interface TrackerProject {
  id?: number | string;
  key?: string;
  name?: string;
  identifier?: string;
  [key: string]: unknown;
}

export interface TrackerIssue {
  id: number;
  identifier: string;
  title?: string;
  description?: string;
  status?: string;
  state?: string;
  url?: string;
  assignee?: TrackerUser | string | null;
  labels?: Array<string | { name?: string; [key: string]: unknown }>;
  updatedAt?: string;
  createdAt?: string;
  [key: string]: unknown;
}

export interface TrackerBoardColumn {
  id?: number | string;
  name?: string;
  status?: string;
  issues?: TrackerIssue[];
  [key: string]: unknown;
}

export interface TrackerBoard {
  columns?: TrackerBoardColumn[];
  issues?: TrackerIssue[];
  [key: string]: unknown;
}

export interface TrackerComment {
  id?: number | string;
  body?: string;
  content?: string;
  author?: TrackerUser | string;
  createdAt?: string;
  updatedAt?: string;
  [key: string]: unknown;
}

export interface TrackerIssuePatch {
  title?: string;
  description?: string;
  status?: string;
  state?: string;
  assignee?: string | number | null;
  labels?: string[];
  [key: string]: unknown;
}

export interface TrackerListOptions {
  limit?: number;
  offset?: number;
}

/** One stored AG-UI event of a run trace, as the server kept it. */
export interface TrackerTraceEvent {
  event: Record<string, unknown>;
  receivedAt: string;
}

/** `GET /agent-runs/{id}/trace`. Reading requires an agent-manager or run
 * initiator key; a plain agent key gets 403. */
export interface TrackerRunTrace {
  attempt: number;
  previousAttempt: number | null;
  sessionId: string | null;
  sessionUrl: string | null;
  truncated: boolean;
  events: TrackerTraceEvent[];
}

/**
 * Plain callable `fetch`. The bun-types `fetch` also carries a `preconnect`
 * member that wrappers and test doubles do not have; nothing here calls it.
 */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface TrackerClientOptions {
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  /** Injectable for tests; defaults to global fetch. */
  fetch?: FetchLike;
}

export interface TrackerRequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
