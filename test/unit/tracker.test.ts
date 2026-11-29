import http, { type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'bun:test';
import { rejection } from '../fixtures/assertions.js';
import { ItsaplanApiError, TrackerClient, meUser } from '../../src/tracker/client.js';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

interface Call {
  url: string;
  init: RequestInit | undefined;
}

type FetchInput = Parameters<typeof fetch>[0];
type FetchInit = Parameters<typeof fetch>[1];

function mockFetch(handler: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: FetchInput, init?: FetchInit) => {
    const call = { url: String(input), init };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function header(call: Call, name: string): string | null {
  const headers = call.init?.headers;
  if (!headers) return null;
  return new Headers(headers as ConstructorParameters<typeof Headers>[0]).get(name);
}

describe('TrackerClient', () => {
  it('sends x-api-key and JSON bodies to the expected routes', async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.endsWith('/me')) return jsonResponse({ id: 1, name: 'Ada' });
      if (call.url.includes('/comments')) return jsonResponse({ id: 9, body: 'hello' });
      return jsonResponse({ id: 42, identifier: 'APP-42' });
    });
    const client = new TrackerClient({ baseUrl: 'https://itsaplan.test/', apiKey: 'secret-key', fetch });

    expect(await client.me()).toMatchObject({ name: 'Ada' });
    expect(calls[0]!.url).toBe('https://itsaplan.test/me');
    expect(header(calls[0]!, 'x-api-key')).toBe('secret-key');
    expect(header(calls[0]!, 'authorization')).toBeNull();

    const comment = await client.addComment('APP', 42, 'hello');
    expect(comment).toMatchObject({ body: 'hello' });
    const postCall = calls[1]!;
    expect(postCall.init?.method).toBe('POST');
    expect(postCall.url).toBe('https://itsaplan.test/projects/APP/issues/42/comments');
    expect(header(postCall, 'content-type')).toBe('application/json');
    expect(postCall.init?.body).toBe(JSON.stringify({ body: 'hello' }));
  });

  it('builds list queries and normalizes wrapped responses', async () => {
    const { fetch, calls } = mockFetch((call) => {
      if (call.url.includes('?limit=10&offset=5')) {
        return jsonResponse({ issues: [{ id: 1, identifier: 'APP-1' }] });
      }
      return jsonResponse({ comments: [{ id: 1, body: 'wrapped' }] });
    });
    const client = new TrackerClient({ baseUrl: 'https://itsaplan.test', apiKey: 'k', fetch });
    const issues = await client.issues('APP', { limit: 10, offset: 5 });
    expect(issues).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://itsaplan.test/projects/APP/issues?limit=10&offset=5');
    const comments = await client.comments('APP', 1);
    expect(comments[0]!.body).toBe('wrapped');
  });

  it('exposes status, code, route, and a redacted body snippet on API errors', async () => {
    const key = 'super-secret-key';
    const { fetch } = mockFetch(() =>
      jsonResponse({ code: 'not_found', message: `bad key ${key}` }, 404),
    );
    const client = new TrackerClient({ baseUrl: 'https://itsaplan.test', apiKey: key, fetch });
    let caught: unknown;
    try {
      await client.me();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ItsaplanApiError);
    const apiError = caught as ItsaplanApiError;
    expect(apiError.status).toBe(404);
    expect(apiError.code).toBe('not_found');
    expect(apiError.route).toBe('/me');
    expect(apiError.bodySnippet).toContain('[REDACTED]');
    expect(apiError.message).not.toContain(key);
    expect(apiError.bodySnippet).not.toContain(key);
  });

  it('redacts the key from network failures', async () => {
    const key = 'network-secret-key';
    const { fetch } = mockFetch(() => {
      throw new Error(`socket failed with ${key}`);
    });
    const client = new TrackerClient({ baseUrl: 'https://itsaplan.test', apiKey: key, fetch });
    expect(await rejection(client.me())).toMatchObject({
      name: 'ItsaplanApiError',
      status: 0,
      code: 'network_error',
    });
    try {
      await client.me();
    } catch (error) {
      expect((error as Error).message).not.toContain(key);
    }
  });

  it('times out requests with an AbortSignal', async () => {
    const { fetch } = mockFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = call.init?.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const client = new TrackerClient({
      baseUrl: 'https://itsaplan.test',
      apiKey: 'k',
      timeoutMs: 10,
      fetch,
    });
    expect(await rejection(client.me())).toMatchObject({
      name: 'ItsaplanApiError',
      code: 'timeout',
      status: 0,
    });
  });

  it('honors a caller abort without converting it to a timeout', async () => {
    const controller = new AbortController();
    const { fetch } = mockFetch(
      (call) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = call.init?.signal;
          if (!signal) return;
          signal.addEventListener('abort', () => reject(signal.reason));
        }),
    );
    const client = new TrackerClient({ baseUrl: 'https://itsaplan.test', apiKey: 'k', fetch });
    const promise = client.me({ signal: controller.signal });
    controller.abort();
    expect(await rejection(promise)).toMatchObject({ name: 'AbortError' });
  });
});

describe('TrackerClient redirects', () => {
  it('does not send the API key to a redirect target on another origin', async () => {
    const leaked: Array<string | undefined> = [];
    const other = http.createServer((req, res) => {
      leaked.push(req.headers['x-api-key'] as string | undefined);
      res.end('{}');
    });
    const otherPort = await listen(other);
    const origin = http.createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${otherPort}/steal` });
      res.end();
    });
    const originPort = await listen(origin);
    try {
      const client = new TrackerClient({ baseUrl: `http://127.0.0.1:${originPort}`, apiKey: 'sk-planted-key' });
      expect(await rejection(client.get('/me'))).toMatchObject({ status: 302 });
      expect(leaked).toEqual([]);
    } finally {
      origin.close();
      other.close();
    }
  });
});

describe('meUser', () => {
  it('unwraps editions that answer /me as {authenticated, user}', () => {
    const wrapped = { authenticated: true, user: { id: 'u-1', name: 'acp-smoke' } };
    expect(meUser(wrapped)).toEqual({ id: 'u-1', name: 'acp-smoke' });
    const flat = { id: 'u-2', name: 'ACME-SMOKE' };
    expect(meUser(flat)).toBe(flat);
    expect(meUser({ user: null })).toEqual({ user: null });
  });
});
