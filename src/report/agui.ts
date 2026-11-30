import type { RunEvent } from '../backends/types.js';
import { contentText } from '../acp/updates.js';

/**
 * AG-UI event reporting for chat (phase 5) and queue run traces.
 *
 * `AgUiStream` consumes the shared `RunEvent`s a backend emits and turns them
 * into AG-UI event batches. Chat posts them to
 * `POST /agent-chats/{id}/events`; queue runs post them to
 * `POST /agent-runs/{id}/events` with `{attempt, offset}` added by the queue
 * intake's send closure. Mapping:
 *
 * - `message` chunks  -> `TEXT_MESSAGE_START` / `TEXT_MESSAGE_CONTENT` /
 *   `TEXT_MESSAGE_END`. Deltas are coalesced and flushed at ~1500 chars or
 *   500ms; a single delta is split at 12,000 chars.
 * - `tool_call`      -> `TOOL_CALL_START` / `TOOL_CALL_ARGS` /
 *   `TOOL_CALL_END`. Arguments are truncated to 32,000 chars from the front
 *   and split at 12,000.
 * - `tool_result`    -> `TOOL_CALL_RESULT` with content truncated to 32,000
 *   chars from the front.
 * - `error`          -> `RUN_ERROR` (terminal: no `RUN_FINISHED` after it).
 * - `plan`/`usage`   -> ignored.
 * - `status`         -> ignored except a `data.sessionId` hint, which binds
 *   the thread session early.
 * - completion       -> `RUN_FINISHED` (a `canceled` completion is still a
 *   completed AG-UI run; there is no cancel event in the locked set).
 * - `thought`        -> ignored; the locked event set has no reasoning type
 *   and mixing thoughts into the assistant text would corrupt the answer.
 *
 * `finish`/`fail` accept an optional `finalText` fallback (the queue result
 * answer): when no text was streamed at all, it is emitted as one complete
 * text message before the terminal event, so a trace never ends empty. Chat
 * never passes it and behaves exactly as before.
 *
 * Batches carry at most 200 events per request. A batch whose send fails is
 * kept and replayed ahead of newer events. A `canceled: true` events response
 * closes the stream: pending events are dropped and nothing further is sent.
 * `sessionId` is attached to the first outgoing batch when the thread had
 * none, and never repeated.
 */

export type AgUiEvent =
  | { type: 'RUN_STARTED'; threadId: string; runId: string }
  | { type: 'RUN_FINISHED'; threadId: string; runId: string }
  | { type: 'RUN_ERROR'; message: string }
  | { type: 'TEXT_MESSAGE_START'; messageId: string; role: 'assistant' }
  | { type: 'TEXT_MESSAGE_CONTENT'; messageId: string; delta: string }
  | { type: 'TEXT_MESSAGE_END'; messageId: string }
  | { type: 'TOOL_CALL_START'; toolCallId: string; toolCallName: string; parentMessageId: string }
  | { type: 'TOOL_CALL_ARGS'; toolCallId: string; delta: string }
  | { type: 'TOOL_CALL_END'; toolCallId: string }
  | { type: 'TOOL_CALL_RESULT'; messageId: string; toolCallId: string; content: string };

/** At most this many events per `/events` request. */
export const AGUI_MAX_EVENTS_PER_BATCH = 200;
/** Coalesced text is flushed once this many chars are pending. */
export const AGUI_TEXT_FLUSH_CHARS = 1_500;
/** Coalesced text is flushed after this long even when below the char limit. */
export const AGUI_TEXT_FLUSH_MS = 500;
/** A single emitted delta is never longer than this. */
export const AGUI_MAX_DELTA_CHARS = 12_000;
/** Tool arguments and results are truncated to this many chars from the front. */
export const AGUI_MAX_TOOL_CONTENT_CHARS = 32_000;
/** `RUN_ERROR` message clamp. */
export const AGUI_MAX_ERROR_MESSAGE_CHARS = 8_000;

/** One `/events` request body (without the message route). */
export interface AgUiBatch {
  events: AgUiEvent[];
  /** Present only on the batch that reports the thread session. */
  sessionId?: string;
}

/** Result of posting one batch; `canceled` mirrors the server response. */
export interface AgUiSendOutcome {
  canceled?: boolean;
}

export type AgUiBatchSender = (batch: AgUiBatch) => Promise<AgUiSendOutcome>;

export interface AgUiStreamOptions {
  threadId: string;
  runId: string;
  /** Session the run resumed with; null when the thread has none yet. */
  sessionId?: string | null;
  /** Posts one batch; throws on failure so the batch is kept for replay. */
  send: AgUiBatchSender;
  /** Text/time flush window; default 500ms. */
  flushIntervalMs?: number;
  /** Called when a batch fails to send (the batch stays queued for replay). */
  onSendError?: (error: unknown, batch: AgUiBatch) => void;
  /** Called once when an events response reports `canceled: true`. */
  onServerCancel?: () => void;
}

type ToolEvent = Extract<RunEvent, { toolCallId: string }>;

function chunkText(text: string, max = AGUI_MAX_DELTA_CHARS): string[] {
  if (text === '') return [];
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += max) {
    chunks.push(text.slice(index, index + max));
  }
  return chunks;
}

/** Keep the first `max` characters ("from the front"). */
function truncateFront(text: string, max = AGUI_MAX_TOOL_CONTENT_CHARS): string {
  return text.length <= max ? text : text.slice(0, max);
}

function clampText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function firstString(source: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

function contentItemText(item: unknown): string {
  if (typeof item === 'string') return item;
  const record = asRecord(item);
  if (record === null) return '';
  // Standard ACP tool results wrap the block: {type: 'content', content: {type: 'text', text}}.
  if (record['type'] === 'content') return contentText(record['content']);
  const text = record['text'];
  return typeof text === 'string' ? text : '';
}

/**
 * Best-effort text of an ACP `tool_call`'s `rawInput`: a nested `content`
 * array is rendered through the content helper, anything else is
 * JSON-serialized so the trace shows what the tool did.
 */
function rawInputText(raw: unknown): string {
  if (typeof raw === 'string') return raw;
  const record = asRecord(raw);
  if (record === null) return '';
  const content = record['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const text = content.map(contentItemText).filter((item) => item !== '').join('\n');
    if (text !== '') return text;
  }
  try {
    return JSON.stringify(raw);
  } catch {
    return '';
  }
}

/** Best-effort tool arguments text from the lenient `data` payload. */
function toolArgsText(event: ToolEvent): string {
  if (typeof event.data === 'string') return event.data;
  const record = asRecord(event.data);
  if (record === null) return '';
  for (const key of ['arguments', 'args', 'input']) {
    const value = record[key];
    if (typeof value === 'string') return value;
    if (value !== undefined && value !== null) {
      try {
        return JSON.stringify(value);
      } catch {
        // fall through to the next candidate
      }
    }
  }
  // ACP tool calls carry their input as `rawInput`.
  if (record['rawInput'] !== undefined && record['rawInput'] !== null) {
    return rawInputText(record['rawInput']);
  }
  return '';
}

/** Best-effort tool result text from the lenient `data` payload. */
function toolResultText(event: ToolEvent): string {
  if (typeof event.data === 'string') return event.data;
  const record = asRecord(event.data);
  if (record !== null) {
    const content = record['content'];
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content.map(contentItemText).filter((item) => item !== '').join('\n');
    }
    const direct = firstString(record, ['result', 'output', 'text']);
    if (direct !== undefined) return direct;
  }
  return typeof event.title === 'string' ? event.title : '';
}

function toolCallName(event: ToolEvent): string {
  if (typeof event.title === 'string' && event.title.trim() !== '') return event.title;
  const record = asRecord(event.data);
  if (record !== null) {
    const name = firstString(record, ['title', 'toolName', 'name', 'kind']);
    if (name !== undefined) return name;
  }
  return 'tool';
}

/** Best-effort error text from the lenient `error` event payload. */
function errorText(event: { text?: string; data?: unknown }): string {
  if (typeof event.text === 'string' && event.text.trim() !== '') return event.text;
  if (typeof event.data === 'string' && event.data.trim() !== '') return event.data;
  const record = asRecord(event.data);
  if (record !== null) {
    const message = firstString(record, ['message', 'error']);
    if (message !== undefined) return message;
  }
  return 'agent error';
}

/**
 * Post the final chat result to `POST /agent-chats/{id}/result`.
 *
 * The chat intake calls this helper directly with a bound POST function.
 * `usage` is included only when known (captured from `usage` events).
 */
export interface ChatResultPayload {
  status: 'success' | 'failed';
  error?: string;
  usage?: unknown;
}

export async function reportToChat(
  post: (route: string, body: ChatResultPayload) => Promise<unknown>,
  messageId: string | number,
  result: ChatResultPayload,
): Promise<void> {
  await post(`/agent-chats/${encodeURIComponent(String(messageId))}/result`, result);
}

/**
 * Streaming AG-UI mapper. Pure except for the injected `send` and a flush
 * timer; it never performs HTTP itself.
 */
export class AgUiStream {
  private readonly threadId: string;
  private readonly runId: string;
  private readonly send: AgUiBatchSender;
  private readonly flushIntervalMs: number;
  private readonly onSendError?: (error: unknown, batch: AgUiBatch) => void;
  private readonly onServerCancel?: () => void;

  private queue: AgUiEvent[] = [];
  private failed: AgUiBatch | null = null;
  private pumpPromise: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;

  private sessionId: string | null;
  private reportSession: boolean;
  private sessionReported = false;

  private messageSeq = 0;
  private toolResultSeq = 0;
  private openMessageId: string | null = null;
  private lastMessageId: string | null = null;
  private textBuffer = '';
  private readonly seenTools = new Set<string>();
  private errored = false;
  private finished = false;

  closed = false;

  constructor(options: AgUiStreamOptions) {
    this.threadId = options.threadId;
    this.runId = options.runId;
    this.send = options.send;
    this.flushIntervalMs = options.flushIntervalMs ?? AGUI_TEXT_FLUSH_MS;
    this.onSendError = options.onSendError;
    this.onServerCancel = options.onServerCancel;
    this.sessionId = options.sessionId ?? null;
    // The thread already knows its session unless this run started one.
    this.reportSession = this.sessionId === null;
    this.queue.push({ type: 'RUN_STARTED', threadId: this.threadId, runId: this.runId });
    this.armTimer();
  }

  /** Number of AG-UI events waiting to be sent (excluding buffered text). */
  get pendingCount(): number {
    return this.queue.length + (this.failed ? this.failed.events.length : 0);
  }

  /**
   * Record the session this run ended up using. When it differs from the one
   * the thread was bound to (new session, or a load failure fell back to a
   * fresh one), it is reported with the next batch.
   */
  updateSessionId(sessionId: string): void {
    if (sessionId === this.sessionId) return;
    this.sessionId = sessionId;
    this.reportSession = true;
  }

  /** Consume one backend event. Ignored once the run is finished or closed. */
  push(event: RunEvent): void {
    if (this.closed || this.finished) return;
    switch (event.type) {
      case 'message':
        this.appendText(event.text ?? '');
        break;
      case 'thought':
        break;
      case 'tool_call':
        this.onToolCall(event);
        break;
      case 'tool_result':
        this.onToolResult(event);
        break;
      case 'error':
        this.onError(errorText(event));
        break;
      case 'status':
        this.onStatus(event);
        break;
      case 'plan':
      case 'usage':
        break;
    }
    this.afterChange();
  }

  /**
   * Mark the AG-UI run complete. `failed` emits `RUN_ERROR` (unless one was
   * already emitted); `success` and `canceled` emit `RUN_FINISHED`. When no
   * text was streamed and `finalText` carries the run's answer (or partial
   * answer, for failures), it is emitted as one complete text message before
   * the terminal event.
   */
  finish(status: 'success' | 'failed' | 'canceled', errorMessage?: string, finalText?: string): void {
    if (this.closed || this.finished) return;
    if (status === 'failed' && !this.errored) {
      this.closeMessage();
      this.appendFinalText(finalText);
      const message =
        typeof errorMessage === 'string' && errorMessage.trim() !== '' ? errorMessage : 'run failed';
      this.queue.push({ type: 'RUN_ERROR', message: clampText(message, AGUI_MAX_ERROR_MESSAGE_CHARS) });
      this.errored = true;
    } else {
      this.closeMessage();
      this.appendFinalText(finalText);
      if (!this.errored) {
        this.queue.push({ type: 'RUN_FINISHED', threadId: this.threadId, runId: this.runId });
      }
    }
    this.finished = true;
    this.afterChange();
  }

  /**
   * Send everything pending now and do not resolve until every batch has
   * actually gone out. Best-effort: a batch that fails stays queued for
   * replay and the error is swallowed (never fails the run) — flush then
   * returns and the flush timer owns retries, so a failing server cannot
   * block the result.
   */
  async flush(): Promise<void> {
    for (;;) {
      if (this.closed) return;
      this.ensurePump();
      const pump = this.pumpPromise;
      // Idle: either nothing is queued, or a failed batch is parked for the
      // timer to retry. Both mean flush has done all it can.
      if (pump === null) return;
      try {
        await pump;
      } catch {
        return;
      }
      if (this.failed !== null) return;
      // Loop: the pump may have handed off to a new round started by its
      // finally handler; only return once the queue is truly drained.
    }
  }

  /**
   * Stop the stream: drop pending events (including any failed batch) and
   * never send again. Used when the server closed the answer.
   */
  close(): void {
    this.closed = true;
    this.queue = [];
    this.failed = null;
    this.textBuffer = '';
    this.clearTimer();
  }

  // --- event translation ----------------------------------------------------

  private appendText(text: string): void {
    if (text === '') return;
    if (this.openMessageId === null) {
      this.messageSeq += 1;
      this.openMessageId = `${this.runId}:m${this.messageSeq}`;
      this.lastMessageId = this.openMessageId;
      this.queue.push({ type: 'TEXT_MESSAGE_START', messageId: this.openMessageId, role: 'assistant' });
    }
    this.textBuffer += text;
  }

  /** Materialize buffered text as CONTENT deltas (split at 12k). */
  private emitText(): void {
    if (this.openMessageId === null || this.textBuffer === '') return;
    const messageId = this.openMessageId;
    for (const delta of chunkText(this.textBuffer)) {
      this.queue.push({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta });
    }
    this.textBuffer = '';
  }

  /** End the open text message after flushing its buffered deltas. */
  private closeMessage(): void {
    if (this.openMessageId === null) return;
    this.emitText();
    this.queue.push({ type: 'TEXT_MESSAGE_END', messageId: this.openMessageId });
    this.openMessageId = null;
  }

  private onToolCall(event: ToolEvent): void {
    const toolCallId = String(event.toolCallId);
    if (this.seenTools.has(toolCallId)) return; // status updates never repeat START/END
    this.seenTools.add(toolCallId);
    this.closeMessage();
    const parentMessageId = this.lastMessageId ?? `${this.runId}:root`;
    this.queue.push({
      type: 'TOOL_CALL_START',
      toolCallId,
      toolCallName: toolCallName(event),
      parentMessageId,
    });
    const args = truncateFront(toolArgsText(event));
    if (args !== '') {
      for (const delta of chunkText(args)) {
        this.queue.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
      }
    }
    this.queue.push({ type: 'TOOL_CALL_END', toolCallId });
  }

  private onToolResult(event: ToolEvent): void {
    this.closeMessage();
    this.toolResultSeq += 1;
    this.queue.push({
      type: 'TOOL_CALL_RESULT',
      messageId: `${this.runId}:r${this.toolResultSeq}`,
      toolCallId: String(event.toolCallId),
      content: truncateFront(toolResultText(event)),
    });
  }

  private onError(message: string): void {
    if (this.errored) return;
    this.closeMessage();
    this.queue.push({ type: 'RUN_ERROR', message: clampText(message, AGUI_MAX_ERROR_MESSAGE_CHARS) });
    this.errored = true;
    // RUN_ERROR terminates the AG-UI run; no RUN_FINISHED after it.
    this.finished = true;
  }

  /**
   * Emit the final answer as one complete text message when the run streamed
   * no text at all (queue traces use this so a trace never ends empty).
   */
  private appendFinalText(text: string | undefined): void {
    if (typeof text !== 'string' || text.trim() === '') return;
    if (this.lastMessageId !== null) return; // text was already streamed
    this.messageSeq += 1;
    const messageId = `${this.runId}:m${this.messageSeq}`;
    this.queue.push({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' });
    for (const delta of chunkText(text)) {
      this.queue.push({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta });
    }
    this.queue.push({ type: 'TEXT_MESSAGE_END', messageId });
    this.lastMessageId = messageId;
  }

  private onStatus(event: { data?: unknown }): void {
    const record = asRecord(event.data);
    const sessionId = record === null ? undefined : record['sessionId'];
    if (typeof sessionId === 'string' && sessionId.trim() !== '') {
      this.updateSessionId(sessionId);
    }
  }

  // --- batching and sending -------------------------------------------------

  private afterChange(): void {
    if (this.closed) return;
    if (this.queue.length >= AGUI_MAX_EVENTS_PER_BATCH || this.textBuffer.length >= AGUI_TEXT_FLUSH_CHARS) {
      this.ensurePump();
      return;
    }
    this.armTimer();
  }

  private buildBatch(events: AgUiEvent[]): AgUiBatch {
    const batch: AgUiBatch = { events };
    if (this.reportSession && !this.sessionReported && this.sessionId !== null) {
      batch.sessionId = this.sessionId;
    }
    return batch;
  }

  private ensurePump(): void {
    if (this.closed || this.pumpPromise !== null) return;
    if (this.failed === null && this.queue.length === 0 && this.textBuffer === '') return;
    const promise = this.runPump();
    this.pumpPromise = promise;
    promise.catch(() => {});
    void promise.finally(() => {
      this.pumpPromise = null;
      // Events pushed while the last round was settling must not stall: pump
      // again unless the round ended holding a failed batch (the timer owns
      // retries there, so failures never loop hot).
      if (!this.closed && this.failed === null && (this.queue.length > 0 || this.textBuffer !== '')) {
        this.ensurePump();
      }
    });
  }

  private async runPump(): Promise<void> {
    if (!this.closed && this.textBuffer !== '') this.emitText();
    for (;;) {
      if (this.closed) break;
      let batch: AgUiBatch;
      if (this.failed !== null) {
        // Replay a failed batch ahead of newer events.
        batch = this.failed;
        this.failed = null;
      } else if (this.queue.length > 0) {
        const events = this.queue.splice(0, AGUI_MAX_EVENTS_PER_BATCH);
        batch = this.buildBatch(events);
      } else {
        break;
      }
      try {
        const outcome = await this.send(batch);
        if (batch.sessionId !== undefined) this.sessionReported = true;
        if (outcome.canceled === true) {
          this.onServerCancel?.();
          this.close();
          break;
        }
      } catch (error) {
        this.failed = batch;
        this.onSendError?.(error, batch);
        break;
      }
    }
    if (this.closed) {
      this.clearTimer();
    } else if (this.failed !== null || this.queue.length > 0 || this.textBuffer !== '') {
      this.armTimer();
    } else {
      this.clearTimer();
    }
  }

  private armTimer(): void {
    if (this.closed || this.timer !== null) return;
    if (this.queue.length === 0 && this.textBuffer === '' && this.failed === null) return;
    const timer = setTimeout(() => {
      this.timer = null;
      this.ensurePump();
    }, this.flushIntervalMs);
    timer.unref?.();
    this.timer = timer;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
