import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import { AcpBackend } from '../../src/backends/acp.js';
import type { BackendRunInput, RunEvent, RunTask } from '../../src/backends/types.js';
import type { AgentConfig } from '../../src/config/schema.js';
import type { AcpPreset } from '../../src/acp/presets.js';
import { AcpAuthRequiredError } from '../../src/acp/errors.js';
import { rejection } from '../fixtures/assertions.js';
import { createTempRepo, type TempRepo } from '../fixtures/tmp-repo.js';
import { FAKE_AGENT } from './helpers.js';

function fakeAgentConfig(env: Record<string, string>): AgentConfig {
  return {
    preset: 'custom',
    command: process.execPath,
    args: [FAKE_AGENT],
    model: null,
    effort: null,
    env,
  };
}

interface BackendFixture {
  repo: TempRepo;
  base: string;
  input: (overrides?: Partial<BackendRunInput>) => BackendRunInput;
}

async function fixture(runId: string, prompt: string): Promise<BackendFixture> {
  const repo = await createTempRepo('itsaplan-backend-');
  const base = await repo.git(['rev-parse', 'HEAD']);
  const task: RunTask = {
    runId,
    source: 'manual',
    instanceName: 'test',
    projectRef: 'test/APP',
    issue: { id: null, identifier: 'APP-1' },
    prompt,
    trigger: 'test',
    attempt: 1,
  };
  return {
    repo,
    base,
    input: (overrides = {}) => ({
      task,
      workspace: { path: repo.path, branch: 'main', base, created: false, pushed: false },
      signal: new AbortController().signal,
      onEvent: () => {},
      ...overrides,
    }),
  };
}

describe('AcpBackend', () => {
  it("starts the agent with the preset's variables, the config's own winning", async () => {
    const f = await fixture('run_presetenv', 'x');
    const agent = fakeAgentConfig({ ITSAPLAN_B: 'config' });
    const command = path.join(f.repo.path, 'agent.sh');
    // node:fs: the file must be executable, and Bun.write ignores `mode`.
    await fs.writeFile(command, '#!/bin/sh\nprintf "%s %s" "$ITSAPLAN_A" "$ITSAPLAN_B" > seen\n', { mode: 0o755 });
    const preset: AcpPreset = { preset: 'claude', command, args: [], source: 'bundled', env: { ITSAPLAN_A: 'preset', ITSAPLAN_B: 'preset' }, loginCommand: null };
    await new AcpBackend({ agent, preset }).run(f.input()).catch(() => {});
    expect(await Bun.file(path.join(f.repo.path, 'seen')).text()).toBe('preset config');
    await f.repo.cleanup();
  });

  it('parses the agent result file into a RunOutcome', async () => {
    const f = await fixture('run_backend1', 'Fix the login bug.');
    const events: RunEvent[] = [];
    const backend = new AcpBackend({
      agent: fakeAgentConfig({ FAKE_ACP_MODE: 'ok' }),
      permissions: { mode: 'workspace', allow: [], deny: [] },
      timeoutMs: 30_000,
    });

    const outcome = await backend.run(f.input({ onEvent: (event) => events.push(event) }));
    expect(outcome.status).toBe('success');
    expect(outcome.summary).toContain('Fake agent completed work for APP-1');
    expect(outcome.checks).toEqual([{ name: 'fake-check', status: 'pass', detail: 'always passes' }]);
    expect(outcome.prs).toEqual([]);
    expect(outcome.commits.length).toBe(1);
    expect(outcome.sessionId).toMatch(/^fake-sess-\d+$/);
    expect(events.some((event) => event.type === 'message')).toBe(true);

    const resultFile = path.join(f.repo.path, '.itsaplan', 'runs', 'run_backend1.json');
    expect(await Bun.file(resultFile).json()).toMatchObject({ status: 'success' });
    await f.repo.cleanup();
  });

  it('falls back to the last agent message when no result file exists', async () => {
    const f = await fixture('run_backend2', 'Fix the search bug.');
    const backend = new AcpBackend({
      agent: fakeAgentConfig({ FAKE_ACP_MODE: 'ok', FAKE_ACP_SKIP_RESULT: '1' }),
      permissions: { mode: 'workspace', allow: [], deny: [] },
      timeoutMs: 30_000,
    });

    const outcome = await backend.run(f.input());
    expect(outcome.status).toBe('success');
    expect(outcome.summary).toContain('without writing a result file');
    // Commits are recomputed from git when the file omits them.
    expect(outcome.commits.length).toBe(1);
    await f.repo.cleanup();
  });

  it('returns canceled when the run is aborted mid-prompt', async () => {
    const f = await fixture('run_backend3', 'Fix the cancel bug.');
    const controller = new AbortController();
    const backend = new AcpBackend({
      agent: fakeAgentConfig({ FAKE_ACP_MODE: 'slow' }),
      permissions: { mode: 'workspace', allow: [], deny: [] },
      timeoutMs: 60_000,
    });

    const outcome = await backend.run(
      f.input({
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === 'message') controller.abort();
        },
      }),
    );
    expect(outcome.status).toBe('canceled');
    await f.repo.cleanup();
  }, 15_000);

  it('surfaces auth_required as an actionable error', async () => {
    const f = await fixture('run_backend4', 'Fix the auth bug.');
    const backend = new AcpBackend({
      agent: fakeAgentConfig({ FAKE_ACP_MODE: 'auth-required' }),
      permissions: { mode: 'workspace', allow: [], deny: [] },
      timeoutMs: 30_000,
    });

    expect(await rejection(backend.run(f.input()))).toBeInstanceOf(AcpAuthRequiredError);
    await f.repo.cleanup();
  });

  it('never marks issues complete or pushes; it only reports the outcome', async () => {
    const f = await fixture('run_backend5', 'Fix the scope bug.');
    const backend = new AcpBackend({
      agent: fakeAgentConfig({ FAKE_ACP_MODE: 'ok' }),
      permissions: { mode: 'workspace', allow: [], deny: [] },
      timeoutMs: 30_000,
    });
    const outcome = await backend.run(f.input());

    // The branch exists locally but was never pushed anywhere.
    expect(outcome.status).toBe('success');
    const remotes = await f.repo.git(['remote']);
    expect(remotes).toBe('');
    const head = await f.repo.git(['rev-parse', 'HEAD']);
    expect(outcome.commits).toEqual([head]);
    await f.repo.cleanup();
  });
});
