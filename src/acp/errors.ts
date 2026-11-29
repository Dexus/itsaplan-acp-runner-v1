import { AppError, type AppErrorOptions } from '../util/errors.js';

/** Base class for ACP runtime failures surfaced by the runner. */
export class AcpError extends AppError {
  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, { code: 'acp_error', ...options });
  }
}

/** The agent process could not be started (bad command, ENOENT). */
export class AcpSpawnError extends AcpError {
  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, { code: 'acp_spawn', ...options });
  }
}

/** The agent answered with the ACP "authentication required" error. */
export class AcpAuthRequiredError extends AcpError {
  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, { code: 'acp_auth', ...options });
  }
}

/** The agent did not finish within the configured timeout. */
export class AcpTimeoutError extends AcpError {
  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, { code: 'acp_timeout', ...options });
  }
}

/** The agent process died or the connection broke mid-run. */
export class AcpCrashError extends AcpError {
  constructor(message: string, options: AppErrorOptions = {}) {
    super(message, { code: 'acp_crash', ...options });
  }
}
