import type { RunEvent, RunOutcome, RunSource, RunTask } from '../backends/types.js';
import type { HeartbeatResult, Intake, IntakeFactoryContext } from '../intake/types.js';
import { FINAL_REPORT_DEADLINE_MS } from '../intake/types.js';
import { localRunId } from '../ledger/runs.js';
import {
  AgUiStream,
  reportToChat,
  type AgUiBatch,
  type AgUiSendOutcome,
  type ChatResultPayload,
} from '../report/agui.js';
import { redactSecrets, redactValue, StreamTextRedactor } from '../util/redact.js';
import { silentLogger, type Logger } from '../util/log.js';
import { ItsaplanApiError, TrackerClient } from './client.js';

/**
 * Chat intake (phase 5). Claims chat messages from
 * `POST /agent-chats/claim` (long poll 35s), keeps the answer alive with
 * heartbeats, streams AG-UI event batches to `/agent-chats/{id}/events`, and
 * posts the final result to `/agent-chats/{id}/result`.
 *
 * All HTTP goes through the shared `TrackerClient` (`x-api-key`, redacted
 * errors). Claim, heartbeat, and result retry 5xx/network failures with
 * exponential backoff + jitter; event batches never retry inline — a failed
 * batch is kept by the `AgUiStream` and replayed ahead of newer events.
 *
 * Threads map to ACP sessions through a `ChatSessionStore` (the ledger's
 * `chat_threads` repository satisfies it structurally). A stored session is
 * reused only for the same agent; a load failure that falls back to a new
 * session is re-reported to the server.
 */

/** Client timeout for the claim long poll (server holds ~35s). */
export const CHAT_CLAIM_TIMEOUT_MS = 35_000;
/** Free-text error clamp on the result payload. */
export const CHAT_MAX_RESULT_ERROR_CHARS = 4_000;

export interface ChatRetryPolicy {
  /** Extra attempts after the first; default 5. */
  maxRetries?: number;
  /** Backoff for the first retry; doubles each retry. Default 500ms. */
  baseDelayMs?: number;
  /** Ceiling for every computed delay. Default 30s. */
  maxDelayMs?: number;
  /** Randomize each backoff delay between 50% and 100%. Default true. */
  jitter?: boolean;
}

/** Thread -> ACP session record; `ChatThreadsRepository` satisfies this. */
export interface ChatSessionRecord {
  acpSessionId: string | null;
  agent: string | null;
}

export interface ChatSessionStore {
  get(threadId: string): ChatSessionRecord | null;
  set(threadId: string, acpSessionId: string | null, agent: string | null): void;
}

/** Per-process fallback used when no ledger is provided. */
export class MemoryChatSessionStore implements ChatSessionStore {
  private readonly entries = new Map<string, ChatSessionRecord>();

  get(threadId: string): ChatSessionRecord | null {
    return this.entries.get(threadId) ?? null;
  }

  set(threadId: string, acpSessionId: string | null, agent: string | null): void {
    this.entries.set(threadId, { acpSessionId, agent });
  }
}

export interface ChatIntakeOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetch?: typeof fetch;
  claimTimeoutMs?: number;
  retry?: ChatRetryPolicy;
  /**
   * Name of the agent this intake answers for. Stored sessions belonging to a
   * different agent are never reused; null disables the guard.
   */
  agent?: string | null;
  /**
   * Thread -> session store. Defaults to a per-process memory store; pass the
   * ledger's `chatThreads` repository for persistence.
   */
  sessions?: ChatSessionStore;
  /** Text flush window passed to each `AgUiStream`; default 500ms. */
  flushIntervalMs?: number;
  logger?: Logger;
  /** Injectable sleep for retry tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Fired once when the server closes the answer (heartbeat or events
   * reports `canceled: true`). The scheduler aborts the backend here.
   */
  onServerClose?: (task: RunTask) => void;
}

/** Wire shape of a claimed chat message; fields are intentionally lenient. */
export interface ChatMessage {
  id: number | string;
  threadId: string;
  prompt?: string;
  systemPrompt?: string | null;
  sessionId?: string | null;
  [key: string]: unknown;
}

interface ChatRunState {
  task: RunTask;
  stream: AgUiStream | null;
  /** Redacts streamed message text, holding back split-secret prefixes. */
  gate: StreamTextRedactor;
  /** A permanent client error on events disabled the stream for this run. */
  disabled: boolean;
  closed: boolean;
  /** Bounded signal for the final report; replaces the aborted claim signal. */
  reportSignal?: AbortSignal;
  resultSent: boolean;
  lastUsage: Record<string, unknown> | undefined;
  errorText: string | undefined;
}

function abortErrorFrom(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('chat request aborted');
  error.name = 'AbortError';
  return error;
}

/** Sleep that wakes up (rejecting with the abort error) when the signal fires. */
function abortAwareSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFrom(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(abortErrorFrom(signal!));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function mergeSignals(primary: AbortSignal, secondary: AbortSignal | undefined): AbortSignal {
  if (secondary === undefined) return primary;
  return AbortSignal.any([primary, secondary]);
}

function isCanceledPayload(payload: unknown): boolean {
  return Boolean(payload) && typeof payload === 'object' && (payload as Record<string, unknown>)['canceled'] === true;
}

function asChatMessage(value: unknown): ChatMessage | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record['id'] !== 'number' && typeof record['id'] !== 'string') return null;
  if (typeof record['threadId'] !== 'string' || record['threadId'] === '') return null;
  return value as ChatMessage;
}

/** Accept a bare message, or one wrapped as `{ message }` / `{ data }`. */
function extractChatMessage(payload: unknown): ChatMessage | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  for (const key of ['message', 'data']) {
    const nested = record[key];
    if (nested && typeof nested === 'object') return asChatMessage(nested);
  }
  return asChatMessage(record);
}

function normalizeMessageId(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function clampText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

export class ChatIntake implements Intake {
  readonly source: RunSource = 'chat';

  private readonly instanceName: string;
  private readonly projectRef: string;
  private readonly apiKey: string;
  /** Full configured secret set; everything sent to the server is redacted with it. */
  private readonly secrets: string[];
  private readonly contextSignal: AbortSignal | undefined;
  private readonly client: TrackerClient;
  private readonly claimTimeoutMs: number;
  private readonly retry: Required<ChatRetryPolicy>;
  private readonly agentName: string | null;
  private readonly sessions: ChatSessionStore;
  private readonly flushIntervalMs: number | undefined;
  private readonly logger: Logger;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onServerClose?: (task: RunTask) => void;
  /** Active run state keyed by run id (the claimed message id). */
  private readonly runs = new Map<string, ChatRunState>();

  constructor(context: IntakeFactoryContext, options: ChatIntakeOptions = {}) {
    this.instanceName = context.instanceName;
    this.projectRef = context.projectRef;
    this.apiKey = context.apiKey;
    this.secrets = [...new Set([...(context.secrets ?? []), context.apiKey])];
    this.contextSignal = context.signal;
    this.claimTimeoutMs = options.claimTimeoutMs ?? CHAT_CLAIM_TIMEOUT_MS;
    this.retry = {
      maxRetries: options.retry?.maxRetries ?? 5,
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
      maxDelayMs: options.retry?.maxDelayMs ?? 30_000,
      jitter: options.retry?.jitter ?? true,
    };
    this.agentName = options.agent ?? null;
    this.sessions = options.sessions ?? new MemoryChatSessionStore();
    this.flushIntervalMs = options.flushIntervalMs;
    this.logger = (options.logger ?? silentLogger).child({ source: 'chat' });
    this.sleep = options.sleep ?? abortAwareSleep;
    this.onServerClose = options.onServerClose;
    this.client = new TrackerClient({
      baseUrl: context.baseUrl,
      apiKey: context.apiKey,
      timeoutMs: this.claimTimeoutMs,
      fetch: options.fetch ?? globalThis.fetch,
    });
  }

  /**
   * Long-poll the next chat message. Empty claim bodies (204, no message)
   * resolve to null. The claimed message id resets any stale state for the
   * same id, so a redelivered message starts a fresh answer.
   */
  async next(signal: AbortSignal): Promise<RunTask | null> {
    const payload = await this.post<unknown>(
      '/agent-chats/claim',
      undefined,
      { signal: mergeSignals(signal, this.contextSignal), timeoutMs: this.claimTimeoutMs },
    );
    const message = extractChatMessage(payload);
    if (message === null) return null;

    const serverId = String(message.id);
    // Local id: a chat message id 1 and a queue run id 1 must never share a
    // ledger row, lease, or result file. Server routes keep `serverId`.
    const runId = localRunId('chat', this.instanceName, serverId);
    this.runs.delete(runId);
    const threadId = message.threadId;
    const task: RunTask = {
      runId,
      serverId,
      source: 'chat',
      instanceName: this.instanceName,
      projectRef: this.projectRef,
      prompt: typeof message.prompt === 'string' ? message.prompt : String(message.prompt ?? ''),
      trigger: 'chat',
      chat: {
        messageId: normalizeMessageId(message.id),
        threadId,
        sessionId: this.resolveSessionId(message, threadId),
      },
    };
    if (typeof message.systemPrompt === 'string') task.systemPrompt = message.systemPrompt;
    this.logger.debug('claimed chat message', { runId, threadId, session: task.chat?.sessionId });
    return task;
  }

  /** `POST /agent-chats/{id}/heartbeat` -> `{ canceled }`; marks the run closed on true. */
  async heartbeat(task: RunTask): Promise<HeartbeatResult> {
    const route = `/agent-chats/${encodeURIComponent(this.serverIdFor(task))}/heartbeat`;
    const payload = await this.post<unknown>(route, {}, { signal: this.contextSignal });
    if (isCanceledPayload(payload)) {
      this.markClosed(this.stateFor(task), 'heartbeat');
      return { canceled: true };
    }
    return { canceled: false };
  }

  /**
   * Flush the remaining AG-UI events, then post the final result.
   * A server-closed answer sends neither: the server ended the conversation
   * when it canceled, so no result may follow.
   */
  async report(task: RunTask, outcome: RunOutcome): Promise<void> {
    const state = this.stateFor(task);
    if (state.closed || state.resultSent) return;

    // The claim signal is aborted on shutdown exactly when this final report
    // must still go out; give the report its own bounded deadline instead.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FINAL_REPORT_DEADLINE_MS);
    timer.unref?.();
    state.reportSignal = controller.signal;
    try {
      await this.deliverResult(task, state, outcome);
    } finally {
      clearTimeout(timer);
      state.reportSignal = undefined;
    }
  }

  private async deliverResult(task: RunTask, state: ChatRunState, outcome: RunOutcome): Promise<void> {
    const threadId = task.chat?.threadId;
    const outcomeSession = typeof outcome.sessionId === 'string' && outcome.sessionId !== '' ? outcome.sessionId : null;
    if (threadId !== undefined && outcomeSession !== null) {
      // Persist the session the run actually used; a load failure that fell
      // back to a fresh session rebinds the thread here.
      try {
        const stored = this.sessions.get(threadId);
        if (stored?.acpSessionId !== outcomeSession) {
          this.sessions.set(threadId, outcomeSession, this.agentName);
        }
      } catch (error) {
        this.logger.warn('failed to persist chat session', {
          threadId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      if (outcomeSession !== task.chat?.sessionId) {
        this.streamFor(state).updateSessionId(outcomeSession);
      }
    }

    const stream = this.streamFor(state);
    // Release any text the gate held back for a possible split secret.
    const tail = state.gate.flush();
    if (tail !== '') stream.push({ type: 'message', text: tail, at: Date.now() });
    const failed = outcome.status !== 'success';
    let error: string | undefined;
    if (failed) {
      const raw =
        outcome.error ?? state.errorText ?? (outcome.status === 'canceled' ? 'canceled' : 'run failed');
      error = clampText(this.redact(raw), CHAT_MAX_RESULT_ERROR_CHARS);
    }
    stream.finish(outcome.status, error);
    await stream.flush();

    const result: ChatResultPayload = { status: failed ? 'failed' : 'success' };
    if (error !== undefined) result.error = error;
    if (state.lastUsage !== undefined) result.usage = state.lastUsage;
    await reportToChat(
      (route, body) => this.post<unknown>(route, body, { signal: state.reportSignal ?? this.contextSignal }),
      this.serverIdFor(task),
      result,
    );
    state.resultSent = true;
    this.logger.info('reported chat result', { runId: task.runId, status: result.status });
  }

  /**
   * Chat has nothing to release server-side; drop local run state. The
   * stream must close too: a batch parked by a failed flush would otherwise
   * re-arm the flush timer forever after the run settled.
   */
  async release(task: RunTask): Promise<void> {
    const state = this.runs.get(task.runId);
    if (state !== undefined) {
      state.stream?.close();
      this.runs.delete(task.runId);
    }
  }

  /**
   * Feed one backend event into the AG-UI stream for this run.
   *
   * Not part of the shared `Intake` contract yet; the scheduler can call it
   * when present (mirrors `QueueIntake.progress`). `usage` events are captured
   * for the result payload instead of being surfaced, `error` text is
   * redacted, and everything else is mapped by the `AgUiStream`. Never
   * throws: event delivery is best-effort with replay.
   */
  async progress(task: RunTask, event: RunEvent): Promise<void> {
    const state = this.stateFor(task);
    if (state.closed || state.disabled || state.resultSent) return;
    if (event.type === 'message') {
      // Streamed text goes through the gate so a secret split across two
      // message chunks is never sent in reassemblable pieces.
      const text = typeof event.text === 'string' ? event.text : '';
      this.streamFor(state).push({ ...event, text: state.gate.feed(text) });
      return;
    }
    if (event.type === 'usage') {
      if (event.data && typeof event.data === 'object' && !Array.isArray(event.data)) {
        state.lastUsage = event.data as Record<string, unknown>;
      }
      return;
    }
    if (event.type === 'error') {
      const text = typeof event.text === 'string' && event.text !== '' ? this.redact(event.text) : undefined;
      if (text !== undefined) state.errorText = text;
      this.streamFor(state).push(text === undefined ? event : { ...event, text });
      return;
    }
    // Tool titles, arguments, and result content can echo secrets.
    this.streamFor(state).push(redactValue(event, this.secrets) as RunEvent);
  }

  // --- internals -----------------------------------------------------------

  /**
   * Session for the next message on a thread. The server-side binding from
   * the claim wins; otherwise the stored session is used, unless it belongs
   * to a different agent (never share a session across agents).
   */
  private resolveSessionId(message: ChatMessage, threadId: string): string | null {
    const record = this.sessions.get(threadId);
    const agentMismatch =
      record?.agent != null && this.agentName != null && record.agent !== this.agentName;
    if (agentMismatch) return null;
    if (typeof message.sessionId === 'string' && message.sessionId !== '') return message.sessionId;
    return record?.acpSessionId ?? null;
  }

  private stateFor(task: RunTask): ChatRunState {
    let state = this.runs.get(task.runId);
    if (state === undefined) {
      state = {
        task,
        stream: null,
        gate: new StreamTextRedactor(this.secrets),
        disabled: false,
        closed: false,
        resultSent: false,
        lastUsage: undefined,
        errorText: undefined,
      };
      this.runs.set(task.runId, state);
    }
    return state;
  }

  private streamFor(state: ChatRunState): AgUiStream {
    if (state.stream !== null) return state.stream;
    // The wire shows the server message id; local state and the result file
    // stay keyed by the local id.
    const serverId = this.serverIdFor(state.task);
    const stream = new AgUiStream({
      threadId: state.task.chat?.threadId ?? '',
      runId: serverId,
      sessionId: state.task.chat?.sessionId ?? null,
      send: (batch) => this.sendEvents(state, batch),
      flushIntervalMs: this.flushIntervalMs,
      onSendError: (error) => this.onEventsSendError(state, error),
      onServerCancel: () => this.markClosed(state, 'events'),
    });
    state.stream = stream;
    return stream;
  }

  /** Post one AG-UI batch. No inline retry: failures are replayed by the stream. */
  private async sendEvents(state: ChatRunState, batch: AgUiBatch): Promise<AgUiSendOutcome> {
    const route = `/agent-chats/${encodeURIComponent(this.serverIdFor(state.task))}/events`;
    const body: Record<string, unknown> = { events: batch.events };
    if (batch.sessionId !== undefined) body['sessionId'] = batch.sessionId;
    // The final flush runs under the report deadline, not the claim signal.
    const payload = await this.client.post<unknown>(route, body, {
      signal: state.reportSignal ?? this.contextSignal,
    });
    return { canceled: isCanceledPayload(payload) ? true : undefined };
  }

  /**
   * Classify a failed events post, mirroring the queue trace policy:
   * transient failures (408/429/5xx/network) keep the batch for replay; any
   * other 4xx is permanent, so the stream is disabled and its flush timer
   * stops instead of re-arming forever.
   */
  private onEventsSendError(state: ChatRunState, error: unknown): void {
    const runId = state.task.runId;
    if (error instanceof ItsaplanApiError) {
      const status = error.status;
      if (status === 408 || status === 429 || status >= 500 || status === 0) {
        this.logger.debug('chat events post failed; batch kept for replay', { runId, status });
        return;
      }
      if (!state.disabled) {
        state.disabled = true;
        state.stream?.close();
        this.logger.info('chat events rejected; disabling the stream for this run', { runId, status });
      }
      return;
    }
    this.logger.debug('chat events post failed; batch kept for replay', {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private markClosed(state: ChatRunState, via: string): void {
    if (state.closed) return;
    state.closed = true;
    state.stream?.close();
    this.logger.info('chat answer closed by server; stopping events', { runId: state.task.runId, via });
    this.onServerClose?.(state.task);
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  /** The server-side message id: every server route speaks it, never the local id. */
  private serverIdFor(task: RunTask): string {
    return task.serverId ?? task.runId;
  }

  private delayFor(retryIndex: number): number {
    const base = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** retryIndex);
    const jittered = this.retry.jitter && base > 0 ? base * (0.5 + Math.random() * 0.5) : base;
    return Math.max(0, Math.min(jittered, this.retry.maxDelayMs));
  }

  /**
   * POST with the chat retry policy: 5xx/network/429 are retried with
   * exponential backoff + jitter; other 4xx fail immediately; a caller abort
   * is rethrown as-is and never retried.
   */
  private async post<T>(
    route: string,
    body: unknown,
    options: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<T> {
    let retries = 0;
    for (;;) {
      try {
        return await this.client.post<T>(route, body, options);
      } catch (error) {
        if (options.signal?.aborted) throw error;
        if (!(error instanceof ItsaplanApiError)) throw error;
        const status = error.status;
        const retryable = status === 429 || status >= 500 || status === 0;
        if (!retryable || retries >= this.retry.maxRetries) throw error;
        const delay = this.delayFor(retries);
        this.logger.debug('chat request failed; retrying', {
          route,
          status,
          retry: retries + 1,
          delayMs: Math.round(delay),
        });
        await this.sleep(delay, options.signal);
        retries += 1;
      }
    }
  }
}

/** Intake factory for the chat source; keep this name (re-exported). */
export function createChatIntake(context: IntakeFactoryContext, options?: ChatIntakeOptions): ChatIntake {
  return new ChatIntake(context, options);
}
