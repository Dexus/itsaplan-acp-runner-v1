import { UsageError } from '../util/errors.js';
import { parseFlags, booleanFlag } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

const TERMINAL_STATUSES = "('success', 'failed', 'canceled')";

async function gcCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    force: { type: 'boolean', alias: 'f', description: 'also delete old finished runs and chat sessions' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  const force = booleanFlag(parsed, 'force');
  const ledger = requireLedger(context);

  const reapedLeases = ledger.reapExpiredLeases();
  let deletedRuns = 0;
  let deletedChatThreads = 0;

  if (force) {
    const runCutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const runResult = ledger.db
      .prepare(
        `DELETE FROM runs
         WHERE status IN ${TERMINAL_STATUSES}
           AND COALESCE(ended_at, created_at) < ?`,
      )
      .run(runCutoff);
    deletedRuns = Number(runResult.changes);

    const chatCutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
    const chatResult = ledger.db.prepare('DELETE FROM chat_threads WHERE updated_at < ?').run(chatCutoff);
    deletedChatThreads = Number(chatResult.changes);
  }

  const result = { reapedLeases, deletedRuns, deletedChatThreads, force };
  const lines = [
    `reaped leases: ${reapedLeases}`,
    force ? `deleted finished runs older than 30d: ${deletedRuns}` : 'old runs: kept (use --force)',
    force ? `deleted chat sessions older than 90d: ${deletedChatThreads}` : 'chat sessions: kept (use --force)',
    'worktrees are never deleted by gc',
  ];
  return { result, output: lines.join('\n') };
}

export const gcCommandDefinition: CommandDefinition = {
  name: 'gc',
  summary: 'reap expired leases and optionally prune old ledger rows',
  usage: 'itsaplan-acp gc [--force]',
  details: ['Never deletes worktrees or branches.'],
  run: gcCommand,
};
