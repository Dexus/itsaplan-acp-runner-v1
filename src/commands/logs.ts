import { NotFoundError, UsageError } from '../util/errors.js';
import { parseFlags, numberFlag } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';
import type { RunEventRecord } from '../ledger/types.js';

function eventText(event: RunEventRecord): string {
  const payload = event.payload;
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    if (typeof record.text === 'string') return record.text;
    if (typeof record.message === 'string') return record.message;
  }
  if (typeof payload === 'string') return payload;
  if (payload === undefined) return '';
  try {
    return JSON.stringify(payload);
  } catch {
    return String(payload);
  }
}

function parseResultJson(value: string | null): unknown {
  if (!value) return null;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

async function logsCommand(args: string[], context: CommandContext): Promise<CommandResult> {
  const parsed = parseFlags(args, {
    limit: { type: 'string', alias: 'n', description: 'maximum number of events' },
    after: { type: 'string', description: 'only events after this sequence number' },
  });
  const runId = parsed.positionals[0];
  if (!runId) throw new UsageError('usage: itsaplan-acp logs <run> [--limit <n>] [--after <seq>]');
  if (parsed.positionals.length > 1) throw new UsageError(`unexpected argument "${parsed.positionals[1]}"`);

  const ledger = requireLedger(context);
  const run = ledger.getRun(runId);
  if (!run) throw new NotFoundError(`run not found: ${runId}`, { runId });
  const events = ledger.listEvents(runId, numberFlag(parsed, 'after') ?? 0, numberFlag(parsed, 'limit') ?? 10_000);
  const result = { run, events, result: parseResultJson(run.resultJson) };

  const lines: string[] = [
    `run: ${run.id}`,
    `status: ${run.status}  source: ${run.source}  issue: ${run.issueRef}`,
    `started: ${run.startedAt ? new Date(run.startedAt).toISOString() : '-'}  ended: ${run.endedAt ? new Date(run.endedAt).toISOString() : '-'}`,
  ];
  if (run.branch) lines.push(`branch: ${run.branch}`);
  if (run.error) lines.push(`error: ${run.error}`);
  lines.push('');
  if (events.length === 0) {
    lines.push('no events');
  } else {
    for (const event of events) {
      const text = eventText(event);
      lines.push(`${String(event.seq).padStart(6, ' ')} ${new Date(event.at).toISOString()} ${event.kind}${text ? ` ${text}` : ''}`);
    }
  }
  if (run.resultJson) {
    lines.push('');
    lines.push('result:');
    lines.push(run.resultJson);
  }
  return { result, output: lines.join('\n') };
}

export const logsCommandDefinition: CommandDefinition = {
  name: 'logs',
  summary: 'show a run and its recorded events',
  usage: 'itsaplan-acp logs <run> [--limit <n>] [--after <seq>]',
  run: logsCommand,
};
