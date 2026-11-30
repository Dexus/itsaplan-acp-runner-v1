/**
 * Redaction helpers. Secrets are never logged by the runner: values from the
 * agent `apiKey`s, `personalApiKey`, and `agent.env` are collected and
 * replaced before a line reaches the logger or an error message.
 */

import type { RunOutcome } from '../backends/types.js';

export const REDACTED = '[REDACTED]';

const GENERIC_PATTERNS: Array<[RegExp, string]> = [
  [/(x-api-key\s*[:=]\s*)[^\s,;'"]+/gi, `$1${REDACTED}`],
  [/(authorization\s*[:=]\s*bearer\s+)[^\s,;'"]+/gi, `$1${REDACTED}`],
  [/(bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, `$1${REDACTED}`],
  [/((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;'"]+/gi, `$1${REDACTED}`],
  // Interpolated config values: both the `${VAR}` placeholder and anything
  // still in placeholder form never reach a log line.
  [/\$\{[^}\s]{1,256}\}/g, REDACTED],
];

/** Collect the concrete secret values that must never be printed. */
export function collectSecrets(value: unknown, out: Set<string> = new Set()): string[] {
  if (typeof value === 'string') {
    if (value.length >= 3) out.add(value);
    return [...out];
  }
  if (Array.isArray(value)) {
    for (const item of value) collectSecrets(item, out);
    return [...out];
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectSecrets(item, out);
  }
  return [...out];
}

/** Replace known secret values plus common header/token shapes. */
export function redactSecrets(input: string, secrets: Iterable<string> = []): string {
  let output = input;
  const unique = [...new Set(secrets)].filter((secret) => secret.length >= 3).sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    output = output.split(secret).join(REDACTED);
  }
  for (const [pattern, replacement] of GENERIC_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

/**
 * Replace only the configured secret values, no generic patterns. Used on
 * command output, where phrases like `apiKey=yes` are ours, not leaks.
 */
export function redactSecretValues(input: string, secrets: Iterable<string> = []): string {
  let output = input;
  const unique = [...new Set(secrets)].filter((secret) => secret.length >= 3).sort((a, b) => b.length - a.length);
  for (const secret of unique) {
    output = output.split(secret).join(REDACTED);
  }
  return output;
}

export type Redactor = (input: string) => string;

export function createRedactor(secrets: Iterable<string> = []): Redactor {
  const list = [...secrets];
  return (input: string) => redactSecrets(input, list);
}

/**
 * Redact every string in an object, keys included (used for JSON log metadata
 * and envelopes). Cycles become `[Circular]`; bigints become strings so a later
 * `JSON.stringify` cannot throw.
 */
export function redactValue(value: unknown, secrets: Iterable<string> = []): unknown {
  const redact = createRedactor(secrets);
  const ancestors = new Set<object>();
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') return redact(node);
    if (typeof node === 'bigint') return node.toString();
    if (node === null || typeof node !== 'object') return node;
    if (ancestors.has(node)) return '[Circular]';
    ancestors.add(node);
    try {
      if (Array.isArray(node)) return node.map(walk);
      const result: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(node as Record<string, unknown>)) {
        result[redact(key)] = walk(item);
      }
      return result;
    } finally {
      ancestors.delete(node);
    }
  };
  return walk(value);
}

/** End position of the last full secret occurrence in `text` (0 when none). */
function lastMatchEnd(text: string, secrets: string[]): number {
  let end = 0;
  for (const secret of secrets) {
    const index = text.lastIndexOf(secret);
    if (index !== -1) end = Math.max(end, index + secret.length);
  }
  return end;
}

/**
 * Longest suffix of `tail` that is a proper prefix of some secret: the part a
 * later chunk could complete into a full secret, so it must be held back.
 */
function secretPrefixLength(tail: string, secrets: string[]): number {
  let hold = 0;
  for (const secret of secrets) {
    const max = Math.min(tail.length, secret.length - 1);
    for (let length = max; length > hold; length -= 1) {
      if (secret.startsWith(tail.slice(tail.length - length))) {
        hold = length;
        break;
      }
    }
  }
  return hold;
}

/**
 * A trailing key assignment whose value may still be growing, such as
 * `token=ab`, `x-api-key: `, or `bearer `. The generic patterns only match a
 * complete value, so this tail is held back until a later chunk completes it.
 */
const OPEN_GENERIC_VALUE =
  /(?:x-api-key\s*[:=]|authorization\s*[:=]|api[_-]?key\s*[:=]|token\s*[:=]|secret\s*[:=]|password\s*[:=]|bearer\s+)\s*[^\s,;'"]*$/i;

/**
 * Redacts streamed message text while a secret may span chunk boundaries.
 * Raw text is held back until it cannot change: a trailing partial prefix of a
 * configured secret, or an open generic `key=value` tail. Each `feed` returns
 * the redacted text of the complete part only, so the output never depends on
 * a length from before redaction. `flush` releases the held text when the run
 * ends.
 */
export class StreamTextRedactor {
  private pending = '';
  private readonly secrets: string[];

  constructor(secrets: Iterable<string> = []) {
    this.secrets = [...new Set(secrets)].filter((secret) => secret.length >= 3);
  }

  feed(chunk: string): string {
    this.pending += chunk;
    // Full secret matches lie before `last`, so only the tail after it can
    // still grow into one.
    const last = lastMatchEnd(this.pending, this.secrets);
    const tail = this.pending.slice(last);
    const secretHold = secretPrefixLength(tail, this.secrets);
    const open = OPEN_GENERIC_VALUE.exec(tail);
    const genericHold = open === null ? 0 : tail.length - open.index;
    const hold = Math.max(secretHold, genericHold);
    const complete = this.pending.slice(0, this.pending.length - hold);
    this.pending = this.pending.slice(this.pending.length - hold);
    return redactSecrets(complete, this.secrets);
  }

  flush(): string {
    const out = redactSecrets(this.pending, this.secrets);
    this.pending = '';
    return out;
  }
}

/**
 * A run's outcome without secrets: its ledger row ends up in the prompt of the next agent
 * on the issue. Field by field, because a config value can be a word like "error" or
 * "success", which must not rewrite a key or the status.
 */
export function redactOutcome(outcome: RunOutcome, secrets: string[]): RunOutcome {
  const clean = <T>(value: T): T => redactValue(value, secrets) as T;
  return {
    ...outcome,
    summary: clean(outcome.summary),
    checks: outcome.checks.map((check) => ({ ...check, name: clean(check.name), detail: clean(check.detail) })),
    prs: outcome.prs.map((pr) => ({ ...pr, url: clean(pr.url), title: clean(pr.title) })),
    commits: clean(outcome.commits),
    ...(outcome.error === undefined ? {} : { error: clean(outcome.error) }),
  };
}
