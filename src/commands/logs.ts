import { NotFoundError, UsageError } from '../util/errors.js';
import { parseFlags, numberFlag } from './args.js';
import { requireLedger, type CommandContext, type CommandDefinition, type CommandResult } from './context.js';
import type { RunEventRecord, RunRecord } from '../ledger/types.js';
import { serverRunIdFromLocal } from '../ledger/runs.js';
import { ItsaplanApiError, TrackerClient } from '../tracker/client.js';
import type { TrackerRunTrace, TrackerTraceEvent } from '../tracker/types.js';
import type { Config } from '../config/schema.js';

/** How many trace events `logs` prints; the server may hold many more. */
const TRACE_DISPLAY_LIMIT = 200;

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

function traceEventText(entry: TrackerTraceEvent): string {
  const event = entry.event ?? {};
  const type = typeof event['type'] === 'string' ? event['type'] : '?';
  let text = '';
  for (const key of ['delta', 'text', 'title', 'message']) {
    const value = event[key];
    if (typeof value === 'string' && value.length > 0) {
      text = value;
      break;
    }
  }
  return `${type}${text ? ` ${text}` : ''}`;
}

/**
 * Fetch the server-side trace for a queue run. The board/personal key reads
 * traces; agent keys get 403 (only agent managers or the run initiator may),
 * so it is tried first and the agent key is the fallback.
 */
async function fetchServerTrace(
  run: RunRecord,
  config: Config | null,
): Promise<{ trace: TrackerRunTrace | null; note: string | null }> {
  if (run.source !== 'queue' || !config) return { trace: null, note: null };
  const instance = config.instances.find((candidate) => run.issueRef.startsWith(`${candidate.name}/`));
  if (!instance) return { trace: null, note: null };

  const candidates: Array<{ label: string; apiKey: string }> = [];
  if (instance.personalApiKey !== undefined) {
    candidates.push({ label: 'personal', apiKey: instance.personalApiKey });
  }
  const entry = instance.agents.find((agent) => agent.name === run.agent);
  if (entry?.apiKey !== undefined) candidates.push({ label: 'agent', apiKey: entry.apiKey });
  if (candidates.length === 0) return { trace: null, note: 'server trace: skipped (no API key configured for this instance)' };

  let forbidden = false;
  for (const candidate of candidates) {
    try {
      const client = new TrackerClient({ baseUrl: instance.url, apiKey: candidate.apiKey });
      // The trace route speaks the server's run id, not the local ledger id.
      return { trace: await client.runTrace(serverRunIdFromLocal(run.id, run.source, instance.name)), note: null };
    } catch (error) {
      if (error instanceof ItsaplanApiError && error.status === 403) {
        forbidden = true;
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      return { trace: null, note: `server trace: unavailable (${message})` };
    }
  }
  return {
    trace: null,
    note: forbidden
      ? 'server trace: not readable with the configured keys (403 — agent keys cannot read traces; only agent managers or the run initiator can)'
      : 'server trace: not readable with the configured keys',
  };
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
  const { trace, note } = await fetchServerTrace(run, context.config);
  const result = { run, events, result: parseResultJson(run.resultJson), trace };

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
  if (trace) {
    lines.push('');
    const head = trace.events.length > TRACE_DISPLAY_LIMIT
      ? `… ${trace.events.length - TRACE_DISPLAY_LIMIT} earlier events\n`
      : '';
    lines.push(
      `server trace (attempt ${trace.attempt}${trace.sessionUrl ? `, ${trace.sessionUrl}` : ''}${trace.truncated ? ', truncated' : ''}):\n${head}${trace.events
        .slice(-TRACE_DISPLAY_LIMIT)
        .map((entry) => `${entry.receivedAt} ${traceEventText(entry)}`)
        .join('\n')}`,
    );
  } else if (note) {
    lines.push('');
    lines.push(note);
  }
  return { result, output: lines.join('\n') };
}

export const logsCommandDefinition: CommandDefinition = {
  name: 'logs',
  summary: 'show a run and its recorded events',
  usage: 'itsaplan-acp logs <run> [--limit <n>] [--after <seq>]',
  run: logsCommand,
};
