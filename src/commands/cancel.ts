import { AppError, NotFoundError, UsageError } from '../util/errors.js';
import { parseFlags } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

async function cancelCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {});
  const runId = parsed.positionals[0];
  if (!runId) throw new UsageError('usage: itsaplan-acp cancel <run>');
  if (parsed.positionals.length > 1) throw new UsageError(`unexpected argument "${parsed.positionals[1]}"`);

  const ledger = requireLedger(context);
  const run = ledger.getRun(runId);
  if (!run) throw new NotFoundError(`run not found: ${runId}`, { runId });
  if (run.status === 'success' || run.status === 'failed' || run.status === 'canceled') {
    throw new AppError(`run ${runId} already finished with status ${run.status}`, {
      code: 'run_finished',
      exitCode: 1,
      details: { runId, status: run.status },
    });
  }

  ledger.markCancelRequested(runId);
  const updated = ledger.getRun(runId)!;
  return {
    result: { run: updated, cancelRequested: true },
    output: `cancel requested for ${runId} (status ${updated.status}); the worker will stop at its next check`,
  };
}

export const cancelCommandDefinition: CommandDefinition = {
  name: 'cancel',
  summary: 'request cancellation of a pending or running run',
  usage: 'itsaplan-acp cancel <run>',
  run: cancelCommand,
};
