import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunOutcome } from '../../src/backends/types.js';
import { ItsaplanApiError } from '../../src/tracker/client.js';
import { createQueueIntake, QueueIntake, type QueueIntakeOptions } from '../../src/tracker/queue.js';
import { isAbortError } from '../../src/util/errors.js';
import { FakeQueueServer, respondJson } from './server.js';

const API_KEY = 'test-queue-api-key';

const RUN = {
  id: 123,
  issueId: 456,
  issueIdentifier: 'APP-456',
  prompt: 'Fix the login flow',
  systemPrompt: 'Be careful.',
  trigger: 'external-agent',
  attempts: 2,
};

const OUTCOME: RunOutcome = {
  status: 'success',
  summary: 'Fixed the login flow.',
  checks: [{ name: 'build', status: 'pass' }],
  prs: [],
  commits: ['abc1234'],
};

function makeIntake(server: FakeQueueServer, options: QueueIntakeOptions = {}): QueueIntake {
  return new QueueIntake(
    {
      instanceName: 'work',
      projectRef: 'APP',
      baseUrl: server.baseUrl,
      apiKey: API_KEY,
      project: 'APP',
    },
    {
      ...options,
      retry: { maxRetries: 5, baseDelayMs: 5, maxDelayMs: 20, jitter: false, ...options.retry },
    },
  );
}

function resultBody(server: FakeQueueServer): Record<string, unknown> {
  return server.last('/agent-runs/123/result').json() as Record<string, unknown>;
}

describe('QueueIntake', () => {
  let server: FakeQueueServer;

  beforeEach(async () => {
    server = new FakeQueueServer();
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  it('claims a run, maps it to a RunTask, and reports the result with the attempt', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/heartbeat', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const intake = makeIntake(server);
    const task = await intake.next(new AbortController().signal);

    expect(task).toEqual({
      // Local id: namespaced by source and instance, never the raw server id.
      runId: 'q-work-123~2',
      serverId: '123',
      source: 'queue',
      instanceName: 'work',
      projectRef: 'APP',
      issue: { id: 456, identifier: 'APP-456' },
      prompt: 'Fix the login flow',
      systemPrompt: 'Be careful.',
      trigger: 'external-agent',
      attempt: 2,
    });

    const claim = server.requests[0]!;
    expect(claim.method).toBe('POST');
    expect(claim.headers['x-api-key']).toBe(API_KEY);
    expect(claim.body).toBe('');
    expect(claim.headers['content-type']).toBeUndefined();

    await expect(intake.heartbeat(task!)).resolves.toEqual({ canceled: false });
    expect(server.last('/agent-runs/123/heartbeat').json()).toEqual({ attempt: 2 });

    await intake.report(task!, OUTCOME);
    const body = resultBody(server);
    expect(body['attempt']).toBe(2);
    expect(body['status']).toBe('success');
    expect(String(body['output'])).toContain('Fixed the login flow.');
    expect(body['error']).toBeUndefined();

    await intake.release(task!);
    expect(server.requests).toHaveLength(3);
  });

  it('does not put an unvalidated attempt into a local result-file id', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, { ...RUN, attempts: '../../outside' }));
    const task = (await makeIntake(server).next(new AbortController().signal))!;
    expect(task.runId).toBe('q-work-123~1');
    expect(task.attempt).toBeUndefined();
  });

  it('returns null for empty and long-poll-empty claims', async () => {
    let calls = 0;
    server.on('/agent-runs/claim', (_request, response) => {
      calls += 1;
      if (calls === 1) return respondJson(response, 204, undefined);
      if (calls === 2) return respondJson(response, 200, { run: null });
      setTimeout(() => respondJson(response, 200, {}), 200);
    });

    const intake = makeIntake(server);
    const signal = new AbortController().signal;
    expect(await intake.next(signal)).toBeNull();
    expect(await intake.next(signal)).toBeNull();
    const started = Date.now();
    expect(await intake.next(signal)).toBeNull();
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
  });

  it('stops the run when the heartbeat reports cancellation', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/heartbeat', (_request, response) => respondJson(response, 200, { canceled: true }));

    const intake = makeIntake(server);
    const task = await intake.next(new AbortController().signal);
    await expect(intake.heartbeat(task!)).resolves.toEqual({ canceled: true });
  });

  it('treats a stale attempt (409/410) as fenced without retrying', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/heartbeat', (_request, response) => respondJson(response, 409, { error: 'stale attempt' }));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 410, { error: 'stale attempt' }));

    const intake = makeIntake(server);
    const task = await intake.next(new AbortController().signal);

    await expect(intake.heartbeat(task!)).resolves.toEqual({ canceled: true });
    await expect(intake.report(task!, OUTCOME)).resolves.toBeUndefined();
    expect(server.count('/agent-runs/123/heartbeat')).toBe(1);
    expect(server.count('/agent-runs/123/result')).toBe(1);
    expect(server.last('/agent-runs/123/result').json()).toMatchObject({ attempt: 2, status: 'success' });
  });

  it('retries a 500 and then succeeds', async () => {
    let calls = 0;
    server.on('/agent-runs/claim', (_request, response) => {
      calls += 1;
      if (calls === 1) return respondJson(response, 500, { error: 'boom' });
      respondJson(response, 200, RUN);
    });

    const intake = makeIntake(server);
    const task = await intake.next(new AbortController().signal);
    expect(task!.runId).toBe('q-work-123~2');
    expect(task!.serverId).toBe('123');
    expect(server.count('/agent-runs/claim')).toBe(2);
  });

  it('honors Retry-After on 429 instead of the exponential backoff', async () => {
    let calls = 0;
    server.on('/agent-runs/claim', (_request, response) => {
      calls += 1;
      if (calls === 1) return respondJson(response, 429, { error: 'slow down' }, { 'retry-after': '0' });
      respondJson(response, 200, RUN);
    });

    // A broken implementation would wait for the 10s base delay.
    const intake = makeIntake(server, { retry: { maxRetries: 5, baseDelayMs: 10_000, maxDelayMs: 30_000, jitter: false } });
    const started = Date.now();
    const task = await intake.next(new AbortController().signal);
    expect(task!.runId).toBe('q-work-123~2');
    expect(task!.serverId).toBe('123');
    expect(Date.now() - started).toBeLessThan(9_000);
    expect(server.count('/agent-runs/claim')).toBe(2);
  });

  it('rejects with a clear 401 error and does not retry', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 401, { error: 'bad key' }));

    const intake = makeIntake(server);
    let caught: unknown;
    try {
      await intake.next(new AbortController().signal);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ItsaplanApiError);
    const apiError = caught as ItsaplanApiError;
    expect(apiError.status).toBe(401);
    expect(apiError.route).toBe('/agent-runs/claim');
    expect(apiError.message).toContain('/agent-runs/claim');
    expect(apiError.message).not.toContain(API_KEY);
    expect(server.count('/agent-runs/claim')).toBe(1);
  });

  it('posts no progress events when the claim has no traceEvents', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/heartbeat', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const intake = makeIntake(server, { flushIntervalMs: 5 });
    const task = (await intake.next(new AbortController().signal))!;
    expect(task.traceEvents).toBeUndefined();

    await intake.progress(task, { type: 'message', text: 'halfway', at: 1 });
    await intake.progress(task, { type: 'tool_call', toolCallId: 't1', title: 'Read', at: 2 });
    await intake.report(task, OUTCOME);

    // No event was streamed, and the run keeps beating and reporting.
    expect(server.requests.filter((request) => request.path === '/agent-runs/123/events')).toHaveLength(0);
    await expect(intake.heartbeat(task)).resolves.toEqual({ canceled: false });
    const body = resultBody(server);
    expect(body['status']).toBe('success');
    expect(body['usage']).toBeUndefined();
  });

  it('settles promptly when aborted during a claim and leaves no dangling request', async () => {
    let prematurelyClosed = 0;
    server.on('/agent-runs/claim', (_request, response) => {
      response.on('close', () => {
        if (!response.writableEnded) prematurelyClosed += 1;
      });
      // Never respond: simulates an in-flight long poll.
    });

    const intake = makeIntake(server);
    const controller = new AbortController();
    const promise = intake.next(controller.signal);
    setTimeout(() => controller.abort(), 50);

    const started = Date.now();
    let caught: unknown;
    try {
      await promise;
    } catch (error) {
      caught = error;
    }
    expect(isAbortError(caught)).toBe(true);
    // Prompt-abort, not the long-poll timeout: generous for loaded CI, still
    // far below what waiting for the server would cost.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(server.count('/agent-runs/claim')).toBe(1);

    await expect(
      (async (): Promise<void> => {
        const deadline = Date.now() + 5_000;
        while (prematurelyClosed < 1 && Date.now() < deadline) {
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
        }
        if (prematurelyClosed < 1) throw new Error('the aborted claim never closed its request');
      })(),
    ).resolves.toBeUndefined();
  });

  it('reports a compact markdown result with branch, commits, and checks', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const intake = makeIntake(server);
    const task = (await intake.next(new AbortController().signal))!;
    await intake.report(
      task,
      {
        status: 'success',
        summary: 'Implemented the fix.',
        checks: [
          { name: 'build', status: 'pass' },
          { name: 'tests', status: 'fail', detail: '2 failing specs' },
        ],
        prs: [{ url: 'https://git.example/pr/9', title: 'APP-456 fix login' }],
        commits: ['a1b2c3d', 'e4f5g6h'],
      },
      { branch: 'itsaplan/APP-456', base: 'main', pushed: true, resultPath: '.itsaplan/runs/123.json' },
    );

    const body = resultBody(server);
    expect(body['attempt']).toBe(2);
    expect(body['status']).toBe('success');
    const output = String(body['output']);
    expect(output).toContain('succeeded');
    expect(output).toContain('Implemented the fix.');
    expect(output).toContain('itsaplan/APP-456');
    expect(output).toContain('`main`');
    expect(output).toContain('a1b2c3d');
    expect(output).toContain('e4f5g6h');
    expect(output).toContain('| build | pass |');
    expect(output).toContain('| tests | fail — 2 failing specs |');
    expect(output).toContain('https://git.example/pr/9');
    expect(output).toContain('yes');
    expect(output).toContain('.itsaplan/runs/123.json');
  });

  it('maps a canceled outcome to failed with error "canceled" and redacts the API key', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const intake = makeIntake(server);
    const task = (await intake.next(new AbortController().signal))!;
    await intake.report(
      task,
      { status: 'canceled', summary: `stopped early; key ${API_KEY}`, checks: [], prs: [], commits: [] },
      { branch: 'itsaplan/APP-456', pushed: false },
    );

    const body = resultBody(server);
    expect(body['status']).toBe('failed');
    expect(body['error']).toBe('canceled');
    const output = String(body['output']);
    expect(output).toContain('canceled');
    expect(output).toContain('[REDACTED]');
    expect(output).not.toContain(API_KEY);
    expect(String(body['error'])).not.toContain(API_KEY);
  });

  it('works through the factory with default options', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 204, undefined));
    const intake = createQueueIntake({
      instanceName: 'work',
      projectRef: 'APP',
      baseUrl: server.baseUrl,
      apiKey: API_KEY,
      project: 'APP',
    });
    await expect(intake.next(new AbortController().signal)).resolves.toBeNull();
    expect(intake.source).toBe('queue');
    expect(server.requests[0]!.headers['x-api-key']).toBe(API_KEY);
  });
});
