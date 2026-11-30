import { afterEach, beforeEach, describe, expect, it, vi } from 'bun:test';
import type { Backend, BackendRunInput, RunEvent, RunOutcome, RunTask } from '../../src/backends/types.js';
import { Ledger } from '../../src/ledger/db.js';
import { ChatIntake, type ChatIntakeOptions } from '../../src/tracker/chat.js';
import { rejection } from '../fixtures/assertions.js';
import { FakeChatServer, respondJson } from './server.js';

const API_KEY = 'test-chat-api-key';
/** Disables the time-based flush; batches flush at explicit triggers only. */
const NO_TIMER = 3_600_000;

const WORKSPACE = { path: '/tmp/worktree', branch: 'itsaplan/APP-1', base: 'main', created: true, pushed: false };

type Behavior = (input: BackendRunInput, emit: (event: RunEvent) => void) => Promise<RunOutcome>;

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const startedAt = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - startedAt > timeoutMs) throw new Error('waitFor timeout');
    await delay(25);
  }
}

/**
 * Bun has no `advanceTimersByTimeAsync`: advance fake timers in 10ms steps,
 * yielding to real `setImmediate` so pending microtasks settle between steps,
 * stopping early once `condition` holds or after a fixed number of rounds.
 */
async function advanceTimers(ms: number, condition?: () => boolean): Promise<void> {
  const rounds = Math.max(1, Math.ceil(ms / 10));
  for (let round = 0; round < rounds; round += 1) {
    vi.advanceTimersByTime(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (condition?.()) return;
  }
}

/** Fake execution backend: records its input and runs a scripted behavior. */
class FakeBackend implements Backend {
  readonly name = 'fake';
  readonly inputs: BackendRunInput[] = [];

  constructor(private readonly behavior: Behavior) {}

  async run(input: BackendRunInput): Promise<RunOutcome> {
    this.inputs.push(input);
    return this.behavior(input, input.onEvent);
  }
}

/** Successful run that resumes `priorSessionId` or starts a new session. */
function okBehavior(newSession: string): Behavior {
  return async (input, emit) => {
    emit({ type: 'message', text: 'Working on it.', at: 1 });
    emit({ type: 'tool_call', toolCallId: 't1', title: 'Read file', data: { arguments: '{"path":"a.ts"}' }, at: 2 });
    emit({ type: 'tool_result', toolCallId: 't1', status: 'completed', data: 'file text', at: 3 });
    emit({ type: 'message', text: 'All done.', at: 4 });
    emit({ type: 'usage', data: { inputTokens: 12, outputTokens: 34 }, at: 5 });
    return {
      status: 'success',
      summary: 'did the work',
      checks: [],
      prs: [],
      commits: [],
      sessionId: input.priorSessionId ?? newSession,
    };
  };
}

/** Failed run that surfaces an error event and a failed outcome. */
function failBehavior(errorMessage: string): Behavior {
  return async (_input, emit) => {
    emit({ type: 'message', text: 'Trying.', at: 1 });
    emit({ type: 'error', text: errorMessage, at: 2 });
    return {
      status: 'failed',
      summary: 'failed',
      checks: [],
      prs: [],
      commits: [],
      error: errorMessage,
    };
  };
}

/** Emits one message, then waits for the abort signal (stopped runs). */
function hangBehavior(): Behavior {
  return async (input, emit) => {
    emit({ type: 'message', text: 'Starting.', at: 1 });
    await new Promise<void>((resolve) => {
      if (input.signal.aborted) {
        resolve();
        return;
      }
      input.signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return { status: 'canceled', summary: 'canceled', checks: [], prs: [], commits: [] };
  };
}

function chatMessage(id: number, threadId: string, prompt: string, sessionId: string | null): unknown {
  return { message: { id, threadId, prompt, systemPrompt: 'Be terse.', sessionId } };
}

function makeIntake(
  server: FakeChatServer,
  ledger: Ledger,
  options: ChatIntakeOptions = {},
): ChatIntake {
  return new ChatIntake(
    {
      instanceName: 'work',
      projectRef: 'work/APP',
      baseUrl: server.baseUrl,
      apiKey: API_KEY,
      project: 'APP',
    },
    {
      agent: 'claude',
      sessions: ledger.chatThreads,
      flushIntervalMs: NO_TIMER,
      retry: { maxRetries: 5, baseDelayMs: 5, maxDelayMs: 20, jitter: false },
      ...options,
    },
  );
}

/**
 * Minimal scheduler simulation: run the backend against the claimed task,
 * feed its events to the intake, optionally heartbeat, and let the caller
 * report. Aborts flow from the intake's `onServerClose` callback.
 */
async function drive(
  intake: ChatIntake,
  backend: FakeBackend,
  task: RunTask,
  controller: AbortController,
  options: { heartbeatMs?: number } = {},
): Promise<RunOutcome> {
  const runPromise = backend.run({
    task,
    workspace: WORKSPACE,
    priorSessionId: task.chat?.sessionId ?? undefined,
    signal: controller.signal,
    onEvent: (event) => {
      void intake.progress(task, event);
    },
  });
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  if (options.heartbeatMs !== undefined) {
    heartbeat = setInterval(() => {
      void intake
        .heartbeat(task)
        .then((result) => {
          if (result.canceled && !controller.signal.aborted) {
            controller.abort(new Error('chat answer canceled'));
          }
        })
        .catch(() => {});
    }, options.heartbeatMs);
  }
  const outcome = await runPromise;
  if (heartbeat !== undefined) clearInterval(heartbeat);
  return outcome;
}

function eventsBodies(server: FakeChatServer, id: number): Array<Record<string, unknown>> {
  return server.requests
    .filter((request) => request.path === `/agent-chats/${id}/events`)
    .map((request) => request.json() as Record<string, unknown>);
}

function eventsBodyAt(server: FakeChatServer, id: number, index = 0): Record<string, unknown> {
  return server.at(`/agent-chats/${id}/events`, index).json() as Record<string, unknown>;
}

function eventTypes(body: Record<string, unknown>): string[] {
  return (body['events'] as Array<{ type: string }>).map((event) => event.type);
}

describe('ChatIntake', () => {
  let server: FakeChatServer;
  let ledger: Ledger;

  beforeEach(async () => {
    server = new FakeChatServer();
    await server.start();
    ledger = new Ledger(':memory:');
  });

  afterEach(async () => {
    await server.stop();
    ledger.close();
  });

  it('keeps equal thread ids and agent names isolated between instances', async () => {
    server.on('/agent-chats/claim', (_request, response) => respondJson(response, 200, chatMessage(81, 'shared-thread', 'hello', null)));
    server.on('/agent-chats/81/events', (_request, response) => respondJson(response, 200, {}));
    server.on('/agent-chats/81/result', (_request, response) => respondJson(response, 200, {}));
    const work = makeIntake(server, ledger);
    const personal = new ChatIntake({ instanceName: 'personal', projectRef: 'personal/APP',
      baseUrl: server.baseUrl, apiKey: API_KEY, project: 'APP' },
    { agent: 'claude', sessions: ledger.chatThreads, flushIntervalMs: NO_TIMER });
    const workTask = (await work.next(new AbortController().signal))!;
    const outcome: RunOutcome = { status: 'success', summary: 'done', checks: [], prs: [], commits: [], sessionId: 'work-session' };
    await work.report(workTask, outcome);
    await work.release(workTask);
    const personalTask = (await personal.next(new AbortController().signal))!;
    expect(personalTask.chat).toEqual({ threadId: 'shared-thread', sessionId: null });
    await personal.report(personalTask, { ...outcome, sessionId: 'personal-session' });
    await personal.release(personalTask);
    const next = (await work.next(new AbortController().signal))!;
    expect(next.chat?.sessionId).toBe('work-session');
    expect(ledger.chatThreads.get('personal', 'shared-thread')?.acpSessionId).toBe('personal-session');
    const events = server.requests.filter((request) => request.path.endsWith('/events')).flatMap((request) =>
      (request.json() as { events: Array<{ threadId?: string }> }).events);
    expect(events.filter((event) => event.threadId !== undefined).every((event) => event.threadId === 'shared-thread')).toBe(true);
    await work.release(next);
  });

  it('abandons an already in-flight stalled trace and still posts the result', async () => {
    server.on('/agent-chats/claim', (_request, response) => respondJson(response, 200, chatMessage(82, 'thread', 'hello', null)));
    let traceClosed = false;
    server.on('/agent-chats/82/events', (_request, response) => {
      response.on('close', () => { traceClosed = true; });
    });
    server.on('/agent-chats/82/result', (_request, response) => respondJson(response, 200, {}));
    const intake = makeIntake(server, ledger, { flushIntervalMs: 10 });
    const task = (await intake.next(new AbortController().signal))!;
    try {
      await intake.progress(task, { type: 'message', text: 'finished', at: 1 });
      await waitFor(() => server.count('/agent-chats/82/events') > 0);
      await intake.report(task, { status: 'success', summary: 'finished', checks: [], prs: [], commits: [] });
      expect(server.last('/agent-chats/82/result').json()).toMatchObject({ status: 'success' });
      await waitFor(() => traceClosed);
    } finally {
      await intake.release(task);
    }
  }, 5_000);

  it('answers a first message end to end and reports the session id once', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(501, 'thread-1', 'Summarize the repo', null)),
    );
    server.on('/agent-chats/501/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/501/heartbeat', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/501/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    expect(task).toEqual({
      // Local id: namespaced by source and instance, never the raw server id.
      runId: 'c-work-501',
      serverId: '501',
      source: 'chat',
      instanceName: 'work',
      projectRef: 'work/APP',
      prompt: 'Summarize the repo',
      systemPrompt: 'Be terse.',
      trigger: 'chat',
      chat: { threadId: 'thread-1', sessionId: null },
    });
    const claim = server.requests[0]!;
    expect(claim.method).toBe('POST');
    expect(claim.headers['x-api-key']).toBe(API_KEY);

    const backend = new FakeBackend(okBehavior('acp-s1'));
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    // One events request carries the whole AG-UI run, with the session id.
    expect(server.count('/agent-chats/501/events')).toBe(1);
    const eventsBody = eventsBodyAt(server, 501);
    expect(eventsBody['sessionId']).toBe('acp-s1');
    expect(eventTypes(eventsBody)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'TOOL_CALL_RESULT',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_FINISHED',
    ]);

    // Result: success with the captured usage, after the events flush.
    const resultBody = server.last('/agent-chats/501/result').json() as Record<string, unknown>;
    expect(resultBody).toEqual({ status: 'success', usage: { inputTokens: 12, outputTokens: 34 } });
    const eventsIndex = server.requests.findIndex((request) => request.path === '/agent-chats/501/events');
    const resultIndex = server.requests.findIndex((request) => request.path === '/agent-chats/501/result');
    expect(eventsIndex).toBeLessThan(resultIndex);

    // The session is persisted for the thread under this agent.
    expect(ledger.chatThreads.get('work', 'thread-1')).toMatchObject({ acpSessionId: 'acp-s1', agent: 'claude' });

    await intake.release(task!);
    expect(server.requests.filter((request) => request.path.startsWith('/agent-chats/501'))).toHaveLength(2);
  });

  it('passes the stored session to the backend on the next message without re-reporting it', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(502, 'thread-1', 'And now?', 'acp-s1')),
    );
    server.on('/agent-chats/502/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/502/result', (_request, response) => respondJson(response, 200, { ok: true }));
    ledger.chatThreads.set('work', 'thread-1', 'acp-s1', 'claude');

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);
    expect(task?.chat).toEqual({ threadId: 'thread-1', sessionId: 'acp-s1' });

    const backend = new FakeBackend(okBehavior('acp-s2'));
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    expect(backend.inputs[0]!.priorSessionId).toBe('acp-s1');
    expect(server.last('/agent-chats/502/result').json()).toMatchObject({ status: 'success' });
    for (const body of eventsBodies(server, 502)) {
      expect(body['sessionId']).toBeUndefined();
    }
    expect(ledger.chatThreads.get('work', 'thread-1')!.acpSessionId).toBe('acp-s1');
  });

  it('persists and reports a fresh session when resuming failed', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(701, 'thread-7', 'hi again', 'acp-old')),
    );
    server.on('/agent-chats/701/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/701/result', (_request, response) => respondJson(response, 200, { ok: true }));
    ledger.chatThreads.set('work', 'thread-7', 'acp-old', 'claude');

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);
    expect(task?.chat?.sessionId).toBe('acp-old');

    // The backend could not load the stored session and started a new one.
    const backend = new FakeBackend(async (_input, emit) => {
      emit({ type: 'message', text: 'Fresh start.', at: 1 });
      return { status: 'success', summary: '', checks: [], prs: [], commits: [], sessionId: 'acp-new' };
    });
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    expect(ledger.chatThreads.get('work', 'thread-7')!.acpSessionId).toBe('acp-new');
    const eventsBody = eventsBodyAt(server, 701);
    expect(eventsBody['sessionId']).toBe('acp-new');
    expect(server.last('/agent-chats/701/result').json()).toMatchObject({ status: 'success' });
  });

  it('never shares a stored session across agents', async () => {
    server.on('/agent-chats/claim', (_request, response) => {
      respondJson(response, 200, chatMessage(151, 'thread-15', 'hello', null));
    });
    ledger.chatThreads.set('work', 'thread-15', 'acp-x', 'claude');

    const claudeIntake = makeIntake(server, ledger);
    const first = await claudeIntake.next(new AbortController().signal);
    expect(first?.chat?.sessionId).toBe('acp-x'); // store fallback, same agent

    const codexIntake = makeIntake(server, ledger, { agent: 'codex' });
    const second = await codexIntake.next(new AbortController().signal);
    expect(second?.chat?.sessionId).toBeNull(); // store fallback refused for another agent
  });

  it('lets the server binding win over the stored session', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(161, 'thread-16', 'hello', 'acp-server')),
    );
    ledger.chatThreads.set('work', 'thread-16', 'acp-stored', 'claude');

    const intake = makeIntake(server, ledger);
    const task = await intake.next(new AbortController().signal);
    expect(task?.chat?.sessionId).toBe('acp-server'); // the claim's binding wins
  });

  it('stops on a heartbeat cancel: backend aborted, no events, no result', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(801, 'thread-8', 'stop me', null)),
    );
    server.on('/agent-chats/801/heartbeat', (_request, response) => respondJson(response, 200, { canceled: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(hangBehavior());
    const outcome = await drive(intake, backend, task!, controller, { heartbeatMs: 15 });

    expect(outcome.status).toBe('canceled');
    expect(backend.inputs[0]!.signal.aborted).toBe(true);
    await intake.report(task!, outcome);
    expect(server.count('/agent-chats/801/events')).toBe(0);
    expect(server.count('/agent-chats/801/result')).toBe(0);
    expect(server.count('/agent-chats/801/heartbeat')).toBeGreaterThanOrEqual(1);
  });

  it('stops on a canceled events response: backend aborted, no result after close', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(901, 'thread-9', 'stop me too', null)),
    );
    server.on('/agent-chats/901/events', (_request, response) => respondJson(response, 200, { canceled: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      flushIntervalMs: 20,
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(hangBehavior());
    const outcome = await drive(intake, backend, task!, controller);

    expect(outcome.status).toBe('canceled');
    expect(backend.inputs[0]!.signal.aborted).toBe(true);
    expect(server.count('/agent-chats/901/events')).toBe(1);
    await intake.report(task!, outcome);
    expect(server.count('/agent-chats/901/events')).toBe(1);
    expect(server.count('/agent-chats/901/result')).toBe(0);
  });

  it('reports RUN_ERROR and a failed result for a failed backend, with redacted errors', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(111, 'thread-11', 'do it', null)),
    );
    server.on('/agent-chats/111/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/111/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(failBehavior(`agent exploded with ${API_KEY}`));
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    const eventsBody = eventsBodyAt(server, 111);
    expect(eventTypes(eventsBody)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_ERROR',
    ]);
    const runError = (eventsBody['events'] as Array<{ type: string; message?: string }>).find(
      (event) => event.type === 'RUN_ERROR',
    );
    expect(runError?.message).toContain('[REDACTED]');
    expect(runError?.message).not.toContain(API_KEY);

    const resultBody = server.last('/agent-chats/111/result').json() as Record<string, unknown>;
    expect(resultBody['status']).toBe('failed');
    expect(String(resultBody['error'])).toContain('[REDACTED]');
    expect(String(resultBody['error'])).not.toContain(API_KEY);
    expect(resultBody['usage']).toBeUndefined();
  });

  it('splits more than 200 events across requests', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(121, 'thread-12', 'lots of tools', null)),
    );
    server.on('/agent-chats/121/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/121/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(async (_input, emit) => {
      for (let index = 0; index < 205; index += 1) {
        emit({ type: 'tool_result', toolCallId: `t${index}`, status: 'completed', data: `ok ${index}`, at: index });
      }
      emit({ type: 'message', text: 'Done.', at: 999 });
      return { status: 'success', summary: '', checks: [], prs: [], commits: [], sessionId: 'acp-s1' };
    });
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    const bodies = eventsBodies(server, 121);
    expect(bodies.map((body) => (body['events'] as unknown[]).length)).toEqual([200, 10]);
    const results = bodies
      .flatMap((body) => body['events'] as Array<{ type: string; toolCallId?: string }>)
      .filter((event) => event.type === 'TOOL_CALL_RESULT');
    expect(results).toHaveLength(205);
    expect(results[0]!.toolCallId).toBe('t0');
    expect(results[204]!.toolCallId).toBe('t204');
    expect(server.last('/agent-chats/121/result').json()).toMatchObject({ status: 'success' });
  });

  it('splits long chat text into 12k deltas', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(131, 'thread-13', 'say something long', null)),
    );
    server.on('/agent-chats/131/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/131/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(async (_input, emit) => {
      emit({ type: 'message', text: 'y'.repeat(30_000), at: 1 });
      return { status: 'success', summary: '', checks: [], prs: [], commits: [], sessionId: 'acp-s1' };
    });
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    const bodies = eventsBodies(server, 131);
    const contents = bodies
      .flatMap((body) => body['events'] as Array<{ type: string; delta?: string }>)
      .filter((event) => event.type === 'TEXT_MESSAGE_CONTENT');
    expect(contents.map((event) => event.delta!.length)).toEqual([12_000, 12_000, 6_000]);
    expect(contents.map((event) => event.delta).join('')).toBe('y'.repeat(30_000));
  });

  it('replays a failed events batch unchanged and still posts the result', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(141, 'thread-14', 'flaky stream', null)),
    );
    const acceptedEvents: unknown[] = [];
    let eventsCalls = 0;
    server.on('/agent-chats/141/events', (request, response) => {
      eventsCalls += 1;
      if (eventsCalls === 1) return respondJson(response, 500, { error: 'boom' });
      acceptedEvents.push(request.json());
      respondJson(response, 200, { canceled: false });
    });
    server.on('/agent-chats/141/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const controller = new AbortController();
    const intake = makeIntake(server, ledger, {
      flushIntervalMs: 20,
      onServerClose: () => controller.abort(new Error('chat answer closed')),
    });
    const task = await intake.next(new AbortController().signal);

    const backend = new FakeBackend(async (_input, emit) => {
      emit({ type: 'message', text: 'Part one.', at: 1 });
      // A late flush would merge both parts into one delta.
      await waitFor(() => acceptedEvents.length === 1);
      emit({ type: 'message', text: 'Part two.', at: 2 });
      return { status: 'success', summary: '', checks: [], prs: [], commits: [], sessionId: 'acp-s1' };
    });
    const outcome = await drive(intake, backend, task!, controller);
    await intake.report(task!, outcome);

    await waitFor(() => server.count('/agent-chats/141/events') >= 3 && server.count('/agent-chats/141/result') === 1);

    const eventRequests = server.requests.filter((request) => request.path === '/agent-chats/141/events');
    // The retry is byte-identical to the failed attempt.
    expect(eventRequests[1]!.body).toBe(eventRequests[0]!.body);
    // The server-accepted stream is complete and in order, with no gap from
    // the failed attempt.
    const contents = acceptedEvents
      .flatMap((body) => (body as Record<string, unknown>)['events'] as Array<{ type: string; delta?: string }>)
      .filter((event) => event.type === 'TEXT_MESSAGE_CONTENT')
      .map((event) => event.delta);
    expect(contents).toEqual(['Part one.', 'Part two.']);
    expect(server.last('/agent-chats/141/result').json()).toEqual({ status: 'success' });
  });

  it('returns null for empty and long-poll-empty claims, and retries a 500', async () => {
    let claims = 0;
    server.on('/agent-chats/claim', (_request, response) => {
      claims += 1;
      if (claims === 1) return respondJson(response, 500, { error: 'boom' });
      if (claims === 2) return respondJson(response, 204, undefined);
      if (claims === 3) return respondJson(response, 200, { message: null });
      return respondJson(response, 200, {});
    });

    const intake = makeIntake(server, ledger);
    const signal = new AbortController().signal;
    expect(await intake.next(signal)).toBeNull();
    expect(await intake.next(signal)).toBeNull();
    expect(await intake.next(signal)).toBeNull();
    expect(server.count('/agent-chats/claim')).toBe(4);
  });

  it('settles promptly when the claim is aborted mid long poll', async () => {
    let claimArrived: (() => void) | undefined;
    server.on('/agent-chats/claim', () => {
      claimArrived?.();
    });

    const intake = makeIntake(server, ledger);
    const controller = new AbortController();
    const promise = intake.next(controller.signal);
    await new Promise<void>((resolve) => {
      claimArrived = resolve;
    });

    const startedAt = Date.now();
    controller.abort();
    expect(await rejection(promise)).toMatchObject({ name: 'AbortError' });
    // Prompt-abort, not the 35s long-poll timeout: a generous bound that
    // still proves the claim did not hang until the server responded.
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('stops event retries when release closes the stream', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(161, 'thread-16', 'flaky stream', null)),
    );
    const postEvents = vi.fn<(...args: unknown[]) => Promise<Response>>(async () => Response.json({ error: 'boom' }, { status: 500 }));

    const intake = makeIntake(server, ledger, {
      flushIntervalMs: 20,
      fetch: ((input, init) => String(input).endsWith('/agent-chats/161/events')
        ? postEvents(input, init)
        : fetch(input, init)) as typeof fetch,
    });
    const task = (await intake.next(new AbortController().signal))!;

    vi.useFakeTimers();
    try {
      await intake.progress(task, { type: 'message', text: 'Part one.', at: 1 });
      // Settle each failed POST before advancing to the next flush timer.
      await advanceTimers(40, () => postEvents.mock.calls.length >= 2);
      expect(postEvents.mock.calls.length).toBeGreaterThanOrEqual(2);

      // Release closes the stream; no further POSTs may leave.
      await intake.release(task);
      const settled = postEvents.mock.calls.length;
      await advanceTimers(150);
      expect(postEvents).toHaveBeenCalledTimes(settled);
    } finally {
      await intake.release(task);
      vi.useRealTimers();
    }
  });

  it('disables the stream on a permanent 4xx events response', async () => {
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, chatMessage(171, 'thread-17', 'rejected stream', null)),
    );
    server.on('/agent-chats/171/events', (_request, response) =>
      respondJson(response, 400, { error: 'bad request' }),
    );
    server.on('/agent-chats/171/result', (_request, response) => respondJson(response, 200, { ok: true }));

    const intake = makeIntake(server, ledger, { flushIntervalMs: 20 });
    const task = (await intake.next(new AbortController().signal))!;

    await intake.progress(task, { type: 'message', text: 'Never lands.', at: 1 });
    await waitFor(() => server.count('/agent-chats/171/events') === 1);

    // The 400 disabled the stream for this run: no retries, later events
    // ignored — but the run itself still reports its result.
    await intake.progress(task, { type: 'message', text: 'Also ignored.', at: 2 });
    await delay(150);
    expect(server.count('/agent-chats/171/events')).toBe(1);

    await intake.report(task, {
      status: 'success',
      summary: 'done',
      checks: [],
      prs: [],
      commits: [],
      sessionId: 'acp-s1',
    });
    expect(server.last('/agent-chats/171/result').json()).toMatchObject({ status: 'success' });
    await intake.release(task);
  });
});
