/**
 * Local fake It's a Plan server (Bun.serve) for board intake and reporting
 * tests. No shared fixture: this server lives in test/board and only serves
 * the routes the board modules use.
 */

export interface FakeColumn {
  id: number | string;
  name: string;
  stateType?: string;
}

export interface FakeLabel {
  id: number | string;
  name: string;
}

export interface FakeIssue {
  id: number;
  identifier: string;
  title?: string;
  description?: string;
  columnId?: number | string;
  labelIds?: Array<number | string>;
  assigneeUserId?: number | string | null;
  delegateUserId?: number | string | null;
  priority?: string;
  updatedAt?: string;
  statusSince?: string;
  archivedAt?: string | null;
  parentId?: number | string | null;
  links?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface RecordedRequest {
  method: string;
  /** Path without the query string. */
  path: string;
  /** Full request URL, including the query string. */
  url: string;
  body?: unknown;
  /** Lowercased header names, as `request.headers['x-api-key']`. */
  headers: Record<string, string>;
}

export interface FakeItsaplanServer {
  url: string;
  apiKey: string;
  /** Every request the server handled, in order. */
  requests: RecordedRequest[];
  /** The mutable issue store served by the board, the list, and the issue routes. */
  issues: FakeIssue[];
  /** Recorded `PATCH /issues/{id}` bodies. */
  patches: Array<{ issueId: number; body: unknown }>;
  /** Comments recorded per issue id. */
  comments: Map<number, Array<{ id: number; body: string }>>;
  commentBodies(issueId: number): string[];
  stop(): Promise<void>;
}

export type BoardBehavior = 'ok' | 'fail' | 'malformed';

export interface FakeServerOptions {
  /** Project key served at /projects/{project}; defaults to 'APP'. */
  project?: string;
  columns: FakeColumn[];
  labels?: FakeLabel[];
  /** Rows served by the board route and the single-issue route. */
  issues?: FakeIssue[];
  /** Rows served by the fallback list route; defaults to `issues`. */
  listIssues?: FakeIssue[];
  boardBehavior?: BoardBehavior;
  apiKey?: string;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export async function startFakeServer(options: FakeServerOptions): Promise<FakeItsaplanServer> {
  const project = options.project ?? 'APP';
  const apiKey = options.apiKey ?? 'test-board-key';
  const issues: FakeIssue[] = [...(options.issues ?? [])];
  const listIssues: FakeIssue[] = [...(options.listIssues ?? issues)];
  const patches: Array<{ issueId: number; body: unknown }> = [];
  const comments = new Map<number, Array<{ id: number; body: string }>>();
  const requests: RecordedRequest[] = [];
  const boardBehavior = options.boardBehavior ?? 'ok';
  let nextCommentId = 1;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const text = await req.text();
      const body = text.length > 0 ? tryJson(text) : undefined;
      const url = new URL(req.url);
      const headers = Object.fromEntries(req.headers);
      requests.push({
        method: req.method,
        path: url.pathname,
        url: `${url.pathname}${url.search}`,
        body,
        headers,
      });

      const respond = (status: number, payload: unknown): Response =>
        new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });

      if (headers['x-api-key'] !== apiKey) {
        return respond(401, { error: 'invalid api key' });
      }

      if (req.method === 'GET' && url.pathname === `/projects/${project}`) {
        return respond(200, {
          id: 1,
          key: project,
          name: `Project ${project}`,
          columns: options.columns,
          labels: options.labels ?? [],
        });
      }

      if (req.method === 'GET' && url.pathname === `/projects/${project}/issues/board`) {
        if (boardBehavior === 'fail') {
          return respond(500, { code: 'internal', message: 'board exploded' });
        }
        if (boardBehavior === 'malformed') {
          return respond(200, { columns: [] });
        }
        return respond(200, { issues });
      }

      if (req.method === 'GET' && url.pathname === `/projects/${project}/issues`) {
        const limit = Number(url.searchParams.get('limit') ?? '0');
        return respond(200, { issues: limit > 0 ? listIssues.slice(0, limit) : listIssues });
      }

      const issueMatch = url.pathname.match(/^\/issues\/(\d+)(\/comments)?$/);
      if (issueMatch !== null) {
        const issueId = Number(issueMatch[1]);
        const wantsComments = issueMatch[2] !== undefined;
        const issue = issues.find((candidate) => candidate.id === issueId);

        if (wantsComments && req.method === 'GET') {
          return respond(200, { comments: comments.get(issueId) ?? [] });
        }
        if (wantsComments && req.method === 'POST') {
          const bodyText = isRecordBody(body) && typeof body.body === 'string' ? body.body : '';
          const comment = { id: nextCommentId, body: bodyText };
          nextCommentId += 1;
          let list = comments.get(issueId);
          if (list === undefined) {
            list = [];
            comments.set(issueId, list);
          }
          list.push(comment);
          return respond(201, comment);
        }
        if (!wantsComments && req.method === 'GET') {
          if (issue === undefined) {
            return respond(404, { code: 'not_found', message: 'no such issue' });
          }
          return respond(200, issue);
        }
        if (!wantsComments && req.method === 'PATCH') {
          if (issue === undefined) {
            return respond(404, { code: 'not_found', message: 'no such issue' });
          }
          patches.push({ issueId, body });
          if (isRecordBody(body) && body.columnId !== undefined) {
            issue.columnId = body.columnId as FakeIssue['columnId'];
          }
          return respond(200, issue);
        }
      }

      return respond(404, { code: 'not_found', message: `no route ${req.method} ${url.pathname}` });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    apiKey,
    requests,
    issues,
    patches,
    comments,
    commentBodies(issueId: number): string[] {
      return (comments.get(issueId) ?? []).map((comment) => comment.body);
    },
    stop(): Promise<void> {
      return server.stop();
    },
  };
}

function isRecordBody(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
