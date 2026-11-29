/**
 * Error types shared by the CLI and the libraries.
 *
 * Every error that reaches the CLI boundary is converted to the JSON envelope
 * `{ ok: false, error: { code, message, details? } }` or a human readable line.
 */

export interface AppErrorOptions {
  code?: string;
  exitCode?: number;
  details?: unknown;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly details: unknown;

  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = options.code ?? 'error';
    this.exitCode = options.exitCode ?? 1;
    this.details = options.details;
  }
}

export class UsageError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { code: 'usage', exitCode: 2, details });
  }
}

export class ConfigError extends AppError {
  readonly path?: string;

  constructor(message: string, options: { path?: string; details?: unknown; cause?: unknown } = {}) {
    super(message, {
      code: 'config',
      exitCode: 2,
      details: options.details ?? (options.path === undefined ? undefined : { path: options.path }),
      cause: options.cause,
    });
    this.path = options.path;
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { code: 'not_found', exitCode: 1, details });
  }
}

export class NotImplementedError extends AppError {
  constructor(name: string) {
    super(`not implemented: ${name}`, { code: 'not_implemented', exitCode: 1, details: { feature: name } });
  }
}

export class AbortedError extends AppError {
  constructor(message = 'operation aborted') {
    super(message, { code: 'aborted', exitCode: 130 });
  }
}

export interface ErrorEnvelope {
  ok: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export function isAbortError(error: unknown): boolean {
  return (
    (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) ||
    (typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === 'ABORT_ERR')
  );
}

export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof Error) {
    return new AppError(error.message, { cause: error });
  }
  return new AppError(String(error));
}

export function toErrorEnvelope(error: unknown): ErrorEnvelope {
  const appError = toAppError(error);
  const envelope: ErrorEnvelope = {
    ok: false,
    error: {
      code: appError.code,
      message: appError.message,
    },
  };
  if (appError.details !== undefined) {
    envelope.error.details = appError.details;
  }
  return envelope;
}
