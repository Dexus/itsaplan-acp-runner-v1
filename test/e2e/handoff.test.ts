import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { runGit } from '../fixtures/tmp-repo.js';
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

/**
 * KEY TEST — two different agents, the same issue, sequentially: the second
 * run reuses the first run's branch and worktree, sees its commits, and its
 * handoff pack carries the first run's summary.
 */
describe('e2e two agents, one issue', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let agentLog: string;
  let harnessA: Harness;
  let harnessB: Harness;
  let sharedStateDir: string;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
    remote = await makeRemoteRepo();
    sharedStateDir = await fs.mkdtemp(path.join(path.dirname(fakeAgentPath), '..', 'handoff-state-'));
    agentLog = path.join(sharedStateDir, 'agent-log.ndjson');
  });

  afterAll(async () => {
    await server.stop();
    await remote.cleanup();
    await fs.rm(sharedStateDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    // State dir is shared on purpose; only close the ledgers here.
    try {
      harnessA?.ledger.close();
    } catch {
      // already closed
    }
    try {
      harnessB?.ledger.close();
    } catch {
      // already closed
    }
  });

  it('reuses the branch and worktree and hands off history between agents', async () => {
    // Machine state (ledger + worktrees) is shared; only the agent preset
    // differs, which is exactly the two-agent handoff scenario.
    harnessA = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir: sharedStateDir,
      enable: { queue: true },
      agentPreset: 'claude',
      agentEnv: { FAKE_ACP_LOG: agentLog },
    });
    harnessB = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      stateDir: sharedStateDir,
      enable: { queue: true },
      agentPreset: 'codex',
      agentEnv: { FAKE_ACP_LOG: agentLog },
    });

    server.enqueueRun({ id: 'run_1', issueId: 1, issueIdentifier: 'APP-1', prompt: 'First agent: add the feature.' });
    await harnessA.runOnce();
    const firstRun = harnessA.ledger.getRun('q-work-run_1~1');
    expect(firstRun?.status).toBe('success');
    const firstSummary = JSON.parse(firstRun!.resultJson!) as { summary: string; commits: string[] };
    expect(firstSummary.commits).toHaveLength(1);

    server.enqueueRun({ id: 'run_2', issueId: 1, issueIdentifier: 'APP-1', prompt: 'Second agent: continue.' });
    await harnessB.runOnce();
    const secondRun = harnessB.ledger.getRun('q-work-run_2~1');
    expect(secondRun?.status).toBe('success');

    // Same branch and same worktree, reused rather than recreated.
    expect(secondRun!.branch).toBe(firstRun!.branch);
    expect(secondRun!.workspacePath).toBe(firstRun!.workspacePath);
    expect(secondRun!.workspacePath).toContain(path.join('work', 'APP', 'APP-1'));

    // The second run saw the first agent's commit in the worktree.
    const log = await runGit(secondRun!.workspacePath!, ['log', '--oneline', '-n', '10', 'main..itsaplan/APP-1']);
    const commitLines = log.split('\n').filter((line) => line.length > 0);
    expect(commitLines.length).toBe(2);
    expect(commitLines.some((line) => line.includes('fake agent change for APP-1'))).toBe(true);

    // The second agent's handoff contains the first run's id, summary, and
    // commit; the two agents never share an ACP session.
    const lines = await readAgentLog(agentLog);
    const prompts = lines.filter((line) => line.method === 'session/prompt');
    expect(prompts.length).toBeGreaterThanOrEqual(2);
    const secondPrompt = JSON.stringify(prompts.at(-1));
    expect(secondPrompt).toContain('q-work-run_1~1');
    expect(secondPrompt).toContain(firstSummary.summary);
    expect(secondPrompt).toContain(firstSummary.commits[0]!);

    const loads = lines.filter((line) => line.method === 'session/load');
    expect(loads).toHaveLength(0);
  });

  it('hands a fresh machine the issue comments from the server', async () => {
    // A prior human summary lives on the issue; the runner's ledger is fresh.
    server.comments.set(2, [
      { body: 'Previous attempt context: the login test is flaky, see run notes.', createdAt: '2026-11-20T10:00:00Z' },
    ]);
    const stateDir = await fs.mkdtemp(path.join(path.dirname(fakeAgentPath), '..', 'handoff-fresh-'));

    try {
      const harness = await buildHarness({
        remote,
        serverUrl: server.baseUrl,
        stateDir,
        enable: { queue: true },
        agentEnv: { FAKE_ACP_LOG: agentLog },
      });
      server.enqueueRun({ id: 'run_9', issueId: 2, issueIdentifier: 'APP-2', prompt: 'Fresh machine: continue.' });
      await harness.runOnce();
      const run = harness.ledger.getRun('q-work-run_9~1');
      expect(run?.status).toBe('success');

      // The prompt carries the server's prior comment into a fresh machine.
      const lines = await readAgentLog(agentLog);
      const prompts = lines.filter((line) => line.method === 'session/prompt');
      const prompt = JSON.stringify(prompts.at(-1));
      expect(prompt).toContain('Previous attempt context: the login test is flaky');
    } finally {
      await fs.rm(stateDir, { recursive: true, force: true });
    }
  });
});
