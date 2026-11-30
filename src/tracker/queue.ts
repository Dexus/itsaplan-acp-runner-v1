import type { RunEvent, RunOutcome, RunSource, RunTask } from '../backends/types.js';
import type { HeartbeatResult, Intake, IntakeFactoryContext } from '../intake/types.js';
import { FINAL_REPORT_DEADLINE_MS, FINAL_TRACE_DEADLINE_MS } from '../intake/types.js';
import { localRunId } from '../ledger/runs.js';
import { outcomeToQueueResult, type QueueResultContext, type QueueResultUsage } from '../report/queue.js';
import { AgUiStream, type AgUiBatch, type AgUiSendOutcome } from '../report/agui.js';
import { silentLogger, type Logger } from '../util/log.js';
import { redactSecrets, redactValue, StreamTextRedactor } from '../util/redact.js';
import { abortAwareSleep } from '../util/sleep.js';
import { ItsaplanApiError, TrackerClient } from './client.js';
import type { FetchLike } from './types.js';

/**
 * Queue intake (phase 3). Claims external-agent runs from
 * `POST /agent-runs/claim` (long poll ~30s, client timeout 35s), keeps the
 * claim alive with heartbeats, reports results fenced by the claimed attempt,
 * and streams AG-UI trace events for runs claimed with `traceEvents: true`.
 *
 * Trace events (parity with the official `@itsaplan/runner`): backend events
 * are mapped by the shared `AgUiStream` and posted in batches to
 * `POST /agent-runs/{id}/events` as `{attempt, offset, events, sessionId?}`.
 * `offset` starts at 0 and advances by `events.length` only after a
 * successful post; a batch that fails transitively (408/429/5xx/network) is
 * kept and replayed byte-identical ahead of newer events. A 404/405 (trace
 * not supported) or any other permanent client error disables further posts
 * for that run. An event post can never fail the run.
 *
 * All HTTP goes through the shared `TrackerClient` (`x-api-key`, redacted
 * errors). Claim, heartbeat, and result retry 5xx/network failures with
 * exponential backoff + jitter (at most 5 retries, delays capped at 30s); 429
 * honors `Retry-After`; other 4xx fail immediately. A 409/410 means the
 * claimed attempt is stale: the heartbeat reports the run as canceled and the
 * result is logged, not retried.
 */

/** Client timeout for the claim long poll (server holds ~30s). */
export const QUEUE_CLAIM_TIMEOUT_MS = 35_000;
/** Trace batches flush on at most this cadence (the `AgUiStream` timer). */
export const QUEUE_TRACE_FLUSH_MS = 500;

export interface QueueRetryPolicy {
  /** Extra attempts after the first; default 5. */
  maxRetries?: number;
  /** Backoff for the first retry; doubles each retry. Default 500ms. */
  baseDelayMs?: number;
  /** Ceiling for every computed or hinted delay. Default 30s. */
  maxDelayMs?: number;
  /** Randomize each backoff delay between 50% and 100%. Default true. */
  jitter?: boolean;
}

export interface QueueIntakeOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetch?: FetchLike;
  claimTimeoutMs?: number;
  retry?: QueueRetryPolicy;
  /** Trace batch flush window; default 500ms. */
  flushIntervalMs?: number;
  logger?: Logger;
  /** Injectable clock and sleep for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Fired once when the server closes a traced run (an events response
   * reports `canceled: true`). The scheduler aborts the backend here.
   */
  onServerClose?: (task: RunTask) => void;
}

/** Wire shape of a claimed agent run; fields are intentionally lenient. */
export interface QueueAgentRun {
  id: number | string;
  issueId?: number | string | null;
  issueIdentifier?: string;
  prompt?: string;
  systemPrompt?: string | null;
  trigger?: string;
  attempts?: number;
  [key: string]: unknown;
}

const STALE_ATTEMPT_STATUSES = new Set([409, 410]);

function asRun(value: unknown): QueueAgentRun | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (typeof record['id'] !== 'number' && typeof record['id'] !== 'string') return null;
  return value as QueueAgentRun;
}

/** Accept a bare run, or one wrapped as `{ run }` / `{ agentRun }` / `{ data }`. */
function extractQueueRun(payload: unknown): QueueAgentRun | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  for (const key of ['run', 'agentRun', 'data']) {
    const nested = record[key];
    if (nested && typeof nested === 'object') return asRun(nested);
  }
  return asRun(record);
}

function normalizeIssueId(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function queueRunToTask(run: QueueAgentRun, instanceName: string, projectRef: string): RunTask {
  const issueId = normalizeIssueId(run.issueId);
  const rawIdentifier = run.issueIdentifier;
  const identifier =
    typeof rawIdentifier === 'string' && rawIdentifier.trim() !== ''
      ? rawIdentifier
      : issueId === null
        ? undefined
        : String(issueId);
  const serverId = String(run.id);
  const attempt = typeof run.attempts === 'number' && Number.isFinite(run.attempts) ? run.attempts : undefined;
  const task: RunTask = {
    // Local id: ledger rows, leases, and result files must never collide
    // with a chat message or another instance carrying the same server id.
    runId: localRunId('queue', instanceName, serverId, attempt ?? 1),
    serverId,
    source: 'queue',
    instanceName,
    projectRef,
    issue:
      identifier === undefined && issueId === null
        ? undefined
        : { id: issueId, identifier: identifier ?? String(issueId) },
    prompt: typeof run.prompt === 'string' ? run.prompt : String(run.prompt ?? ''),
    trigger: typeof run.trigger === 'string' ? run.trigger : 'queue',
    attempt,
  };
  if (typeof run.systemPrompt === 'string') task.systemPrompt = run.systemPrompt;
  if (run.traceEvents === true) task.traceEvents = true;
  return task;
}

/** Per-run trace/report state, keyed by run id. */
interface QueueRunState {
  task: RunTask;
  /** Lazily created on the first progress event of a traced run. */
  stream: AgUiStream | null;
  /** Redacts streamed message text, holding back split-secret prefixes. */
  gate: StreamTextRedactor;
  /** Trace disabled for this run (route unsupported or permanent client error). */
  disabled: boolean;
  /** The server closed the run; nothing is sent after this. */
  closed: boolean;
  /** Events sent successfully so far; the fence for the next batch. */
  offset: number;
  traceController: AbortController;
  finalizing: boolean;
  /** Last captured `usage_update` totals, when the agent reports any. */
  lastUsage: QueueResultUsage | null;
  /** Redacted text of the last `error` event. */
  errorText: string | undefined;
  /** Concatenated agent message text (the stream answer). */
  answer: string;
}

function isFencedError(error: unknown): error is ItsaplanApiError {
  return error instanceof ItsaplanApiError && STALE_ATTEMPT_STATUSES.has(error.status);
}

function isCanceledPayload(payload: unknown): boolean {
  return Boolean(payload) && typeof payload === 'object' && (payload as Record<string, unknown>)['canceled'] === true;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstFiniteNumber(source: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/**
 * Token totals from an ACP `usage_update` record. Standard ACP carries
 * `used` (tokens in context) and `size`; agents that report true
 * input/output token counts win when the fields are present.
 */
export function usageTotalsFrom(data: unknown): QueueResultUsage | null {
  const record = asRecord(data);
  if (record === null) return null;
  const input = firstFiniteNumber(record, ['inputTokens', 'input_tokens', 'used']);
  const output = firstFiniteNumber(record, ['outputTokens', 'output_tokens']);
  if (input === undefined && output === undefined) return null;
  return { inputTokens: Math.round(input ?? 0), outputTokens: Math.round(output ?? 0) };
}

function fetchInputUrl(input: unknown): string | null {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input && typeof input === 'object' && 'url' in input) return String((input as { url: unknown }).url);
  return null;
}

function retryAfterToMs(value: string, now: number): number | null {
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return Math.round(Number.parseFloat(trimmed) * 1000);
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) return asDate - now;
  return null;
}

/**
 * Wrap `fetch` so every response's `Retry-After` header is recorded per URL.
 * The shared client does not surface response headers on errors, so the retry
 * loop reads the hint from here. The map is pruned on every response.
 */
function wrapRetryAfterFetch(
  fetchImpl: FetchLike,
  store: Map<string, number>,
  now: () => number,
): FetchLike {
  const wrapped: FetchLike = async (input, init) => {
    const response = await fetchImpl(input, init);
    const url = fetchInputUrl(input);
    if (url !== null) {
      const header = response.headers.get('retry-after');
      const ms = header === null ? null : retryAfterToMs(header, now());
      if (ms === null) store.delete(url);
      else store.set(url, ms);
    }
    return response;
  };
  return wrapped;
}

function mergeSignals(primary: AbortSignal, secondary: AbortSignal | undefined): AbortSignal {
  if (secondary === undefined) return primary;
  return AbortSignal.any([primary, secondary]);
}

/** True for UUID-shaped session ids (the server's `/events` contract). */
function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export class QueueIntake implements Intake {
  readonly source: RunSource = 'queue';

  private readonly instanceName: string;
  private readonly projectRef: string;
  private readonly apiKey: string;
  /** Full configured secret set; everything sent to the server is redacted with it. */
  private readonly secrets: string[];
  private readonly baseUrl: string;
  private readonly contextSignal: AbortSignal | undefined;
  private readonly reportSignal: AbortSignal | undefined;
  private readonly client: TrackerClient;
  private readonly claimTimeoutMs: number;
  private readonly retry: Required<QueueRetryPolicy>;
  private readonly flushIntervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onServerClose?: (task: RunTask) => void;
  /** `Retry-After` hints keyed by request URL (pruned by the fetch wrapper). */
  private readonly retryAfterMs = new Map<string, number>();
  /** Per-run trace state keyed by run id. */
  private readonly runs = new Map<string, QueueRunState>();

  constructor(context: IntakeFactoryContext, options: QueueIntakeOptions = {}) {
    this.instanceName = context.instanceName;
    this.projectRef = context.projectRef;
    this.apiKey = context.apiKey;
    this.secrets = [...new Set([...(context.secrets ?? []), context.apiKey])];
    this.baseUrl = context.baseUrl;
    this.contextSignal = context.signal;
    this.reportSignal = context.reportSignal;
    this.claimTimeoutMs = options.claimTimeoutMs ?? QUEUE_CLAIM_TIMEOUT_MS;
    this.retry = {
      maxRetries: options.retry?.maxRetries ?? 5,
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
      maxDelayMs: options.retry?.maxDelayMs ?? 30_000,
      jitter: options.retry?.jitter ?? true,
    };
    this.flushIntervalMs = options.flushIntervalMs ?? QUEUE_TRACE_FLUSH_MS;
    this.logger = (options.logger ?? silentLogger).child({ source: 'queue' });
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortAwareSleep;
    this.onServerClose = options.onServerClose;
    this.client = new TrackerClient({
      baseUrl: context.baseUrl,
      apiKey: context.apiKey,
      timeoutMs: this.claimTimeoutMs,
      fetch: wrapRetryAfterFetch(options.fetch ?? globalThis.fetch, this.retryAfterMs, this.now),
    });
  }

  async next(signal: AbortSignal): Promise<RunTask | null> {
    const payload = await this.post<unknown>(
      '/agent-runs/claim',
      undefined,
      { signal: mergeSignals(signal, this.contextSignal), timeoutMs: this.claimTimeoutMs },
    );
    const run = extractQueueRun(payload);
    if (run === null) return null;
    const task = queueRunToTask(run, this.instanceName, this.projectRef);
    this.logger.debug('claimed queue run', {
      runId: task.runId,
      issue: task.issue?.identifier,
      attempt: task.attempt,
      traceEvents: task.traceEvents === true,
    });
    return task;
  }

  async heartbeat(task: RunTask): Promise<HeartbeatResult> {
    const attempt = this.attemptFor(task);
    const route = `/agent-runs/${encodeURIComponent(this.serverIdFor(task))}/heartbeat`;
    const body: Record<string, unknown> = attempt === undefined ? {} : { attempt };
    try {
      const payload = await this.post<unknown>(route, body, { signal: this.contextSignal });
      const canceled = isCanceledPayload(payload);
      if (canceled) this.logger.info('queue run canceled by server', { runId: task.runId, attempt });
      return { canceled };
    } catch (error) {
      if (isFencedError(error)) {
        this.logger.warn('queue heartbeat fenced: stale attempt, stopping run', {
          runId: task.runId,
          attempt,
          status: error.status,
        });
        return { canceled: true };
      }
      throw error;
    }
  }

  /**
   * Flush the AG-UI trace, then post the run result, fenced by the claimed
   * attempt. A `canceled` outcome maps to `failed` with `error: 'canceled'`.
   * A 409/410 means another attempt owns the run: it is logged and never
   * retried.
   *
   * The result body carries the captured token `usage` and the `output` leads
   * with the agent's final answer text (the stream answer), exactly as the
   * official runner reports. The optional context carries workspace facts
   * (branch/base/pushed and the result-file path) into the markdown tail.
   */
  async report(task: RunTask, outcome: RunOutcome, context?: QueueResultContext): Promise<void> {
    const state = this.stateFor(task);
    state.finalizing = true;
    const traceTimer = setTimeout(() => state.traceController.abort(), FINAL_TRACE_DEADLINE_MS);
    try {
      await this.finishTrace(state, outcome);
    } finally {
      clearTimeout(traceTimer);
      state.traceController.abort();
      state.stream?.close();
    }
    // The claim signal is aborted on shutdown exactly when this final report
    // must still go out; give the report its own bounded deadline instead.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FINAL_REPORT_DEADLINE_MS);
    timer.unref?.();
    try {
      const attempt = this.attemptFor(task);
      const route = `/agent-runs/${encodeURIComponent(this.serverIdFor(task))}/result`;
      const result = outcomeToQueueResult(outcome, {
        ...context,
        answer: this.redact(state.answer),
      });
      const body: Record<string, unknown> = {};
      if (attempt !== undefined) body['attempt'] = attempt;
      body['status'] = result.status;
      body['output'] = this.redact(result.output);
      if (result.error !== undefined) body['error'] = this.redact(result.error);
      if (state.lastUsage !== null) body['usage'] = state.lastUsage;
      try {
        await this.post<unknown>(route, body, { signal: mergeSignals(controller.signal, this.reportSignal) });
        this.logger.info('reported queue result', {
          runId: task.runId,
          status: result.status,
          attempt,
          usage: state.lastUsage,
        });
      } catch (error) {
        if (isFencedError(error)) {
          this.logger.warn('queue result fenced: stale attempt, not retrying', {
            runId: task.runId,
            attempt,
            status: error.status,
          });
          return;
        }
        throw error;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Best-effort: the queue has nothing to release server-side. */
  async release(task: RunTask): Promise<void> {
    const state = this.runs.get(task.runId);
    if (state !== undefined) {
      // The result is out; stop any parked-batch retries and drop the state.
      state.stream?.close();
      state.traceController.abort();
      this.runs.delete(task.runId);
    }
  }

  /**
   * Feed one backend event into the per-run state.
   *
   * Not part of the shared `Intake` contract; the scheduler calls it when
   * present. `message` text always accumulates into the stream answer (the
   * result output reports it), `usage` events are captured for the result
   * body, and everything else is mapped into the AG-UI trace stream when the
   * claimed run asked for `traceEvents`. Never throws: trace delivery is
   * best-effort with replay, and no event can fail the run.
   */
  async progress(task: RunTask, event: RunEvent): Promise<void> {
    const state = this.stateFor(task);
    if (event.type === 'message') {
      // The answer stays raw so the result can redact the joined text (a
      // secret split across chunks is caught there); the trace streams the
      // gate's output, which holds back split-secret prefixes.
      const text = typeof event.text === 'string' ? event.text : '';
      state.answer += text;
      this.tracePush(state, { ...event, text: state.gate.feed(text) });
      return;
    }
    switch (event.type) {
      case 'usage': {
        const usage = usageTotalsFrom(event.data);
        if (usage !== null) state.lastUsage = usage;
        state.stream?.push(event); // never the first thing of a stream
        return;
      }
      case 'error': {
        const text = typeof event.text === 'string' && event.text !== '' ? this.redact(event.text) : undefined;
        if (text !== undefined) state.errorText = text;
        this.tracePush(state, text === undefined ? event : { ...event, text });
        return;
      }
      case 'tool_call':
      case 'tool_result':
        this.tracePush(state, event); // raw: the stream redacts what it sends of it
        return;
      case 'thought':
      case 'plan':
      case 'status':
        // The stream sends none of their text; redacted all the same.
        this.tracePush(state, redactValue(event, this.secrets) as RunEvent);
        return;
    }
  }

  // --- trace internals -----------------------------------------------------

  private tracePush(state: QueueRunState, event: RunEvent): void {
    if (state.task.traceEvents !== true || state.disabled || state.closed) return;
    this.streamFor(state).push(event);
  }

  private stateFor(task: RunTask): QueueRunState {
    let state = this.runs.get(task.runId);
    if (state === undefined) {
      state = {
        task,
        stream: null,
        gate: new StreamTextRedactor(this.secrets),
        disabled: false,
        closed: false,
        offset: 0,
        traceController: new AbortController(),
        finalizing: false,
        lastUsage: null,
        errorText: undefined,
        answer: '',
      };
      this.runs.set(task.runId, state);
    }
    return state;
  }

  private streamFor(state: QueueRunState): AgUiStream {
    if (state.stream !== null) return state.stream;
    const task = state.task;
    // The wire shows the server run id (official-runner parity); local state
    // and the result file stay keyed by the local id.
    const serverId = this.serverIdFor(task);
    const stream = new AgUiStream({
      redact: (text) => this.redact(text),
      // The official runner labels queue traces `run-<id>`.
      threadId: `run-${serverId}`,
      runId: serverId,
      sessionId: null,
      send: (batch) => this.sendTraceBatch(state, batch),
      flushIntervalMs: this.flushIntervalMs,
      onSendError: (error) => this.onTraceSendError(state, error),
      onServerCancel: () => this.markTraceClosed(state, 'events'),
    });
    state.stream = stream;
    return stream;
  }

  /**
   * Post one AG-UI batch. No inline retry: a failed batch is parked by the
   * `AgUiStream` and replayed byte-identical. `offset` advances only after a
   * successful post, so the server can dedupe replays. The session id rides
   * only when it is UUID-shaped — the server rejects anything else, so an
   * agent with free-form session ids keeps its trace without the binding
   * (the same guard the official runner applies).
   */
  private async sendTraceBatch(state: QueueRunState, batch: AgUiBatch): Promise<AgUiSendOutcome> {
    const attempt = this.attemptFor(state.task);
    const body: Record<string, unknown> = {
      offset: state.offset,
      events: batch.events,
    };
    if (attempt !== undefined) body['attempt'] = attempt;
    if (batch.sessionId !== undefined && isUuidLike(batch.sessionId)) body['sessionId'] = batch.sessionId;
    const payload = await this.client.post<unknown>(
      `/agent-runs/${encodeURIComponent(this.serverIdFor(state.task))}/events`,
      body,
      { signal: mergeSignals(state.traceController.signal, state.finalizing ? this.reportSignal : this.contextSignal) },
    );
    state.offset += batch.events.length;
    return { canceled: isCanceledPayload(payload) ? true : undefined };
  }

  /**
   * Classify a failed trace post. Transient failures (408/429/5xx/network)
   * leave the batch parked for replay; 404/405 mean the route is not
   * supported, and other permanent 4xx mean the server will not accept the
   * batch as-is — both disable further posts for this run. The run itself
   * always continues.
   */
  private onTraceSendError(state: QueueRunState, error: unknown): void {
    const runId = state.task.runId;
    if (error instanceof ItsaplanApiError) {
      const status = error.status;
      if (status === 408 || status === 429 || status >= 500 || status === 0) {
        this.logger.debug('queue trace post failed; batch kept for replay', { runId, status });
        return;
      }
      const reason =
        status === 404 || status === 405
          ? 'trace events not supported by this instance'
          : 'trace events rejected; disabling for this run';
      this.disableTrace(state, `${reason} (${status})`);
      return;
    }
    this.logger.debug('queue trace post failed; batch kept for replay', {
      runId,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  private disableTrace(state: QueueRunState, reason: string): void {
    if (state.disabled) return;
    state.disabled = true;
    state.stream?.close();
    this.logger.info('queue trace disabled for run', { runId: state.task.runId, reason });
  }

  private markTraceClosed(state: QueueRunState, via: string): void {
    if (state.closed) return;
    state.closed = true;
    state.stream?.close();
    this.logger.info('queue run closed by server; stopping trace events', { runId: state.task.runId, via });
    this.onServerClose?.(state.task);
  }

  /**
   * End the AG-UI run: terminal event plus the final answer text on success,
   * `RUN_ERROR` plus the partial text on failure. Flushes once; a parked
   * batch gets a single timer-cycle retry, mirroring the official runner's
   * one final retry. Best-effort: a trace that still cannot be sent is
   * dropped (never fails the run), and `release` stops the retries.
   */
  private async finishTrace(state: QueueRunState, outcome: RunOutcome): Promise<void> {
    if (state.task.traceEvents !== true || state.disabled || state.closed) return;
    // A traced run that emitted no events still gets its lifecycle posted.
    const stream = state.stream ?? this.streamFor(state);
    // Release any text the gate held back for a possible split secret.
    const tail = state.gate.flush();
    if (tail !== '') stream.push({ type: 'message', text: tail, at: Date.now() });
    const failed = outcome.status !== 'success';
    let error: string | undefined;
    if (failed) {
      const raw =
        outcome.error ?? state.errorText ?? (outcome.status === 'canceled' ? 'canceled' : 'run failed');
      error = this.redact(raw);
    }
    const fallback =
      state.answer.trim() !== ''
        ? undefined
        : outcome.summary.trim() !== ''
          ? this.redact(outcome.summary)
          : undefined;
    stream.finish(failed ? 'failed' : 'success', error, fallback);
    await stream.flush();
    if (!stream.closed && stream.pendingCount > 0) {
      await this.sleep(this.flushIntervalMs, state.traceController.signal).catch(() => {});
      await stream.flush();
    }
  }

  // --- internals -----------------------------------------------------------

  private attemptFor(task: RunTask): number | undefined {
    return typeof task.attempt === 'number' && Number.isFinite(task.attempt) ? task.attempt : undefined;
  }

  /** The server-side run id: every server route speaks it, never the local id. */
  private serverIdFor(task: RunTask): string {
    return task.serverId ?? task.runId;
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  /** Full request URL, matching how the shared client joins base URL + route. */
  private urlFor(route: string): string {
    const base = this.baseUrl.replace(/\/+$/, '');
    return `${base}${route.startsWith('/') ? route : `/${route}`}`;
  }

  private delayFor(route: string, status: number, retryIndex: number): number {
    if (status === 429) {
      const hinted = this.retryAfterMs.get(this.urlFor(route));
      if (hinted !== undefined) return Math.max(0, Math.min(hinted, this.retry.maxDelayMs));
    }
    const base = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** retryIndex);
    const jittered = this.retry.jitter && base > 0 ? base * (0.5 + Math.random() * 0.5) : base;
    return Math.max(0, Math.min(jittered, this.retry.maxDelayMs));
  }

  /**
   * POST with the queue retry policy: 5xx/network/429 are retried with
   * exponential backoff + jitter (429 prefers the recorded `Retry-After`);
   * other 4xx — including the 409/410 fence — fail immediately; a caller abort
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
        const delay = this.delayFor(route, status, retries);
        this.logger.debug('queue request failed; retrying', {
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

/** Intake factory for the queue source; keep this name (re-exported). */
export function createQueueIntake(context: IntakeFactoryContext, options?: QueueIntakeOptions): QueueIntake {
  return new QueueIntake(context, options);
}
