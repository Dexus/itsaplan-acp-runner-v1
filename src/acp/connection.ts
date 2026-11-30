import {
  client,
  ndJsonStream,
  RequestError,
  type ClientContext,
  type McpServer,
  type PromptResponse,
  type RequestPermissionResponse,
} from '@agentclientprotocol/sdk';
import { PACKAGE_NAME, VERSION } from '../version.js';
import type { RunEvent } from '../backends/types.js';
import { sleep } from '../util/sleep.js';
import { AcpAuthRequiredError, AcpCrashError, AcpError, AcpSpawnError, AcpTimeoutError } from './errors.js';
import { createPermissionHandler, type PermissionRequest } from './permissions.js';
import { spawnAcpAgent, type AgentExit, type SpawnedAgent } from './spawn.js';
import { mapSessionUpdate, SessionUpdateQueue } from './updates.js';
import { silentLogger, type Logger } from '../util/log.js';

/** JSON-RPC error code for the ACP "authentication required" error. */
const AUTH_REQUIRED_CODE = -32_000;
/** Grace between sending session/cancel and killing the agent. */
const DEFAULT_CANCEL_GRACE_MS = 5_000;
/** Time the agent gets to exit on stdin EOF before SIGTERM, and its last output to arrive after a kill. */
const SHUTDOWN_EOF_GRACE_MS = 2_000;

export type HttpMcpServer = Extract<McpServer, { type: 'http' }>;

export interface ConnectAcpOptions {
  command: string;
  args: string[];
  /** Working directory for the agent process and the ACP session. */
  cwd: string;
  env?: Record<string, string | undefined>;
  clientName?: string;
  clientVersion?: string;
  /** Login command named in auth errors, e.g. `claude login`. */
  loginHint?: string | null;
  logger?: Logger;
  /** Grace after cancel before the child is killed (default 5s). */
  cancelGraceMs?: number;
  /** HTTP MCP servers for the session; left out for an agent that cannot use them. */
  mcpServers?: HttpMcpServer[];
}

export interface AcpSessionInfo {
  sessionId: string;
  /** True when a prior session was resumed via session/load. */
  loaded: boolean;
  /** Set when a prior session existed but a new session was started. */
  note?: string;
}

export interface AcpPromptSpec {
  /** Full prompt text (the handoff pack plus the task prompt). */
  prompt: string;
  /** Prior ACP session for this issue/agent, when one exists. */
  priorSessionId?: string | null;
  signal: AbortSignal;
  /** Overall prompt timeout; missing means no timeout. */
  timeoutMs?: number;
  onEvent: (event: RunEvent) => void;
  /** Called once the session id is known. */
  onSession?: (info: AcpSessionInfo) => void;
  /** Optional prebuilt permission handler; defaults to workspace-deny. */
  permissions?: (request: PermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface AcpPromptOutcome {
  sessionId: string;
  session: AcpSessionInfo;
  stopReason: string;
  /** True when the turn ended because of an abort (or the agent said cancelled). */
  canceled: boolean;
  /** Concatenated agent message text for the turn. */
  lastMessage: string;
}

/** In the protocol's unstable part; Claude, Codex and OpenCode all send it. */
type PromptUsage = Partial<Record<'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens', number>>;

interface TurnResult {
  kind: 'completed' | 'cancelled' | 'timeout';
  response?: PromptResponse;
  error?: unknown;
}

function authMessage(options: ConnectAcpOptions, detail: string): string {
  const hint = options.loginHint ? ` Run \`${options.loginHint}\` to authenticate, then retry.` : '';
  return `the agent requires authentication before it can run.${detail ? ` (${detail})` : ''}${hint}`;
}

function mapProtocolError(error: unknown, options: ConnectAcpOptions): Error {
  if (error instanceof AcpError) return error;
  if (error instanceof RequestError) {
    if (error.code === AUTH_REQUIRED_CODE) {
      const data = error.data as { authMethods?: Array<{ name?: string }> } | undefined;
      const methods = data?.authMethods?.map((method) => method.name).filter(Boolean).join(', ');
      return new AcpAuthRequiredError(authMessage(options, methods ?? error.message.trim()), {
        details: { loginHint: options.loginHint ?? null, authMethods: data?.authMethods ?? null },
      });
    }
    if (error.code === -32_800) {
      return new AcpError(`the agent cancelled the request: ${error.message.trim()}`);
    }
    return new AcpError(`agent error ${error.code}: ${error.message.trim()}`, { details: { data: error.data } });
  }
  return new AcpError(`agent communication failed: ${(error as Error).message}`);
}

function mapTerminalError(error: unknown, options: ConnectAcpOptions, spawned: SpawnedAgent): Promise<Error> {
  return (async (): Promise<Error> => {
    // Every Acp* error already carries its own code and message.
    if (error instanceof AcpError) return error;
    // The stream usually closes slightly before the process exit is observed.
    let exit = spawned.exitInfo();
    if (exit === null) {
      exit = await Promise.race([spawned.exit, sleep(250).then((): AgentExit | null => null)]);
    }
    if (exit?.spawnError) {
      return new AcpSpawnError(exit.spawnError.message, { details: { command: options.command, cwd: options.cwd } });
    }
    if (exit && exit.code !== null && exit.code !== 0) {
      return new AcpCrashError(
        `the agent process exited unexpectedly (code ${exit.code}): ${spawned.stderrTail().trim()}`,
        { details: { code: exit.code, command: options.command } },
      );
    }
    if (exit && exit.signal !== null) {
      return new AcpCrashError(`the agent process was terminated by ${exit.signal}: ${spawned.stderrTail().trim()}`, {
        details: { signal: exit.signal, command: options.command },
      });
    }
    if (error instanceof RequestError) return mapProtocolError(error, options);
    return new AcpError(`agent failed: ${(error as Error).message}`);
  })();
}

/** With an option for the Claude adapter: without it the MCP headers, and the key in them, are on the CLI's command line. */
function sessionServers(mcpServers: HttpMcpServer[]): { mcpServers: HttpMcpServer[]; _meta?: Record<string, unknown> } {
  if (mcpServers.length === 0) return { mcpServers };
  return { mcpServers, _meta: { claudeCode: { options: { mcpServersDelivery: 'initialize' } } } };
}

/** The server in the tool name `mcp__<server>__<tool>`, which the model cannot choose freely; a title it can. */
function mcpServerOf(toolName: string | null | undefined): string | undefined {
  return /^mcp__(.+?)__/.exec(toolName ?? '')?.[1];
}

async function newSessionId(agent: ClientContext, cwd: string, mcpServers: HttpMcpServer[], options: ConnectAcpOptions): Promise<string> {
  try {
    const response = await agent.request('session/new', { cwd, ...sessionServers(mcpServers) });
    return response.sessionId;
  } catch (error) {
    throw mapProtocolError(error, options);
  }
}

interface SetupOutcome {
  sessionId: string;
  loaded: boolean;
  note: string | undefined;
}

/**
 * `initialize` plus `session/load`/`session/new`, raced against the overall
 * deadline and the abort signal. A silent agent cannot hold its slot past
 * `timeoutMs` or past shutdown: no session exists yet to cancel, so the
 * child is killed outright and the losing pending request rejects behind it.
 */
async function setupSession(
  agent: ClientContext,
  spawned: SpawnedAgent,
  options: ConnectAcpOptions,
  spec: AcpPromptSpec,
  deadlineAt: number | null,
  cancelGraceMs: number,
  replay: { active: boolean },
): Promise<SetupOutcome> {
  const logger = options.logger ?? silentLogger;
  return new Promise<SetupOutcome>((resolve, reject) => {
    let settled = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      spec.signal.removeEventListener('abort', onAbort);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      void spawned.kill(cancelGraceMs);
      reject(error);
    };
    const onAbort = (): void => {
      fail(new AcpError('canceled before the agent session started', { code: 'aborted' }));
    };

    if (spec.signal.aborted) {
      onAbort();
      return;
    }
    spec.signal.addEventListener('abort', onAbort, { once: true });
    if (deadlineAt !== null) {
      deadlineTimer = setTimeout(
        () =>
          fail(
            new AcpTimeoutError(`the agent did not finish within ${spec.timeoutMs}ms`, {
              details: { timeoutMs: spec.timeoutMs ?? null },
            }),
          ),
        Math.max(0, deadlineAt - Date.now()),
      );
    }

    void (async (): Promise<void> => {
      try {
        let init;
        try {
          init = await agent.request('initialize', {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: options.clientName ?? PACKAGE_NAME, version: options.clientVersion ?? VERSION },
          });
        } catch (error) {
          throw mapProtocolError(error, options);
        }
        if (init.protocolVersion !== 1) {
          throw new AcpError(`agent requires ACP protocol version ${init.protocolVersion}; this client speaks v1`);
        }
        const capabilities = init.agentCapabilities ?? {};
        if (init.agentInfo) {
          logger.info('agent initialized', {
            agent: `${init.agentInfo.name ?? 'unknown'} ${init.agentInfo.version ?? ''}`.trim(),
            loadSession: capabilities.loadSession === true,
          });
        }

        const mcpServers = capabilities.mcpCapabilities?.http === true ? (options.mcpServers ?? []) : [];
        if (mcpServers.length < (options.mcpServers?.length ?? 0)) {
          logger.warn("the agent takes no HTTP MCP server: it cannot reach It's a Plan through MCP");
        }

        let sessionId: string;
        let loaded = false;
        let note: string | undefined;
        if (spec.priorSessionId && capabilities.loadSession === true) {
          replay.active = true;
          try {
            await agent.request('session/load', { sessionId: spec.priorSessionId, cwd: options.cwd, ...sessionServers(mcpServers) });
            sessionId = spec.priorSessionId;
            loaded = true;
            logger.info('loaded prior ACP session', { sessionId });
          } catch (error) {
            note = `session/load for ${spec.priorSessionId} failed (${(error as Error).message}); started a new session`;
            logger.warn('session/load failed; falling back to a new session', {
              sessionId: spec.priorSessionId,
              error: (error as Error).message,
            });
            sessionId = await newSessionId(agent, options.cwd, mcpServers, options);
          } finally {
            replay.active = false;
          }
        } else {
          if (spec.priorSessionId) {
            note = 'the agent does not support session/load; started a new session';
            logger.info('agent lacks loadSession; starting a new session', { prior: spec.priorSessionId });
          }
          sessionId = await newSessionId(agent, options.cwd, mcpServers, options);
        }

        if (settled) return; // lost the race to an abort or the deadline
        settled = true;
        cleanup();
        resolve({ sessionId, loaded, note });
      } catch (error) {
        if (settled) return; // the kill behind an abort/timeout rejected us
        settled = true;
        cleanup();
        reject(error instanceof AcpError ? error : mapProtocolError(error, options));
      }
    })();
  });
}

async function runTurn(
  agent: ClientContext,
  spawned: SpawnedAgent,
  options: ConnectAcpOptions,
  spec: AcpPromptSpec,
  events: {
    queue: SessionUpdateQueue;
    messages: string[];
    replay: { active: boolean };
    contextSize: () => number | undefined;
  },
): Promise<AcpPromptOutcome> {
  // One budget covers the whole run: setup plus the prompt. A silent agent
  // that never answers `initialize` is killed at the deadline instead of
  // holding its slot past `timeoutMs` and past shutdown.
  const deadlineAt =
    spec.timeoutMs !== undefined && spec.timeoutMs > 0 ? Date.now() + spec.timeoutMs : null;
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;

  const setup = await setupSession(agent, spawned, options, spec, deadlineAt, cancelGraceMs, events.replay);
  const { sessionId, loaded } = setup;
  const note = setup.note;
  if (note !== undefined) {
    spec.onEvent({ type: 'status', text: note, at: Date.now() });
  }

  const sessionInfo: AcpSessionInfo = { sessionId, loaded, ...(note === undefined ? {} : { note }) };
  spec.onSession?.(sessionInfo);

  const remaining = deadlineAt === null ? undefined : Math.max(0, deadlineAt - Date.now());
  const turn = await promptTurn(agent, spawned, options, spec, sessionId, remaining);
  await events.queue.drain(sessionId);

  // The server's usage is what the last model call read, cache included, and what was
  // written. Agents tell the first as the context size and the second only at the end.
  const usage = (turn.response as { usage?: PromptUsage | null } | undefined)?.usage;
  if (usage) {
    const read = (usage.inputTokens ?? 0) + (usage.cachedReadTokens ?? 0) + (usage.cachedWriteTokens ?? 0);
    const data = { inputTokens: events.contextSize() ?? read, outputTokens: usage.outputTokens ?? 0 };
    spec.onEvent({ type: 'usage', data, at: Date.now() });
  }

  if (turn.kind === 'timeout') {
    throw new AcpTimeoutError(`the agent did not finish within ${spec.timeoutMs}ms`, {
      details: { timeoutMs: spec.timeoutMs ?? null },
    });
  }
  if (turn.error !== undefined && turn.response === undefined && turn.kind === 'completed') {
    throw (await mapTerminalError(turn.error, options, spawned));
  }

  const stopReason = turn.response?.stopReason ?? 'cancelled';
  return {
    sessionId,
    session: sessionInfo,
    stopReason,
    canceled: turn.kind === 'cancelled' || stopReason === 'cancelled',
    lastMessage: events.messages.join(''),
  };
}

async function promptTurn(
  agent: ClientContext,
  spawned: SpawnedAgent,
  options: ConnectAcpOptions,
  spec: AcpPromptSpec,
  sessionId: string,
  /** Remaining budget for the prompt (deadline minus setup time). */
  remainingMs?: number,
): Promise<TurnResult> {
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const promptPromise = agent.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: spec.prompt }],
  });

  return new Promise<TurnResult>((resolve) => {
    let settled = false;
    let pendingKind: 'cancelled' | 'timeout' | null = null;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
    };

    const finish = (value: TurnResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      spec.signal.removeEventListener('abort', onAbort);
      resolve(value);
    };

    const escalate = (kind: 'cancelled' | 'timeout'): void => {
      // The first cause wins: a deadline after a cancel, or an abort after a timeout, changes nothing.
      if (settled || pendingKind !== null) return;
      pendingKind = kind;
      agent.notify('session/cancel', { sessionId }).catch(() => {});
      graceTimer = setTimeout(() => {
        // The agent did not settle within the grace period; kill the child.
        // Its pending prompt request then rejects and the handlers below
        // resolve the turn with `pendingKind`. A process it left behind can
        // keep stdout open past the kill; then no reject comes and we finish
        // here, after the time its last output gets to arrive.
        void spawned.kill(cancelGraceMs).then(() => {
          if (!settled) graceTimer = setTimeout(() => finish({ kind }), SHUTDOWN_EOF_GRACE_MS);
        });
      }, cancelGraceMs);
    };

    const onAbort = (): void => escalate('cancelled');
    if (spec.signal.aborted) {
      escalate('cancelled');
    } else {
      spec.signal.addEventListener('abort', onAbort, { once: true });
    }

    if (remainingMs !== undefined) {
      timeoutTimer = setTimeout(() => escalate('timeout'), Math.max(0, remainingMs));
    }

    promptPromise.then(
      (response) => {
        // A cancel or timeout escalation stands even when the agent answers
        // `end_turn` inside the grace period: the run was stopped, not completed.
        finish({ kind: pendingKind ?? 'completed', response });
      },
      (error) => {
        if (pendingKind !== null) {
          finish({ kind: pendingKind, error });
          return;
        }
        finish({ kind: 'completed', error });
      },
    );
  });
}

async function shutdownAgent(spawned: SpawnedAgent): Promise<void> {
  spawned.endInput();
  if (!spawned.exited()) {
    await Promise.race([spawned.exit, sleep(SHUTDOWN_EOF_GRACE_MS)]);
  }
  if (!spawned.exited()) {
    await spawned.kill();
  }
}

/**
 * Writable side of the transport: every message is written to the agent's
 * stdin and flushed at once. A `FileSink` buffers, and this is a
 * request/response protocol. Closing the stream ends stdin like `endInput`.
 */
function agentStdin(child: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, endInput: () => void): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      await child.stdin.write(chunk);
      await child.stdin.flush();
    },
    close: endInput,
    abort: endInput,
  });
}

/**
 * Spawn an ACP agent, connect over ndjson stdio, initialize, resume or create
 * a session, run one prompt to completion, and shut the agent down cleanly.
 *
 * - The whole setup (`initialize` + session load/new) runs under the same
 *   deadline and abort as the prompt: a silent agent is killed at
 *   `timeoutMs` or on abort while no session exists yet to cancel.
 * - `session/load` is used only when the agent advertises `loadSession` and a
 *   prior session exists; failures fall back to a new session with a note.
 * - `session/cancel` is sent on abort, with a grace period before SIGTERM.
 * - `auth_required` becomes an actionable `AcpAuthRequiredError`.
 */
export async function connectAcp(options: ConnectAcpOptions, spec: AcpPromptSpec): Promise<AcpPromptOutcome> {
  const logger = options.logger ?? silentLogger;
  const spawned = await spawnAcpAgent({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    logger,
  });

  // A failed spawn is settled before spawnAcpAgent returns; the caller gets
  // the clear "command not found" error instead of a broken stream.
  const earlyExit = spawned.exitInfo();
  const child = spawned.child;
  if (earlyExit?.spawnError || child === undefined) {
    throw new AcpSpawnError(earlyExit?.spawnError?.message ?? `failed to start agent command ${options.command}`, {
      details: { command: options.command, cwd: options.cwd },
    });
  }

  // ndJsonStream takes plain web streams: the child's stdout is already one.
  const stream = ndJsonStream(agentStdin(child, spawned.endInput), child.stdout);

  const app = client({ name: options.clientName ?? PACKAGE_NAME });
  const queue = new SessionUpdateQueue();
  const messages: string[] = [];

  // Codex asks for an MCP call with nothing but its id; the tool call before it names the server.
  const mcpCalls = new Map<string, string>();
  const replay = { active: false };
  let contextSize: number | undefined;
  app.onNotification('session/update', (context) => {
    const { sessionId, update } = context.params;
    // A resumed session replays its conversation first: none of that belongs to this answer.
    if (replay.active) return;
    if (update.sessionUpdate === 'usage_update') contextSize = update.used;
    if (update.sessionUpdate === 'tool_call' && update._meta?.['is_mcp_tool_call'] === true) {
      const server = (update.rawInput as { server?: unknown } | null | undefined)?.server;
      if (typeof server === 'string') mcpCalls.set(JSON.stringify([sessionId, update.toolCallId]), server);
    }
    // Serialize per session so events are emitted in arrival order.
    void queue.enqueue(sessionId, () => {
      const event = mapSessionUpdate(update);
      if (event.type === 'message' && event.text.length > 0) messages.push(event.text);
      spec.onEvent(event);
    });
  });

  const permissions =
    spec.permissions ??
    createPermissionHandler({ mode: 'workspace', allow: [], deny: [] }, options.cwd, {
      logger,
      signal: spec.signal,
    });
  app.onRequest('session/request_permission', (context) => {
    const params = context.params;
    const toolCall = params.toolCall ?? {};
    return permissions({
      sessionId: params.sessionId,
      toolCallId: toolCall.toolCallId ?? undefined,
      title: toolCall.title ?? undefined,
      toolName: toolCall.name ?? null,
      kind: toolCall.kind ?? null,
      rawInput: toolCall.rawInput,
      locations: toolCall.locations ?? undefined,
      mcpServer:
        params._meta?.['is_mcp_tool_approval'] === true
          ? (mcpCalls.get(JSON.stringify([params.sessionId, toolCall.toolCallId])) ??
            // With several calls pending Codex cannot tell which one it asks for, and names the server here.
            String((toolCall.rawInput as { serverName?: unknown } | null | undefined)?.serverName ?? 'unknown'))
          : mcpServerOf(toolCall.name),
      options: params.options ?? [],
      signal: context.signal,
    });
  });

  let turn: Promise<AcpPromptOutcome> | undefined;
  try {
    return await app.connectWith(stream, (agent) => (turn = runTurn(agent, spawned, options, spec, { queue, messages, replay, contextSize: () => contextSize })));
  } catch (error) {
    // The connection closing under a killed agent can win against the turn,
    // which knows why it ended: a timeout and a cancel are reported as such.
    const settled = await turn?.catch((reason: unknown) => {
      if (reason instanceof AcpTimeoutError) throw reason;
    });
    if (settled) return settled;
    throw (await mapTerminalError(error, options, spawned));
  } finally {
    await shutdownAgent(spawned);
  }
}

export interface AcpProbeResult {
  ok: true;
  runtime: string;
  note: string;
}

/**
 * Doctor probe: verifies the transport primitives this runner needs (ndjson
 * framing over plain web streams) without spawning an agent.
 */
export async function probeAcp(): Promise<AcpProbeResult> {
  // A bare sink accepts and discards writes, like the child's stdin would.
  const sink = new WritableStream<Uint8Array>();
  // Real child stdout yields byte chunks; mirror that so the ndjson line
  // buffer sees actual bytes.
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","method":"probe/ping","params":{}}\n'));
      controller.close();
    },
  });

  const stream = ndJsonStream(sink, source);

  const reader = stream.readable.getReader();
  const first = await reader.read();
  await reader.cancel().catch(() => {});
  try {
    await sink.close();
  } catch {
    // The readable cancel can close the writable first.
  }

  if (first.done || typeof first.value !== 'object' || first.value === null) {
    throw new AcpError('ACP stdio transport produced no messages');
  }
  return {
    ok: true,
    runtime: `bun ${Bun.version}`,
    note: 'ACP stdio transport available',
  };
}
