export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: Record<string, string | undefined>;
  input?: string;
}

export class CommandError extends Error {
  readonly command: string;
  readonly args: string[];
  readonly code: number | null;
  readonly stderr: string;
  readonly stdout: string;

  constructor(command: string, args: string[], result: { code: number | null; stderr: string; stdout: string }, message: string) {
    super(message);
    this.name = 'CommandError';
    this.command = command;
    this.args = args;
    this.code = result.code;
    this.stderr = result.stderr;
    this.stdout = result.stdout;
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/** How a process ended instead of exiting: a signal name, or its number when it has none. */
export type ProcessSignal = NonNullable<Bun.Subprocess['signalCode']>;

export interface RawCommandOptions {
  cwd?: string;
  env: Record<string, string | undefined>;
  /** `ignore` gives the child an empty stdin; a `Blob` is written and closed. */
  stdin: 'ignore' | Blob;
  timeoutMs: number;
  /** Byte limit per output stream; the child is stopped above it. */
  maxBuffer: number;
  /** Kills the child with SIGKILL the moment it fires; the call rejects with its reason. */
  signal?: AbortSignal;
  /**
   * Run the child in its own process group and stop it by killing the whole
   * group with SIGKILL. Without it only the child itself is signalled (SIGTERM
   * for the timer and maxBuffer), so a process it left behind on purpose survives.
   */
  killGroup?: boolean;
}

export interface RawCommandResult {
  stdout: string;
  stderr: string;
  /** Null when a signal ended the process. */
  exitCode: number | null;
  /** The timer fired first; the child can still have exited on its own (it may catch SIGTERM). */
  timedOut: boolean;
  /**
   * False when the timer fired before the exit was seen: an exit 0 can then come from
   * a trap, or from a child whose output a stalled runner never read.
   */
  exitedInTime: boolean;
  /** The stream that went over `maxBuffer`, whatever the exit code. */
  overflow: 'stdout' | 'stderr' | null;
}

/** True when the command already names a path instead of a bare name to look up on PATH. */
export function hasPathSeparator(command: string): boolean {
  return command.includes('/') || command.includes('\\');
}

/** The error `spawn` raises for a command it could not start, e.g. `spawn git ENOENT`. */
export function spawnError(command: string, code: string): Error & { code: string } {
  return Object.assign(new Error(`spawn ${command} ${code}`), { code });
}

/** Why a command could not start, in `spawn`'s words: `spawn <command> <CODE>`. */
export function spawnFailure(command: string, error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? `spawn ${command} ${code}` : error instanceof Error ? error.message : String(error);
}

/** `execFile`'s message for a failed run: the command line followed by its stderr. */
export function commandFailure(command: string, args: string[], stderr: string): string {
  const line = args.length === 0 ? command : `${command} ${args.join(' ')}`;
  return `Command failed: ${line}\n${stderr}`;
}

/** `execFile`'s message for output above `maxBuffer`. */
export function overflowFailure(name: 'stdout' | 'stderr'): string {
  return `${name} maxBuffer length exceeded`;
}

type PipeReader = { read(): Promise<{ done: boolean; value?: Uint8Array }> };

/** Read a piped child stream to EOF (or up to `limit` bytes) as UTF-8 text. A failed read keeps what arrived. */
async function readPipe(reader: PipeReader, limit: number, onOverflow: () => void): Promise<string> {
  // `ignoreBOM` keeps a leading byte-order mark, as `encoding: 'utf8'` did.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  let room = limit;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || value === undefined) break;
      text += decoder.decode(value.subarray(0, room), { stream: true });
      room -= value.byteLength;
      if (room < 0) {
        onOverflow();
        break;
      }
    }
  } catch {
    // A pipe can fail under the runner (a kill, a broken pipe); the exit decides the outcome.
  }
  return text + decoder.decode();
}

/**
 * Run one child process without a shell and collect its output until it has
 * exited and both pipes are closed. A non-zero exit, a timeout and too much
 * output resolve; only a command that could not be started and an abort reject.
 *
 * Stopping a child also drops its pipes: a process it left behind can hold
 * them open long after the child is gone.
 */
export async function runRaw(command: string, args: string[], options: RawCommandOptions): Promise<RawCommandResult> {
  options.signal?.throwIfAborted();
  // Bun.spawn locates the executable through the parent's PATH and ignores
  // env.PATH; resolve it through the child's PATH first. A command that
  // already names a path is left for Bun.spawn to report ENOENT or EACCES.
  const executable = hasPathSeparator(command)
    ? command
    : Bun.which(command, { PATH: options.env.PATH ?? options.env.Path ?? Bun.env.PATH });
  if (executable === null) throw spawnError(command, 'ENOENT');

  const ownGroup = options.killGroup === true && process.platform !== 'win32';
  const proc = Bun.spawn({
    cmd: [executable, ...args],
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin,
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
    detached: ownGroup,
  });
  const stdout = proc.stdout.getReader();
  const stderr = proc.stderr.getReader();
  let timedOut = false;
  let exitedInTime = true;
  let overflow: RawCommandResult['overflow'] = null;

  // shortcut: a child that ignores SIGTERM holds the call until it exits, as under execFile; escalate to SIGKILL if that bites.
  const stop = (signal: 'SIGTERM' | 'SIGKILL'): void => {
    try {
      if (!ownGroup) proc.kill(signal);
      else process.kill(-proc.pid, 'SIGKILL');
    } catch {
      proc.kill('SIGKILL');
    }
    for (const reader of [stdout, stderr]) reader.cancel().catch(() => {});
  };
  const onOverflow = (name: 'stdout' | 'stderr'): void => {
    overflow ??= name;
    stop('SIGTERM');
  };
  const onAbort = (): void => stop('SIGKILL');
  const timer = setTimeout(() => {
    timedOut = true;
    exitedInTime = proc.exitCode !== null;
    stop('SIGTERM');
  }, options.timeoutMs);
  options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const [out, err] = await Promise.all([
      readPipe(stdout, options.maxBuffer, () => onOverflow('stdout')),
      readPipe(stderr, options.maxBuffer, () => onOverflow('stderr')),
      proc.exited,
    ]);
    options.signal?.throwIfAborted();
    return { stdout: out, stderr: err, exitCode: proc.exitCode, timedOut, exitedInTime, overflow };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Run a command without a shell. Rejects with CommandError on non-zero exit,
 * timeout, or spawn failure.
 */
export async function runCommand(command: string, args: string[] = [], options: CommandOptions = {}): Promise<CommandResult> {
  const failed = (result: { code: number | null; stderr: string; stdout: string }, detail: string): CommandError =>
    new CommandError(command, args, result, `${command} ${args.join(' ')} failed: ${result.stderr.trim() || detail}`);

  let raw: RawCommandResult;
  try {
    raw = await runRaw(command, args, {
      cwd: options.cwd,
      env: options.env ?? Bun.env,
      stdin: options.input === undefined ? 'ignore' : new Blob([options.input]),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
    });
  } catch (error) {
    throw failed({ code: null, stderr: '', stdout: '' }, spawnFailure(command, error));
  }
  if (raw.overflow !== null) {
    throw failed({ code: null, stderr: raw.stderr, stdout: raw.stdout }, overflowFailure(raw.overflow));
  }
  if (raw.exitCode === 0) return { stdout: raw.stdout, stderr: raw.stderr, code: 0 };
  throw failed({ code: raw.exitCode, stderr: raw.stderr, stdout: raw.stdout }, commandFailure(command, args, raw.stderr));
}
