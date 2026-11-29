import { describe, expect, it, mock, vi } from 'bun:test';
import type { BackendRunInput, RunTask } from '../../src/backends/types.js';
// The originals must be imported before they are mocked: bun:test has no
// `importOriginal`, and a factory that imports the module it mocks never settles.
import * as connection from '../../src/acp/connection.js';
import * as handoff from '../../src/workspace/handoff.js';

// The handoff pack is what we assert on; nothing else about ACP matters.
const buildHandoffSpy = vi.fn<(input: unknown) => string>(() => 'HANDOFF');
const connectAcpMock = vi.fn<
  (...args: unknown[]) => Promise<{ canceled: boolean; sessionId: string; lastMessage: string; stopReason: string }>
>(async () => ({
  canceled: true,
  sessionId: 'sess-snapshot',
  lastMessage: '',
  stopReason: 'cancelled',
}));

mock.module('../../src/acp/connection.js', () => ({
  ...connection,
  connectAcp: (...args: unknown[]) => connectAcpMock(...args),
}));

mock.module('../../src/workspace/handoff.js', () => ({
  ...handoff,
  buildHandoff: (input: unknown) => buildHandoffSpy(input),
}));

const { AcpBackend } = await import('../../src/backends/acp.js');

const task: RunTask = {
  runId: 'run-snapshot',
  source: 'manual',
  instanceName: 'test',
  projectRef: 'test/APP',
  issue: { id: null, identifier: 'APP-1' },
  prompt: 'Do the thing.',
  trigger: 'test',
};

describe('AcpBackend workspace snapshot', () => {
  it('reuses the ensure-returned git snapshot for handoff instead of re-reading git', async () => {
    // Sentinel values that cannot match anything readable from git, on a
    // path that is not a git repository at all.
    const workspace = {
      path: '/definitely/not/a/real/git/repo-XYZ',
      branch: 'itsaplan/APP-1',
      base: 'main',
      created: false,
      pushed: false,
      ahead: 424242,
      behind: 17,
      dirty: true,
      commits: ['SENTINEL_COMMIT'],
      log: ['SENTINEL_LOG'],
      statusPorcelain: 'SENTINEL_STATUS',
      diffStat: 'SENTINEL_DIFFSTAT',
      head: 'SENTINEL_HEAD',
      reused: true,
    };
    const input: BackendRunInput = {
      task,
      workspace,
      signal: new AbortController().signal,
      onEvent: () => {},
    };
    const backend = new AcpBackend({
      agent: { preset: 'custom', command: null, args: [], model: null, effort: null, env: {} },
      permissions: { mode: 'workspace', allow: [], deny: [] },
      preset: { preset: 'custom', command: 'noop', args: [], source: 'custom', loginCommand: null },
    });

    const outcome = await backend.run(input);
    expect(outcome.status).toBe('canceled');

    expect(buildHandoffSpy).toHaveBeenCalledTimes(1);
    const handoff = buildHandoffSpy.mock.calls[0]?.[0] as {
      status: Record<string, unknown>;
      workspace: { path: string };
    };
    expect(handoff).toBeDefined();
    expect(handoff.workspace.path).toBe(workspace.path);
    expect(handoff.status).toEqual({
      path: workspace.path,
      branch: workspace.branch,
      base: workspace.base,
      ahead: 424242,
      behind: 17,
      dirty: true,
      commits: ['SENTINEL_COMMIT'],
      log: ['SENTINEL_LOG'],
      statusPorcelain: 'SENTINEL_STATUS',
      diffStat: 'SENTINEL_DIFFSTAT',
      head: 'SENTINEL_HEAD',
      reused: true,
    });
    // The snapshot reached the agent prompt.
    expect(connectAcpMock.mock.calls[0]?.[1]).toMatchObject({ prompt: 'HANDOFF' });
  });
});
