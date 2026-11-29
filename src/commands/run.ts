import { NotImplementedError, UsageError } from '../util/errors.js';
import { parseFlags } from './args.js';
import type { CommandContext, CommandDefinition, CommandResult } from './context.js';

async function runCommand(args: string[], _context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    once: { type: 'boolean', description: 'run one scheduler pass' },
    instance: { type: 'string', description: 'limit to one instance' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  // The scheduler shell exists in src/intake/scheduler.ts, but claiming work is
  // phase 3-5. Do not pretend this command works.
  throw new NotImplementedError('run (scheduler and intake are not implemented yet)');
}

export const runCommandDefinition: CommandDefinition = {
  name: 'run',
  summary: 'run the intake scheduler (not implemented yet)',
  usage: 'itsaplan-acp run [--once] [--instance <name>]',
  requiresConfig: false,
  run: runCommand,
};
