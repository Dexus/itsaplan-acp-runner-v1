import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/**
 * One fake It's a Plan server covering queue + board + chat for the E2E
 * suite. Routes are scriptable from tests; requests are recorded so tests
 * can assert on heartbeats, results, comments, and AG-UI batches.
 *
 * Comment routes accept BOTH the issue-scoped shape the reporting modules
 * use (`/issues/{id}/comments`) and the project-scoped shape the shared
 * TrackerClient uses (`/projects/{project}/issues/{id}/comments`).
 */

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  headers: IncomingMessage['headers'];
  body: string;
  json(): unknown;
}

export type RequestHandler = (request: RecordedRequest, response: ServerResponse) => void | Promise<void>;

export function respondJson(
  response: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  response.statusCode = status;
  for (const [key, value] of Object.entries(headers)) response.setHeader(key, value);
  if (body === undefined) {
    response.end();
    return;
  }
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

export interface QueueRunSpec {
  id: string;
  issueId?: number;
  issueIdentifier?: string;
  prompt?: string;
  systemPrompt?: string | null;
  trigger?: string;
  attempts?: number;
  /** Claimed runs ask for AG-UI trace events only when true. */
  traceEvents?: boolean;
  /** When set, only a claim with this exact api key may take the run. */
  apiKey?: string;
}

export interface BoardIssueSpec {
  id: number;
  identifier: string;
  title?: string;
  description?: string;
  columnId?: string;
  labelIds?: string[];
  assigneeUserId?: string;
  delegateUserId?: string;
  priority?: string;
  updatedAt?: string;
  archivedAt?: string | null;
}

export interface ChatMessageSpec {
  id: number | string;
  threadId: string;
  prompt?: string;
  systemPrompt?: string | null;
  sessionId?: string | null;
  /** When set, only a claim with this exact api key may take the message. */
  apiKey?: string;
}

interface QueuedRun {
  spec: QueueRunSpec;
  claimed: boolean;
}

export class FakeItsaplanServer {
  private readonly sockets = new Set<Socket>();
  private readonly server: http.Server;

  readonly requests: RecordedRequest[] = [];
  baseUrl = '';
  project = 'APP';

  // queue state
  private readonly queue: QueuedRun[] = [];
  private readonly queueAttempts = new Map<string, number>();
  private readonly canceledRuns = new Set<string>();
  readonly queueResults = new Map<string, Record<string, unknown>>();
  /** The api key that reported each result, for per-agent attribution tests. */
  readonly queueResultKeys = new Map<string, string>();
  readonly queueEvents = new Map<string, Array<Record<string, unknown>>>();

  // per-key /me identities: the user id an api key acts as (delegation).
  readonly meByKey = new Map<string, { id: number | string; name: string }>();

  // worklog state: recorded entries per issue, plus the api key that posted.
  readonly worklogs = new Map<number, Array<{ entry: Record<string, unknown>; apiKey: string }>>();
  /** When non-empty, worklog posts with other keys get 401/403. */
  worklogAllowedKeys: string[] = [];
  /** Scriptable worklog failure status; 0 means accept. */
  worklogFailStatus = 0;

  // board state
  private columns: Array<{ id: string; name: string; stateType?: string }> = [
    { id: 'col-1', name: 'To Do' },
    { id: 'col-2', name: 'In Review' },
    { id: 'col-3', name: 'Done', stateType: 'completed' },
  ];
  private labels: Array<{ id: string; name: string }> = [{ id: 'label-1', name: 'agent' }];
  private boardIssues: BoardIssueSpec[] = [];
  readonly comments = new Map<number, Array<{ body: string; author?: unknown; createdAt?: string }>>();

  // chat state
  private readonly chatQueue: ChatMessageSpec[] = [];
  private readonly canceledChats = new Set<string>();
  readonly chatEvents = new Map<string, Array<Record<string, unknown>>>();
  readonly chatResults = new Map<string, Record<string, unknown>>();

  constructor() {
    this.server = http.createServer((request, response) => {
      void this.dispatch(request, response);
    });
    this.server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.on('close', () => {
        this.sockets.delete(socket);
      });
    });
  }

  // --- scripting -----------------------------------------------------------

  enqueueRun(spec: QueueRunSpec): void {
    this.queue.push({ spec, claimed: false });
    this.queueAttempts.set(spec.id, spec.attempts ?? 1);
  }

  cancelRun(runId: string): void {
    this.canceledRuns.add(runId);
  }

  setBoardIssues(issues: BoardIssueSpec[]): void {
    this.boardIssues = issues.map((issue) => ({ ...issue }));
  }

  setColumns(columns: Array<{ id: string; name: string; stateType?: string }>): void {
    this.columns = columns;
  }

  boardIssue(issueId: number): BoardIssueSpec | undefined {
    return this.boardIssues.find((issue) => issue.id === issueId);
  }

  commentBodies(issueId: number): string[] {
    return (this.comments.get(issueId) ?? []).map((comment) => comment.body);
  }

  enqueueChatMessage(spec: ChatMessageSpec): void {
    this.chatQueue.push({ ...spec });
  }

  cancelChat(messageId: string | number): void {
    this.canceledChats.add(String(messageId));
  }

  // --- inspection ----------------------------------------------------------

  count(path: string): number {
    return this.requests.filter((request) => request.path === path).length;
  }

  last(path: string): RecordedRequest {
    const found = [...this.requests].reverse().find((request) => request.path === path);
    if (found === undefined) throw new Error(`no request recorded for ${path}`);
    return found;
  }

  requestsWithPrefix(prefix: string): RecordedRequest[] {
    return this.requests.filter((request) => request.path.startsWith(prefix));
  }

  // --- lifecycle -----------------------------------------------------------

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
    this.baseUrl = `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  // --- routing ------------------------------------------------------------

  private async dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    const url = request.url ?? '/';
    const path = url.split('?')[0] ?? '/';
    const record: RecordedRequest = {
      method: request.method ?? '',
      url,
      path,
      headers: request.headers,
      body,
      json: () => (body.trim() === '' ? undefined : (JSON.parse(body) as unknown)),
    };
    this.requests.push(record);

    try {
      await this.route(path, record, response);
    } catch (error) {
      if (!response.headersSent) {
        respondJson(response, 500, { error: String(error) });
      } else {
        response.destroy();
      }
    }
  }

  private async route(path: string, request: RecordedRequest, response: ServerResponse): Promise<void> {
    const segments = path.split('/').filter((segment) => segment.length > 0);
    const apiKey = String(request.headers['x-api-key'] ?? '');

    if (request.method === 'GET' && path === '/me') {
      const identity = this.meByKey.get(apiKey);
      respondJson(response, 200, identity ?? { id: 1, name: 'Fake User', email: 'fake@example.com' });
      return;
    }

    // --- queue ---
    if (request.method === 'POST' && path === '/agent-runs/claim') {
      // A run scoped to a key is claimable only by that key: this is what
      // makes delegation fan-out to many agents observable in tests.
      const next = this.queue.find(
        (entry) => !entry.claimed && (entry.spec.apiKey === undefined || entry.spec.apiKey === apiKey),
      );
      if (!next) {
        respondJson(response, 204, undefined);
        return;
      }
      next.claimed = true;
      respondJson(response, 200, {
        run: {
          id: next.spec.id,
          issueId: next.spec.issueId ?? null,
          issueIdentifier: next.spec.issueIdentifier ?? `APP-${next.spec.issueId ?? 1}`,
          prompt: next.spec.prompt ?? 'Fix the failing login flow.',
          systemPrompt: next.spec.systemPrompt ?? null,
          trigger: next.spec.trigger ?? 'queue',
          attempts: next.spec.attempts ?? 1,
          traceEvents: next.spec.traceEvents === true,
        },
      });
      return;
    }

    if (request.method === 'POST' && segments.length === 3 && segments[0] === 'agent-runs') {
      const runId = segments[1]!;
      const action = segments[2]!;
      if (action === 'heartbeat') {
        respondJson(response, 200, { canceled: this.canceledRuns.has(runId) });
        return;
      }
      if (action === 'result') {
        const body = (request.json() ?? {}) as Record<string, unknown>;
        const claimed = this.queueAttempts.get(runId) ?? 1;
        const attempt = typeof body['attempt'] === 'number' ? body['attempt'] : claimed;
        if (attempt < claimed) {
          respondJson(response, 409, { error: 'stale attempt', code: 'attempt_conflict' });
          return;
        }
        this.queueResults.set(runId, body);
        this.queueResultKeys.set(runId, apiKey);
        respondJson(response, 200, { ok: true });
        return;
      }
      if (action === 'events') {
        const list = this.queueEvents.get(runId) ?? [];
        list.push((request.json() ?? {}) as Record<string, unknown>);
        this.queueEvents.set(runId, list);
        respondJson(response, 200, { ok: true });
        return;
      }
    }

    // --- board + issue routes ---
    if (request.method === 'GET' && path === `/projects/${this.project}`) {
      respondJson(response, 200, {
        id: 1,
        key: this.project,
        name: 'Fake Project',
        columns: this.columns,
        labels: this.labels,
      });
      return;
    }

    if (request.method === 'GET' && path === `/projects/${this.project}/issues/board`) {
      respondJson(response, 200, { issues: this.boardIssues });
      return;
    }

    // `/issues/{id}` and `/projects/{project}/issues/{id}`
    const issueRead = matchIssueRead(path, this.project);
    if (issueRead !== null) {
      const issue = this.boardIssues.find((entry) => entry.id === issueRead.issueId);
      if (!issue) {
        respondJson(response, 404, { error: `no issue ${issueRead.issueId}` });
        return;
      }
      if (request.method === 'GET') {
        respondJson(response, 200, issueRecord(issue));
        return;
      }
      if (request.method === 'PATCH') {
        const body = (request.json() ?? {}) as Record<string, unknown>;
        if (typeof body['columnId'] === 'string') issue.columnId = body['columnId'];
        respondJson(response, 200, issueRecord(issue));
        return;
      }
    }

    const commentRoute = matchComments(path, this.project);
    if (commentRoute !== null) {
      const issue = this.boardIssues.find((entry) => entry.id === commentRoute.issueId);
      if (!issue && commentRoute.projectScoped) {
        respondJson(response, 404, { error: `no issue ${commentRoute.issueId}` });
        return;
      }
      if (request.method === 'GET') {
        respondJson(response, 200, { comments: this.comments.get(commentRoute.issueId) ?? [] });
        return;
      }
      if (request.method === 'POST') {
        const body = (request.json() ?? {}) as Record<string, unknown>;
        const list = this.comments.get(commentRoute.issueId) ?? [];
        list.push({
          body: typeof body['body'] === 'string' ? body['body'] : String(body['body'] ?? ''),
          author: { name: 'agent' },
          createdAt: new Date().toISOString(),
        });
        this.comments.set(commentRoute.issueId, list);
        respondJson(response, 201, { ok: true });
        return;
      }
    }

    // `/issues/{id}/worklogs`
    if (request.method === 'POST' && segments.length === 3 && segments[0] === 'issues' && segments[2] === 'worklogs') {
      const issueId = Number(segments[1]);
      if (!Number.isInteger(issueId)) {
        respondJson(response, 404, { error: `no issue ${segments[1]}` });
        return;
      }
      const apiKey = String(request.headers['x-api-key'] ?? '');
      if (this.worklogFailStatus !== 0) {
        respondJson(response, this.worklogFailStatus, { error: 'worklog refused' });
        return;
      }
      if (this.worklogAllowedKeys.length > 0 && !this.worklogAllowedKeys.includes(apiKey)) {
        respondJson(response, 403, { error: 'wrong key for worklogs' });
        return;
      }
      const list = this.worklogs.get(issueId) ?? [];
      list.push({ entry: (request.json() ?? {}) as Record<string, unknown>, apiKey });
      this.worklogs.set(issueId, list);
      respondJson(response, 201, { ok: true });
      return;
    }
    if (request.method === 'GET' && segments.length === 3 && segments[0] === 'issues' && segments[2] === 'worklogs') {
      const issueId = Number(segments[1]);
      const entries = this.worklogs.get(issueId) ?? [];
      respondJson(response, 200, { worklogs: entries.map((item) => item.entry) });
      return;
    }

    // --- chat ---
    if (request.method === 'POST' && path === '/agent-chats/claim') {
      const index = this.chatQueue.findIndex(
        (message) => message.apiKey === undefined || message.apiKey === apiKey,
      );
      if (index === -1) {
        respondJson(response, 204, undefined);
        return;
      }
      const message = this.chatQueue.splice(index, 1)[0]!;
      respondJson(response, 200, {
        message: {
          id: message.id,
          threadId: message.threadId,
          prompt: message.prompt ?? 'Say hello.',
          systemPrompt: message.systemPrompt ?? null,
          sessionId: message.sessionId ?? null,
        },
      });
      return;
    }

    if (request.method === 'POST' && segments.length === 3 && segments[0] === 'agent-chats') {
      const messageId = segments[1]!;
      const action = segments[2]!;
      if (action === 'heartbeat') {
        respondJson(response, 200, { canceled: this.canceledChats.has(messageId) });
        return;
      }
      if (action === 'events') {
        const list = this.chatEvents.get(messageId) ?? [];
        list.push((request.json() ?? {}) as Record<string, unknown>);
        this.chatEvents.set(messageId, list);
        const canceled = this.canceledChats.has(messageId);
        respondJson(response, 200, canceled ? { canceled: true } : { ok: true });
        return;
      }
      if (action === 'result') {
        this.chatResults.set(messageId, (request.json() ?? {}) as Record<string, unknown>);
        respondJson(response, 200, { ok: true });
        return;
      }
    }

    respondJson(response, 404, { error: `no handler for ${request.method} ${path}` });
  }
}

function issueRecord(issue: BoardIssueSpec): Record<string, unknown> {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    description: issue.description,
    columnId: issue.columnId,
    labelIds: issue.labelIds ?? [],
    assigneeUserId: issue.assigneeUserId,
    delegateUserId: issue.delegateUserId,
    priority: issue.priority,
    updatedAt: issue.updatedAt,
    archivedAt: issue.archivedAt ?? null,
  };
}

function matchIssueRead(path: string, project: string): { issueId: number } | null {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 2 && segments[0] === 'issues') {
    const issueId = Number(segments[1]);
    return Number.isInteger(issueId) ? { issueId } : null;
  }
  if (
    segments.length === 4 &&
    segments[0] === 'projects' &&
    segments[1] === project &&
    segments[2] === 'issues'
  ) {
    const issueId = Number(segments[3]);
    return Number.isInteger(issueId) ? { issueId } : null;
  }
  return null;
}

function matchComments(path: string, project: string): { issueId: number; projectScoped: boolean } | null {
  const segments = path.split('/').filter((segment) => segment.length > 0);
  if (segments.length === 3 && segments[0] === 'issues' && segments[2] === 'comments') {
    const issueId = Number(segments[1]);
    return Number.isInteger(issueId) ? { issueId, projectScoped: false } : null;
  }
  if (
    segments.length === 5 &&
    segments[0] === 'projects' &&
    segments[1] === project &&
    segments[2] === 'issues' &&
    segments[4] === 'comments'
  ) {
    const issueId = Number(segments[3]);
    return Number.isInteger(issueId) ? { issueId, projectScoped: true } : null;
  }
  return null;
}
