import { NotImplementedError } from '../util/errors.js';

/** Phase 2: ACP session persistence per (issue, agent) and chat thread. */
export class AcpSessionStore {
  constructor(_ledgerPath: string) {}

  get(_key: string): string | null {
    throw new NotImplementedError('acp.sessions.get');
  }

  set(_key: string, _sessionId: string): void {
    throw new NotImplementedError('acp.sessions.set');
  }
}
