import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import type { RunOutcome, RunTask } from '../../src/backends/types.js';
import { QueueIntake } from '../../src/tracker/queue.js';
import { FakeQueueServer, respondJson } from './server.js';

const API_KEY = 'test-queue-api-key';
/** Disables the time-based flush; batches flush at explicit triggers only. */
const NO_TIMER = 3_600_000;

/** A configured agent.env value the agent must never leak to the server. */
const AGENT_ENV_SECRET = 'split-secret-value-9f2a';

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

function makeIntake(server: FakeQueueServer, secrets: string[]): QueueIntake {
  return new QueueIntake(
    {
      instanceName: 'work',
      projectRef: 'APP',
      baseUrl: server.baseUrl,
      apiKey: API_KEY,
      project: 'APP',
      secrets,
    },
    { flushIntervalMs: NO_TIMER, retry: { maxRetries: 5, baseDelayMs: 5, maxDelayMs: 20, jitter: false } },
  );
}

async function claim(intake: QueueIntake): Promise<RunTask> {
  const task = await intake.next(new AbortController().signal);
  expect(task).not.toBeNull();
  return task!;
}

function eventBodies(server: FakeQueueServer): Array<Record<string, unknown>> {
  return server.requests
    .filter((request) => request.path === '/agent-runs/123/events')
    .map((request) => request.json() as Record<string, unknown>);
}

function deltas(server: FakeQueueServer): string[] {
  return eventBodies(server)
    .flatMap((body) => body['events'] as Array<Record<string, unknown>>)
    .filter((event) => event['type'] === 'TEXT_MESSAGE_CONTENT')
    .map((event) => String(event['delta']));
}

describe('QueueIntake server-bound redaction', () => {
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

  it('never streams a secret, including one split across two chunks', async () => {
    const intake = makeIntake(server, [AGENT_ENV_SECRET]);
    const task = await claim(intake);

    // The secret arrives split across two message chunks.
    await intake.progress(task, { type: 'message', text: 'Answer: split-', at: 1 });
    await intake.progress(task, { type: 'message', text: 'secret-value-9f2a done.', at: 2 });
    // And once whole inside a tool call's arguments.
    await intake.progress(task, {
      type: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Bash command',
      data: { arguments: `echo ${AGENT_ENV_SECRET}` },
      at: 3,
    });
    await intake.report(task, OUTCOME);

    // No POST body ever contains the full secret.
    for (const request of server.requests) {
      expect(request.body).not.toContain(AGENT_ENV_SECRET);
    }
    // Reassembling the streamed deltas still never yields the secret: the
    // partial prefix was held back and the completed match was redacted.
    expect(deltas(server).join('')).toBe('Answer: [REDACTED] done.');
    // The tool arguments were redacted too.
    const args = eventBodies(server)
      .flatMap((body) => body['events'] as Array<Record<string, unknown>>)
      .find((event) => event['type'] === 'TOOL_CALL_ARGS');
    expect(String(args?.['delta'])).not.toContain(AGENT_ENV_SECRET);

    // The result output carries the joined answer, redacted as a whole.
    const result = server.requests.find((request) => request.path === '/agent-runs/123/result');
    expect(result?.body).not.toContain(AGENT_ENV_SECRET);
    expect(String(result?.body)).toContain('[REDACTED]');
  });

  it('streams benign text unchanged when no secret is configured', async () => {
    const intake = makeIntake(server, []);
    const task = await claim(intake);

    await intake.progress(task, { type: 'message', text: 'Hello ', at: 1 });
    await intake.progress(task, { type: 'message', text: 'world', at: 2 });
    await intake.report(task, OUTCOME);

    expect(deltas(server).join('')).toBe('Hello world');
    expect(String(server.requests.find((request) => request.path === '/agent-runs/123/result')?.body)).toContain(
      'Hello world',
    );
  });

  it('redacts a secret that is split across two pieces of a command output', async () => {
    const intake = makeIntake(server, [AGENT_ENV_SECRET]);
    const task = await claim(intake);
    const piece = (data: string, status?: string) =>
      intake.progress(task, { type: 'tool_result', toolCallId: 't9', ...(status ? { status } : {}), data: { _meta: { terminal_output_delta: { data } } }, at: 1 });
    await intake.progress(task, { type: 'tool_call', toolCallId: 't9', title: 'env', at: 1 });
    await piece(`KEY=${AGENT_ENV_SECRET.slice(0, 9)}`);
    await piece(`${AGENT_ENV_SECRET.slice(9)} end`, 'completed');
    await intake.report(task, { status: 'success', summary: 'done', checks: [], prs: [], commits: [] });
    const sent = server.requests.filter((request) => request.path === '/agent-runs/123/events').map((request) => request.body).join('');
    expect(sent).toContain('KEY=[REDACTED] end');
    expect(sent).not.toContain(AGENT_ENV_SECRET);
  });

  // Another config value or a pattern matches inside a piece: the joined text must be redacted as it came.
  it.each([
    ['a config value inside the key', 'K=', ' end'],
    ['a pattern in front of it', '{"name":"Authorization","value":"Bearer ', '"}'],
  ])('redacts a key split across two pieces with %s', async (_name, before, after) => {
    const key = 'sekret-dev-012345678-abcdefghij-01234567';
    const intake = makeIntake(server, [key, 'dev']);
    const task = await claim(intake);
    await intake.progress(task, { type: 'tool_call', toolCallId: 't8', title: 'env', at: 1 });
    for (const [data, status] of [[`${before}${key.slice(0, 20)}`, undefined], [`${key.slice(20)}${after}`, 'completed']]) {
      await intake.progress(task, { type: 'tool_result', toolCallId: 't8', ...(status ? { status } : {}), data: { _meta: { terminal_output_delta: { data } } }, at: 1 });
    }
    await intake.report(task, { status: 'success', summary: 'done', checks: [], prs: [], commits: [] });
    const sent = server.requests.filter((request) => request.path === '/agent-runs/123/events').map((request) => request.body).join('');
    expect(sent).toContain('[REDACTED]');
    for (const part of ['sekret', 'abcdefghij', '01234567']) expect(sent).not.toContain(part);
  });

  it.each(['text', 'content', 'data', 'tool', 'output', 'meta', 'status'])('keeps a tool result when a config value is the word %s', async (word) => {
    const intake = makeIntake(server, [word]);
    const task = await claim(intake);
    await intake.progress(task, { type: 'tool_call', toolCallId: 'i1', title: 'ls', at: 1 });
    await intake.progress(task, { type: 'tool_result', toolCallId: 'i1', status: 'completed', data: { content: [{ type: 'content', content: { type: 'text', text: 'LISTING' } }] }, at: 1 });
    await intake.report(task, { status: 'success', summary: 'done', checks: [], prs: [], commits: [] });
    const sent = server.requests.filter((request) => request.path === '/agent-runs/123/events').map((request) => request.body).join('');
    expect(sent).toContain('LISTING');
  });

  it.each<[string, unknown, string]>([
    ['code that looks like a secret', { code: 'const token = "abc";' }, '{"code":"const token = \\"abc\\";"}'],
    ['a boolean equal to a config value', { run_in_background: true }, '{"run_in_background":true}'],
    ['a number holding a config value', { timeout: 120_000 }, '{"timeout":120000}'],
    ['text after a secret', { code: 'password=hunter2hunter2\nnext line' }, 'next line'],
    ['a secret as a key', { 'pa"ss\\word-123': 1 }, '{"[REDACTED]":1}'],
    ['a plain string', 'run pa"ss\\word-123 now', 'run [REDACTED] now'],
  ])('sends tool arguments whole and redacted: %s', async (_name, rawInput, expected) => {
    const intake = makeIntake(server, ['true', '120', 'pa"ss\\word-123']);
    const task = await claim(intake);
    await intake.progress(task, { type: 'tool_call', toolCallId: 'a1', title: 'x', data: { rawInput }, at: 1 });
    await intake.report(task, { status: 'success', summary: 'done', checks: [], prs: [], commits: [] });
    const events = server.requests
      .filter((request) => request.path === '/agent-runs/123/events')
      .flatMap((request) => (request.json() as { events: Array<Record<string, string>> }).events);
    const args = events.filter((event) => event['type'] === 'TOOL_CALL_ARGS').map((event) => event['delta']).join('');
    expect(args).toContain(expected);
    if (typeof rawInput !== 'string') JSON.parse(args);
  });

  it('sends a held call on usage, with the arguments it had then', async () => {
    const intake = makeIntake(server, []);
    const task = await claim(intake);
    await intake.progress(task, { type: 'tool_call', toolCallId: 'h1', title: 'Terminal', status: 'pending', data: { rawInput: {} }, at: 1 });
    await intake.progress(task, { type: 'tool_result', toolCallId: 'h1', data: { rawInput: { command: 'sleep 600' } }, at: 1 });
    await intake.progress(task, { type: 'usage', data: { used: 1, size: 2 }, at: 1 });
    await intake.progress(task, { type: 'tool_result', toolCallId: 'h1', status: 'completed', data: { rawInput: { command: 'later' } }, at: 1 });
    await intake.report(task, { status: 'success', summary: 'done', checks: [], prs: [], commits: [] });
    const sent = server.requests.filter((request) => request.path === '/agent-runs/123/events').map((request) => request.body).join('');
    expect(sent).toContain('sleep 600');
    expect(sent).not.toContain('later');
  });

  it('opens no stream for usage alone', async () => {
    const intake = makeIntake(server, []);
    const task = await claim(intake);
    await intake.progress(task, { type: 'usage', data: { used: 1, size: 2 }, at: 1 });
    const state = (intake as unknown as { runs: Map<string, { stream: unknown }> }).runs.get(task.runId);
    expect(state?.stream ?? null).toBeNull();
  });
});
