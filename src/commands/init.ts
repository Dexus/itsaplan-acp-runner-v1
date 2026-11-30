import path from 'node:path';
import { CONFIG_ENV_VAR, configTemplate } from '../config/load.js';
import { writeFileAtomic } from '../util/atomic.js';
import { AppError } from '../util/errors.js';
import { parseFlags } from './args.js';
import type { CommandContext, CommandDefinition, CommandResult } from './context.js';

async function initCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    force: { type: 'boolean', alias: 'f', description: 'overwrite an existing config' },
  });
  if (parsed.positionals.length > 0) {
    throw new AppError(`unexpected argument "${parsed.positionals[0]}"`, { code: 'usage', exitCode: 2 });
  }
  const force = parsed.values.get('force') === true;
  const configured = context.configPath ?? context.env[CONFIG_ENV_VAR];
  const target = configured
    ? path.resolve(context.cwd, configured)
    : path.join(context.cwd, 'itsaplan-acp.json');

  // `Bun.file().exists()` answers false for a directory, and a directory at the
  // config path must still count as taken. `stat()` throws for a missing path.
  const exists = await Bun.file(target).stat().then(() => true, () => false);
  if (exists && !force) {
    throw new AppError(`refusing to overwrite ${target} (use --force)`, {
      code: 'exists',
      exitCode: 1,
      details: { path: target },
    });
  }

  await writeFileAtomic(target, configTemplate(), 0o600);
  return {
    result: { path: target, created: true, overwritten: exists },
    output: `${exists ? 'overwrote' : 'created'} ${target}`,
  };
}

export const initCommandDefinition: CommandDefinition = {
  name: 'init',
  summary: 'write a starter itsaplan-acp.json',
  usage: 'itsaplan-acp init [--force] [--config <path>]',
  details: [
    'The template references ${ITSAPLAN_AGENT_KEY} (one per agent) and optionally ${ITSAPLAN_PERSONAL_KEY} (board intake, trace reads).',
  ],
  requiresConfig: false,
  run: initCommand,
};
