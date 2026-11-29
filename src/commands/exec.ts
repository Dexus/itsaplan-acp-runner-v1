import { NotImplementedError, UsageError } from '../util/errors.js';
import { parseFlags } from './args.js';
import type { CommandContext, CommandDefinition, CommandResult } from './context.js';

async function execCommand(args: string[], _context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    issue: { type: 'string', description: 'issue identifier' },
    agent: { type: 'string', description: 'agent preset or command' },
    prompt: { type: 'string', description: 'additional prompt' },
    instance: { type: 'string', description: 'select a configured instance' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  throw new NotImplementedError('exec (ACP execution is not implemented yet)');
}

export const execCommandDefinition: CommandDefinition = {
  name: 'exec',
  summary: 'run one agent against one issue (not implemented yet)',
  usage: 'itsaplan-acp exec --issue <IDENTIFIER> [--agent <name>] [--prompt <text>] [--instance <name>]',
  requiresConfig: false,
  run: execCommand,
};
