import { execFile } from 'node:child_process';

export interface CommandResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface CommandOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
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

/**
 * Run a command without a shell. Rejects with CommandError on non-zero exit,
 * timeout, or spawn failure.
 */
export function runCommand(command: string, args: string[] = [], options: CommandOptions = {}): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: options.maxBuffer ?? 16 * 1024 * 1024,
        encoding: 'utf8',
        env: options.env ?? process.env,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = typeof stdout === 'string' ? stdout : '';
        const err = typeof stderr === 'string' ? stderr : '';
        if (error) {
          const exitCode = typeof error.code === 'number' ? error.code : null;
          reject(
            new CommandError(command, args, { code: exitCode, stderr: err, stdout: out }, `${command} ${args.join(' ')} failed: ${err.trim() || error.message}`),
          );
          return;
        }
        resolve({ stdout: out, stderr: err, code: 0 });
      },
    );
    if (options.input !== undefined && child.stdin) {
      child.stdin.end(options.input);
    }
  });
}

/** Return true when a command is available on PATH. */
export async function commandExists(command: string): Promise<boolean> {
  try {
    await runCommand(process.platform === 'win32' ? 'where' : 'which', [command], { timeoutMs: 5_000 });
    return true;
  } catch {
    return false;
  }
}
