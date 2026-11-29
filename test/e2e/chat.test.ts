import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, fakeAgentPath, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

interface AgentLogLine {
  method: string;
  params: Record<string, unknown>;
}

async function readAgentLog(file: string): Promise<AgentLogLine[]> {
  try {
    const text = await fs.readFile(file, 'utf8');
    return text
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as AgentLogLine);
  } catch {
    return [];
  }
}

describe('e2e chat intake', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;
  let logDir: string;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
    logDir = await fs.mkdtemp(path.join(path.dirname(fakeAgentPath), '..', 'chat-logs-'));
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
    await fs.rm(logDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await harness?.cleanup();
  });

  it('answers a message, persists the session, resumes it on the next message, and stops on server cancel', async () => {
    const agentLog = path.join(logDir, 'chat-log.ndjson');
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { chat: true },
      agentEnv: { FAKE_ACP_LOG: agentLog },
    });

    // First message on a fresh thread: a new ACP session is created.
    server.enqueueChatMessage({ id: 201, threadId: 'thread-1', prompt: 'Hello there.' });
    await harness.runOnce();

    const firstResult = server.chatResults.get('201');
    expect(firstResult).toMatchObject({ status: 'success' });

    const thread = harness.ledger.chatThreads.get('work', 'thread-1');
    expect(thread?.acpSessionId).toMatch(/^fake-sess-/);
    const sessionId = thread!.acpSessionId!;

    // The AG-UI batches carried the session id.
    const events = server.chatEvents.get('201') ?? [];
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((batch) => batch['sessionId'] === sessionId)).toBe(true);

    // Second message on the same thread resumes the stored session.
    server.enqueueChatMessage({ id: 202, threadId: 'thread-1', prompt: 'Continue please.' });
    await harness.runOnce();
    expect(server.chatResults.get('202')).toMatchObject({ status: 'success' });

    const lines = await readAgentLog(agentLog);
    const loads = lines.filter((line) => line.method === 'session/load');
    expect(loads.length).toBeGreaterThan(0);
    expect(loads.some((load) => load.params['sessionId'] === sessionId)).toBe(true);

    // Third flow: the server closes the answer mid-run; the run cancels and
    // neither AG-UI finish events nor a result are sent afterwards.
    const stopped = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { chat: true },
      agentEnv: { FAKE_ACP_MODE: 'slow', FAKE_ACP_LOG: path.join(logDir, 'slow-log.ndjson') },
    });
    try {
      server.enqueueChatMessage({ id: 203, threadId: 'thread-2', prompt: 'Take forever.' });
      server.cancelChat('203');
      const started = Date.now();
      await stopped.runOnce({ heartbeatIntervalMs: 400 });
      expect(Date.now() - started).toBeLessThan(20_000);

      expect(server.chatResults.has('203')).toBe(false);
      const run = stopped.ledger.listRuns({ source: 'chat', limit: 10 }).find((row) => row.id === 'c-work-203');
      expect(run?.status).toBe('canceled');
    } finally {
      await stopped.cleanup();
    }
  });
});
