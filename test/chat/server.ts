/**
 * Local `Bun.serve` fake It's a Plan chat server. Tests script each route
 * (`/agent-chats/claim`, `/agent-chats/{id}/events`, `/heartbeat`,
 * `/result`) with `on(path, handler)` and inspect `requests` afterwards. Not a
 * shared fixture: this helper lives inside `test/chat/` and is only used
 * there.
 */

export interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  /** Lowercased header names, as `request.headers['x-api-key']`. */
  headers: Record<string, string>;
  body: string;
  json(): unknown;
  /** Aborts when the client goes away before the answer was sent. */
  signal: AbortSignal;
}

/**
 * The answer a handler writes (`respondJson`, or `setHeader` and `end`).
 * Bun.serve sends it as one Response once `end()` is called.
 */
export interface FakeResponse {
  statusCode: number;
  /** True once `end()` was called. */
  readonly writableEnded: boolean;
  setHeader(name: string, value: string): void;
  end(body?: string): void;
  /** `close`: the client went away, or the answer was ended. */
  on(event: 'close', listener: () => void): void;
}

export type RequestHandler = (request: RecordedRequest, response: FakeResponse) => void | Promise<void>;

export function respondJson(
  response: FakeResponse,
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

/** Collects one answer; `done` settles when it is ended or the client leaves. */
class ResponseSink implements FakeResponse {
  statusCode = 200;
  writableEnded = false;
  private readonly headers = new Headers();
  private body = '';
  private readonly closeListeners: Array<() => void> = [];
  private send: (response: Response) => void = () => {};
  /** What the `fetch` handler returns. */
  readonly done: Promise<Response>;

  constructor(signal: AbortSignal) {
    this.done = new Promise((resolve) => {
      this.send = resolve;
    });
    signal.addEventListener('abort', () => this.close(), { once: true });
  }

  setHeader(name: string, value: string): void {
    this.headers.set(name, value);
  }

  end(body = ''): void {
    this.body = body;
    this.writableEnded = true;
    this.close();
  }

  on(_event: 'close', listener: () => void): void {
    this.closeListeners.push(listener);
  }

  private close(): void {
    for (const listener of this.closeListeners.splice(0)) listener();
    this.send(new Response(this.body === '' ? null : this.body, { status: this.statusCode, headers: this.headers }));
  }
}

export class FakeChatServer {
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly server: Bun.Server<undefined>;
  readonly requests: RecordedRequest[] = [];
  baseUrl = '';

  constructor() {
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (request) => {
        const response = new ResponseSink(request.signal);
        void this.dispatch(request, response);
        return response.done;
      },
    });
  }

  on(path: string, handler: RequestHandler): void {
    this.handlers.set(path, handler);
  }

  count(path: string): number {
    return this.requests.filter((request) => request.path === path).length;
  }

  at(path: string, index: number): RecordedRequest {
    const matches = this.requests.filter((request) => request.path === path);
    const found = matches[index];
    if (found === undefined) throw new Error(`no request ${index} recorded for ${path}`);
    return found;
  }

  last(path: string): RecordedRequest {
    const found = [...this.requests].reverse().find((request) => request.path === path);
    if (found === undefined) throw new Error(`no request recorded for ${path}`);
    return found;
  }

  async start(): Promise<void> {
    this.baseUrl = `http://127.0.0.1:${this.server.port}`;
  }

  async stop(): Promise<void> {
    await this.server.stop();
  }

  private async dispatch(request: Request, response: ResponseSink): Promise<void> {
    const body = await request.text();
    const url = new URL(request.url);
    const path = url.pathname;
    const record: RecordedRequest = {
      method: request.method,
      url: `${path}${url.search}`,
      path,
      headers: Object.fromEntries(request.headers),
      body,
      signal: request.signal,
      json: () => (body.trim() === '' ? undefined : (JSON.parse(body) as unknown)),
    };
    this.requests.push(record);
    const handler = this.handlers.get(path);
    if (handler === undefined) {
      respondJson(response, 404, { error: `no handler for ${path}` });
      return;
    }
    try {
      await handler(record, response);
    } catch (error) {
      if (!response.writableEnded) {
        respondJson(response, 500, { error: String(error) });
      }
    }
  }
}
