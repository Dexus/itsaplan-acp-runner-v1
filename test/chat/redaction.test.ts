import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { ChatIntake } from '../../src/tracker/chat.js';
import { FakeChatServer, respondJson } from './server.js';

const API_KEY = 'test-chat-api-key';
/** Disables the time-based flush; batches flush at explicit triggers only. */
const NO_TIMER = 3_600_000;

/** A configured agent.env value the agent must never leak to the server. */
const AGENT_ENV_SECRET = 'split-secret-value-9f2a';

function makeIntake(server: FakeChatServer, ledger: Ledger, secrets: string[]): ChatIntake {
  return new ChatIntake(
    {
      instanceName: 'work',
      projectRef: 'work/APP',
      baseUrl: server.baseUrl,
      apiKey: API_KEY,
      project: 'APP',
      secrets,
    },
    { agent: 'claude', sessions: ledger.chatThreads, flushIntervalMs: NO_TIMER },
  );
}

describe('ChatIntake server-bound redaction', () => {
  let server: FakeChatServer;
  let ledger: Ledger;

  beforeEach(async () => {
    server = new FakeChatServer();
    await server.start();
    ledger = new Ledger(':memory:');
    server.on('/agent-chats/claim', (_request, response) =>
      respondJson(response, 200, { message: { id: 501, threadId: 'thread-1', prompt: 'hi', sessionId: null } }),
    );
    server.on('/agent-chats/501/events', (_request, response) => respondJson(response, 200, { canceled: false }));
    server.on('/agent-chats/501/result', (_request, response) => respondJson(response, 200, { ok: true }));
  });

  afterEach(async () => {
    await server.stop();
    ledger.close();
  });

  it('never streams a secret, including one split across two chunks', async () => {
    const intake = makeIntake(server, ledger, [AGENT_ENV_SECRET]);
    const task = (await intake.next(new AbortController().signal))!;

    // The secret arrives split across two message chunks.
    await intake.progress(task, { type: 'message', text: 'Answer: split-', at: 1 });
    await intake.progress(task, { type: 'message', text: 'secret-value-9f2a done.', at: 2 });
    // And once whole inside a tool result.
    await intake.progress(task, {
      type: 'tool_result',
      toolCallId: 'tool-1',
      data: { content: `used ${AGENT_ENV_SECRET}` },
      at: 3,
    });
    await intake.report(task, {
      status: 'success',
      summary: 'done',
      checks: [],
      prs: [],
      commits: [],
      sessionId: 'acp-s1',
    });

    // No POST body ever contains the full secret, and reassembling the
    // streamed deltas never yields it either.
    for (const request of server.requests) {
      expect(request.body).not.toContain(AGENT_ENV_SECRET);
    }
    const deltas = server.requests
      .filter((request) => request.path === '/agent-chats/501/events')
      .flatMap((request) => (request.json() as { events: Array<Record<string, unknown>> })['events'])
      .filter((event) => event['type'] === 'TEXT_MESSAGE_CONTENT')
      .map((event) => String(event['delta']));
    expect(deltas.join('')).toBe('Answer: [REDACTED] done.');

    // The tool result content was redacted too.
    const toolResults = server.requests
      .filter((request) => request.path === '/agent-chats/501/events')
      .flatMap((request) => (request.json() as { events: Array<Record<string, unknown>> })['events'])
      .filter((event) => event['type'] === 'TOOL_CALL_RESULT');
    expect(toolResults.length).toBeGreaterThan(0);
    for (const result of toolResults) {
      expect(String(result['content'])).not.toContain(AGENT_ENV_SECRET);
    }
  });

  it('redacts agent usage metadata in the final result', async () => {
    const intake = makeIntake(server, ledger, [AGENT_ENV_SECRET]);
    const task = (await intake.next(new AbortController().signal))!;
    await intake.progress(task, { type: 'usage', data: { model: 'x', note: AGENT_ENV_SECRET }, at: 1 });
    await intake.report(task, {
      status: 'success',
      summary: 'done',
      checks: [],
      prs: [],
      commits: [],
      sessionId: 'acp-s1',
    });
    const result = server.requests.find((request) => request.path === '/agent-chats/501/result');
    expect(result).toBeDefined();
    expect(result!.body).toContain('[REDACTED]');
    expect(result!.body).not.toContain(AGENT_ENV_SECRET);
  });

  it('streams benign text unchanged when no secret is configured', async () => {
    const intake = makeIntake(server, ledger, []);
    const task = (await intake.next(new AbortController().signal))!;

    await intake.progress(task, { type: 'message', text: 'Hello ', at: 1 });
    await intake.progress(task, { type: 'message', text: 'world', at: 2 });
    await intake.report(task, { status: 'success', summary: '', checks: [], prs: [], commits: [] });

    const deltas = server.requests
      .filter((request) => request.path === '/agent-chats/501/events')
      .flatMap((request) => (request.json() as { events: Array<Record<string, unknown>> })['events'])
      .filter((event) => event['type'] === 'TEXT_MESSAGE_CONTENT')
      .map((event) => String(event['delta']));
    expect(deltas.join('')).toBe('Hello world');
  });
});
