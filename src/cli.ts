#!/usr/bin/env bun
import { writeSync } from 'node:fs';
import path from 'node:path';
import { loadConfigWithSource } from './config/load.js';
import { configSecrets, type Config } from './config/schema.js';
import { Ledger } from './ledger/db.js';
import {
  commandHelp,
  findCommand,
  generalHelp,
  type CommandContext,
  type TextWriter,
} from './commands/index.js';
import { AppError, UsageError, toAppError, toErrorEnvelope } from './util/errors.js';
import { ensureDir } from './util/atomic.js';
import {
  createLogger,
  createRotatingFileWriter,
  logFilePath,
  teeWriters,
  type LineWriter,
} from './util/log.js';
import os from 'node:os';
import { redactSecretValues, redactValue } from './util/redact.js';
import { BIN_NAME, VERSION } from './version.js';

export interface GlobalOptions {
  json: boolean;
  configPath?: string;
  help: boolean;
  version: boolean;
  rest: string[];
}

export interface CliIo {
  stdout: TextWriter;
  stderr: TextWriter;
  /** Synchronous stderr write for a last line right before `process.exit`; tests that inject writers leave it out. */
  syncStderr?: (text: string) => void;
  cwd: string;
  env: Record<string, string | undefined>;
}

export function defaultIo(): CliIo {
  // `exec` reads `isTTY` off the stderr writer to stream agent events on a terminal.
  const stderr: TextWriter & { isTTY?: boolean } = {
    write: (text: string): void => void Bun.stderr.write(text),
    isTTY: process.stderr.isTTY,
  };
  return {
    stdout: { write: (text: string): void => void Bun.stdout.write(text) },
    stderr,
    // `Bun.stderr.write` to a regular file flushes asynchronously and `process.exit` does not wait.
    syncStderr: (text: string): void => {
      writeSync(2, text);
    },
    cwd: process.cwd(),
    env: Bun.env,
  };
}

function write(stream: TextWriter, text: string): void {
  stream.write(text.endsWith('\n') ? text : `${text}\n`);
}

/** Pull global flags out of argv, leaving the command and its arguments. */
export function parseGlobalArgs(argv: string[]): GlobalOptions {
  const result: GlobalOptions = { json: false, help: false, version: false, rest: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--') {
      result.rest.push(...argv.slice(index + 1));
      break;
    }
    if (token === '--json') {
      result.json = true;
      continue;
    }
    if (token === '--help' || token === '-h') {
      result.help = true;
      continue;
    }
    if (token === '--version' || token === '-V') {
      result.version = true;
      continue;
    }
    if (token === '--config') {
      const value = argv[index + 1];
      if (value === undefined) throw new UsageError('--config requires a path');
      result.configPath = value;
      index += 1;
      continue;
    }
    if (token.startsWith('--config=')) {
      const value = token.slice('--config='.length);
      if (value.length === 0) throw new UsageError('--config requires a path');
      result.configPath = value;
      continue;
    }
    result.rest.push(token);
  }
  return result;
}

interface LoadedContext {
  context: CommandContext;
  close: () => void;
  /** Configured secrets; every envelope and output line passes through them. */
  secrets: string[];
}

async function buildContext(
  commandName: string,
  globals: GlobalOptions,
  io: CliIo,
  requiresConfig: boolean,
  optionalConfig: boolean,
): Promise<LoadedContext> {
  let config: Config | null = null;
  let configPath: string | null = globals.configPath ? path.resolve(io.cwd, globals.configPath) : null;

  if (requiresConfig) {
    try {
      const loaded = await loadConfigWithSource(globals.configPath, { cwd: io.cwd, env: io.env });
      config = loaded.config;
      configPath = loaded.path;
    } catch (error) {
      if (!optionalConfig) throw error;
      config = null;
    }
  }

  const secrets = config ? configSecrets(config) : [];
  // Every log line goes to the console and to a size-based rotating file in
  // the state dir (5 files, 0600, redacted). The file sink is best-effort:
  // an unwritable state dir never breaks the command.
  // The tee ignores write results, so the stderr writer is adapted to `LineWriter`.
  const writers: LineWriter[] = [{ write: (line: string): void => void io.stderr.write(line) }];
  let closeLog = (): void => {};
  if (config) {
    try {
      const filePath = logFilePath(config.stateDir);
      await ensureDir(path.dirname(filePath));
      const file = createRotatingFileWriter({ filePath });
      writers.push(file);
      closeLog = () => file.close();
    } catch {
      // No file logging; console only.
    }
  }
  const logger = createLogger({
    level: config?.logLevel ?? 'info',
    secrets,
    stream: teeWriters(writers),
    machine: config?.instances.find((instance) => instance.machine)?.machine ?? os.hostname(),
  });

  let ledger: Ledger | null = null;
  if (config && commandName !== 'doctor' && commandName !== 'init') {
    ledger = new Ledger(path.join(config.stateDir, 'ledger.db'));
  }

  return {
    context: {
      config,
      configPath,
      logger,
      ledger,
      json: globals.json,
      cwd: io.cwd,
      stdout: io.stdout,
      stderr: io.stderr,
      syncStderr: io.syncStderr,
      env: io.env,
    },
    secrets,
    close: () => {
      ledger?.close();
      closeLog();
    },
  };
}

function fail(error: unknown, json: boolean, io: CliIo, secrets: string[] = []): number {
  const appError = toAppError(error);
  if (json) {
    write(io.stdout, JSON.stringify(redactValue(toErrorEnvelope(appError), secrets), null, 2));
  } else {
    // Values only: our own phrases like `apiKey=yes` are not leaks.
    write(io.stderr, `error: ${redactSecretValues(appError.message, secrets)}`);
    const details = appError.details;
    if (details && typeof details === 'object' && 'path' in details) {
      const detailPath = String((details as { path?: unknown }).path ?? '');
      if (detailPath.length > 0 && !appError.message.includes(detailPath)) {
        write(io.stderr, `  path: ${redactSecretValues(detailPath, secrets)}`);
      }
    }
  }
  return appError.exitCode;
}

/**
 * CLI entry point. Returns the exit code instead of calling process.exit so
 * tests can invoke it with captured streams.
 */
export async function main(argv: string[] = Bun.argv.slice(2), io: CliIo = defaultIo()): Promise<number> {
  let globals: GlobalOptions;
  try {
    globals = parseGlobalArgs(argv);
  } catch (error) {
    return fail(error, false, io);
  }

  if (globals.version) {
    write(io.stdout, `${BIN_NAME} ${VERSION}`);
    return 0;
  }

  const commandName = globals.rest[0];
  if (!commandName) {
    write(io.stdout, generalHelp());
    return 0;
  }

  const command = findCommand(commandName);
  if (!command) {
    const error = new UsageError(`unknown command "${commandName}" (run "${BIN_NAME} --help")`, {
      command: commandName,
    });
    return fail(error, globals.json, io);
  }

  if (globals.help) {
    write(io.stdout, commandHelp(command));
    return 0;
  }

  const args = globals.rest.slice(1);
  let loaded: LoadedContext;
  try {
    loaded = await buildContext(
      command.name,
      globals,
      io,
      command.requiresConfig !== false,
      command.optionalConfig === true,
    );
  } catch (error) {
    return fail(error, globals.json, io);
  }

  try {
    const result = await command.run(args, loaded.context);
    if (globals.json) {
      if (result.success === false) {
        write(
          io.stdout,
          JSON.stringify(
            redactValue(
              {
                ok: false,
                error: {
                  code: 'check_failed',
                  message: `${command.name} found failing checks`,
                  details: result.result,
                },
              },
              loaded.secrets,
            ),
            null,
            2,
          ),
        );
      } else {
        write(io.stdout, JSON.stringify(redactValue({ ok: true, result: result.result ?? null }, loaded.secrets), null, 2));
      }
    } else if (result.output !== undefined) {
      // Command output can quote agent text, which can quote secrets; the
      // configured values are replaced (not the generic log patterns, which
      // would mangle our own `apiKey=yes` style lines).
      write(io.stdout, redactSecretValues(result.output, loaded.secrets));
    }
    return result.exitCode ?? 0;
  } catch (error) {
    return fail(error, globals.json, io, loaded.secrets);
  } finally {
    loaded.close();
  }
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      const appError = error instanceof AppError ? error : toAppError(error);
      void Bun.stderr.write(`error: ${appError.message}\n`);
      process.exitCode = appError.exitCode;
    });
}
