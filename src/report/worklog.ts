import type { RunStatus } from '../backends/types.js';

/**
 * Worklog of invested time (parity with the official `@itsaplan/runner`).
 *
 * After a run bound to an issue ends (queue or board, any status), the
 * scheduler posts one entry to `POST /issues/{issueId}/worklogs`:
 *
 * - `minutes`: `max(1, ceil(elapsedMs / 60000))` — never zero, rounded up.
 * - `spentOn`: the local date of the run end, `YYYY-MM-DD` (the server
 *   rejects future dates).
 * - `note`: `itsaplan-acp: <agent> run <runId> (<status>)`, one line, at
 *   most 500 chars.
 *
 * Chat runs never post a worklog. A worklog failure (including permission
 * errors after the key fallback) never fails the run.
 */

/** Server limit for the worklog note. */
export const WORKLOG_NOTE_MAX_CHARS = 500;

export interface WorklogEntry {
  minutes: number;
  spentOn: string;
  note: string;
}

/** Facts of one finished run; enough to build the entry. */
export interface WorklogFacts {
  runId: string;
  agent: string;
  status: RunStatus;
  /** Ledger `started_at` of the run; null when the run never started. */
  startedAt: number | null;
  /** When the run ended; also the source of `spentOn`. */
  endedAt: number;
}

/** Local calendar date as `YYYY-MM-DD`. */
export function localDateString(at: number): string {
  const date = new Date(at);
  const year = String(date.getFullYear()).padStart(4, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function clampNote(text: string): string {
  const compact = text.trim();
  return compact.length <= WORKLOG_NOTE_MAX_CHARS ? compact : `${compact.slice(0, WORKLOG_NOTE_MAX_CHARS)}…`;
}

/** Build the worklog body for one finished run. Pure; never throws. */
export function worklogEntry(facts: WorklogFacts): WorklogEntry {
  const elapsedMs = Math.max(0, facts.endedAt - (facts.startedAt ?? facts.endedAt));
  const minutes = Math.max(1, Math.ceil(elapsedMs / 60_000));
  return {
    minutes,
    spentOn: localDateString(facts.endedAt),
    note: clampNote(`itsaplan-acp: ${facts.agent} run ${facts.runId} (${facts.status})`),
  };
}
