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
