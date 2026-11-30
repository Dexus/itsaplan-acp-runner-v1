import { hasPathSeparator, spawnError, spawnFailure, type ProcessSignal } from '../util/exec.js';
import { silentLogger, type Logger } from '../util/log.js';
import { sleep } from '../util/sleep.js';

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
export function childEnvironment(
  parent: Record<string, string | undefined>,
  extra: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const allowed = process.platform === 'win32' ? CHILD_ENV_KEYS_WIN : CHILD_ENV_KEYS;
  const env: Record<string, string | undefined> = {};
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
  env?: Record<string, string | undefined>;
  /** stderr ring buffer size (default 64 KiB). */
  stderrLimitBytes?: number;
  logger?: Logger;
}

export interface AgentExit {
  code: number | null;
  signal: ProcessSignal | null;
  /** Set when the process could not be spawned at all. */
  spawnError?: Error;
}

export interface SpawnedAgent {
  /** The child process; undefined when it could not be spawned (see `exitInfo().spawnError`). */
  readonly child: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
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

/**
 * Spawn an ACP agent process with piped stdio. The caller drives stdin and
 * stdout; this wrapper keeps a bounded stderr ring, an exit promise that never
 * rejects, and a kill escalation path (SIGTERM then SIGKILL).
 *
 * `Bun.spawn` reports a command it cannot start by throwing synchronously, so
 * a failed spawn settles `exit` at once with `spawnError`.
 */
export async function spawnAcpAgent(options: SpawnAcpOptions): Promise<SpawnedAgent> {
  const logger = options.logger ?? silentLogger;
  const limit = Math.max(1024, options.stderrLimitBytes ?? STDERR_RING_BYTES);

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

  const env = childEnvironment(Bun.env, options.env);
  let stderr = new Uint8Array(0);
  let inputEnded = false;
  let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;

  try {
    // Bun.spawn locates the executable through the parent's PATH and ignores
    // env.PATH; resolve it through the child's PATH first. A command that
    // already names a path is left for Bun.spawn to report ENOENT or EACCES.
    const executable = hasPathSeparator(options.command)
      ? options.command
      : Bun.which(options.command, { PATH: env.PATH ?? env.Path });
    if (executable === null) throw spawnError(options.command, 'ENOENT');
    proc = Bun.spawn({
      cmd: [executable, ...options.args],
      cwd: options.cwd,
      env,
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      windowsHide: true,
    });
  } catch (error) {
    // For a failed spawn no exit will ever happen; this is authoritative.
    const detail =
      (error as { code?: unknown }).code === 'ENOENT'
        ? `agent command not found: ${options.command}`
        : `failed to start agent command ${options.command}: ${spawnFailure(options.command, error)}`;
    settleExit({ code: null, signal: null, spawnError: new Error(detail) });
  }

  if (proc !== undefined) {
    const child = proc;
    const pid = child.pid;

    // Bounded stderr ring for crash reports. A dead socket must never crash
    // the runner: a failed read is logged, not thrown.
    const readStderr = async (stream: ReadableStream<Uint8Array>): Promise<void> => {
      const reader = stream.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          const combined = new Uint8Array(stderr.length + value.byteLength);
          combined.set(stderr);
          combined.set(value, stderr.length);
          stderr = combined.length > limit ? combined.slice(combined.length - limit) : combined;
        }
      } catch (error) {
        logger.debug('agent stream error', { pid, error: (error as Error).message });
      }
    };
    void readStderr(child.stderr);

    // `exited` never rejects; the number it resolves with (137/143 after a
    // kill) is not the exit code, so the classification comes from the fields.
    void child.exited.then(() => settleExit({ code: child.exitCode, signal: child.signalCode }));
  }

  const sendSignal = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    try {
      proc?.kill(signal);
    } catch (error) {
      logger.debug('failed to signal agent', { pid: proc?.pid, signal, error: (error as Error).message });
    }
  };

  return {
    child: proc,
    pid: proc?.pid,
    exit,
    exitInfo: () => exitInfo,
    exited: () => exitInfo !== null,
    // `ignoreBOM` keeps a leading byte-order mark, as `Buffer.toString('utf8')` did.
    stderrTail: () => new TextDecoder('utf-8', { ignoreBOM: true }).decode(stderr),
    endInput: () => {
      if (inputEnded || proc === undefined) return;
      inputEnded = true;
      try {
        // `end()` can still be flushing when the child is already gone; that
        // failure is not an error of the runner.
        void Promise.resolve(proc.stdin.end()).catch(() => {});
      } catch {
        // The child may already be gone.
      }
    },
    kill: async (graceMs: number = DEFAULT_KILL_GRACE_MS): Promise<void> => {
      if (proc === undefined || exitInfo !== null) return;
      logger.info('terminating agent process', { pid: proc.pid, graceMs });
      sendSignal('SIGTERM');
      if (exitInfo === null) {
        await Promise.race([exit, sleep(graceMs)]);
      }
      if (exitInfo === null) {
        logger.warn('agent did not exit after SIGTERM; sending SIGKILL', { pid: proc.pid });
        sendSignal('SIGKILL');
        await Promise.race([exit, sleep(1_000)]);
      }
    },
  };
}
