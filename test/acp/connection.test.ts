import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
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
    const parsed = JSON.parse(await fs.readFile(resultFile, 'utf8')) as { status: string; commits: string[] };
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
    let outsideExists = true;
    try {
      await fs.access(outside);
    } catch {
      outsideExists = false;
    }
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
    expect(result.runtime).toContain('node');
  });
});
