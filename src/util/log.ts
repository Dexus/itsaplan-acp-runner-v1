import { createRedactor, type Redactor } from './redact.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface LogFields {
  [key: string]: unknown;
}

export interface Logger {
  readonly level: LogLevel;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
}

export interface LoggerOptions {
  level?: LogLevel;
  /** Emit newline-delimited JSON instead of human readable lines. */
  json?: boolean;
  /** Defaults to stderr so command results can use stdout. */
  stream?: NodeJS.WritableStream;
  secrets?: Iterable<string>;
  /** Include an ISO timestamp (default true). */
  timestamps?: boolean;
}

function isLogLevel(value: string): value is LogLevel {
  return value === 'debug' || value === 'info' || value === 'warn' || value === 'error';
}

export function parseLogLevel(value: string | undefined, fallback: LogLevel = 'info'): LogLevel {
  if (value === undefined) return fallback;
  const normalized = value.toLowerCase();
  if (isLogLevel(normalized)) return normalized;
  return fallback;
}

function serializeFields(fields: LogFields, redact: Redactor): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (value instanceof Error) {
      result[key] = { name: value.name, message: redact(value.message) };
      continue;
    }
    if (typeof value === 'string') {
      result[key] = redact(value);
      continue;
    }
    try {
      result[key] = JSON.parse(redact(JSON.stringify(value))) as unknown;
    } catch {
      result[key] = redact(String(value));
    }
  }
  return result;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level = options.level ?? 'info';
  const json = options.json ?? false;
  const stream = options.stream ?? process.stderr;
  const timestamps = options.timestamps ?? true;
  const redact = createRedactor(options.secrets ?? []);

  const write = (entryLevel: LogLevel, message: string, fields: LogFields, bound: LogFields): void => {
    if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) return;
    const merged = { ...bound, ...fields };
    const time = new Date().toISOString();
    if (json) {
      const record: Record<string, unknown> = {
        level: entryLevel,
        ...(timestamps ? { time } : {}),
        msg: redact(message),
        ...serializeFields(merged, redact),
      };
      stream.write(`${JSON.stringify(record)}\n`);
      return;
    }
    const suffixEntries = Object.entries(serializeFields(merged, redact));
    const suffix =
      suffixEntries.length === 0
        ? ''
        : ` ${suffixEntries
            .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
            .join(' ')}`;
    const prefix = timestamps ? `${time} ` : '';
    stream.write(`${prefix}${entryLevel.toUpperCase()} ${redact(message)}${suffix}\n`);
  };

  const make = (bound: LogFields): Logger => ({
    level,
    debug: (message, fields = {}) => write('debug', message, fields, bound),
    info: (message, fields = {}) => write('info', message, fields, bound),
    warn: (message, fields = {}) => write('warn', message, fields, bound),
    error: (message, fields = {}) => write('error', message, fields, bound),
    child: (fields) => make({ ...bound, ...fields }),
  });

  return make({});
}

/** A logger that discards everything; useful in unit tests. */
export const silentLogger: Logger = {
  level: 'error',
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child: () => silentLogger,
};
