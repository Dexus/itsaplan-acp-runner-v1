import { spawn, type ChildProcess } from 'node:child_process';
import { silentLogger, type Logger } from '../util/log.js';

/** stderr ring buffer size. */
export const STDERR_RING_BYTES = 64 * 1024;
/** Default grace between SIGTERM and SIGKILL. */
export const DEFAULT_KILL_GRACE_MS = 5_000;

/**
 * The only parent variables the agent child inherits. The agent can read
 * its whole environment (`printenv`), so anything else the operator's
 * shell happens to hold must stay out of the child. The agent's own `env`
 * config and task variables (`ITSAPLAN_*`) are merged on top of this.
 */
const CHILD_ENV_KEYS = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'LANG', 'TZ', 'TMPDIR']);
/** Windows basics a child process needs to start at all. */
const CHILD_ENV_KEYS_WIN = new Set([
  ...CHILD_ENV_KEYS,
  'USERNAME',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'COMSPEC',
  'PATHEXT',
]);

/**
 * Build the child environment: the allowlisted parent variables (plus
 * `LC_*` locale variants), then `extra` (agent `env` config and any
 * task variables) applied in full.
 */
export function childEnvironment(parent: NodeJS.ProcessEnv, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const allowed = process.platform === 'win32' ? CHILD_ENV_KEYS_WIN : CHILD_ENV_KEYS;
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (allowed.has(upper) || upper.startsWith('LC_')) env[key] = value;
  }
  return { ...env, ...extra };
}

export interface SpawnAcpOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** stderr ring buffer size (default 64 KiB). */
  stderrLimitBytes?: number;
  logger?: Logger;
}

export interface AgentExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the process could not be spawned at all. */
  spawnError?: Error;
}

export interface SpawnedAgent {
  readonly child: ChildProcess;
  readonly pid: number | undefined;
  /** Resolves once the child is gone; never rejects. */
  readonly exit: Promise<AgentExit>;
  /** Synchronous exit snapshot, null while the child is alive. */
  exitInfo(): AgentExit | null;
  /** True once the child is gone. */
  exited(): boolean;
  /** The last bytes the child wrote to stderr (bounded ring). */
  stderrTail(): string;
  /** Close the child's stdin so a well-behaved agent exits on EOF. */
  endInput(): void;
  /**
   * SIGTERM, wait `graceMs`, then SIGKILL. Resolves once the child is gone;
   * never rejects.
   */
  kill(graceMs?: number): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Spawn an ACP agent process with piped stdio. The caller drives stdin and
 * stdout; this wrapper keeps a bounded stderr ring, an exit promise that never
 * rejects, and a kill escalation path (SIGTERM then SIGKILL).
 */
export async function spawnAcpAgent(options: SpawnAcpOptions): Promise<SpawnedAgent> {
  const logger = options.logger ?? silentLogger;
  const limit = Math.max(1024, options.stderrLimitBytes ?? STDERR_RING_BYTES);

  const child = spawn(options.command, options.args, {
    cwd: options.cwd,
    env: childEnvironment(process.env, options.env),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  // A dead socket must never crash the runner with an unhandled 'error'.
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    stream?.on('error', (error: Error) => {
      logger.debug('agent stream error', { pid: child.pid, error: error.message });
    });
  }

  let stderr = Buffer.alloc(0);
  child.stderr?.on('data', (chunk: Buffer) => {
    const combined = Buffer.concat([stderr, chunk]);
    stderr = combined.length > limit ? combined.subarray(combined.length - limit) : combined;
  });

  let exitInfo: AgentExit | null = null;
  const exitWaiters: Array<(info: AgentExit) => void> = [];
  const settleExit = (info: AgentExit): void => {
    if (exitInfo !== null) return;
    exitInfo = info;
    for (const waiter of exitWaiters.splice(0)) waiter(info);
  };
  const exit = new Promise<AgentExit>((resolve) => {
    exitWaiters.push(resolve);
  });

  child.once('exit', (code, signal) => {
    settleExit({ code: code ?? null, signal: signal ?? null });
  });
  child.once('error', (error: Error) => {
    // For a failed spawn, 'exit' may never fire; 'error' is authoritative.
    const errno = (error as NodeJS.ErrnoException).code;
    const detail =
      errno === 'ENOENT'
        ? `agent command not found: ${options.command}`
        : `failed to start agent command ${options.command}: ${error.message}`;
    settleExit({ code: null, signal: null, spawnError: new Error(detail) });
  });

  let inputEnded = false;

  const sendSignal = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch (error) {
      logger.debug('failed to signal agent', { pid: child.pid, signal, error: (error as Error).message });
    }
  };

  return {
    child,
    pid: child.pid,
    exit,
    exitInfo: () => exitInfo,
    exited: () => exitInfo !== null,
    stderrTail: () => stderr.toString('utf8'),
    endInput: () => {
      if (inputEnded) return;
      inputEnded = true;
      try {
        child.stdin?.end();
      } catch {
        // The child may already be gone.
      }
    },
    kill: async (graceMs: number = DEFAULT_KILL_GRACE_MS): Promise<void> => {
      if (exitInfo !== null) return;
      logger.info('terminating agent process', { pid: child.pid, graceMs });
      sendSignal('SIGTERM');
      if (exitInfo === null) {
        await Promise.race([exit, sleep(graceMs)]);
      }
      if (exitInfo === null) {
        logger.warn('agent did not exit after SIGTERM; sending SIGKILL', { pid: child.pid });
        sendSignal('SIGKILL');
        await Promise.race([exit, sleep(1_000)]);
      }
    },
  };
}
