import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

describe('e2e cancel and timeout', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
  });

  afterEach(async () => {
    await harness?.cleanup();
    server.queueResults.clear();
  });

  it('stops within 6s when the server cancels the run via heartbeat', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
    });
    server.enqueueRun({ id: 'run_401', issueId: 1, issueIdentifier: 'APP-1' });
    server.cancelRun('run_401');

    const started = Date.now();
    const summary = await harness.runOnce({ heartbeatIntervalMs: 400 });
    const elapsed = Date.now() - started;

    expect(summary.instances[0]!.counts.canceled).toBe(1);
    expect(elapsed).toBeLessThan(6_000);

    const result = server.queueResults.get('run_401');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('failed');
    expect(result!['error']).toBe('canceled');

    const run = harness.ledger.getRun('q-work-run_401~1');
    expect(run?.status).toBe('canceled');
    expect(harness.ledger.listLeases().filter((lease) => lease.resource.startsWith('issue:'))).toHaveLength(0);
  });

  it('kills a run at the configured timeout and reports it failed', async () => {
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agentEnv: { FAKE_ACP_MODE: 'slow' },
      timeoutMs: 2_500,
    });
    server.enqueueRun({ id: 'run_402', issueId: 2, issueIdentifier: 'APP-2' });

    const started = Date.now();
    const summary = await harness.runOnce();
    const elapsed = Date.now() - started;

    expect(summary.instances[0]!.counts.failed).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(2_400);
    expect(elapsed).toBeLessThan(15_000);

    const result = server.queueResults.get('run_402');
    expect(result).toBeDefined();
    expect(result!['status']).toBe('failed');
    expect(String(result!['error'] ?? '')).toContain('did not finish within 2500ms');

    const run = harness.ledger.getRun('q-work-run_402~1');
    expect(run?.status).toBe('failed');
    expect(run?.error).toContain('did not finish within 2500ms');
  });
});
