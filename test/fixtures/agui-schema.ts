/**
 * The real server's rules for `/events` and `/result` bodies (croffasia/itsaplan,
 * apps/api/src/modules/agents/{model,runner/model,chat/model}.ts at 5f49ee0e72). It
 * answers 400 to anything else, and an intake then stops streaming for that run.
 */
type Json = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const text = (max = Infinity): Check => (value) => typeof value === 'string' && value.length <= max;
const only = (...values: string[]): Check => (value) => values.includes(value as string);
const optional = (check: Check): Check => (value) => value === undefined || check(value);
const count: Check = (value) => Number.isInteger(value) && (value as number) >= 0;

const EVENTS: Record<string, Record<string, Check>> = {
  RUN_STARTED: { threadId: optional(text()), runId: optional(text()) },
  RUN_FINISHED: { threadId: optional(text()), runId: optional(text()) },
  RUN_ERROR: { message: text(2000), code: optional(text(200)) },
  TEXT_MESSAGE_START: { messageId: text(200), role: only('assistant') },
  TEXT_MESSAGE_CONTENT: { messageId: text(200), delta: text(12_000) },
  TEXT_MESSAGE_END: { messageId: text(200) },
  TOOL_CALL_START: { toolCallId: text(200), toolCallName: text(200), parentMessageId: optional(text(200)) },
  TOOL_CALL_ARGS: { toolCallId: text(200), delta: text(32_000) },
  TOOL_CALL_END: { toolCallId: text(200) },
  TOOL_CALL_RESULT: { messageId: text(200), toolCallId: text(200), content: text(32_000), role: optional(only('tool')) },
};

/** Why the server would refuse this events body, or null. */
export function eventsError(body: Json): string | null {
  const events = body['events'];
  if (!Array.isArray(events) || events.length < 1 || events.length > 200) return 'events: 1 to 200 items';
  for (const event of events as Json[]) {
    const rules = EVENTS[String(event['type'])];
    if (rules === undefined) return `unknown event type ${String(event['type'])}`;
    for (const [field, check] of Object.entries(rules)) {
      if (!check(event[field])) return `${String(event['type'])}.${field}`;
    }
  }
  return optional(text(200))(body['sessionId']) ? null : 'sessionId';
}

/** Why the server would refuse this result body, or null. */
export function resultError(body: Json): string | null {
  if (!only('success', 'failed')(body['status'])) return 'status';
  const usage = body['usage'] as Json | null | undefined;
  if (usage == null) return null;
  return count(usage['inputTokens']) && count(usage['outputTokens']) ? null : 'usage';
}
