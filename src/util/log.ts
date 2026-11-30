// node:fs on purpose for the rotating log writer: its appends and rotation are
// synchronous so nothing is lost on exit, and `appendFileSync` creates the file 0600.
import { appendFileSync, existsSync, renameSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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

/**
 * Minimal writer the logger needs. The `Bun.stderr` adapter and the rotating
 * file writer both satisfy it; tests can pass any object with a `write` method.
 */
export interface LineWriter {
  write(line: string): boolean | void;
}

/** `Bun.stderr` behind `LineWriter`: its `write` returns a non-boolean, so the result is dropped. */
const stderrWriter: LineWriter = {
  write: (line: string): void => void Bun.stderr.write(line),
};

const utf8 = new TextEncoder();

export interface LoggerOptions {
  level?: LogLevel;
  /** Emit newline-delimited JSON instead of human readable lines. */
  json?: boolean;
  /** Defaults to stderr so command results can use stdout. */
  stream?: LineWriter;
  secrets?: Iterable<string>;
  /** Include an ISO timestamp (default true). */
  timestamps?: boolean;
  /** Machine label included in every record; defaults to the hostname. */
  machine?: string;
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
  const stream = options.stream ?? stderrWriter;
  const timestamps = options.timestamps ?? true;
  const machine = options.machine ?? os.hostname();
  const redact = createRedactor(options.secrets ?? []);

  const write = (entryLevel: LogLevel, message: string, fields: LogFields, bound: LogFields): void => {
    if (LEVEL_ORDER[entryLevel] < LEVEL_ORDER[level]) return;
    const merged = { ...bound, ...fields };
    const time = new Date().toISOString();
    if (json) {
      const record: Record<string, unknown> = {
        level: entryLevel,
        ...(timestamps ? { time } : {}),
        machine,
        msg: redact(message),
        ...serializeFields(merged, redact),
      };
      stream.write(`${JSON.stringify(record)}\n`);
      return;
    }
    // Human lines keep one machine field per line; a child logger bound to a
    // specific machine (per instance or per run) wins over the base value.
    const suffixEntries = Object.entries({ machine, ...serializeFields(merged, redact) });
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

// ---------------------------------------------------------------------------
// Rotating log file
// ---------------------------------------------------------------------------

/** Default rotation threshold per file: 5 MiB. */
export const DEFAULT_LOG_MAX_BYTES = 5 * 1024 * 1024;
/** Total files kept: the active log plus four rotated ones. */
export const DEFAULT_LOG_FILES = 5;

export interface RotatingFileWriterOptions {
  /** Active log path; rotated files are `<path>.1` … `<path>.<maxFiles-1>`. */
  filePath: string;
  /** Rotate once the active file exceeds this size. Default 5 MiB. */
  maxBytes?: number;
  /** Total files kept (active + rotated). Default 5. */
  maxFiles?: number;
  /** Mode used when the log file is created. Default 0o600. */
  mode?: number;
}

export interface RotatingFileWriter extends LineWriter {
  readonly filePath: string;
  close(): void;
}

/**
 * Size-based rotating log writer. Writes are synchronous appends so nothing
 * is lost when the process exits; rotation renames the shifted copies and
 * keeps exactly `maxFiles` files. The active file is created 0o600.
 */
export function createRotatingFileWriter(options: RotatingFileWriterOptions): RotatingFileWriter {
  const filePath = options.filePath;
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxFiles = Math.max(2, options.maxFiles ?? DEFAULT_LOG_FILES);
  const mode = options.mode ?? 0o600;

  let bytes = 0;
  try {
    bytes = statSync(filePath).size;
  } catch {
    bytes = 0;
  }

  const rotated = (index: number): string => `${filePath}.${index}`;

  const rotate = (): void => {
    // Drop the oldest copy first so the shift never exceeds maxFiles files.
    rmSync(rotated(maxFiles - 1), { force: true });
    for (let index = maxFiles - 1; index >= 2; index -= 1) {
      if (!existsSync(rotated(index - 1))) continue;
      renameSync(rotated(index - 1), rotated(index));
    }
    if (existsSync(filePath)) renameSync(filePath, rotated(1));
    bytes = 0;
  };

  return {
    filePath,
    write(line: string): void {
      const size = utf8.encode(line).length;
      if (bytes > 0 && bytes + size > maxBytes) rotate();
      try {
        appendFileSync(filePath, line, { mode });
        bytes += size;
      } catch {
        // Logging must never break the command; a failed file write is
        // dropped (the console copy of the line still goes out).
      }
    },
    close(): void {
      // Appends are synchronous; nothing to flush. Kept for symmetry so
      // callers can treat every writer the same way.
    },
  };
}

/** Write the same line to several writers (console + rotating file). */
export function teeWriters(writers: LineWriter[]): LineWriter {
  return {
    write(line: string): void {
      for (const writer of writers) {
        try {
          writer.write(line);
        } catch {
          // A broken sink (closed stream) never breaks logging.
        }
      }
    },
  };
}

/** Standard log location inside the state dir. */
export function logFilePath(stateDir: string): string {
  return path.join(stateDir, 'logs', 'runner.log');
}
