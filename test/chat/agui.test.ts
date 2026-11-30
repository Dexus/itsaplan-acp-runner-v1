import { eventsError } from '../fixtures/agui-schema.js';
import type { RunEvent } from '../../src/backends/types.js';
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

function makeStream(options: { sessionId?: string | null; flushIntervalMs?: number; redact?: (text: string) => string } = {}): {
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
    ...(options.redact ? { redact: options.redact } : {}),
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
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'completed', data: 'file text', at: 3 });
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
      stream.push({ type: 'tool_result', toolCallId: `t${index}`, status: 'completed', data: `ok ${index}`, at: index });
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
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'completed', data: 'r'.repeat(40_000), at: 2 });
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

  it('stays within what the server accepts, however long names, ids and errors are', async () => {
    for (const length of [199, 200, 201, 5000]) {
      const { stream, script } = makeStream();
      stream.push({ type: 'tool_call', toolCallId: 'i'.repeat(length), title: 'n'.repeat(length), at: 1 });
      stream.push({ type: 'tool_result', toolCallId: 'i'.repeat(length), status: 'completed', data: 'ok', at: 2 });
      stream.finish('failed', 'e'.repeat(1800 + length));
      await stream.flush();
      for (const batch of script.batches) expect(eventsError(batch as unknown as Record<string, unknown>)).toBeNull();
      const events = allEvents(script) as unknown as Array<Record<string, string>>;
      const start = events.find((event) => event['type'] === 'TOOL_CALL_START')!;
      expect(start['toolCallName']).toHaveLength(Math.min(length, 200));
      expect(events.find((event) => event['type'] === 'TOOL_CALL_RESULT')!['toolCallId']).toBe(start['toolCallId']!);
      expect(errorsOf(allEvents(script))[0]!.message).toHaveLength(Math.min(1800 + length, 2000));
    }
  });

  it('sends one result per tool call, the final one', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'tool_call', toolCallId: 't1', title: 'Terminal', status: 'pending', at: 1 });
    // As recorded from the Claude adapter (no status) and from OpenCode (in_progress).
    stream.push({ type: 'tool_result', toolCallId: 't1', title: 'ls', data: { rawInput: {} }, at: 2 });
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'in_progress', data: 'half', at: 3 });
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'failed', data: 'final', at: 4 });
    stream.push({ type: 'tool_result', toolCallId: 't1', status: 'completed', data: 'again', at: 5 });
    await stream.flush();
    expect(resultsOf(allEvents(script)).map((event) => event.content)).toEqual(['final']);
  });

  // The update sequences are those recorded from the three adapters on a real server.
  const step = (toolCallId: string, data: Record<string, unknown>, status?: string): RunEvent =>
    ({ type: 'tool_result', toolCallId, ...(status ? { status } : {}), data, at: 1 });
  const delta = (data: string) => ({ _meta: { terminal_output_delta: { data, terminal_id: 't' } } });

  it.each<[string, RunEvent[], string]>([
    ['Codex: output in pieces, the last with the exit', [step('t', delta('one ')), step('t', delta('two ')), step('t', { ...delta('three'), rawOutput: { exit_code: 0 } }, 'completed')], 'one two three'],
    ['Codex: a read or search ends with nothing but the exit code', [step('t', delta('line 1\n')), step('t', delta('line 2\n')), step('t', { rawOutput: { exit_code: 0 } }, 'completed')], 'line 1\nline 2\n'],
    ['Codex: output first, then a bare failure', [step('t', delta('boom')), step('t', { _meta: { terminal_exit: {} } }, 'failed')], 'boom'],
    ['Codex: an MCP call', [step('t', { rawOutput: { result: { content: [] }, error: null } }, 'completed')], '{"result":{"content":[]},"error":null}'],
    ['Claude: content in the final update', [step('t', { title: 'ls', rawInput: {} }), step('t', { content: [{ type: 'content', content: { type: 'text', text: 'files' } }], rawOutput: 'raw' }, 'completed')], 'files'],
    ['Claude: rawOutput alone', [step('t', { rawOutput: 'raw text' }, 'completed')], 'raw text'],
    ['content only before the final update', [step('t', { content: [{ type: 'content', content: { type: 'text', text: 'early' } }] }), step('t', {}, 'completed')], 'early'],
  ])('collects the output of a call: %s', async (_name, steps, expected) => {
    const { stream, script } = makeStream();
    stream.push({ type: 'tool_call', toolCallId: 't', title: 'ls', at: 1 });
    for (const event of steps) stream.push(event);
    await stream.flush();
    expect(resultsOf(allEvents(script)).map((event) => event.content)).toEqual([expected]);
  });

  it('redacts names, ids, arguments and JSON before it cuts or escapes them', async () => {
    const { stream, script } = makeStream({ redact: (text) => text.replaceAll('se"cret', '[R]') });
    stream.push({ type: 'tool_call', toolCallId: 'id-se"cret', title: `${'n'.repeat(196)}se"cret`, data: { rawInput: { token: 'se"cret' } }, at: 1 });
    stream.push(step('id-se"cret', { rawOutput: { out: 'se"cret' } }, 'completed'));
    await stream.flush();
    const sent = JSON.stringify(allEvents(script));
    expect(sent).not.toContain('cret');
    expect(sent).not.toContain('nse');
    expect(resultsOf(allEvents(script))).toMatchObject([{ toolCallId: 'id-[R]', content: '{"out":"[R]"}' }]);
    expect(argsOf(allEvents(script))).toEqual(['{"token":"[R]"}']);
  });

  describe('a call whose arguments are still coming', () => {
    const call = (id: string, rawInput: unknown, title = 'Terminal'): RunEvent =>
      ({ type: 'tool_call', toolCallId: id, title, status: 'pending', data: { rawInput }, at: 1 });
    const grow = (id: string, rawInput: unknown, extra: { status?: string; title?: string } = {}): RunEvent =>
      ({ type: 'tool_result', toolCallId: id, ...extra, data: { rawInput }, at: 1 });
    /** Name and arguments of each call, in the order sent. */
    const calls = (script: SendScript) =>
      allEvents(script).flatMap((event) =>
        event.type === 'TOOL_CALL_START' ? [event.toolCallName] : event.type === 'TOOL_CALL_ARGS' ? [event.delta] : [],
      );

    it('Claude: is sent with the whole of them, not the first piece', async () => {
      const { stream, script } = makeStream();
      stream.push(call('t', {}));
      stream.push(grow('t', { command: 'ls' }));
      stream.push(grow('t', { command: 'ls -la /tmp' }, { title: 'ls -la /tmp' }));
      stream.push({ type: 'tool_result', toolCallId: 't', data: { _meta: { claudeCode: {} } }, at: 1 });
      await stream.flush();
      expect(calls(script)).toEqual([]);
      stream.push({ type: 'tool_result', toolCallId: 't', status: 'completed', data: { rawOutput: 'files' }, at: 1 });
      await stream.flush();
      expect(calls(script)).toEqual(['ls -la /tmp', '{"command":"ls -la /tmp"}']);
      expect(eventTypes(allEvents(script)).slice(-4)).toEqual(['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']);
      expect(resultsOf(allEvents(script)).map((event) => event.content)).toEqual(['files']);
    });

    it('OpenCode: is sent when it runs, two at once without mixing them up', async () => {
      const { stream, script } = makeStream();
      stream.push(call('a', { cwd: '/w' }, 'shell'));
      stream.push(call('b', {}, 'read'));
      stream.push(grow('a', { command: 'git status', workdir: '/w' }, { status: 'in_progress', title: 'git status' }));
      stream.push(grow('b', { path: 'README.md' }, { status: 'in_progress' }));
      await stream.flush();
      expect(calls(script)).toEqual(['git status', '{"command":"git status","workdir":"/w"}', 'read', '{"path":"README.md"}']);
    });

    it.each(['completed', 'failed'])('is sent before its own result when it %s at once', async (status) => {
      const { stream, script } = makeStream();
      stream.push(call('t', { command: 'ls' }));
      stream.push({ type: 'tool_result', toolCallId: 't', status, data: { rawOutput: 'out' }, at: 1 });
      await stream.flush();
      expect(eventTypes(allEvents(script)).slice(-4)).toEqual(['TOOL_CALL_START', 'TOOL_CALL_ARGS', 'TOOL_CALL_END', 'TOOL_CALL_RESULT']);
    });

    it.each<[string, RunEvent]>([
      ['the call again, without input', { type: 'tool_call', toolCallId: 't', status: 'in_progress', at: 1 }],
      ['an end with null', grow('t', null, { status: 'completed' })],
      ['an end with an empty input', grow('t', {}, { status: 'completed' })],
      ['a step with an empty input', grow('t', {})],
    ])('keeps the arguments it has: %s', async (_name, event) => {
      const { stream, script } = makeStream();
      stream.push(call('t', { command: 'ls' }, 'ls'));
      stream.push(event);
      stream.finish('success');
      await stream.flush();
      expect(calls(script)).toEqual(['ls', '{"command":"ls"}']);
    });

    it('waits on when the usage is only a rate limit, which can come at any time', async () => {
      const { stream, script } = makeStream();
      stream.push(call('t', { file_path: '/a' }, 'Write'));
      stream.push({ type: 'usage', data: { used: 1, _meta: { '_claude/rateLimit': { status: 'allowed' } } }, at: 1 });
      stream.push(grow('t', { file_path: '/a', content: 'b' }, { status: 'completed' }));
      await stream.flush();
      expect(calls(script)).toEqual(['Write', '{"file_path":"/a","content":"b"}']);
    });

    it('Codex: is sent at once, it comes complete', async () => {
      const { stream, script } = makeStream();
      stream.push({ type: 'tool_call', toolCallId: 't', title: 'ls', status: 'in_progress', data: { rawInput: { command: 'ls' } }, at: 1 });
      await stream.flush();
      expect(calls(script)).toEqual(['ls', '{"command":"ls"}']);
    });

    it('Claude: is sent while it runs, when usage says that the model has written it all', async () => {
      const { stream, script } = makeStream();
      stream.push(call('t', {}));
      stream.push(grow('t', { command: 'sleep' }));
      // As long as it takes: a file or a long command took up to 19 s on a real server.
      await Bun.sleep(5);
      await stream.flush();
      expect(calls(script)).toEqual([]);
      stream.push(grow('t', { command: 'sleep 600' }, { title: 'sleep 600' }));
      stream.push({ type: 'usage', data: { used: 1, size: 2 }, at: 1 });
      await stream.flush();
      expect(calls(script)).toEqual(['sleep 600', '{"command":"sleep 600"}']);
      stream.push(grow('t', { command: 'other' }, { status: 'completed' }));
      stream.finish('success');
      await stream.flush();
      expect(calls(script)).toHaveLength(2);
    });

    it.each<[string, (stream: AgUiStream) => void, string]>([
      ['text follows', (stream) => stream.push({ type: 'message', text: 'Done.', at: 1 }), 'TEXT_MESSAGE_START'],
      ['the run ends', (stream) => stream.finish('canceled'), 'RUN_FINISHED'],
      ['the run fails', (stream) => stream.finish('failed', 'no'), 'RUN_ERROR'],
      ['the agent breaks', (stream) => stream.push({ type: 'error', text: 'no', at: 1 }), 'RUN_ERROR'],
    ])('is sent before what comes next when %s', async (_name, next, type) => {
      const { stream, script } = makeStream();
      stream.push(call('t', { command: 'ls' }));
      next(stream);
      await stream.flush();
      const types = eventTypes(allEvents(script));
      expect(types.indexOf('TOOL_CALL_END')).toBeGreaterThan(0);
      expect(types.indexOf('TOOL_CALL_END')).toBeLessThan(types.indexOf(type));
    });
  });

  it('sends what a call had put out when the run ends before it', async () => {
    const { stream, script } = makeStream();
    stream.push({ type: 'tool_call', toolCallId: 't', title: 'ls', at: 1 });
    stream.push(step('t', delta('half')));
    stream.finish('canceled');
    await stream.flush();
    expect(resultsOf(allEvents(script)).map((event) => event.content)).toEqual(['half']);
    expect(eventTypes(allEvents(script)).at(-1)).toBe('RUN_FINISHED');
  });

  it('redacts a secret that only the joined pieces contain, before it cuts them', async () => {
    const { stream, script } = makeStream({ redact: (text) => text.replaceAll('SECRET-KEY', '[REDACTED]') });
    stream.push({ type: 'tool_call', toolCallId: 't', title: 'ls', at: 1 });
    stream.push(step('t', delta(`${'x'.repeat(31_995)}SECR`)));
    stream.push(step('t', delta('ET-KEY tail'), 'completed'));
    await stream.flush();
    const [result] = resultsOf(allEvents(script));
    expect(result!.content).not.toContain('SECR');
    expect(result!.content).toEndWith('x[REDA');
    expect(result!.content).toHaveLength(32_000);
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
    expect(runError!.message.length).toBe(2_000);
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
