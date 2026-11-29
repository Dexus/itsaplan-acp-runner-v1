import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { parseConfig } from '../../src/config/load.js';
import { buildTestConfig } from '../fixtures/tmp-repo.js';
import { logsCommandDefinition } from '../../src/commands/logs.js';
import { cancelCommandDefinition } from '../../src/commands/cancel.js';
import { localRunId, serverRunIdFromLocal } from '../../src/ledger/runs.js';
import { resultFilePath } from '../../src/workspace/handoff.js';
import type { CommandContext } from '../../src/commands/context.js';
import { createLogger } from '../../src/util/log.js';

/**
 * `logs` fetches the server trace for queue runs: the board/personal key
 * first (agent keys get 403 from the server), the agent key as fallback.
 */
describe('logs server trace', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  interface Call {
    url: string;
    key: string | null;
  }

  function stubFetch(handler: (call: Call) => Response): { calls: Call[]; restore: () => void } {
    const original = globalThis.fetch;
    const calls: Call[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      const headers = new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]);
      const call = { url: String(input), key: headers.get('x-api-key') };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;
    return { calls, restore: () => { globalThis.fetch = original; } };
  }

  function context(ledger: Ledger, config: unknown): CommandContext {
    return {
      config: parseConfig(config),
      configPath: null,
      logger: createLogger({ level: 'error' }),
      ledger,
      json: false,
      cwd: process.cwd(),
      stdout: process.stdout,
      stderr: process.stderr,
      env: process.env,
    };
  }

  function queueRunLedger(): { ledger: Ledger; config: Record<string, unknown> } {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'itsaplan-logs-trace-'));
    dirs.push(dir);
    const ledger = new Ledger(path.join(dir, 'ledger.db'));
    const raw = buildTestConfig({ name: 'work', url: 'https://itsaplan.test' });
    const instance = (raw.instances as Record<string, unknown>[])[0]!;
    delete instance['agent'];
    instance['agents'] = [{ name: 'claude-primary', preset: 'claude', apiKey: 'agent-key' }];
    instance['personalApiKey'] = 'board-key';
    ledger.createRun({
      id: '273',
      issueRef: 'work/APP:1',
      source: 'queue',
      trigger: 'delegation',
      agent: 'claude-primary',
      status: 'success',
    });
    return { ledger, config: raw };
  }

  it('fetches the trace with the board key and renders it', async () => {
    const { ledger, config } = queueRunLedger();
    const trace = {
      attempt: 1,
      previousAttempt: null,
      sessionId: 'u-1',
      sessionUrl: null,
      truncated: false,
      events: [
        { event: { type: 'RUN_STARTED' }, receivedAt: '2026-11-29T15:00:00.000Z' },
        { event: { type: 'TEXT_MESSAGE_CONTENT', delta: 'working on it' }, receivedAt: '2026-11-29T15:00:01.000Z' },
      ],
    };
    const { calls, restore } = stubFetch((call) => jsonResponse(call.url.endsWith('/agent-runs/273/trace') ? trace : {}));
    try {
      const result = await logsCommandDefinition.run(['273'], context(ledger, config));
      expect(result.result).toMatchObject({ trace: { attempt: 1, truncated: false } });
      expect(result.output).toContain('server trace (attempt 1)');
      expect(result.output).toContain('TEXT_MESSAGE_CONTENT working on it');
      expect(calls.map((call) => call.key)).toEqual(['board-key']);
    } finally {
      restore();
    }
  });

  it.each([undefined, 2])('keeps cancel, trace routing and result paths working for attempt %s', async (attempt) => {
    const { ledger, config } = queueRunLedger();
    const id = localRunId('queue', 'work', 'server-run-273', attempt);
    expect(serverRunIdFromLocal(id, 'queue', 'work')).toBe('server-run-273');
    expect(id).toBe(attempt === undefined ? 'q-work-server-run-273' : 'q-work-server-run-273~2');
    expect(resultFilePath(id)).toBe(`.itsaplan/runs/${id}.json`);
    ledger.createRun({ id, issueRef: 'work/APP:1', source: 'queue', trigger: 'test', agent: 'claude-primary', status: 'running' });
    const { calls, restore } = stubFetch(() => jsonResponse({ attempt: 2, events: [] }));
    try {
      await cancelCommandDefinition.run([id], context(ledger, config));
      expect(ledger.getRun(id)?.cancelRequested).toBe(true);
      expect(calls).toHaveLength(0); // cancel is local; heartbeat reports to the server.
      await logsCommandDefinition.run([id], context(ledger, config));
      expect(calls[0]?.url).toBe('https://itsaplan.test/agent-runs/server-run-273/trace');
    } finally {
      restore();
      ledger.close();
    }
  });

  it('falls back to the agent key after a 403, and notes when nothing can read', async () => {
    const { ledger, config } = queueRunLedger();
    const { calls, restore } = stubFetch((call) => {
      if (!call.url.endsWith('/agent-runs/273/trace')) return jsonResponse({});
      return call.key === 'board-key' ? jsonResponse({ error: 'forbidden' }, 403) : jsonResponse({ error: 'forbidden' }, 403);
    });
    try {
      const result = await logsCommandDefinition.run(['273'], context(ledger, config));
      expect(result.result).toMatchObject({ trace: null });
      expect(result.output).toContain('agent keys cannot read traces');
      expect(calls.map((call) => call.key)).toEqual(['board-key', 'agent-key']);
    } finally {
      restore();
    }
  });

  it('board runs and missing configs skip the fetch entirely', async () => {
    const { ledger, config } = queueRunLedger();
    ledger.createRun({ id: 'local-1', issueRef: 'work/APP:2', source: 'board', trigger: 'scan', agent: 'claude-primary' });
    const { calls, restore } = stubFetch(() => jsonResponse({}));
    try {
      const board = await logsCommandDefinition.run(['local-1'], context(ledger, config));
      expect(board.result).toMatchObject({ trace: null });
      const noConfig = await logsCommandDefinition.run(['273'], { ...context(ledger, config), config: null });
      expect(noConfig.result).toMatchObject({ trace: null });
      expect(calls).toHaveLength(0);
    } finally {
      restore();
    }
  });
});
