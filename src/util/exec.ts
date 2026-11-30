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
  maxBuffer: number;
  /** Kills the child with SIGKILL the moment it fires. */
  signal?: AbortSignal;
}

export interface RawCommandResult {
  stdout: string;
  stderr: string;
  /** Null when a signal ended the process. */
  exitCode: number | null;
  signal: ProcessSignal | null;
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

/** Read a piped child stream to EOF as UTF-8 text. A failed read keeps what arrived. */
async function readPipe(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  // `ignoreBOM` keeps a leading byte-order mark, as `encoding: 'utf8'` did.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // A pipe can fail under the runner (a kill, a broken pipe); the exit decides the outcome.
  }
  return text + decoder.decode();
}

/**
 * Run one child process without a shell and collect its output. The only
 * rejection is a command that could not be started; a non-zero exit, a
 * timeout and an abort all resolve with the exit code (null for a signal).
 */
export async function runRaw(command: string, args: string[], options: RawCommandOptions): Promise<RawCommandResult> {
  // Bun.spawn locates the executable through the parent's PATH and ignores
  // env.PATH; resolve it through the child's PATH first. A command that
  // already names a path is left for Bun.spawn to report ENOENT or EACCES.
  const executable = hasPathSeparator(command)
    ? command
    : Bun.which(command, { PATH: options.env.PATH ?? options.env.Path ?? Bun.env.PATH });
  if (executable === null) throw spawnError(command, 'ENOENT');

  const proc = Bun.spawn({
    cmd: [executable, ...args],
    cwd: options.cwd,
    env: options.env,
    stdin: options.stdin,
    stdout: 'pipe',
    stderr: 'pipe',
    windowsHide: true,
    timeout: options.timeoutMs,
    // What execFile used: the timer and maxBuffer send SIGTERM.
    killSignal: 'SIGTERM',
    maxBuffer: options.maxBuffer,
  });

  const abort = (): void => {
    proc.kill('SIGKILL');
  };
  options.signal?.addEventListener('abort', abort, { once: true });
  try {
    const [stdout, stderr] = await Promise.all([readPipe(proc.stdout), readPipe(proc.stderr), proc.exited]);
    return { stdout, stderr, exitCode: proc.exitCode, signal: proc.signalCode };
  } finally {
    options.signal?.removeEventListener('abort', abort);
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
  if (raw.exitCode === 0) return { stdout: raw.stdout, stderr: raw.stderr, code: 0 };
  throw failed({ code: raw.exitCode, stderr: raw.stderr, stdout: raw.stdout }, commandFailure(command, args, raw.stderr));
}
