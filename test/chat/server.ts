import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

/**
 * Local `node:http` fake It's a Plan chat server. Tests script each route
 * (`/agent-chats/claim`, `/agent-chats/{id}/events`, `/heartbeat`,
 * `/result`) with `on(path, handler)` and inspect `requests` afterwards. Not a
 * shared fixture: this helper lives inside `test/chat/` and is only used
 * there.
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

export class FakeChatServer {
  private readonly handlers = new Map<string, RequestHandler>();
  private readonly sockets = new Set<Socket>();
  private readonly server: http.Server;
  readonly requests: RecordedRequest[] = [];
  baseUrl = '';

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
    const handler = this.handlers.get(path);
    if (handler === undefined) {
      respondJson(response, 404, { error: `no handler for ${path}` });
      return;
    }
    try {
      await handler(record, response);
    } catch (error) {
      if (!response.headersSent) {
        respondJson(response, 500, { error: String(error) });
      } else {
        response.destroy();
      }
    }
  }
}
