import path from 'node:path';
import { Scheduler, type SchedulerSummary } from '../intake/scheduler.js';
import { StateLock } from '../workspace/lock.js';
import { UsageError } from '../util/errors.js';
import { parseFlags, stringFlag, booleanFlag } from './args.js';
import {
  requireConfig,
  requireLedger,
  writeBeforeExit,
  type CommandContext,
  type CommandDefinition,
  type CommandResult,
} from './context.js';

function formatSummary(summary: SchedulerSummary): string {
  const lines: string[] = [];
  if (
    summary.recovered.runningMarkedFailed > 0 ||
    summary.recovered.pendingMarkedFailed > 0 ||
    summary.recovered.reapedLeases > 0 ||
    summary.recovered.sweptLeases > 0
  ) {
    lines.push(
      `startup recovery: ${summary.recovered.runningMarkedFailed} running and ` +
        `${summary.recovered.pendingMarkedFailed} pending runs marked failed, ` +
        `${summary.recovered.reapedLeases} leases reaped, ${summary.recovered.sweptLeases} stale leases swept`,
    );
  }
  for (const instance of summary.instances) {
    const parts = [
      `claimed ${instance.counts.claimed}`,
      `started ${instance.counts.started}`,
      `succeeded ${instance.counts.succeeded}`,
      `failed ${instance.counts.failed}`,
      `canceled ${instance.counts.canceled}`,
      `dropped ${instance.counts.dropped}`,
    ];
    lines.push(
      `${instance.name} [${instance.sources.join(', ') || 'no intakes'}]: ${parts.join(', ')}`,
    );
    if (instance.agents.length > 1) {
      for (const agent of instance.agents) {
        lines.push(
          `  ${agent.name}: claimed ${agent.counts.claimed}, succeeded ${agent.counts.succeeded}, ` +
            `failed ${agent.counts.failed}, dropped ${agent.counts.dropped}`,
        );
      }
    }
  }
  return lines.join('\n');
}

async function runCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    once: { type: 'boolean', description: 'claim at most one task per enabled intake, then exit' },
    instance: { type: 'string', description: 'limit to one configured instance' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }

  const config = requireConfig(context);
  const ledger = requireLedger(context);
  const once = booleanFlag(parsed, 'once');

  let instances = config.instances;
  const instanceFlag = stringFlag(parsed, 'instance');
  if (instanceFlag !== undefined) {
    instances = instances.filter((instance) => instance.name === instanceFlag);
    if (instances.length === 0) {
      throw new UsageError(
        `unknown instance "${instanceFlag}" (configured: ${config.instances.map((entry) => entry.name).join(', ')})`,
      );
    }
  }

  const lock = new StateLock(config.stateDir);
  const lockInfo = await lock.acquire();
  context.logger.info('runner lock acquired', { path: lock.path, pid: lockInfo.pid });

  const scheduler = new Scheduler({
    ledger,
    instances,
    once,
    logger: context.logger,
    env: context.env,
    stateDir: config.stateDir,
  });

  const onSignal = (signal: string): void => {
    context.stderr.write(`\n${signal} received; stopping claims and canceling active runs (again to force)...\n`);
    scheduler.stop();
  };
  const forceExit = (): void => {
    writeBeforeExit(context, '\nforcing exit\n');
    process.exit(130);
  };
  const onFirstSignal = (signal: string): void => {
    onSignal(signal);
    process.once('SIGINT', forceExit);
    process.once('SIGTERM', forceExit);
  };
  const onSigInt = (): void => onFirstSignal('SIGINT');
  const onSigTerm = (): void => onFirstSignal('SIGTERM');
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  let summary: SchedulerSummary;
  try {
    summary = await scheduler.run();
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGINT', forceExit);
    process.removeListener('SIGTERM', forceExit);
    await lock.release().catch(() => {});
  }

  return {
    result: { once, lock: lock.path, ...summary },
    output: formatSummary(summary),
    exitCode: 0,
  };
}

export const runCommandDefinition: CommandDefinition = {
  name: 'run',
  summary: 'run the intake scheduler (queue, board, chat)',
  usage: 'itsaplan-acp run [--once] [--instance <name>]',
  details: [
    'Claims work from every enabled intake, runs the configured backend per task, and reports results.',
    '--once performs a single claim pass per enabled intake and exits; without it the scheduler runs until SIGINT/SIGTERM.',
    'Startup marks orphaned running/pending runs failed, reaps expired leases, and keeps worktrees.',
    'A missing api key for an enabled intake is a startup error.',
  ],
  requiresConfig: true,
  run: runCommand,
};
