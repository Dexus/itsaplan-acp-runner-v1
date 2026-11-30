import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'bun:test';
import { createPermissionHandler } from '../../src/acp/permissions.js';
import { AcpBackend } from '../../src/backends/acp.js';
import type { RunTask } from '../../src/backends/types.js';
import type { PermissionsConfig } from '../../src/config/schema.js';
import { createTempRepo, type TempRepo } from '../fixtures/tmp-repo.js';

const AGENT = path.join(import.meta.dir, '../fixtures/mcp-agent.ts');
const repos: TempRepo[] = [];

afterEach(async () => {
  for (const repo of repos.splice(0)) await repo.cleanup();
});

interface Seen {
  env: Record<string, string>;
  method: string;
  meta: unknown;
  mcpServers: Array<{ type: string; name: string; url: string; headers: Array<{ name: string; value: string }> }>;
  prompt: string;
  answers: Record<string, string>;
}

const QUEUE: Partial<RunTask> = { source: 'queue', serverId: '7', trigger: 'mention', issue: { id: 42, identifier: 'APP-42' }, prompt: 'Do it.', systemPrompt: 'Be careful.' };
const CHAT: Partial<RunTask> = { source: 'chat', serverId: '9', trigger: 'chat', chat: { threadId: 't1', sessionId: null }, prompt: 'Hi there', systemPrompt: 'Be terse.' };

async function run(
  task: Partial<RunTask>,
  options: { server?: { url: string; apiKey: string } | null; env?: Record<string, string>; permissions?: PermissionsConfig; priorSessionId?: string } = {},
): Promise<Seen> {
  const repo = await createTempRepo('itsaplan-mcp-');
  repos.push(repo);
  const out = path.join(repo.path, 'seen.json');
  const server = options.server === undefined ? { url: 'https://plan.example.com/', apiKey: 'agent-key' } : options.server;
  await new AcpBackend({
    agent: { preset: 'custom', command: process.execPath, args: [AGENT], model: null, effort: null, env: { MCP_AGENT_OUT: out, ITSAPLAN_URL: 'http://wrong', ...options.env } },
    timeoutMs: 20_000,
    ...(options.permissions ? { permissions: options.permissions } : {}),
    ...(server ? { server } : {}),
  }).run({
    task: { runId: 'r1', instanceName: 'test', projectRef: 'test/APP', attempt: 1, prompt: '', trigger: 'x', source: 'manual', ...task },
    workspace: { path: repo.path, branch: 'main', base: 'main', created: false, pushed: false },
    ...(options.priorSessionId ? { priorSessionId: options.priorSessionId } : {}),
    signal: new AbortController().signal,
    onEvent: () => {},
  });
  return (await Bun.file(out).json()) as Seen;
}

describe("It's a Plan's MCP server", () => {
  it('is handed to the agent of a queue run, with its key and the run id', async () => {
    const { mcpServers, method } = await run(QUEUE);
    expect(method).toBe('session/new');
    expect(mcpServers).toEqual([
      {
        type: 'http',
        name: expect.stringMatching(/^itsaplan[0-9a-f]{8}$/),
        url: 'https://plan.example.com/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer agent-key' }, { name: 'X-Itsaplan-Run-Id', value: '7' }],
      },
    ]);
  });

  it('has another name in every run, so that nothing in the worktree can take it', async () => {
    const names = await Promise.all([run(QUEUE), run(QUEUE)]);
    expect(names[0]!.mcpServers[0]!.name).not.toBe(names[1]!.mcpServers[0]!.name);
  });

  it('is handed to a chat without a run id, also when the session is resumed', async () => {
    const { mcpServers, method } = await run(CHAT, { priorSessionId: 's' });
    expect(method).toBe('session/load');
    expect(mcpServers[0]!.headers).toEqual([{ name: 'Authorization', value: 'Bearer agent-key' }]);
  });

  it('is handed to the new session as well when the old one cannot be loaded', async () => {
    const { mcpServers, method } = await run(CHAT, { priorSessionId: 's', env: { MCP_AGENT_LOAD_FAIL: '1' } });
    expect(method).toBe('session/new');
    expect(mcpServers).toHaveLength(1);
  });

  it('goes to the Claude CLI over stdin: on its command line every local process could read the key', async () => {
    const meta = { claudeCode: { options: { mcpServersDelivery: 'initialize' } } };
    expect((await run(QUEUE)).meta).toEqual(meta);
    expect((await run(CHAT, { priorSessionId: 's' })).meta).toEqual(meta);
    // An older CLI cannot take servers that way, and need not when there are none.
    expect((await run({ ...QUEUE, source: 'manual' })).meta).toBeUndefined();
  });

  it('is left out without a key, for runs the server did not hand out, and for an agent without HTTP MCP', async () => {
    expect((await run(QUEUE, { server: null })).mcpServers).toEqual([]);
    for (const source of ['board', 'manual'] as const) expect((await run({ ...QUEUE, source })).mcpServers).toEqual([]);
    expect((await run(QUEUE, { env: { MCP_AGENT_NO_HTTP: '1' } })).mcpServers).toEqual([]);
  });
});

describe('the run variables', () => {
  it('are those of the official runner for a queue run, over what the config sets', async () => {
    expect((await run(QUEUE)).env).toEqual({
      ITSAPLAN_URL: 'https://plan.example.com/',
      ITSAPLAN_API_KEY: 'agent-key',
      ITSAPLAN_TRIGGER: 'mention',
      ITSAPLAN_SYSTEM_PROMPT: 'Be careful.',
      ITSAPLAN_TIMEOUT_MS: '20000',
      ITSAPLAN_RUN_ID: '7',
      ITSAPLAN_ISSUE: 'APP-42',
      ITSAPLAN_ISSUE_ID: '42',
    });
  });

  it('are those of the official runner for a chat message', async () => {
    expect((await run(CHAT)).env).toEqual({
      ITSAPLAN_URL: 'https://plan.example.com/',
      ITSAPLAN_API_KEY: 'agent-key',
      ITSAPLAN_TRIGGER: 'chat',
      ITSAPLAN_SYSTEM_PROMPT: 'Be terse.',
      ITSAPLAN_TIMEOUT_MS: '20000',
      ITSAPLAN_THREAD_ID: 't1',
      ITSAPLAN_MESSAGE_ID: '9',
      ITSAPLAN_SESSION_ID: '',
    });
  });

  it('are left out for runs the server did not hand out', async () => {
    expect((await run({ ...QUEUE, source: 'manual' })).env).toEqual({ ITSAPLAN_URL: 'http://wrong' });
  });
});

describe('the prompt', () => {
  it('of a chat message is the message, not an issue handoff', async () => {
    expect((await run(CHAT)).prompt).toBe('Be terse.\n\nHi there');
  });

  it('of a queue run is the handoff', async () => {
    expect((await run(QUEUE)).prompt).toStartWith('# Agent handoff — APP-42');
  });
});

describe('MCP calls and the permission policy', () => {
  it('workspace mode allows those to the server it handed out, once, and no others', async () => {
    expect((await run(QUEUE)).answers).toEqual({
      'claude ours': 'once',
      'claude other': 'no',
      'claude other, title ours': 'no',
      'claude longer name': 'no',
      'no tool name, title ours': 'no',
      'codex ours': 'once',
      'codex other': 'no',
      'codex unannounced': 'no',
      'codex unmarked': 'no',
      'codex other session': 'no',
      'codex parallel, ours': 'once',
      'codex parallel, other': 'no',
      'unmarked, input names ours': 'no',
      shell: 'always',
    });
  });

  it('workspace mode allows none when it handed out no server', async () => {
    const { answers } = await run(QUEUE, { server: null });
    expect(new Set(Object.entries(answers).filter(([label]) => label !== 'shell').map(([, answer]) => answer))).toEqual(new Set(['no']));
  });

  it('ask mode denies a foreign server unseen and prompts for its own', async () => {
    const stdin = new PassThrough();
    let shown = '';
    const handler = createPermissionHandler({ mode: 'ask', allow: [], deny: [] }, import.meta.dir, {
      mcpServer: 'ours',
      interactive: true,
      streams: { stdin, stderr: { write: (text: string) => { shown += text; if (text.includes('allow?')) stdin.write('y\n'); } } },
    });
    const ask = async (mcpServer: string) =>
      (await handler({ sessionId: 's', toolCallId: 't', kind: 'other', mcpServer, options: [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }] })).outcome;
    expect(await ask('other')).toEqual({ outcome: 'selected', optionId: 'no' });
    expect(shown).toBe('');
    expect(await ask('ours')).toEqual({ outcome: 'selected', optionId: 'once' });
    expect(shown).toContain('allow?');
  });

  it('strict mode still goes by its allow-list alone', async () => {
    const { answers } = await run(QUEUE, { permissions: { mode: 'strict', allow: ['ls'], deny: [] } });
    expect(answers).toMatchObject({ 'claude ours': 'no', 'codex ours': 'no', shell: 'always' });
  });
});
