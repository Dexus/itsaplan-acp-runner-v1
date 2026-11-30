import { afterEach, afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { localDateString } from '../../src/report/worklog.js';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

describe('e2e run trace and worklog parity', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
  });

  beforeEach(() => {
    server.worklogAllowedKeys = [];
    server.worklogFailStatus = 0;
  });

  afterEach(async () => {
    await harness?.cleanup();
    server.queueResults.clear();
    server.queueEvents.clear();
    server.worklogs.clear();
    server.comments.clear();
    server.requests.length = 0;
    server.setBoardIssues([]);
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
  });

  it('streams the AG-UI trace for a traced queue run and posts a worklog', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_SESSION_UUID: '1' },
    });
    server.enqueueRun({
      id: 'run_201',
      issueId: 9,
      issueIdentifier: 'APP-9',
      prompt: 'Fix the login flow.',
      traceEvents: true,
    });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, started: 1, succeeded: 1 });

    // The trace arrived as {attempt, offset, events} batches, fenced and
    // continuous, with the ACP session bound to the first batch.
    const batches = server.queueEvents.get('run_201') ?? [];
    expect(batches.length).toBeGreaterThanOrEqual(1);
    let sent = 0;
    for (const batch of batches) {
      expect(batch['attempt']).toBe(1);
      expect(batch['offset']).toBe(sent);
      const events = batch['events'] as Array<{ type: string }>;
      expect(events.length).toBeLessThanOrEqual(200);
      expect(events.length).toBeGreaterThanOrEqual(1);
      sent += events.length;
    }
    expect(sent).toBeGreaterThan(3);
    // The ACP session (a generated UUID; the server binding rejects
    // free-form ids) rides the first batch and only the first.
    expect(String(batches[0]!['sessionId'])).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    for (const batch of batches.slice(1)) expect(batch['sessionId']).toBeUndefined();
    const types = batches.flatMap((batch: Record<string, unknown>) =>
      (batch['events'] as Array<{ type: string }>).map((e) => e.type));
    expect(types[0]).toBe('RUN_STARTED');
    expect(types[types.length - 1]).toBe('RUN_FINISHED');
    expect(types).toContain('TEXT_MESSAGE_CONTENT');
    expect(types).not.toContain('RUN_ERROR');

    // The result carries the agent's answer text.
    const result = server.queueResults.get('run_201');
    expect(result!['status']).toBe('success');
    expect(String(result!['output'])).toContain('Fake agent working in');

    // The worklog of invested time landed on the issue.
    const entries = server.worklogs.get(9) ?? [];
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    expect(entry.apiKey).toBe('e2e-key');
    expect(entry.entry['minutes']).toBe(1);
    expect(entry.entry['spentOn']).toBe(localDateString(Date.now()));
    expect(entry.entry['note']).toBe('itsaplan-acp: claude run run_201 (success)');
  });

  it('streams tool events and captures token usage end to end', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'tool-calls' },
    });
    server.enqueueRun({
      id: 'run_210',
      issueId: 13,
      issueIdentifier: 'APP-13',
      traceEvents: true,
    });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ started: 1, succeeded: 1 });

    const batches = server.queueEvents.get('run_210') ?? [];
    const types = batches.flatMap((batch: Record<string, unknown>) =>
      (batch['events'] as Array<{ type: string }>).map((e) => e.type));
    expect(types).toContain('TOOL_CALL_START');
    // The fake agent sends rawInput; the stream maps it to args.
    const args = batches
      .flatMap((batch: Record<string, unknown>) => batch['events'] as Array<Record<string, unknown>>)
      .filter((event) => event['type'] === 'TOOL_CALL_ARGS');
    expect(args).toHaveLength(1);
    expect(args[0]!['delta']).toBe('{"command":"echo hello"}');
    expect(types).toContain('TOOL_CALL_END');
    expect(types.filter((type) => type === 'TOOL_CALL_RESULT')).toHaveLength(1);
    const toolResult = batches
      .flatMap((batch: Record<string, unknown>) => batch['events'] as Array<Record<string, unknown>>)
      .find((event) => event['type'] === 'TOOL_CALL_RESULT');
    expect(toolResult!['content']).toBe('hello\n');
    expect(server.refusals).toEqual([]);
    expect(types[types.length - 1]).toBe('RUN_FINISHED');

    // Context size from the usage_update, output from the prompt's answer.
    const result = server.queueResults.get('run_210');
    expect(result!['usage']).toEqual({ inputTokens: 1000, outputTokens: 7 });
    expect(String(result!['output'])).toContain('Ran echo hello.');
    expect(server.worklogs.get(13)).toHaveLength(1);
  });

  it('keeps batches coming without a trace when the claim has traceEvents false', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.enqueueRun({ id: 'run_202', issueId: 10, issueIdentifier: 'APP-10' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.succeeded).toBe(1);
    expect(server.queueEvents.get('run_202')).toBeUndefined();
    // The worklog still lands: invested time is independent of the trace.
    expect(server.worklogs.get(10)).toHaveLength(1);
    expect((server.worklogs.get(10)!)[0]!.entry['note']).toBe('itsaplan-acp: claude run run_202 (success)');
  });

  it('posts the worklog with the board key after the queue key is refused', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentKey: 'e2e-queue-key',
      personalKey: 'e2e-board-key',
    });
    server.worklogAllowedKeys = ['e2e-board-key'];
    server.enqueueRun({ id: 'run_203', issueId: 11, issueIdentifier: 'APP-11' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.succeeded).toBe(1);

    const entries = server.worklogs.get(11) ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.apiKey).toBe('e2e-board-key');
    expect(entries[0]!.entry['minutes']).toBe(1);
  });

  it('never fails a run when the worklog post fails', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    server.worklogFailStatus = 500;
    server.enqueueRun({ id: 'run_204', issueId: 12, issueIdentifier: 'APP-12' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ succeeded: 1, failed: 0 });
    expect(server.queueResults.get('run_204')!['status']).toBe('success');
    expect(server.worklogs.get(12)).toBeUndefined();
  });

  it('posts a worklog for board runs with the board key', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { board: true },
      agentKey: 'e2e-agent-key', personalKey: 'e2e-board-key',
      columns: ['To Do'],
      anyAssignee: true,
    });
    server.setBoardIssues([
      { id: 77, identifier: 'APP-77', columnId: 'col-1', updatedAt: '2026-01-01T00:00:00Z' },
    ]);

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.succeeded).toBe(1);

    const entries = server.worklogs.get(77) ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]!.apiKey).toBe('e2e-board-key');
    expect(entries[0]!.entry['note']).toMatch(/^itsaplan-acp: claude run .+ \(success\)$/);
    expect(entries[0]!.entry['spentOn']).toBe(localDateString(Date.now()));
  });

  it('skips the worklog for chat runs and when reporting.worklog is false', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { chat: true },
      worklog: false,
    });
    server.enqueueChatMessage({ id: 9001, threadId: 'thread-1', prompt: 'Say hello.' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.succeeded).toBe(1);
    expect(
      server.requests.filter((request: { path: string }) => request.path.endsWith('/worklogs')),
    ).toHaveLength(0);
    expect(server.chatResults.get('9001')!['status']).toBe('success');
  });
});
