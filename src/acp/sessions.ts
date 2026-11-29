import type { Ledger } from '../ledger/db.js';

/**
 * ACP session persistence. Sessions are machine-local: they live in this
 * machine's ledger, are keyed by agent, and are never shared across machines.
 *
 * - The prior session for `(issueRef, agent)` is the ACP session of the latest
 *   successful run for that issue by that same agent.
 * - Chat threads map to sessions through the `chat_threads` table.
 */
export class AcpSessionStore {
  constructor(private readonly ledger: Ledger) {}

  /** Latest successful ACP session for an issue by the same agent, or null. */
  issueSession(issueRef: string, agent: string): string | null {
    const runs = this.ledger.listRuns({ issueRef, status: 'success', limit: 500 });
    const run = runs.find((candidate) => candidate.agent === agent && candidate.acpSessionId !== null);
    return run?.acpSessionId ?? null;
  }

  /** ACP session recorded for a chat thread, or null. */
  chatSession(threadId: string): string | null {
    return this.ledger.getChatSession(threadId);
  }

  /** Persist the session an agent run produced onto its run record. */
  recordRun(runId: string, sessionId: string | null): void {
    this.ledger.updateRun(runId, { acpSessionId: sessionId });
  }
}
