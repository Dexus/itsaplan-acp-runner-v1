import type { RunEvent } from '../backends/types.js';

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Extract displayable text from an ACP content block. */
export function contentText(content: unknown): string {
  const record = asRecord(content);
  switch (record.type) {
    case 'text':
      return typeof record.text === 'string' ? record.text : '';
    case 'resource_link':
      return optionalString(record.name) ?? optionalString(record.uri) ?? '';
    case 'image':
      return '[image]';
    case 'audio':
      return '[audio]';
    case 'resource':
      return typeof record.text === 'string' ? record.text : '[resource]';
    default:
      return '';
  }
}

/**
 * Map one `session/update` payload to the shared RunEvent shape:
 *
 * - `agent_message_chunk` -> message
 * - `agent_thought_chunk` -> thought
 * - `tool_call` -> tool_call, `tool_call_update` -> tool_result
 *   (tool ids, titles, statuses, and raw data are preserved)
 * - `plan` -> plan, `usage_update` -> usage
 * - anything else -> status (with the raw update kept in `data`)
 */
export function mapSessionUpdate(update: unknown, at: number = Date.now()): RunEvent {
  const record = asRecord(update);
  const variant = optionalString(record.sessionUpdate) ?? 'unknown';

  switch (variant) {
    case 'agent_message_chunk':
      return { type: 'message', text: contentText(record.content), at };
    case 'agent_thought_chunk':
      return { type: 'thought', text: contentText(record.content), at };
    case 'tool_call':
      return {
        type: 'tool_call',
        toolCallId: optionalString(record.toolCallId) ?? 'unknown',
        title: optionalString(record.title),
        status: optionalString(record.status),
        data: record,
        at,
      };
    case 'tool_call_update':
      return {
        type: 'tool_result',
        toolCallId: optionalString(record.toolCallId) ?? 'unknown',
        title: optionalString(record.title),
        status: optionalString(record.status),
        data: record,
        at,
      };
    case 'plan':
      return { type: 'plan', data: record, at };
    case 'usage_update':
      return { type: 'usage', data: record, at };
    default:
      return { type: 'status', data: record, text: variant, at };
  }
}

/**
 * Serializes per-session work so `session/update` notifications are applied in
 * arrival order. Each session owns a promise chain; `enqueue` appends to it and
 * returns the new tail.
 */
export class SessionUpdateQueue {
  private readonly chains = new Map<string, Promise<void>>();

  enqueue<T>(sessionId: string, work: () => T | Promise<T>): Promise<T> {
    const previous = this.chains.get(sessionId) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.chains.set(
      sessionId,
      next.then(
        () => undefined,
        () => undefined,
      ),
    );
    return next;
  }

  /** Resolves once every update enqueued so far has been applied. */
  drain(sessionId: string): Promise<void> {
    return this.chains.get(sessionId) ?? Promise.resolve();
  }
}
