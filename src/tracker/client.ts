import { isAbortError } from '../util/errors.js';
import { redactSecrets } from '../util/redact.js';
import type {
  FetchLike,
  TrackerBoard,
  TrackerClientOptions,
  TrackerComment,
  TrackerIssue,
  TrackerIssuePatch,
  TrackerListOptions,
  TrackerProject,
  TrackerRequestOptions,
  TrackerRunTrace,
  TrackerUser,
} from './types.js';

export const DEFAULT_TRACKER_TIMEOUT_MS = 30_000;

export interface ItsaplanApiErrorOptions {
  status: number;
  route: string;
  code?: string;
  bodySnippet?: string;
  message?: string;
  cause?: unknown;
}

/** HTTP failure from the It's a Plan API. The API key is always redacted. */
export class ItsaplanApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly bodySnippet?: string;
  readonly route: string;

  constructor(options: ItsaplanApiErrorOptions) {
    const summary = options.message ?? `Itsaplan API request failed (${options.status}) for ${options.route}`;
    super(summary, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ItsaplanApiError';
    this.status = options.status;
    this.code = options.code;
    this.bodySnippet = options.bodySnippet;
    this.route = options.route;
  }
}

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

function joinUrl(baseUrl: string, route: string): string {
  return `${trimBaseUrl(baseUrl)}${route.startsWith('/') ? route : `/${route}`}`;
}

function extractErrorCode(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  const direct = record.code;
  if (typeof direct === 'string') return direct;
  const error = record.error;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object') {
    const nested = (error as Record<string, unknown>).code;
    if (typeof nested === 'string') return nested;
  }
  return undefined;
}

function extractErrorMessage(body: unknown): string | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  for (const key of ['message', 'error', 'detail', 'title']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) return value;
    if (value && typeof value === 'object') {
      const nested = (value as Record<string, unknown>).message;
      if (typeof nested === 'string' && nested.trim().length > 0) return nested;
    }
  }
  return undefined;
}

function asArray<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const candidate = record[key] ?? record.items ?? record.data;
    if (Array.isArray(candidate)) return candidate as T[];
  }
  return [];
}

/**
 * Unwrap editions that answer `GET /me` as `{authenticated, user}` (the
 * Community build) instead of the flat user (Pro). Falls back to the
 * payload itself when no nested user object is present.
 */
export function meUser(me: TrackerUser): TrackerUser {
  const nested = me?.['user'];
  return nested !== null && nested !== undefined && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as TrackerUser)
    : me;
}

/**
 * Minimal It's a Plan HTTP client. Uses the `x-api-key` header (not Bearer),
 * JSON bodies, and a per-request timeout. Every error message is redacted.
 */
export class TrackerClient {
  readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: TrackerClientOptions) {
    this.baseUrl = trimBaseUrl(options.baseUrl);
    this.apiKey = options.apiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TRACKER_TIMEOUT_MS;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('global fetch is not available; Bun >= 1.4.3 is required');
    }
  }

  private redact(input: string): string {
    return redactSecrets(input, [this.apiKey]);
  }

  private async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
    route: string,
    body?: unknown,
    options: TrackerRequestOptions = {},
  ): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal =
      options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal]);

    const headers: Record<string, string> = {
      'x-api-key': this.apiKey,
      accept: 'application/json',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';

    let response: Response;
    try {
      response = await this.fetchImpl(joinUrl(this.baseUrl, route), {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
        // The API key header must never follow a redirect to another origin.
        // `manual` returns the 3xx as a non-ok response instead of following it.
        redirect: 'manual',
      });
    } catch (error) {
      if (isAbortError(error)) {
        if (options.signal?.aborted) throw error;
        throw new ItsaplanApiError({
          status: 0,
          route,
          code: 'timeout',
          message: this.redact(`Itsaplan API request timed out after ${timeoutMs}ms (${method} ${route})`),
          cause: error,
        });
      }
      throw new ItsaplanApiError({
        status: 0,
        route,
        code: 'network_error',
        message: this.redact(`Itsaplan API network error (${method} ${route}): ${(error as Error).message}`),
        cause: error,
      });
    }

    const text = await response.text();
    let parsed: unknown;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      const snippet = this.redact(text.slice(0, 500));
      const detail = extractErrorMessage(parsed);
      const message = this.redact(
        `Itsaplan API ${response.status} ${response.statusText} (${method} ${route})${detail ? `: ${detail}` : ''}`,
      );
      throw new ItsaplanApiError({
        status: response.status,
        route,
        code: extractErrorCode(parsed),
        bodySnippet: snippet,
        message,
      });
    }

    return parsed as T;
  }

  get<T>(route: string, options: TrackerRequestOptions = {}): Promise<T> {
    return this.request<T>('GET', route, undefined, options);
  }

  post<T>(route: string, body?: unknown, options: TrackerRequestOptions = {}): Promise<T> {
    return this.request<T>('POST', route, body, options);
  }

  patch<T>(route: string, body?: unknown, options: TrackerRequestOptions = {}): Promise<T> {
    return this.request<T>('PATCH', route, body, options);
  }

  me(options: TrackerRequestOptions = {}): Promise<TrackerUser> {
    return this.get<TrackerUser>('/me', options);
  }

  project(idOrKey: string | number, options: TrackerRequestOptions = {}): Promise<TrackerProject> {
    return this.get<TrackerProject>(`/projects/${encodeURIComponent(String(idOrKey))}`, options);
  }

  issue(project: string | number, id: string | number, options: TrackerRequestOptions = {}): Promise<TrackerIssue> {
    return this.get<TrackerIssue>(
      `/projects/${encodeURIComponent(String(project))}/issues/${encodeURIComponent(String(id))}`,
      options,
    );
  }

  async board(project: string | number, options: TrackerRequestOptions = {}): Promise<TrackerBoard> {
    const data = await this.get<unknown>(`/projects/${encodeURIComponent(String(project))}/issues/board`, options);
    if (data && typeof data === 'object') return data as TrackerBoard;
    return { columns: [] };
  }

  /** Run trace as the server stored it. Agent keys get 403: only agent
   * managers or the run initiator may read a trace. */
  async runTrace(runId: string | number, options: TrackerRequestOptions = {}): Promise<TrackerRunTrace> {
    return this.get<TrackerRunTrace>(`/agent-runs/${encodeURIComponent(String(runId))}/trace`, options);
  }

  async issues(
    project: string | number,
    listOptions: TrackerListOptions = {},
    options: TrackerRequestOptions = {},
  ): Promise<TrackerIssue[]> {
    const query = new URLSearchParams();
    if (listOptions.limit !== undefined) query.set('limit', String(listOptions.limit));
    if (listOptions.offset !== undefined) query.set('offset', String(listOptions.offset));
    const suffix = query.size > 0 ? `?${query.toString()}` : '';
    const data = await this.get<unknown>(
      `/projects/${encodeURIComponent(String(project))}/issues${suffix}`,
      options,
    );
    return asArray<TrackerIssue>(data, 'issues');
  }

  async comments(
    project: string | number,
    issueId: string | number,
    options: TrackerRequestOptions = {},
  ): Promise<TrackerComment[]> {
    const data = await this.get<unknown>(
      `/projects/${encodeURIComponent(String(project))}/issues/${encodeURIComponent(String(issueId))}/comments`,
      options,
    );
    return asArray<TrackerComment>(data, 'comments');
  }

  /**
   * Issue-scoped comment listing (`GET /issues/{id}/comments`), the route
   * the API documents. Use this first; `comments()` covers deployments that
   * only expose the project-scoped shape.
   */
  async issueComments(issueId: string | number, options: TrackerRequestOptions = {}): Promise<TrackerComment[]> {
    const data = await this.get<unknown>(`/issues/${encodeURIComponent(String(issueId))}/comments`, options);
    return asArray<TrackerComment>(data, 'comments');
  }

  /**
   * Comments through the issue feed (`GET /issues/{id}/feed`), where comment
   * items carry `kind: "comment"`. Some deployments (the Community REST API)
   * expose no direct comment-listing route; the feed is their listing.
   */
  async issueFeedComments(issueId: string | number, options: TrackerRequestOptions = {}): Promise<TrackerComment[]> {
    const data = await this.get<unknown>(`/issues/${encodeURIComponent(String(issueId))}/feed`, options);
    const items = Array.isArray(data)
      ? data
      : data !== null && typeof data === 'object' && Array.isArray((data as Record<string, unknown>)['items'])
        ? ((data as Record<string, unknown>)['items'] as unknown[])
        : [];
    const comments: TrackerComment[] = [];
    for (const item of items) {
      if (typeof item !== 'object' || item === null) continue;
      const record = item as Record<string, unknown>;
      if (record['kind'] !== undefined && record['kind'] !== 'comment') continue;
      if (typeof record['body'] !== 'string') continue;
      const comment: TrackerComment = { body: record['body'] as string };
      if (typeof record['id'] === 'number' || typeof record['id'] === 'string') comment.id = record['id'];
      if (typeof record['actorName'] === 'string') comment.author = record['actorName'];
      if (typeof record['createdAt'] === 'string') comment.createdAt = record['createdAt'];
      comments.push(comment);
    }
    return comments;
  }

  /**
   * List an issue's comments across route generations, tolerating builds
   * that lack one or both direct routes: the issue-scoped comments route
   * first, then the issue feed, then the project-scoped route. Transport and
   * non-404 failures are not swallowed — only "route absent" moves on.
   */
  async commentsForIssue(
    issueId: string | number,
    project?: string | number,
    options: TrackerRequestOptions = {},
  ): Promise<TrackerComment[]> {
    const attempts: Array<() => Promise<TrackerComment[]>> = [
      () => this.issueComments(issueId, options),
      () => this.issueFeedComments(issueId, options),
      ...(project === undefined ? [] : [() => this.comments(project, issueId, options)]),
    ];
    let last: unknown;
    for (const attempt of attempts) {
      try {
        return await attempt();
      } catch (error) {
        last = error;
        if (!(error instanceof ItsaplanApiError) || error.status !== 404) throw error;
      }
    }
    throw last;
  }

  addComment(
    project: string | number,
    issueId: string | number,
    body: string,
    options: TrackerRequestOptions = {},
  ): Promise<TrackerComment> {
    return this.post<TrackerComment>(
      `/projects/${encodeURIComponent(String(project))}/issues/${encodeURIComponent(String(issueId))}/comments`,
      { body },
      options,
    );
  }

  updateIssue(
    project: string | number,
    issueId: string | number,
    patch: TrackerIssuePatch,
    options: TrackerRequestOptions = {},
  ): Promise<TrackerIssue> {
    return this.patch<TrackerIssue>(
      `/projects/${encodeURIComponent(String(project))}/issues/${encodeURIComponent(String(issueId))}`,
      patch,
      options,
    );
  }
}
