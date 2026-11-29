import type { RunEvent, RunOutcome, RunSource, RunTask } from '../backends/types.js';
import type { HeartbeatResult, Intake, IntakeFactoryContext } from '../intake/types.js';
import { outcomeToQueueResult, type QueueResultContext } from '../report/queue.js';
import { silentLogger, type Logger } from '../util/log.js';
import { redactSecrets } from '../util/redact.js';
import { ItsaplanApiError, TrackerClient } from './client.js';

/**
 * Queue intake (phase 3). Claims external-agent runs from
 * `POST /agent-runs/claim` (long poll ~30s, client timeout 35s), keeps the
 * claim alive with heartbeats, reports results fenced by the claimed attempt,
 * and forwards progress events best-effort.
 *
 * All HTTP goes through the shared `TrackerClient` (`x-api-key`, redacted
 * errors). 5xx and network failures retry with exponential backoff + jitter
 * (at most 5 retries, delays capped at 30s); 429 honors `Retry-After`; other
 * 4xx fail immediately. A 409/410 means the claimed attempt is stale: the
 * heartbeat reports the run as canceled and the result is logged, not retried.
 */

/** Client timeout for the claim long poll (server holds ~30s). */
export const QUEUE_CLAIM_TIMEOUT_MS = 35_000;
/** At most one progress event request per interval. */
export const QUEUE_PROGRESS_INTERVAL_MS = 2_000;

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
  fetch?: typeof fetch;
  claimTimeoutMs?: number;
  retry?: QueueRetryPolicy;
  /** Progress throttle window; default 2s. */
  progressIntervalMs?: number;
  logger?: Logger;
  /** Injectable clock and sleep for tests. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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
  const task: RunTask = {
    runId: String(run.id),
    source: 'queue',
    instanceName,
    projectRef,
    issue:
      identifier === undefined && issueId === null
        ? undefined
        : { id: issueId, identifier: identifier ?? String(issueId) },
    prompt: typeof run.prompt === 'string' ? run.prompt : String(run.prompt ?? ''),
    trigger: typeof run.trigger === 'string' ? run.trigger : 'queue',
    attempt: typeof run.attempts === 'number' && Number.isFinite(run.attempts) ? run.attempts : undefined,
  };
  if (typeof run.systemPrompt === 'string') task.systemPrompt = run.systemPrompt;
  return task;
}

function isFencedError(error: unknown): error is ItsaplanApiError {
  return error instanceof ItsaplanApiError && STALE_ATTEMPT_STATUSES.has(error.status);
}

function isCanceledPayload(payload: unknown): boolean {
  return Boolean(payload) && typeof payload === 'object' && (payload as Record<string, unknown>)['canceled'] === true;
}

function abortErrorFrom(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('queue request aborted');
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
  fetchImpl: typeof fetch,
  store: Map<string, number>,
  now: () => number,
): typeof fetch {
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const response = await fetchImpl(input, init);
    const url = fetchInputUrl(input);
    if (url !== null) {
      const header = response.headers.get('retry-after');
      const ms = header === null ? null : retryAfterToMs(header, now());
      if (ms === null) store.delete(url);
      else store.set(url, ms);
    }
    return response;
  }) as typeof fetch;
  return wrapped;
}

function mergeSignals(primary: AbortSignal, secondary: AbortSignal | undefined): AbortSignal {
  if (secondary === undefined) return primary;
  return AbortSignal.any([primary, secondary]);
}

export class QueueIntake implements Intake {
  readonly source: RunSource = 'queue';

  private readonly instanceName: string;
  private readonly projectRef: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly contextSignal: AbortSignal | undefined;
  private readonly client: TrackerClient;
  private readonly claimTimeoutMs: number;
  private readonly retry: Required<QueueRetryPolicy>;
  private readonly progressIntervalMs: number;
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** `Retry-After` hints keyed by request URL (pruned by the fetch wrapper). */
  private readonly retryAfterMs = new Map<string, number>();
  /** Claimed attempts keyed by run id; the fence for heartbeat and result. */
  private readonly attempts = new Map<string, number>();
  private progressLastSentAt: number | null = null;
  private progressInFlight = false;

  constructor(context: IntakeFactoryContext, options: QueueIntakeOptions = {}) {
    this.instanceName = context.instanceName;
    this.projectRef = context.projectRef;
    this.apiKey = context.apiKey;
    this.baseUrl = context.baseUrl;
    this.contextSignal = context.signal;
    this.claimTimeoutMs = options.claimTimeoutMs ?? QUEUE_CLAIM_TIMEOUT_MS;
    this.retry = {
      maxRetries: options.retry?.maxRetries ?? 5,
      baseDelayMs: options.retry?.baseDelayMs ?? 500,
      maxDelayMs: options.retry?.maxDelayMs ?? 30_000,
      jitter: options.retry?.jitter ?? true,
    };
    this.progressIntervalMs = options.progressIntervalMs ?? QUEUE_PROGRESS_INTERVAL_MS;
    this.logger = (options.logger ?? silentLogger).child({ source: 'queue' });
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortAwareSleep;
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
    if (task.attempt !== undefined) this.attempts.set(task.runId, task.attempt);
    this.logger.debug('claimed queue run', {
      runId: task.runId,
      issue: task.issue?.identifier,
      attempt: task.attempt,
    });
    return task;
  }

  async heartbeat(task: RunTask): Promise<HeartbeatResult> {
    const attempt = this.attemptFor(task);
    const route = `/agent-runs/${encodeURIComponent(task.runId)}/heartbeat`;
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
   * Post the run result, fenced by the claimed attempt. A `canceled` outcome
   * maps to `failed` with `error: 'canceled'`. A 409/410 means another attempt
   * owns the run: it is logged and never retried.
   *
   * The optional context carries workspace facts (branch/base/pushed and the
   * result-file path) into the markdown output; the shared `Intake` contract
   * has no slot for them yet.
   */
  async report(task: RunTask, outcome: RunOutcome, context?: QueueResultContext): Promise<void> {
    const attempt = this.attemptFor(task);
    const route = `/agent-runs/${encodeURIComponent(task.runId)}/result`;
    const result = outcomeToQueueResult(outcome, context);
    const body: Record<string, unknown> = {};
    if (attempt !== undefined) body['attempt'] = attempt;
    body['status'] = result.status;
    body['output'] = this.redact(result.output);
    if (result.error !== undefined) body['error'] = this.redact(result.error);
    try {
      await this.post<unknown>(route, body, { signal: this.contextSignal });
      this.logger.info('reported queue result', { runId: task.runId, status: result.status, attempt });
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
    } finally {
      this.attempts.delete(task.runId);
    }
  }

  /** Best-effort: the queue has nothing to release server-side. */
  async release(task: RunTask): Promise<void> {
    this.attempts.delete(task.runId);
  }

  /**
   * Forward a progress event to `POST /agent-runs/{id}/events`.
   *
   * Not part of the shared `Intake` contract yet; the scheduler can call it
   * when present. Best-effort: throttled to at most one request per
   * `progressIntervalMs`, never retried past the standard policy, and errors
   * (including 404/405) are swallowed so they can never fail the run.
   */
  async progress(task: RunTask, event: RunEvent): Promise<void> {
    if (this.progressInFlight) return;
    const at = this.now();
    if (this.progressLastSentAt !== null && at - this.progressLastSentAt < this.progressIntervalMs) return;
    this.progressLastSentAt = at;
    this.progressInFlight = true;
    const attempt = this.attemptFor(task);
    const body: Record<string, unknown> = { ...(event as Record<string, unknown>) };
    if (attempt !== undefined) body['attempt'] = attempt;
    try {
      await this.post<unknown>(
        `/agent-runs/${encodeURIComponent(task.runId)}/events`,
        body,
        { signal: this.contextSignal },
      );
    } catch (error) {
      this.logger.debug('queue progress post failed; ignoring', {
        runId: task.runId,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      this.progressInFlight = false;
    }
  }

  // --- internals -----------------------------------------------------------

  private attemptFor(task: RunTask): number | undefined {
    const stored = this.attempts.get(task.runId);
    if (stored !== undefined) return stored;
    return typeof task.attempt === 'number' && Number.isFinite(task.attempt) ? task.attempt : undefined;
  }

  private redact(text: string): string {
    return redactSecrets(text, [this.apiKey]);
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
