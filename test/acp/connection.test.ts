import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, spyOn } from 'bun:test';
import { probeAcp } from '../../src/acp/connection.js';
import { AcpAuthRequiredError, AcpCrashError, AcpError, AcpTimeoutError } from '../../src/acp/errors.js';
import type { RunEvent } from '../../src/backends/types.js';
import { thrown } from '../fixtures/assertions.js';
import {
  FAKE_SESSION_ID,
  joinedMessages,
  readRequestLog,
  runFakeAgent,
  tempWorkspace,
  type TextEvent,
} from './helpers.js';

describe('connectAcp against the fake agent', () => {
  it('handshakes, streams message chunks, and completes the prompt', async () => {
    const cwd = await tempWorkspace();
    const { outcome, error, events } = await runFakeAgent({ cwd, mode: 'ok' });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');
    expect(outcome?.canceled).toBe(false);
    expect(outcome?.sessionId).toMatch(FAKE_SESSION_ID);

    const messages = events.filter((event): event is TextEvent => event.type === 'message');
    expect(messages.length).toBeGreaterThanOrEqual(2);
    expect(messages[0]?.text).toContain('Fake agent working');
    expect(joinedMessages(events)).toContain('ITSAPLAN_RESULT');

    const resultFile = path.join(cwd, '.itsaplan', 'runs', 'run_test.json');
    const parsed = (await Bun.file(resultFile).json()) as { status: string; commits: string[] };
    expect(parsed.status).toBe('success');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('maps tool_call, tool_call_update, and usage_update events', async () => {
    const cwd = await tempWorkspace();
    const { outcome, error, events } = await runFakeAgent({ cwd, mode: 'tool-calls' });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');

    const toolCall = events.find((event) => event.type === 'tool_call');
    expect(toolCall).toBeDefined();
    if (toolCall && toolCall.type === 'tool_call') {
      expect(toolCall.toolCallId).toBe('tool-1');
      expect(toolCall.title).toBe('Bash command: echo hello');
      expect(toolCall.status).toBe('pending');
    }
    const toolResults = events.filter((event) => event.type === 'tool_result');
    expect(toolResults.length).toBeGreaterThanOrEqual(2);
    const last = toolResults[toolResults.length - 1];
    expect(last).toBeDefined();
    if (last && last.type === 'tool_result') {
      expect(last.toolCallId).toBe('tool-1');
      expect(last.status).toBe('completed');
    }
    const usage = events.find((event) => event.type === 'usage');
    expect(usage).toBeDefined();
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('maps plan updates to plan events', async () => {
    const cwd = await tempWorkspace();
    const { outcome, error, events } = await runFakeAgent({ cwd, mode: 'plan' });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');
    const plan = events.find((event) => event.type === 'plan');
    expect(plan).toBeDefined();
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('emits nothing for a silent agent', async () => {
    const cwd = await tempWorkspace();
    const { outcome, error, events } = await runFakeAgent({ cwd, mode: 'silent' });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');
    expect(events).toEqual([]);
    expect(outcome?.lastMessage).toBe('');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('uses session/load when the agent advertises it and a prior session exists', async () => {
    const cwd = await tempWorkspace();
    const logFile = path.join(cwd, 'requests.log');
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'ok',
      priorSessionId: 'fake-prior-9',
      env: { FAKE_ACP_LOG: logFile },
    });
    expect(error).toBeUndefined();
    expect(outcome?.sessionId).toBe('fake-prior-9');
    expect(outcome?.session.loaded).toBe(true);

    const log = await readRequestLog(logFile);
    const methods = log.map((entry) => entry.method);
    expect(methods).toContain('session/load');
    expect(methods).not.toContain('session/new');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('starts a new session when loadSession is not advertised', async () => {
    const cwd = await tempWorkspace();
    const logFile = path.join(cwd, 'requests.log');
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'no-load',
      priorSessionId: 'fake-prior-9',
      env: { FAKE_ACP_LOG: logFile },
    });
    expect(error).toBeUndefined();
    expect(outcome?.session.loaded).toBe(false);
    expect(outcome?.sessionId).not.toBe('fake-prior-9');
    expect(outcome?.session.note).toContain('does not support session/load');

    const methods = (await readRequestLog(logFile)).map((entry) => entry.method);
    expect(methods).not.toContain('session/load');
    expect(methods).toContain('session/new');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('passes nothing on of the conversation a resumed session replays', async () => {
    const cwd = await tempWorkspace();
    const { outcome, events } = await runFakeAgent({ cwd, mode: 'ok', priorSessionId: 'fake-prior-9' });
    expect(JSON.stringify(events)).not.toContain('OLD');
    expect(outcome?.lastMessage).toContain('Fake agent working');
    expect(outcome?.lastMessage).not.toContain('OLD');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("reports the context size the agent last told and the answer's output tokens", async () => {
    const cwd = await tempWorkspace();
    const { events } = await runFakeAgent({ cwd, mode: 'tool-calls', priorSessionId: 'fake-prior-9' });
    expect(events.filter((event) => event.type === 'usage').at(-1)).toMatchObject({ data: { inputTokens: 1000, outputTokens: 7 } });
    // Without one of its own the answer's tokens count, cache included: not the size the replay told.
    const silent = await runFakeAgent({ cwd, mode: 'long-command', priorSessionId: 'fake-prior-9' });
    expect(silent.events.filter((event) => event.type === 'usage').at(-1)).toMatchObject({ data: { inputTokens: 28, outputTokens: 7 } });
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('falls back to a new session when session/load fails', async () => {
    const cwd = await tempWorkspace();
    const logFile = path.join(cwd, 'requests.log');
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'ok',
      priorSessionId: 'fake-prior-9',
      env: { FAKE_ACP_LOG: logFile, FAKE_ACP_LOAD_FAIL: '1' },
    });
    expect(error).toBeUndefined();
    expect(outcome?.session.loaded).toBe(false);
    expect(outcome?.session.note).toContain('failed');
    expect(outcome?.sessionId).toMatch(FAKE_SESSION_ID);

    const methods = (await readRequestLog(logFile)).map((entry) => entry.method);
    expect(methods).toEqual(['initialize', 'session/load', 'session/new', 'session/prompt']);
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('allows edits inside the workspace when the agent asks permission', async () => {
    const cwd = await tempWorkspace();
    const { outcome, error, events } = await runFakeAgent({ cwd, mode: 'permission' });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');
    expect(joinedMessages(events)).toContain('ITSAPLAN_RESULT');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('denies edits outside the workspace when the agent asks permission', async () => {
    const cwd = await tempWorkspace();
    const outside = `${cwd}-outside.txt`;
    const { outcome, error, events } = await runFakeAgent({
      cwd,
      mode: 'permission',
      env: { FAKE_ACP_TARGET: outside },
    });
    expect(error).toBeUndefined();
    expect(outcome?.stopReason).toBe('end_turn');
    expect(joinedMessages(events)).toContain('Permission denied by the client');
    const outsideExists = await Bun.file(outside).exists();
    expect(outsideExists).toBe(false);
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('kills the agent before its session starts when the signal is already aborted', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'permission',
      signal: controller.signal,
      cancelGraceMs: 300,
    });
    // No session existed yet to cancel: the child is killed and the call
    // settles with a clear error instead of running setup to completion.
    expect(outcome).toBeUndefined();
    expect(error).toBeInstanceOf(AcpError);
    expect((error as Error).message).toContain('canceled before the agent session started');
    expect(Date.now() - started).toBeLessThan(5_000);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('cancels a slow prompt and terminates the child within 6 seconds', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    let abortedAt = 0;
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'slow',
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === 'message' && abortedAt === 0) {
          abortedAt = Date.now();
          controller.abort();
        }
      },
    });
    expect(error).toBeUndefined();
    expect(outcome?.canceled).toBe(true);
    expect(outcome?.stopReason).toBe('cancelled');
    expect(abortedAt).toBeGreaterThan(0);
    // connectAcp resolves only after the child is gone, so the elapsed time
    // bounds both the cancel handshake and child termination.
    expect(Date.now() - abortedAt).toBeLessThan(6_000);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('keeps a cancel canceled when the agent answers end_turn inside the grace period', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'slow-end-turn',
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === 'message') controller.abort();
      },
    });
    expect(error).toBeUndefined();
    expect(outcome?.canceled).toBe(true);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('reports a crash as a clear error', async () => {
    const cwd = await tempWorkspace();
    const { error } = await runFakeAgent({ cwd, mode: 'crash' });
    expect(error).toBeInstanceOf(AcpCrashError);
    expect((error as Error).message).toContain('exited unexpectedly (code 1)');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('reports a timeout as a clear error', async () => {
    const cwd = await tempWorkspace();
    const { error } = await runFakeAgent({ cwd, mode: 'slow', timeoutMs: 700 });
    expect(error).toBeInstanceOf(AcpTimeoutError);
    expect((error as Error).message).toContain('700ms');
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('reports a timeout when the agent ignores the cancel and exits 0 on the kill', async () => {
    const cwd = await tempWorkspace();
    const { error, events } = await runFakeAgent({ cwd, mode: 'ignore-cancel', timeoutMs: 5_000, cancelGraceMs: 300 });
    expect(joinedMessages(events)).toContain('working');
    expect(error?.message).toBe('the agent did not finish within 5000ms');
    expect(error).toBeInstanceOf(AcpTimeoutError);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 30_000);

  it('reports a cancel when the agent ignores it and exits 0 on the kill', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'ignore-cancel',
      signal: controller.signal,
      cancelGraceMs: 300,
      onEvent: (event) => {
        if (event.type === 'message') controller.abort();
      },
    });
    expect(error).toBeUndefined();
    expect(outcome?.canceled).toBe(true);
    expect(outcome?.stopReason).toBe('cancelled');
    await fs.rm(cwd, { recursive: true, force: true });
  }, 30_000);

  it('settles a canceled turn although a background child keeps the killed agent\'s stdout open', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    let holder = 0;
    let abortedAt = 0;
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'hold-stdout',
      signal: controller.signal,
      cancelGraceMs: 300,
      onEvent: (event) => {
        if (event.type !== 'message') return;
        holder = Number(event.text);
        abortedAt = Date.now();
        controller.abort();
      },
    });
    // The grace plus two seconds for the last output, and room for a loaded machine.
    expect(Date.now() - abortedAt).toBeLessThan(12_000);
    // kill(0) would hit the test runner's own process group.
    expect(holder).toBeGreaterThan(0);
    // Throws ESRCH when the turn waited for the holder to end.
    process.kill(holder, 'SIGKILL');
    expect(error).toBeUndefined();
    expect(outcome?.canceled).toBe(true);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 60_000);

  /** A turn whose agent is killed while a process it left behind keeps stdout open. */
  async function heldTurn(options: { cancelGraceMs: number; abort?: 'at once' | 'after the timeout' }) {
    const cwd = await tempWorkspace();
    const log = path.join(cwd, 'requests.log');
    const controller = new AbortController();
    let holder = 0;
    const canceled = async (): Promise<boolean> => (await readRequestLog(log)).some((entry) => entry.method === 'session/cancel');
    const run = runFakeAgent({
      cwd,
      mode: 'hold-stdout',
      timeoutMs: 5_000,
      cancelGraceMs: options.cancelGraceMs,
      signal: controller.signal,
      env: { FAKE_ACP_LOG: log },
      onEvent: (event) => {
        if (event.type !== 'message') return;
        holder = Number(event.text);
        if (options.abort === 'at once') controller.abort();
      },
    });
    if (options.abort === 'after the timeout') {
      while (!(await canceled())) await Bun.sleep(10);
      controller.abort();
    }
    const result = await run;
    expect(holder).toBeGreaterThan(0);
    process.kill(holder, 'SIGKILL');
    const methods = (await readRequestLog(log)).map((entry) => entry.method);
    await fs.rm(cwd, { recursive: true, force: true });
    return { ...result, cancels: methods.filter((method) => method === 'session/cancel').length };
  }

  it('reports a timeout when a background child keeps the killed agent\'s stdout open', async () => {
    const { error } = await heldTurn({ cancelGraceMs: 300 });
    expect(error).toBeInstanceOf(AcpTimeoutError);
  }, 30_000);

  it('keeps a cancel canceled when the deadline falls into the wait after it', async () => {
    // The abort comes before the deadline, the kill after it.
    const { outcome, error, cancels } = await heldTurn({ cancelGraceMs: 5_500, abort: 'at once' });
    expect(error).toBeUndefined();
    expect(outcome?.canceled).toBe(true);
    expect(cancels).toBe(1);
  }, 45_000);

  it('keeps a timeout a timeout when an abort falls into the wait after it', async () => {
    const { error, cancels } = await heldTurn({ cancelGraceMs: 1_500, abort: 'after the timeout' });
    expect(error).toBeInstanceOf(AcpTimeoutError);
    expect(cancels).toBe(1);
  }, 45_000);

  it('leaves no timer behind when the killed agent answers before it exits', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    const timers = spyOn(globalThis, 'setTimeout');
    try {
      const { outcome } = await runFakeAgent({
        cwd,
        mode: 'answer-on-kill',
        signal: controller.signal,
        cancelGraceMs: 2_345,
        onEvent: (event) => {
          if (event.type === 'message') controller.abort();
        },
      });
      expect(outcome).toMatchObject({ canceled: true, stopReason: 'end_turn' });
      await Bun.sleep(50);
      // Only the shutdown's own wait for the exit: the turn was over, nothing waits for its last output.
      expect(timers.mock.calls.filter(([, ms]) => ms === 2_000)).toHaveLength(1);
    } finally {
      timers.mockRestore();
    }
    await fs.rm(cwd, { recursive: true, force: true });
  }, 30_000);

  it('keeps the last output of a killed agent, which can arrive after its exit', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    const { outcome, error } = await runFakeAgent({
      cwd,
      mode: 'last-words',
      signal: controller.signal,
      cancelGraceMs: 300,
      onEvent: (event) => {
        if (event.type === 'message') controller.abort();
      },
    });
    expect(error).toBeUndefined();
    expect(outcome).toMatchObject({ canceled: true, stopReason: 'end_turn', lastMessage: 'working; last words' });
    await fs.rm(cwd, { recursive: true, force: true });
  }, 30_000);

  it('reports a crash during session/new with its exit code and stderr', async () => {
    const cwd = await tempWorkspace();
    const { error } = await runFakeAgent({ cwd, mode: 'crash-new' });
    expect(error).toBeInstanceOf(AcpCrashError);
    expect(error?.message).toBe('the agent process exited unexpectedly (code 7): no session today');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('keeps the message of an agent that leaves with exit 0 in the middle of a turn', async () => {
    const cwd = await tempWorkspace();
    const { error } = await runFakeAgent({ cwd, mode: 'exit-zero' });
    expect(error).toBeInstanceOf(AcpError);
    expect(error?.message).toBe('agent failed: ACP connection closed');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('tells the permission handler that its request died when the turn times out', async () => {
    const cwd = await tempWorkspace();
    let dead: AbortSignal | undefined;
    const { error } = await runFakeAgent({
      cwd,
      mode: 'permission',
      timeoutMs: 5_000,
      cancelGraceMs: 300,
      permissions: (request) => {
        dead = request.signal;
        return new Promise(() => {}); // a prompt nobody answers
      },
    });
    expect(error).toBeInstanceOf(AcpTimeoutError);
    expect(dead?.aborted).toBe(true);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 30_000);

  it('kills an agent that never answers initialize within the timeout', async () => {
    const cwd = await tempWorkspace();
    const started = Date.now();
    // A short cancel grace keeps the test fast; the deadline does the work.
    const { error } = await runFakeAgent({ cwd, mode: 'hang-init', timeoutMs: 700, cancelGraceMs: 300 });
    expect(error).toBeInstanceOf(AcpTimeoutError);
    expect((error as Error).message).toContain('700ms');
    // Without the setup deadline this would hang forever on the silent
    // initialize; the child is killed at the deadline instead.
    expect(Date.now() - started).toBeLessThan(5_000);
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('aborts setup before a session exists and still settles', async () => {
    const cwd = await tempWorkspace();
    const controller = new AbortController();
    const run = runFakeAgent({ cwd, mode: 'hang-init', signal: controller.signal, cancelGraceMs: 300 });
    await new Promise<void>((resolve) => setTimeout(resolve, 150));
    controller.abort(new Error('shutting down'));
    const { error, outcome } = await run;
    // Aborted before any session: no outcome, a clear error, prompt settle.
    expect(outcome).toBeUndefined();
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('canceled before the agent session started');
    await fs.rm(cwd, { recursive: true, force: true });
  }, 15_000);

  it('reports auth_required with the preset login command', async () => {
    const cwd = await tempWorkspace();
    const { error } = await runFakeAgent({ cwd, mode: 'auth-required', loginHint: 'claude login' });
    expect(error).toBeInstanceOf(AcpAuthRequiredError);
    expect((error as Error).message).toContain('claude login');
    expect((error as Error).message).toContain('authentication');
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it('reports a missing command clearly', async () => {
    const cwd = await tempWorkspace();
    const events: RunEvent[] = [];
    const { connectAcp } = await import('../../src/acp/connection.js');
    expect(
      await thrown(connectAcp(
        { command: 'itsaplan-definitely-not-a-command-xyz', args: [], cwd },
        { prompt: 'hi', priorSessionId: null, signal: new AbortController().signal, onEvent: (event) => events.push(event) },
      )),
    ).toThrow(/not found/);
    await fs.rm(cwd, { recursive: true, force: true });
  });
});

describe('probeAcp', () => {
  it('verifies the stdio transport', async () => {
    const result = await probeAcp();
    expect(result.ok).toBe(true);
    expect(result.runtime).toContain('bun');
  });
});
