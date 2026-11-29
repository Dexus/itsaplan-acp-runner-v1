import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunOutcome, RunTask } from '../../src/backends/types.js';
import { Ledger } from '../../src/ledger/db.js';
import { QueueIntake, type QueueIntakeOptions } from '../../src/tracker/queue.js';
import { FakeQueueServer, respondJson, type RecordedRequest } from './server.js';

const API_KEY = 'test-queue-api-key';
/** Disables the time-based flush; batches flush at explicit triggers only. */
const NO_TIMER = 3_600_000;

const RUN = {
  id: 123,
  issueId: 456,
  issueIdentifier: 'APP-456',
  prompt: 'Fix the login flow',
  trigger: 'external-agent',
  attempts: 2,
  traceEvents: true,
};

const OUTCOME: RunOutcome = {
  status: 'success',
  summary: 'Fixed the login flow.',
  checks: [],
  prs: [],
  commits: [],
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
      flushIntervalMs: NO_TIMER,
      retry: { maxRetries: 5, baseDelayMs: 5, maxDelayMs: 20, jitter: false, ...options.retry },
      ...options,
    },
  );
}

async function claim(intake: QueueIntake): Promise<RunTask> {
  const task = await intake.next(new AbortController().signal);
  expect(task).not.toBeNull();
  expect(task!.traceEvents).toBe(true);
  return task!;
}

function eventRequests(server: FakeQueueServer): RecordedRequest[] {
  return server.requests.filter((request) => request.path === '/agent-runs/123/events');
}

function eventBodies(server: FakeQueueServer): Array<Record<string, unknown>> {
  return eventRequests(server).map((request) => request.json() as Record<string, unknown>);
}

function eventTypes(body: Record<string, unknown>): string[] {
  return (body['events'] as Array<{ type: string }>).map((event) => event.type);
}

function resultBody(server: FakeQueueServer): Record<string, unknown> {
  return server.last('/agent-runs/123/result').json() as Record<string, unknown>;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout');
    await delay(10);
  }
}

describe('QueueIntake trace events', () => {
  let server: FakeQueueServer;

  beforeEach(async () => {
    server = new FakeQueueServer();
    await server.start();
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    server.on('/agent-runs/123/events', (_request, response) => respondJson(response, 200, { ok: true }));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, { ok: true }));
  });

  afterEach(async () => {
    await server.stop();
  });

  it('keeps overlapping deliveries fenced with separate leases, answers and streams', async () => {
    let attempts = 1;
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, { ...RUN, attempts: ++attempts }));
    server.on('/agent-runs/123/events', (_request, response) => respondJson(response, 200, {}));
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, {}));
    const intake = makeIntake(server);
    const first = await claim(intake);
    await intake.progress(first, { type: 'message', text: 'first answer', at: 1 });
    const second = await claim(intake);
    await intake.progress(second, { type: 'message', text: 'second answer', at: 2 });
    expect(first.runId).not.toBe(second.runId);
    const ledger = new Ledger(':memory:');
    try {
      expect(ledger.acquireLease('issue:work/APP:456', first.runId)).toBe(true);
      expect(ledger.acquireLease('issue:work/APP:456', second.runId)).toBe(false);
      await intake.report(first, OUTCOME);
      expect(resultBody(server)).toMatchObject({ attempt: 2, output: expect.stringContaining('first answer') });
      expect(eventBodies(server)[0]).toMatchObject({ attempt: 2, offset: 0 });
      await intake.release(first);
      ledger.releaseLease('issue:work/APP:456', first.runId);
      expect(ledger.acquireLease('issue:work/APP:456', second.runId)).toBe(true);
      await intake.report(second, OUTCOME);
      expect(resultBody(server)).toMatchObject({ attempt: 3, output: expect.stringContaining('second answer') });
      expect(String(resultBody(server).output)).not.toContain('first answer');
      expect(eventBodies(server).at(-1)).toMatchObject({ attempt: 3, offset: 0 });
    } finally {
      await intake.release(first);
      await intake.release(second);
      ledger.close();
    }
  });

  it('abandons an already in-flight stalled trace and still posts the result', async () => {
    server.on('/agent-runs/claim', (_request, response) => respondJson(response, 200, RUN));
    let traceClosed = false;
    server.on('/agent-runs/123/events', (_request, response) => {
      response.on('close', () => { traceClosed = true; });
    });
    server.on('/agent-runs/123/result', (_request, response) => respondJson(response, 200, {}));
    const intake = makeIntake(server, { flushIntervalMs: 10 });
    const task = await claim(intake);
    try {
      await intake.progress(task, { type: 'message', text: 'finished answer', at: 1 });
      await waitFor(() => server.count('/agent-runs/123/events') > 0);
      await intake.report(task, OUTCOME);
      expect(resultBody(server)).toMatchObject({ status: 'success', output: expect.stringContaining('finished answer') });
      await waitFor(() => traceClosed);
    } finally {
      await intake.release(task);
    }
  }, 5_000);

  it('streams one lifecycle batch with attempt, offset, and the session id once', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Hello ', at: 2 });
    await intake.progress(task, { type: 'message', text: 'world', at: 3 });
    await intake.report(task, OUTCOME);

    expect(eventBodies(server)).toHaveLength(1);
    const body = eventBodies(server)[0]!;
    expect(body['attempt']).toBe(2);
    expect(body['offset']).toBe(0);
    expect(body['sessionId']).toBe('a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d');
    expect(eventTypes(body)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);
    const events = body['events'] as Array<Record<string, unknown>>;
    expect(events[0]).toEqual({ type: 'RUN_STARTED', threadId: 'run-123', runId: '123' });
    const content = events.find((event) => event['type'] === 'TEXT_MESSAGE_CONTENT');
    expect(content!['delta']).toBe('Hello world');

    // The trace flush lands before the result, which carries the answer text.
    const eventsIndex = server.requests.findIndex((request) => request.path === '/agent-runs/123/events');
    const resultIndex = server.requests.findIndex((request) => request.path === '/agent-runs/123/result');
    expect(eventsIndex).toBeLessThan(resultIndex);
    const result = resultBody(server);
    expect(result['status']).toBe('success');
    expect(String(result['output'])).toContain('Hello world');
  });

  it('caps batches at 200 events and keeps offsets monotonic and continuous', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);
    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    for (let index = 0; index < 90; index += 1) {
      await intake.progress(task, {
        type: 'tool_call',
        toolCallId: `tool-${index}`,
        title: 'Read file',
        data: { arguments: '{"path":"a.ts"}' },
        at: 2 + index,
      });
    }
    await intake.report(task, OUTCOME);

    const bodies = eventBodies(server);
    expect(bodies.length).toBeGreaterThan(1);
    let sent = 0;
    for (const body of bodies) {
      const events = body['events'] as unknown[];
      expect(events.length).toBeLessThanOrEqual(200);
      expect(body['offset']).toBe(sent);
      expect(body['attempt']).toBe(2);
      sent += events.length;
    }
    // RUN_STARTED + 3 events per tool call + the final-answer text message
    // (the outcome summary: no message events were streamed) + RUN_FINISHED.
    expect(sent).toBe(1 + 90 * 3 + 3 + 1);
    const deltas = bodies
      .flatMap((body) => body['events'] as Array<Record<string, unknown>>)
      .filter((event) => event['type'] === 'TEXT_MESSAGE_CONTENT')
      .map((event) => event['delta']);
    expect(deltas).toEqual(['Fixed the login flow.']);
    // The session id rides the first batch only.
    expect(bodies[0]!['sessionId']).toBe('a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d');
    for (const body of bodies.slice(1)) expect(body['sessionId']).toBeUndefined();
    const types = bodies.flatMap((body) => eventTypes(body));
    expect(types[0]).toBe('RUN_STARTED');
    expect(types[types.length - 1]).toBe('RUN_FINISHED');
    expect(types.filter((type) => type === 'RUN_STARTED')).toHaveLength(1);
    expect(types.filter((type) => type === 'RUN_FINISHED')).toHaveLength(1);
    expect(types.filter((type) => type === 'TOOL_CALL_START')).toHaveLength(90);
  });

  it('replays a failed batch byte-identical and advances the offset only on success', async () => {
    let calls = 0;
    server.on('/agent-runs/123/events', (_request, response) => {
      calls += 1;
      if (calls === 1) return respondJson(response, 500, { error: 'boom' });
      respondJson(response, 200, { ok: true });
    });
    const intake = makeIntake(server, { flushIntervalMs: 15 });
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Partial answer', at: 2 });
    await intake.report(task, OUTCOME);

    // The transient 500 never fails the run: the result is reported.
    expect(resultBody(server)['status']).toBe('success');
    const requests = eventRequests(server);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    // The failed batch is kept and replayed byte-identical: same body, same
    // offset, same fence.
    expect(requests[1]!.body).toBe(requests[0]!.body);
    const first = requests[0]!.json() as Record<string, unknown>;
    expect(first['offset']).toBe(0);
    expect(first['attempt']).toBe(2);
    // After the replay succeeds, later batches continue from its offset.
    let sent = 0;
    for (const request of requests.slice(1)) {
      const body = request.json() as Record<string, unknown>;
      expect(body['offset']).toBe(sent);
      sent += (body['events'] as unknown[]).length;
    }
    expect(sent).toBeGreaterThan(0);
  });

  it('disables the trace for the run on 404 without failing the run', async () => {
    server.on('/agent-runs/123/events', (_request, response) => respondJson(response, 404, { error: 'no route' }));
    server.on('/agent-runs/123/heartbeat', (_request, response) => respondJson(response, 200, { canceled: false }));
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, { type: 'message', text: 'Working', at: 1 });
    await intake.progress(task, { type: 'message', text: ' more', at: 2 });
    await intake.report(task, OUTCOME);

    // One attempt, then the trace is off for the rest of the run.
    expect(eventRequests(server)).toHaveLength(1);
    const result = resultBody(server);
    expect(result['status']).toBe('success');
    expect(String(result['output'])).toContain('Working more');
    await expect(intake.heartbeat(task)).resolves.toEqual({ canceled: false });
  });

  it('ends a failed run with RUN_ERROR and the partial text, never RUN_FINISHED', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Partial ', at: 2 });
    await intake.report(task, {
      status: 'failed',
      summary: 'failed halfway',
      checks: [],
      prs: [],
      commits: [],
      error: 'agent crashed',
    });

    const body = eventBodies(server)[0]!;
    const types = eventTypes(body);
    expect(types).toContain('TEXT_MESSAGE_CONTENT');
    const content = (body['events'] as Array<Record<string, unknown>>).find(
      (event) => event['type'] === 'TEXT_MESSAGE_CONTENT',
    );
    expect(content!['delta']).toBe('Partial ');
    expect(types[types.length - 1]).toBe('RUN_ERROR');
    expect(types).not.toContain('RUN_FINISHED');
    const error = (body['events'] as Array<Record<string, unknown>>).find(
      (event) => event['type'] === 'RUN_ERROR',
    );
    expect(error!['message']).toBe('agent crashed');

    const result = resultBody(server);
    expect(result['status']).toBe('failed');
    expect(result['error']).toBe('agent crashed');
  });

  it('emits the final answer as a text message when the agent streamed nothing', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.report(task, {
      ...OUTCOME,
      summary: 'The agent finished via its result file.',
    });

    const body = eventBodies(server)[0]!;
    expect(eventTypes(body)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);
    const content = (body['events'] as Array<Record<string, unknown>>).find(
      (event) => event['type'] === 'TEXT_MESSAGE_CONTENT',
    );
    expect(content!['delta']).toBe('The agent finished via its result file.');
  });

  it('captures usage_update totals into the result body', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    // Standard ACP usage: context tokens, no explicit input/output counts.
    await intake.progress(task, {
      type: 'usage',
      data: { sessionUpdate: 'usage_update', used: 1000, size: 200_000 },
      at: 1,
    });
    // An agent that reports true totals wins (last update wins).
    await intake.progress(task, {
      type: 'usage',
      data: { sessionUpdate: 'usage_update', inputTokens: 5, outputTokens: 7 },
      at: 2,
    });
    await intake.report(task, OUTCOME);

    expect(resultBody(server)['usage']).toEqual({ inputTokens: 5, outputTokens: 7 });
  });

  it('maps ACP context usage to input tokens when no explicit totals arrive', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, {
      type: 'usage',
      data: { sessionUpdate: 'usage_update', used: 1000, size: 200_000 },
      at: 1,
    });
    await intake.report(task, OUTCOME);
    expect(resultBody(server)['usage']).toEqual({ inputTokens: 1000, outputTokens: 0 });
  });

  it('drops a non-UUID session id but keeps the trace flowing', async () => {
    const intake = makeIntake(server);
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'fake-sess-1' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Working', at: 2 });
    await intake.report(task, OUTCOME);

    // The server's /events contract only accepts UUID session ids; a
    // free-form id is left off instead of failing the whole batch.
    const bodies = eventBodies(server);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!['sessionId']).toBeUndefined();
    expect(eventTypes(bodies[0]!)).toContain('RUN_FINISHED');
    expect(resultBody(server)['status']).toBe('success');
  });

  it('flushes batches on the timer during the run', async () => {
    const intake = makeIntake(server, { flushIntervalMs: 10 });
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Working', at: 2 });
    // No report yet: the flush timer alone must push the batch out.
    await waitFor(() => eventRequests(server).length >= 1);
    const body = eventBodies(server)[0]!;
    expect(body['offset']).toBe(0);
    expect(eventTypes(body)).toContain('TEXT_MESSAGE_CONTENT');
  });

  it('stops the trace and notifies the scheduler when the server closes the run', async () => {
    server.on('/agent-runs/123/events', (_request, response) => respondJson(response, 200, { canceled: true }));
    const closed: string[] = [];
    const intake = makeIntake(server, {
      flushIntervalMs: 10,
      onServerClose: (task) => closed.push(task.runId),
    });
    const task = await claim(intake);

    await intake.progress(task, { type: 'status', data: { sessionId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d' }, at: 1 });
    await intake.progress(task, { type: 'message', text: 'Working', at: 2 });
    await waitFor(() => closed.length === 1);
    expect(closed).toEqual(['q-work-123~2']);
    expect(eventRequests(server)).toHaveLength(1);

    // Nothing after the server closed the run.
    await intake.progress(task, { type: 'message', text: ' more', at: 3 });
    await delay(30);
    expect(eventRequests(server)).toHaveLength(1);
    await intake.report(task, OUTCOME);
    expect(eventRequests(server)).toHaveLength(1);
    expect(resultBody(server)['status']).toBe('success');
  });
});
