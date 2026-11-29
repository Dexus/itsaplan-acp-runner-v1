import { describe, expect, it } from 'bun:test';
import { AcpSessionStore } from '../../src/acp/sessions.js';
import { Ledger } from '../../src/ledger/db.js';

describe('AcpSessionStore.issueSession', () => {
  it('finds the newest session even behind more than 500 newer runs', () => {
    const ledger = new Ledger(':memory:');
    try {
      ledger.createRun({
        id: 'run_old',
        issueRef: 'work/APP:1',
        source: 'queue',
        trigger: 'queue',
        agent: 'claude',
        status: 'success',
        acpSessionId: 'sess-old',
      });
      for (let index = 0; index < 600; index += 1) {
        ledger.createRun({
          id: `run_${index}`,
          issueRef: 'work/APP:1',
          source: 'queue',
          trigger: 'queue',
          agent: 'claude',
          status: 'success',
        });
      }

      expect(new AcpSessionStore(ledger).issueSession('work/APP:1', 'claude')).toBe('sess-old');
    } finally {
      ledger.close();
    }
  });
});
