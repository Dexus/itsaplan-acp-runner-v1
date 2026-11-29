/**
 * Redaction helpers. Secrets are never logged by the runner: values from the
 * agent `apiKey`s, `personalApiKey`, and `agent.env` are collected and
 * replaced before a line reaches the logger or an error message.
 */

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

/** Redact every string value in an object (used for JSON log metadata). */
export function redactValue(value: unknown, secrets: Iterable<string> = []): unknown {
  const redact = createRedactor(secrets);
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, secrets));
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = redactValue(item, secrets);
    }
    return result;
  }
  return value;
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
 * Redacts streamed message text while a secret may span chunk boundaries.
 * Each `feed` returns only the text that is safe to stream now; a trailing
 * partial prefix of any secret is held back until a later chunk resolves it,
 * so a secret split across two chunks never reaches the wire in pieces a
 * receiver could reassemble. `flush` releases whatever is left when the
 * run ends (never a full secret: full matches are replaced by feed).
 */
export class StreamTextRedactor {
  private pending = '';
  private readonly secrets: string[];

  constructor(secrets: Iterable<string> = []) {
    this.secrets = [...new Set(secrets)].filter((secret) => secret.length >= 3);
  }

  feed(chunk: string): string {
    this.pending += chunk;
    const redacted = redactSecrets(this.pending, this.secrets);
    // Everything after the last full match stays verbatim in `redacted` and
    // is aligned with its end, so dropping the trailing `hold` characters
    // withholds exactly the raw prefix that might become a secret.
    const rawTail = this.pending.slice(lastMatchEnd(this.pending, this.secrets));
    const hold = secretPrefixLength(rawTail, this.secrets);
    this.pending = rawTail.slice(rawTail.length - hold);
    return redacted.slice(0, redacted.length - hold);
  }

  flush(): string {
    const out = redactSecrets(this.pending, this.secrets);
    this.pending = '';
    return out;
  }
}
