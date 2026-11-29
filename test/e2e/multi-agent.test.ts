import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, type Harness, type RemoteRepo } from './harness.js';

/**
 * Multi-agent: one deployment, N delegable agents. The fake server hands
 * each api key only its own runs (what the real server does for external
 * agent keys), so delegation fan-out is observable end to end.
 */
describe('e2e multi-agent delegation', () => {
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
    server.queueResultKeys.clear();
    server.queueEvents.clear();
    server.worklogs.clear();
    server.comments.clear();
    server.requests.length = 0;
    server.meByKey.clear();
  });

  function twoAgentHarness(): Promise<Harness> {
    // Each key resolves to a distinct user id, exactly like real external
    // agent keys: /me with key-a reports user-a.
    server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
    server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
    return buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      agents: [
        {
          name: 'claude-primary',
          preset: 'claude',
          apiKey: 'key-a',
          env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' },
        },
        {
          name: 'codex-reviewer',
          preset: 'codex',
          apiKey: 'key-b',
          env: { FAKE_ACP_SESSION_ID: 'sess-agent-b' },
        },
      ],
    });
  }

  it('each agent claims only its own runs and is attributed everywhere', async () => {
    harness = await twoAgentHarness();
    server.enqueueRun({ id: 'run_a', issueId: 1, issueIdentifier: 'APP-1', apiKey: 'key-a' });
    server.enqueueRun({ id: 'run_b', issueId: 2, issueIdentifier: 'APP-2', apiKey: 'key-b' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 2, started: 2, succeeded: 2 });
    expect(summary.instances[0]!.agents.map((agent) => agent.name)).toEqual([
      'claude-primary',
      'codex-reviewer',
    ]);
    expect(summary.instances[0]!.agents.every((agent) => agent.counts.claimed === 1)).toBe(true);

    // Each run executed with its agent's env and is attributed in the ledger.
    const runA = harness.ledger.getRun('q-work-run_a~1');
    const runB = harness.ledger.getRun('q-work-run_b~1');
    expect(runA?.agent).toBe('claude-primary');
    expect(runA?.acpSessionId).toBe('sess-agent-a');
    expect(runB?.agent).toBe('codex-reviewer');
    expect(runB?.acpSessionId).toBe('sess-agent-b');

    // Each result was reported under the claiming agent's key.
    expect(server.queueResultKeys.get('run_a')).toBe('key-a');
    expect(server.queueResultKeys.get('run_b')).toBe('key-b');
    expect(server.queueResults.get('run_a')!['status']).toBe('success');
    expect(server.queueResults.get('run_b')!['status']).toBe('success');

    // Worklogs carry the agent name that actually ran and its own key.
    const worklogA = server.worklogs.get(1) ?? [];
    const worklogB = server.worklogs.get(2) ?? [];
    expect(worklogA).toHaveLength(1);
    expect(worklogA[0]!.apiKey).toBe('key-a');
    expect(String(worklogA[0]!.entry['note'])).toContain('claude-primary');
    expect(worklogB).toHaveLength(1);
    expect(worklogB[0]!.apiKey).toBe('key-b');
    expect(String(worklogB[0]!.entry['note'])).toContain('codex-reviewer');
  });

  it('a key never claims another agent\u2019s run', async () => {
    harness = await twoAgentHarness();
    server.enqueueRun({ id: 'run_c', issueId: 3, issueIdentifier: 'APP-3', apiKey: 'key-b' });

    // Agent A's queue pass must not take agent B's run; only B claims it.
    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts).toMatchObject({ claimed: 1, succeeded: 1 });
    const run = harness.ledger.getRun('q-work-run_c~1');
    expect(run?.agent).toBe('codex-reviewer');
    expect(server.queueResultKeys.get('run_c')).toBe('key-b');
  });

  it('chat messages are claimed only by the agent whose key the message is for', async () => {
    server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
    server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, chat: true },
      agents: [
        {
          name: 'claude-primary',
          apiKey: 'key-a',
          env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' },
        },
        { name: 'codex-reviewer', apiKey: 'key-b' },
      ],
    });
    server.enqueueChatMessage({ id: 501, threadId: 'thread-1', apiKey: 'key-a' });

    const summary = await harness.runOnce();
    expect(summary.instances[0]!.counts.claimed).toBe(1);

    // The chat run row names the agent whose key claimed it.
    const runs = harness.ledger.listRuns({ source: 'chat', limit: 10 });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.agent).toBe('claude-primary');
    expect(server.chatResults.get('501')!['status']).toBe('success');
  });

  it('an agent switch mid-thread starts a fresh session, never the other agent\u2019s', async () => {
    server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
    server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true, chat: true },
      agents: [
        // A's runs use a fixed session id; B leaves session/new to the
        // fake agent, so a fresh B session is distinguishable.
        { name: 'claude-primary', apiKey: 'key-a', env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' } },
        { name: 'codex-reviewer', apiKey: 'key-b' },
      ],
    });

    // Claude answers thread-15 first and binds its session. (The thread id is
    // unique in this file: chat worktrees are named after it and the repo is
    // shared across this suite's harnesses.)
    server.enqueueChatMessage({ id: 511, threadId: 'thread-switch', apiKey: 'key-a' });
    await harness.runOnce();
    const claudeRun = harness.ledger.listRuns({ source: 'chat', limit: 10 }).find((row) => row.id === 'c-work-511');
    expect(claudeRun?.acpSessionId).toBe('sess-agent-a');
    expect(harness.ledger.chatThreads.get('work', 'thread-switch')).toMatchObject({ acpSessionId: 'sess-agent-a', agent: 'claude-primary' });

    // Codex takes the next message on the same thread. Chat refuses the
    // stored session (wrong agent) and that refusal is final: the run must
    // start a fresh session, not load claude's.
    server.enqueueChatMessage({ id: 512, threadId: 'thread-switch', apiKey: 'key-b' });
    await harness.runOnce();

    const codexRun = harness.ledger.listRuns({ source: 'chat', limit: 10 }).find((row) => row.id === 'c-work-512');
    expect(codexRun?.agent).toBe('codex-reviewer');
    expect(codexRun?.acpSessionId).not.toBe('sess-agent-a');
    expect(codexRun?.acpSessionId).toMatch(/^fake-sess-/);
    // The thread rebinds to codex's fresh session after the report.
    expect<string | null | undefined>(harness.ledger.chatThreads.get('work', 'thread-switch')!.acpSessionId).toBe(codexRun?.acpSessionId);
  });

  describe('board delegation-first eligibility', () => {
    const UPDATED_AT = '2026-01-01T00:00:00Z';

    function delegatedIssues(): void {
      server.setBoardIssues([
        { id: 11, identifier: 'APP-11', columnId: 'col-1', assigneeUserId: 'user-a', updatedAt: UPDATED_AT },
        { id: 12, identifier: 'APP-12', columnId: 'col-1', delegateUserId: 'user-b', updatedAt: UPDATED_AT },
        { id: 13, identifier: 'APP-13', columnId: 'col-1', updatedAt: UPDATED_AT }, // unassigned
        { id: 14, identifier: 'APP-14', columnId: 'col-1', assigneeUserId: 'foreign-user', updatedAt: UPDATED_AT },
      ]);
    }

    /** A --once pass claims at most one board issue; run passes until quiet. */
    async function runBoardPasses(passes: number): Promise<void> {
      for (let index = 0; index < passes; index += 1) {
        await harness.runOnce();
      }
    }

    it('picks up only issues delegated to configured agents, run by the matching agent', async () => {
      // A fresh remote per test: a pushed branch from an earlier harness
      // would otherwise look checked-out outside this harness's root.
      const boardRemote = await makeRemoteRepo();
      server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
      server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
      harness = await buildHarness({
        remote: boardRemote,
        serverUrl: server.baseUrl,
        enable: { queue: true, board: true },
        personalKey: 'board-key',
        agents: [
          { name: 'claude-primary', apiKey: 'key-a', env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' } },
          { name: 'codex-reviewer', apiKey: 'key-b', env: { FAKE_ACP_SESSION_ID: 'sess-agent-b' } },
        ],
      });
      delegatedIssues();

      await runBoardPasses(2);
      const runs = harness.ledger.listRuns({ source: 'board', limit: 10 });
      expect(runs).toHaveLength(2);

      // Issue 11 (assigned to A) ran under agent A; issue 12 (delegated to
      // B) ran under agent B. Unassigned and foreign issues never ran.
      const byIssue = new Map(runs.map((run) => [run.issueRef, run]));
      expect(byIssue.get('work/APP:11')?.agent).toBe('claude-primary');
      expect(byIssue.get('work/APP:12')?.agent).toBe('codex-reviewer');
      expect([...byIssue.keys()].sort()).toEqual(['work/APP:11', 'work/APP:12']);

      // Comments attribute the agent that ran the issue.
      expect(server.commentBodies(11)[0]).toContain(`agent=claude-primary`);
      expect(server.commentBodies(12)[0]).toContain(`agent=codex-reviewer`);
      expect(server.commentBodies(13)).toHaveLength(0);
      expect(server.commentBodies(14)).toHaveLength(0);
      await boardRemote.cleanup();
    });

    it('an issue delegated to an unconfigured agent is never picked up', async () => {
      const boardRemote = await makeRemoteRepo();
      server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
      harness = await buildHarness({
        remote: boardRemote,
        serverUrl: server.baseUrl,
        enable: { queue: true, board: true },
        personalKey: 'board-key',
        // Only agent A is configured; issue 12 is delegated to user-b.
        agents: [{ name: 'claude-primary', apiKey: 'key-a', env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' } }],
      });
      delegatedIssues();

      await runBoardPasses(2);
      const runs = harness.ledger.listRuns({ source: 'board', limit: 10 });
      expect(runs).toHaveLength(1);
      expect(runs[0]!.issueRef).toBe('work/APP:11');
      expect(runs[0]!.agent).toBe('claude-primary');
      expect(harness.ledger.listRuns({ issueRef: 'work/APP:12', limit: 5 })).toHaveLength(0);
      await boardRemote.cleanup();
    });

    it('anyAssignee restores the old vacuum behavior under the first agent', async () => {
      const boardRemote = await makeRemoteRepo();
      server.meByKey.set('key-a', { id: 'user-a', name: 'Agent A' });
      server.meByKey.set('key-b', { id: 'user-b', name: 'Agent B' });
      harness = await buildHarness({
        remote: boardRemote,
        serverUrl: server.baseUrl,
        enable: { queue: true, board: true },
        personalKey: 'board-key',
        anyAssignee: true,
        agents: [
          { name: 'claude-primary', apiKey: 'key-a', env: { FAKE_ACP_SESSION_ID: 'sess-agent-a' } },
          { name: 'codex-reviewer', apiKey: 'key-b', env: { FAKE_ACP_SESSION_ID: 'sess-agent-b' } },
        ],
      });
      delegatedIssues();

      // All four open issues are eligible again. An issue with no identity
      // match runs under the first agent; issue 12 still names agent B
      // because its delegate matches B even in anyAssignee mode.
      await runBoardPasses(4);
      const runs = harness.ledger.listRuns({ source: 'board', limit: 10 });
      expect(runs).toHaveLength(4);
      const byIssue = new Map(runs.map((run) => [run.issueRef, run.agent]));
      expect(byIssue.get('work/APP:12')).toBe('codex-reviewer');
      for (const issueId of [11, 13, 14]) {
        expect(byIssue.get(`work/APP:${issueId}`)).toBe('claude-primary');
      }
      await boardRemote.cleanup();
    });
  });

  it('board intake is disabled by default (delegation-first posture)', async () => {
    harness = await buildHarness({ remote, serverUrl: server.baseUrl, enable: { queue: true } });
    expect(harness.instance.intake.board.enabled).toBe(false);
    // One board-only scanner never started: no board route was hit even
    // after a full pass.
    server.requests.length = 0;
    await harness.runOnce();
    expect(server.count('/projects/APP/issues/board')).toBe(0);
  });
});
