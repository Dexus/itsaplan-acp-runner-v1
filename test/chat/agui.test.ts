import { describe, expect, it } from 'bun:test';
import { mapSessionUpdate } from '../../src/acp/updates.js';
import { AgUiStream, type AgUiBatch, type AgUiEvent, type AgUiSendOutcome } from '../../src/report/agui.js';

/** Disables the time-based flush; tests trigger flushes explicitly. */
const NO_TIMER = 3_600_000;

interface SendScript {
  /** Batches the fake server accepted. */
  batches: AgUiBatch[];
  /** Every attempted send, including failures and replays. */
  attempts: AgUiBatch[];
  /** How many upcoming sends should fail. */
  failures: number;
  /** Next send responds with `canceled: true`. */
  canceled: boolean;
  /** Times `onServerCancel` fired. */
  cancelNotifications: number;
}

function makeStream(options: { sessionId?: string | null; flushIntervalMs?: number } = {}): {
  stream: AgUiStream;
  script: SendScript;
} {
  const script: SendScript = {
    batches: [],
    attempts: [],
    failures: 0,
    canceled: false,
    cancelNotifications: 0,
  };
  const stream = new AgUiStream({
    threadId: 'thread-1',
    runId: 'run-1',
    sessionId: options.sessionId ?? null,
    flushIntervalMs: options.flushIntervalMs ?? NO_TIMER,
    send: async (batch): Promise<AgUiSendOutcome> => {
      script.attempts.push(JSON.parse(JSON.stringify(batch)) as AgUiBatch);
      if (script.failures > 0) {
        script.failures -= 1;
        throw new Error('send failed');
      }
      script.batches.push(batch);
      return { canceled: script.canceled ? true : undefined };
    },
    onServerCancel: () => {
      script.cancelNotifications += 1;
    },
  });
  return { stream, script };
}

function allEvents(script: SendScript): AgUiEvent[] {
  return script.batches.flatMap((batch) => batch.events);
}

function eventTypes(events: AgUiEvent[]): string[] {
  return events.map((event) => event.type);
}

type DeltaEvent = Extract<AgUiEvent, { type: 'TEXT_MESSAGE_CONTENT' }>;
type ArgsEvent = Extract<AgUiEvent, { type: 'TOOL_CALL_ARGS' }>;
type ResultEvent = Extract<AgUiEvent, { type: 'TOOL_CALL_RESULT' }>;
type RunErrorEvent = Extract<AgUiEvent, { type: 'RUN_ERROR' }>;

function deltasOf(events: AgUiEvent[]): string[] {
  return events
    .filter((event): event is DeltaEvent => event.type === 'TEXT_MESSAGE_CONTENT')
    .map((event) => event.delta);
}

function argsOf(events: AgUiEvent[]): string[] {
  return events.filter((event): event is ArgsEvent => event.type === 'TOOL_CALL_ARGS').map((event) => event.delta);
}

function resultsOf(events: AgUiEvent[]): ResultEvent[] {
  return events.filter((event): event is ResultEvent => event.type === 'TOOL_CALL_RESULT');
}

function errorsOf(events: AgUiEvent[]): RunErrorEvent[] {
  return events.filter((event): event is RunErrorEvent => event.type === 'RUN_ERROR');
}

describe('AgUiStream', () => {
  it('maps a text-only run with coalesced deltas and stable ids', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'message', text: 'Hello ', at: 1 });
    stream.push({ type: 'message', text: 'world', at: 2 });
    stream.finish('success');
    stream.finish('success'); // idempotent
    await stream.flush();

    expect(script.batches).toHaveLength(1);
    expect(script.batches[0]!.events).toEqual([
      { type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-1' },
      { type: 'TEXT_MESSAGE_START', messageId: 'run-1:m1', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'run-1:m1', delta: 'Hello world' },
      { type: 'TEXT_MESSAGE_END', messageId: 'run-1:m1' },
      { type: 'RUN_FINISHED', threadId: 'thread-1', runId: 'run-1' },
    ]);
  });

  it('preserves text before and after tool calls with fresh message ids', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'message', text: 'Let me check.', at: 1 });
    stream.push({
      type: 'tool_call',
      toolCallId: 't1',
      title: 'Read file',
      data: { arguments: '{"path":"a.ts"}' },
      at: 2,
    });
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'success', data: 'file text', at: 3 });
    stream.push({ type: 'message', text: 'Done.', at: 4 });
    stream.finish('success');
    await stream.flush();

    expect(script.batches).toHaveLength(1);
    expect(script.batches[0]!.events).toEqual([
      { type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-1' },
      { type: 'TEXT_MESSAGE_START', messageId: 'run-1:m1', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'run-1:m1', delta: 'Let me check.' },
      { type: 'TEXT_MESSAGE_END', messageId: 'run-1:m1' },
      { type: 'TOOL_CALL_START', toolCallId: 't1', toolCallName: 'Read file', parentMessageId: 'run-1:m1' },
      { type: 'TOOL_CALL_ARGS', toolCallId: 't1', delta: '{"path":"a.ts"}' },
      { type: 'TOOL_CALL_END', toolCallId: 't1' },
      { type: 'TOOL_CALL_RESULT', messageId: 'run-1:r1', toolCallId: 't1', content: 'file text' },
      { type: 'TEXT_MESSAGE_START', messageId: 'run-1:m2', role: 'assistant' },
      { type: 'TEXT_MESSAGE_CONTENT', messageId: 'run-1:m2', delta: 'Done.' },
      { type: 'TEXT_MESSAGE_END', messageId: 'run-1:m2' },
      { type: 'RUN_FINISHED', threadId: 'thread-1', runId: 'run-1' },
    ]);
  });

  it('never repeats TOOL_CALL_START/END for status updates', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'tool_call', toolCallId: 't1', title: 'A', data: { arguments: '{}' }, at: 1 });
    stream.push({ type: 'tool_call', toolCallId: 't1', title: 'A', status: 'success', at: 2 });
    stream.finish('success');
    await stream.flush();

    expect(eventTypes(script.batches[0]!.events)).toEqual([
      'RUN_STARTED',
      'TOOL_CALL_START',
      'TOOL_CALL_ARGS',
      'TOOL_CALL_END',
      'RUN_FINISHED',
    ]);
    // No text ever opened: the tool call hangs off the synthetic root.
    expect(script.batches[0]!.events[1]!).toMatchObject({ toolCallId: 't1', parentMessageId: 'run-1:root' });
  });

  it('maps ACP rawInput and nested content blocks to tool arguments', async () => {
    const { stream, script } = makeStream();
    stream.push({
      type: 'tool_call',
      toolCallId: 't1',
      title: 'Bash command: echo hello',
      // The shape the ACP fixture sends for a tool call.
      data: { rawInput: { command: 'echo hello' } },
      at: 1,
    });
    stream.push({
      type: 'tool_call',
      toolCallId: 't2',
      title: 'Edit file: a.ts',
      data: { rawInput: { content: [{ type: 'text', text: 'new body' }] } },
      at: 2,
    });
    stream.finish('success');
    await stream.flush();

    const argsFor = (toolCallId: string): string[] =>
      script.batches[0]!.events
        .filter((event): event is ArgsEvent => event.type === 'TOOL_CALL_ARGS' && event.toolCallId === toolCallId)
        .map((event) => event.delta);
    expect(argsFor('t1')).toEqual(['{"command":"echo hello"}']);
    expect(argsFor('t2')).toEqual(['new body']);
  });

  it('splits long text into deltas of at most 12,000 chars', async () => {
    const { stream, script } = makeStream();
    const text = `x${'a'.repeat(29_999)}`;
    stream.push({ type: 'message', text, at: 1 });
    await stream.flush();
    stream.finish('success');
    await stream.flush();

    const deltas = deltasOf(allEvents(script));
    expect(deltas.map((delta) => delta.length)).toEqual([12_000, 12_000, 6_000]);
    expect(deltas.join('')).toBe(text);
  });

  it('caps batches at 200 events per request', async () => {
    const { stream, script } = makeStream();
    for (let index = 0; index < 250; index += 1) {
      stream.push({ type: 'tool_result', toolCallId: `t${index}`, data: `ok ${index}`, at: index });
    }
    await stream.flush();

    expect(script.batches.map((batch) => batch.events.length)).toEqual([200, 51]);
    const results = resultsOf(allEvents(script));
    expect(results).toHaveLength(250);
    expect(results[0]!.toolCallId).toBe('t0');
    expect(results[249]!.toolCallId).toBe('t249');
  });

  it('truncates tool args and results to 32,000 chars from the front', async () => {
    const { stream, script } = makeStream();
    stream.push({
      type: 'tool_call',
      toolCallId: 't1',
      title: 'Big',
      data: { arguments: 'a'.repeat(40_000) },
      at: 1,
    });
    await stream.flush();
    stream.push({ type: 'tool_result', toolCallId: 't1', data: 'r'.repeat(40_000), at: 2 });
    stream.finish('success');
    await stream.flush();

    const args = argsOf(allEvents(script));
    expect(args.join('')).toBe('a'.repeat(32_000));
    expect(args.map((delta) => delta.length)).toEqual([12_000, 12_000, 8_000]);

    const results = resultsOf(allEvents(script));
    expect(results[0]!.content).toBe('r'.repeat(32_000));
  });

  it('replays a failed batch unchanged, ahead of newer events', async () => {
    const { stream, script } = makeStream();
    script.failures = 1;

    stream.push({ type: 'message', text: 'Part one.', at: 1 });
    await stream.flush(); // fails; the batch is kept
    expect(script.batches).toHaveLength(0);
    expect(script.attempts).toHaveLength(1);

    await stream.flush(); // replay
    expect(script.batches).toHaveLength(1);

    stream.push({ type: 'message', text: 'Part two.', at: 2 });
    stream.finish('success');
    await stream.flush();

    // The replayed batch is byte-identical to the failed attempt and went
    // out before any newer events.
    expect(script.attempts).toHaveLength(3);
    expect(script.attempts[1]!.events).toEqual(script.attempts[0]!.events);
    expect(script.batches[1]!.events.map((event) => event.type)).toContain('RUN_FINISHED');
    expect(deltasOf(allEvents(script))).toEqual(['Part one.', 'Part two.']);
  });

  it('emits RUN_ERROR once and never RUN_FINISHED after it', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'message', text: 'Partial', at: 1 });
    stream.push({ type: 'error', text: 'agent exploded', at: 2 });
    stream.finish('failed', 'boom'); // ignored: the error already ended the run
    await stream.flush();

    expect(eventTypes(script.batches[0]!.events)).toEqual([
      'RUN_STARTED',
      'TEXT_MESSAGE_START',
      'TEXT_MESSAGE_CONTENT',
      'TEXT_MESSAGE_END',
      'RUN_ERROR',
    ]);
    expect(errorsOf(allEvents(script)).map((event) => event.message)).toEqual(['agent exploded']);

    const fresh = makeStream();
    fresh.stream.finish('failed', 'boom');
    await fresh.stream.flush();
    expect(fresh.script.batches[0]!.events).toEqual([
      { type: 'RUN_STARTED', threadId: 'thread-1', runId: 'run-1' },
      { type: 'RUN_ERROR', message: 'boom' },
    ]);

    const bare = makeStream();
    bare.stream.finish('failed');
    await bare.stream.flush();
    expect(errorsOf(allEvents(bare.script)).map((event) => event.message)).toEqual(['run failed']);
  });

  it('clamps long error messages', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'error', text: 'e'.repeat(20_000), at: 1 });
    await stream.flush();
    const [runError] = errorsOf(allEvents(script));
    expect(runError!.message.length).toBe(8_001);
    expect(runError!.message.endsWith('…')).toBe(true);
  });

  it('reports a new sessionId once, with the first batch', async () => {
    const { stream, script } = makeStream({ sessionId: null });
    stream.updateSessionId('acp-s1');
    stream.push({ type: 'message', text: 'hi', at: 1 });
    await stream.flush();
    expect(script.batches[0]!.sessionId).toBe('acp-s1');

    stream.push({ type: 'message', text: 'more', at: 2 });
    stream.finish('success');
    await stream.flush();
    expect(script.batches[1]!.sessionId).toBeUndefined();
    expect(script.batches.filter((batch) => batch.sessionId !== undefined)).toHaveLength(1);
  });

  it('never re-reports a session the thread already had', async () => {
    const { stream, script } = makeStream({ sessionId: 'acp-s1' });
    stream.push({ type: 'message', text: 'hi', at: 1 });
    stream.finish('success');
    await stream.flush();
    expect(script.batches).toHaveLength(1);
    expect(script.batches[0]!.sessionId).toBeUndefined();
  });

  it('stops sending and drops pending events when the server cancels', async () => {
    const { stream, script } = makeStream();
    script.canceled = true;

    stream.push({ type: 'message', text: 'hi', at: 1 });
    await stream.flush();
    expect(script.cancelNotifications).toBe(1);
    expect(stream.closed).toBe(true);

    stream.push({ type: 'message', text: 'dropped', at: 2 });
    stream.finish('success');
    await stream.flush();
    expect(script.attempts).toHaveLength(1);
    expect(stream.pendingCount).toBe(0);
  });

  it('ignores thought and plan events; a status event can carry a session hint', async () => {
    const { stream, script } = makeStream({ sessionId: null });
    expect(stream.pendingCount).toBe(1); // RUN_STARTED

    stream.push({ type: 'thought', text: 'reasoning', at: 1 });
    stream.push({ type: 'plan', data: { steps: [] }, at: 2 });
    expect(stream.pendingCount).toBe(1);

    stream.push({ type: 'status', data: { sessionId: 'acp-sx' }, at: 3 });
    stream.push({ type: 'message', text: 'hi', at: 4 });
    await stream.flush();
    expect(script.batches[0]!.sessionId).toBe('acp-sx');
    expect(eventTypes(script.batches[0]!.events)).toEqual(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
  });

  it('flushes coalesced text on the time trigger without an explicit flush', async () => {
    const { stream, script } = makeStream({ flushIntervalMs: 20 });
    stream.push({ type: 'message', text: 'tick', at: 1 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(script.batches).toHaveLength(1);
    expect(eventTypes(script.batches[0]!.events)).toEqual(['RUN_STARTED', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
    stream.close();
  });

  it('never opens a message for empty text chunks', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'message', text: '', at: 1 });
    stream.finish('success');
    await stream.flush();
    expect(eventTypes(script.batches[0]!.events)).toEqual(['RUN_STARTED', 'RUN_FINISHED']);
  });
});

describe('standard ACP tool results in the activity trace', () => {
  it('keeps the text of a nested content block through the ACP mapper and the trace', async () => {
    const { stream, script } = makeStream();
    stream.push(
      mapSessionUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        title: 'Read file',
        rawInput: { path: 'a.ts' },
      }),
    );
    stream.push(
      mapSessionUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 't1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'file text' } }],
      }),
    );
    stream.finish('success');
    await stream.flush();

    expect(resultsOf(allEvents(script))).toEqual([
      expect.objectContaining({ toolCallId: 't1', content: 'file text' }),
    ]);
  });
});
