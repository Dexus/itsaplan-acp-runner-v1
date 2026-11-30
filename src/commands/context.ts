import type { Config } from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';
import type { Logger } from '../util/log.js';
import { UsageError } from '../util/errors.js';

/**
 * Minimal text sink for command output: the `Bun.stdout` / `Bun.stderr`
 * adapters and the test collectors both satisfy it.
 */
export interface TextWriter {
  write(text: string): unknown;
}

export interface CommandContext {
  /** Null for commands that do not require a config (init) or when doctor could not load one. */
  config: Config | null;
  configPath: string | null;
  logger: Logger;
  /** Null when no config was loaded. Commands that need it call `requireLedger`. */
  ledger: Ledger | null;
  json: boolean;
  cwd: string;
  stdout: TextWriter;
  stderr: TextWriter;
  /**
   * Synchronous stderr write for a last line right before `process.exit`:
   * on Bun 1.4.5 `Bun.stderr.write` flushes a regular file asynchronously and
   * the exit does not wait. Absent for a context built without one (tests
   * that inject writers), which keeps its `stderr` writer.
   */
  syncStderr?: (text: string) => void;
  env: Record<string, string | undefined>;
}

export interface CommandResult {
  result?: unknown;
  /** Human-readable output written to stdout when `--json` is not set. */
  output?: string;
  exitCode?: number;
  /** Set false when the command ran but its checks failed (doctor). */
  success?: boolean;
}

export interface CommandDefinition {
  name: string;
  summary: string;
  usage: string;
  details?: string[];
  requiresConfig?: boolean;
  /** Doctor loads config when present but still runs without it. */
  optionalConfig?: boolean;
  run(args: string[], context: CommandContext): Promise<CommandResult>;
}

/** A last stderr line before `process.exit`; see `CommandContext.syncStderr`. */
export function writeBeforeExit(context: CommandContext, text: string): void {
  if (context.syncStderr) context.syncStderr(text);
  else context.stderr.write(text);
}

export function requireConfig(context: CommandContext): Config {
  if (!context.config) {
    throw new UsageError('a config file is required for this command');
  }
  return context.config;
}

export function requireLedger(context: CommandContext): Ledger {
  if (!context.ledger) {
    throw new UsageError('the ledger is unavailable because no config was loaded');
  }
  return context.ledger;
}

export function requireInstance(context: CommandContext, name?: string) {
  const config = requireConfig(context);
  if (name !== undefined) {
    const found = config.instances.find((instance) => instance.name === name);
    if (!found) {
      throw new UsageError(`unknown instance "${name}" (configured: ${config.instances.map((i) => i.name).join(', ')})`);
    }
    return found;
  }
  const first = config.instances[0];
  if (!first) throw new UsageError('config has no instances');
  return first;
}
