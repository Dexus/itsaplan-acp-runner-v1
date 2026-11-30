#!/usr/bin/env bun
/**
 * Fake ACP agent for tests. Dependency-free: speaks ACP v1 over newline
 * delimited JSON-RPC on stdio using only built-in modules.
 *
 * FAKE_ACP_MODE selects the behavior:
 *   ok (default)      message chunks, file edit, best-effort commit, result file
 *   permission         asks session/request_permission before the write
 *   crash              exits non-zero right after session/prompt starts
 *   crash-telling      exits with an env value on stderr, across whatever character it is cut at
 *   slow               keeps the prompt pending until session/cancel
 *   slow-end-turn      like slow, but answers the cancel with end_turn (non-compliant agent)
 *   ignore-cancel      never answers the prompt and exits 0 on SIGTERM
 *   hold-stdout        like ignore-cancel, with a background child (its pid is
 *                      the message) that keeps stdout open after the exit
 *   last-words         ignores the cancel; on SIGTERM its last message and its answer
 *                      reach the pipe a moment after it exited
 *   answer-on-kill     ignores the cancel and stdin EOF; answers on SIGTERM and exits a moment later
 *   crash-new          fails session/new by exiting 7
 *   exit-zero          exits 0 in the middle of the prompt
 *   no-load            advertises agentCapabilities.loadSession: false
 *   auth-required      fails session/new with -32000
 *   tool-calls         emits tool_call + tool_call_update + usage_update
 *   long-command       a tool call whose title is longer than the server accepts
 *   plan               emits a plan update
 *   silent             no updates, just end_turn
 *   hang-init          never answers initialize (deadline/abort tests)
 *
 * Extra env knobs:
 *   FAKE_ACP_TARGET       path used by permission mode (default: inside cwd)
 *   FAKE_ACP_SKIP_RESULT  skip writing the result file (ok/permission modes)
 *   FAKE_ACP_LOAD_FAIL    make session/load fail with -32002
 *   FAKE_ACP_LOG          append one JSON line per request to this file
 *   FAKE_ACP_ECHO_ENV     name of an env var whose value the agent echoes
 *                         into its message and result summary (redaction
 *                         tests plant a secret there)
 *   FAKE_ACP_DELAY_MS     hold session/prompt for this many ms (timing tests)
 *   FAKE_ACP_SESSION_UUID generate a random UUID session id (the /events
 *                         binding contract), instead of fake-sess-<n>
 */

// node:fs only for appendFileSync: Bun has no append API, and concurrent agents
// append to one request log (a read-modify-write through Bun.write would lose lines).
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const MODE = process.env.FAKE_ACP_MODE ?? 'ok';

/** @type {Map<string, {id: string, cwd: string, pendingCancel: {id: unknown, stopReason?: string} | null}>} */
const sessions = new Map();
const clientRequests = new Map(); // id -> resolve(result)
let sessionCounter = 0;
let requestCounter = 0;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function respondError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

function notify(sessionId, update) {
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
}

function messageChunk(sessionId, text) {
  notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
}

function logRequest(method, params) {
  const file = process.env.FAKE_ACP_LOG;
  if (!file) return;
  try {
    appendFileSync(file, `${JSON.stringify({ method, params })}\n`);
  } catch {
    // logging is best-effort
  }
}

function requestPermission(sessionId, params) {
  return new Promise((resolve) => {
    requestCounter += 1;
    const id = `perm-${requestCounter}`;
    clientRequests.set(id, resolve);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params });
  });
}

function git(cwd, args) {
  try {
    const result = Bun.spawnSync(
      ['git', '-c', 'user.name=Fake ACP Agent', '-c', 'user.email=fake-agent@example.com', '-c', 'commit.gpgsign=false', ...args],
      {
        cwd,
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    );
    return { status: result.exitCode, stdout: result.stdout.toString() };
  } catch (error) {
    // Bun.spawnSync throws for a missing git; the callers read `status` and skip
    // the commit instead of crashing with a different shape.
    return { status: null, error, stdout: '' };
  }
}

async function doWork(sessionId, promptText) {
  const session = sessions.get(sessionId);
  const cwd = session?.cwd ?? process.cwd();
  messageChunk(sessionId, `Fake agent working in ${cwd}.\n`);

  const identifier = /^# Agent handoff — (.+)$/m.exec(promptText)?.[1] ?? 'unknown-issue';
  // Local run ids are `<source-prefix>-<instance>-<serverId>` shaped.
  const runId = /^- Run: `([0-9A-Za-z._~-]+)`/m.exec(promptText)?.[1];

  // Edit a file in the worktree (best-effort).
  const filePath = path.join(cwd, 'fake-agent.txt');
  await Bun.write(filePath, `fake agent output for ${identifier} at ${new Date().toISOString()}\n`);

  // Commit it when the workspace is a git repo (`.git` is a directory in a
  // clone and a file in a worktree; Bun.file().exists() is false for directories).
  let sha = null;
  if (await Bun.file(path.join(cwd, '.git')).stat().then(() => true, () => false)) {
    git(cwd, ['add', 'fake-agent.txt']);
    const commit = git(cwd, ['commit', '-m', `fake agent change for ${identifier}`]);
    if (commit.status === 0) {
      const rev = git(cwd, ['rev-parse', 'HEAD']);
      if (rev.status === 0) sha = rev.stdout.trim();
    }
  }

  // Write the result file the runner parses.
  const echoVar = process.env.FAKE_ACP_ECHO_ENV;
  const echo = echoVar ? String(process.env[echoVar] ?? '') : '';
  if (runId && !process.env.FAKE_ACP_SKIP_RESULT) {
    const relative = `.itsaplan/runs/${runId}.json`;
    const absolute = path.join(cwd, relative);
    await Bun.write(
      absolute,
      `${JSON.stringify(
        {
          status: 'success',
          summary: `Fake agent completed work for ${identifier}.${echo ? ` Used ${echo}.` : ''}`,
          checks: [{ name: 'fake-check', status: 'pass', detail: 'always passes' }],
          prs: [],
          commits: sha ? [sha] : [],
        },
        null,
        2,
      )}\n`,
      { createPath: true },
    );
    messageChunk(sessionId, `Committed ${sha ?? 'nothing'} and wrote ${relative}.\n`);
    if (echo) messageChunk(sessionId, `Token in play: ${echo}\n`);
    messageChunk(sessionId, `ITSAPLAN_RESULT: ${relative}\n`);
  } else {
    messageChunk(sessionId, 'Fake agent completed without writing a result file.\n');
  }
  return sha;
}

async function handlePrompt(id, params) {
  const sessionId = params.sessionId;
  const session = sessions.get(sessionId);
  const text = (params.prompt ?? [])
    .map((block) => (block?.type === 'text' ? block.text : ''))
    .join('');

  // Test hook: hold the turn so timing (instance caps, overlap) is observable.
  const delayMs = Number.parseInt(process.env.FAKE_ACP_DELAY_MS ?? '0', 10);
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));

  switch (MODE) {
    case 'crash': {
      messageChunk(sessionId, 'about to crash\n');
      process.exit(1);
    }
    case 'crash-telling': {
      process.stderr.write(`${'x'.repeat(975)}${`${process.env[process.env.FAKE_ACP_ECHO_ENV]} `.repeat(100)}\n`);
      process.exit(1);
    }
    case 'slow': {
      messageChunk(sessionId, 'working slowly; send session/cancel to stop\n');
      if (session) session.pendingCancel = { id };
      return;
    }
    case 'slow-end-turn': {
      messageChunk(sessionId, 'working slowly; send session/cancel to stop\n');
      if (session) session.pendingCancel = { id, stopReason: 'end_turn' };
      return;
    }
    case 'exit-zero': {
      messageChunk(sessionId, 'leaving early\n');
      process.exit(0);
    }
    case 'ignore-cancel':
    case 'hold-stdout': {
      process.on('SIGTERM', () => process.exit(0));
      const holder = MODE === 'hold-stdout' ? Bun.spawn(['sleep', '45'], { stdout: 'inherit' }) : null;
      messageChunk(sessionId, holder === null ? 'working; session/cancel is ignored\n' : String(holder.pid));
      return;
    }
    case 'last-words': {
      process.on('SIGTERM', () => {
        const update = { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'last words' } };
        const lines = [
          { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } },
          { jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } },
        ].map((line) => JSON.stringify(line));
        // A child that shares stdout writes them, so they are always later than the exit.
        Bun.spawn(['sh', '-c', 'sleep 0.3; printf "%s\\n" "$@"', 'sh', ...lines], { stdout: 'inherit' });
        process.exit(0);
      });
      messageChunk(sessionId, 'working; ');
      return;
    }
    case 'answer-on-kill': {
      process.on('SIGTERM', () => {
        respond(id, { stopReason: 'end_turn' });
        setTimeout(() => process.exit(0), 500);
      });
      messageChunk(sessionId, 'working; ');
      return;
    }
    case 'silent': {
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    case 'tool-calls': {
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-1',
        title: 'Bash command: echo hello',
        kind: 'execute',
        status: 'pending',
        rawInput: {},
      });
      // As real agents do: the arguments come after the call.
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', rawInput: { command: 'echo' } });
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'in_progress', rawInput: { command: 'echo hello' } });
      notify(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-1',
        status: 'completed',
        rawOutput: 'hello\n',
      });
      notify(sessionId, {
        sessionUpdate: 'usage_update',
        used: 1000,
        size: 200000,
        cost: { amount: 0.01, currency: 'USD' },
      });
      messageChunk(sessionId, 'Ran echo hello.\n');
      respond(id, { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 7, cachedReadTokens: 20, cachedWriteTokens: 5, totalTokens: 35 } });
      return;
    }
    case 'long-command': {
      const title = `cd /tmp && echo ${'x'.repeat(263)}`;
      notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'long-1', title, kind: 'execute', status: 'pending' });
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'long-1', status: 'completed', rawOutput: 'x' });
      messageChunk(sessionId, 'Done.\n');
      // No usage_update: an agent that tells its usage only at the end.
      respond(id, { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 7, cachedReadTokens: 20, cachedWriteTokens: 5, totalTokens: 35 } });
      return;
    }
    case 'plan': {
      notify(sessionId, {
        sessionUpdate: 'plan',
        entries: [
          { content: 'Understand the request', priority: 'high', status: 'completed' },
          { content: 'Finish the work', priority: 'medium', status: 'in_progress' },
        ],
      });
      messageChunk(sessionId, 'Planned two steps.\n');
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    case 'permission': {
      const cwd = session?.cwd ?? process.cwd();
      const target = process.env.FAKE_ACP_TARGET ?? path.join(cwd, 'fake-agent.txt');
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tool-perm-1',
        title: `Edit file: ${target}`,
        kind: 'edit',
        status: 'pending',
        rawInput: { path: target, content: 'x' },
      });
      const answer = await requestPermission(sessionId, {
        sessionId,
        toolCall: {
          toolCallId: 'tool-perm-1',
          title: `Edit file: ${target}`,
          kind: 'edit',
          rawInput: { path: target },
        },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      });
      const outcome = answer?.outcome ?? {};
      if (outcome.outcome === 'cancelled') {
        respond(id, { stopReason: 'cancelled' });
        return;
      }
      const allowed = outcome.outcome === 'selected' && /^allow/.test(String(outcome.optionId ?? ''));
      notify(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tool-perm-1',
        status: allowed ? 'in_progress' : 'failed',
        title: `Edit file: ${target}`,
      });
      if (!allowed) {
        messageChunk(sessionId, 'Permission denied by the client; nothing was changed.\n');
        respond(id, { stopReason: 'end_turn' });
        return;
      }
      await doWork(sessionId, text);
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-perm-1', status: 'completed' });
      respond(id, { stopReason: 'end_turn' });
      return;
    }
    default: {
      // ok and no-load behave the same once a session exists.
      await doWork(sessionId, text);
      respond(id, { stopReason: 'end_turn' });
      return;
    }
  }
}

/** Newline-delimited messages from stdin; `\r\n` line endings are accepted. */
async function* lines(stream) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      yield line.replace(/\r$/, '');
    }
  }
  if (buffer.length > 0) yield buffer.replace(/\r$/, '');
}

function handleLine(line) {
  if (line.trim().length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== 'object') return;

  // Response to a client-side request we issued (permissions).
  if (!('method' in message) && 'id' in message && clientRequests.has(String(message.id))) {
    const resolve = clientRequests.get(String(message.id));
    clientRequests.delete(String(message.id));
    resolve(message.error ? { outcome: { outcome: 'cancelled' } } : message.result);
    return;
  }

  if (typeof message.method !== 'string') return;
  const { method, params = {} } = message;
  const id = 'id' in message ? message.id : undefined;
  logRequest(method, params);

  switch (method) {
    case 'initialize': {
      if (MODE === 'hang-init') return; // stay silent; the runner must kill us
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: MODE !== 'no-load' },
        agentInfo: { name: 'fake-acp-agent', title: 'Fake ACP Agent', version: '1.0.0' },
      });
      return;
    }
    case 'session/new': {
      if (MODE === 'auth-required') {
        respondError(id, -32000, 'Authentication required', {
          authMethods: [{ id: 'fake-login', type: 'agent', name: 'Fake agent login' }],
        });
        return;
      }
      if (MODE === 'crash-new') {
        process.stderr.write('no session today\n');
        process.exit(7);
      }
      sessionCounter += 1;
      // Live smokes can force a UUID (the server's /events session binding
      // rejects free-form ids). FAKE_ACP_SESSION_UUID generates one instead
      // of using a configured env value, which the runner treats as a
      // secret and redacts from server-bound payloads.
      const sessionId =
        process.env.FAKE_ACP_SESSION_ID ??
        (process.env.FAKE_ACP_SESSION_UUID === '1' ? crypto.randomUUID() : `fake-sess-${sessionCounter}`);
      sessions.set(sessionId, { id: sessionId, cwd: params.cwd ?? process.cwd(), pendingCancel: null });
      respond(id, { sessionId });
      return;
    }
    case 'session/load': {
      if (process.env.FAKE_ACP_LOAD_FAIL) {
        respondError(id, -32002, 'Resource not found', { sessionId: params.sessionId });
        return;
      }
      const sessionId = params.sessionId;
      if (!sessions.has(sessionId)) {
        sessions.set(sessionId, { id: sessionId, cwd: params.cwd ?? process.cwd(), pendingCancel: null });
      }
      // As the protocol asks: the whole conversation so far, before the answer.
      notify(sessionId, { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'OLD QUESTION' } });
      notify(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'old-tool', title: `OLD ${'x'.repeat(300)}`, kind: 'execute', status: 'completed' });
      notify(sessionId, { sessionUpdate: 'usage_update', used: 999_999, size: 1_000_000 });
      messageChunk(sessionId, 'OLD ANSWER');
      respond(id, {});
      return;
    }
    case 'session/prompt': {
      void handlePrompt(id, params);
      return;
    }
    case 'session/cancel': {
      const session = sessions.get(params.sessionId);
      if (session?.pendingCancel) {
        const pending = session.pendingCancel;
        session.pendingCancel = null;
        respond(pending.id, { stopReason: pending.stopReason ?? 'cancelled' });
      }
      return;
    }
    case 'session/close': {
      respond(id, {});
      return;
    }
    default: {
      if (id !== undefined) respondError(id, -32601, `Method not found: ${method}`);
      return;
    }
  }
}

for await (const line of lines(Bun.stdin.stream())) handleLine(line);

// stdin closed: no further message can arrive.
process.exit(0);
