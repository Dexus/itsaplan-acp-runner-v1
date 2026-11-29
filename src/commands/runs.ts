import { RUN_SOURCES, type RunSource } from '../backends/types.js';
import { RUN_DB_STATUSES, type RunDbStatus } from '../ledger/types.js';
import { UsageError } from '../util/errors.js';
import { parseFlags, numberFlag, stringFlag } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';

function formatTime(value: number | null): string {
  return value === null ? '-' : new Date(value).toISOString();
}

async function runsCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    limit: { type: 'string', alias: 'n', description: 'maximum number of runs' },
    status: { type: 'string', description: 'filter by status' },
    issue: { type: 'string', description: 'filter by issue ref' },
    source: { type: 'string', description: 'filter by source' },
  });
  if (parsed.positionals.length > 0) {
    throw new UsageError(`unexpected argument "${parsed.positionals[0]}"`);
  }
  const status = stringFlag(parsed, 'status');
  if (status !== undefined && !RUN_DB_STATUSES.includes(status as RunDbStatus)) {
    throw new UsageError(`unknown status "${status}" (expected ${RUN_DB_STATUSES.join(', ')})`);
  }
  const limit = numberFlag(parsed, 'limit');
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new UsageError('--limit must be a positive integer');
  }
  const source = stringFlag(parsed, 'source');
  if (source !== undefined && !RUN_SOURCES.includes(source as RunSource)) {
    throw new UsageError(`unknown source "${source}" (expected ${RUN_SOURCES.join(', ')})`);
  }
  const issueRef = stringFlag(parsed, 'issue');

  const ledger = requireLedger(context);
  const runs = ledger.listRuns({
    limit: limit ?? 50,
    ...(status === undefined ? {} : { status: status as RunDbStatus }),
    ...(issueRef === undefined ? {} : { issueRef }),
    ...(source === undefined ? {} : { source: source as RunSource }),
  });

  if (runs.length === 0) {
    return { result: { runs }, output: 'no runs' };
  }

  const header = ['ID', 'STATUS', 'SOURCE', 'ISSUE', 'BRANCH', 'STARTED'];
  const rows = runs.map((run) => [
    run.id,
    run.status,
    run.source,
    run.issueRef,
    run.branch ?? '-',
    formatTime(run.startedAt),
  ]);
  const widths = header.map((title, index) => Math.max(title.length, ...rows.map((row) => row[index]!.length)));
  const render = (row: string[]): string => row.map((cell, index) => cell.padEnd(widths[index]!)).join('  ').trimEnd();
  const output = [render(header), ...rows.map(render)].join('\n');
  return { result: { runs }, output };
}

export const runsCommandDefinition: CommandDefinition = {
  name: 'runs',
  summary: 'list ledger runs',
  usage: 'itsaplan-acp runs [--limit <n>] [--status <status>] [--issue <ref>] [--source <source>]',
  run: runsCommand,
};
