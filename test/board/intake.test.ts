import { afterEach, describe, expect, it } from 'bun:test';
import { Ledger } from '../../src/ledger/db.js';
import { stateHash } from '../../src/intake/eligibility.js';
import { BoardIntake, createBoardIntake, type BoardIntakeOptions } from '../../src/tracker/board.js';
import type { BoardIntakeConfig } from '../../src/config/schema.js';
import { silentLogger } from '../../src/util/log.js';
import { AppError } from '../../src/util/errors.js';
import { startFakeServer, type FakeColumn, type FakeItsaplanServer, type FakeIssue, type FakeServerOptions } from './server.js';

const servers: FakeItsaplanServer[] = [];
const ledgers: Ledger[] = [];

afterEach(async () => {
  for (const ledger of ledgers.splice(0)) {
    ledger.close();
  }
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

async function startServer(options: FakeServerOptions): Promise<FakeItsaplanServer> {
  const server = await startFakeServer(options);
  servers.push(server);
  return server;
}

function makeLedger(): Ledger {
  const ledger = new Ledger(':memory:');
  ledgers.push(ledger);
  return ledger;
}

const COLUMNS: FakeColumn[] = [
  { id: 1, name: 'To Do', stateType: 'start' },
  { id: 2, name: 'In Review', stateType: 'in_progress' },
  { id: 3, name: 'Done', stateType: 'completed' },
];

function boardConfig(overrides: Partial<BoardIntakeConfig> = {}): BoardIntakeConfig {
  return { enabled: true, columns: ['To Do'], labels: ['agent'], intervalMs: 30_000, ...overrides };
}

function intakeFor(
  server: FakeItsaplanServer,
  ledger: Ledger,
  overrides: Partial<BoardIntakeOptions> = {},
): BoardIntake {
  const base: BoardIntakeOptions = {
    instanceName: 'work',
    projectRef: 'work/APP',
    baseUrl: server.url,
    apiKey: server.apiKey,
    project: 'APP',
    board: boardConfig(),
    ledger,
    agent: 'claude',
    reporting: { comment: true, moveTo: null },
    logger: silentLogger,
  };
  const intake = createBoardIntake({ ...base, ...overrides }) as BoardIntake;
  expect(intake).toBeInstanceOf(BoardIntake);
  return intake;
}

const signal = new AbortController().signal;

describe('createBoardIntake', () => {
  it('requires the board config and the ledger', () => {
    const server = { url: 'http://127.0.0.1:1', apiKey: 'k' } as FakeItsaplanServer;
    let caught: unknown;
    try {
      createBoardIntake({
        instanceName: 'work',
        projectRef: 'work/APP',
        baseUrl: server.url,
        apiKey: server.apiKey,
        project: 'APP',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).message).toContain('board intake requires');
    expect((caught as AppError).message).toContain('ledger');
  });

  it('claims an eligible issue with a lease, a pending run, and the state hash', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: [{ id: 10, name: 'agent' }],
      issues: [
        {
          id: 1,
          identifier: 'APP-1',
          title: 'Fix the login flow',
          description: 'Login fails on Safari.',
          columnId: 1,
          labelIds: [10],
          priority: 'normal',
          updatedAt: '2026-11-01T10:00:00Z',
        } satisfies FakeIssue,
        {
          id: 2,
          identifier: 'APP-2',
          columnId: 1,
          labelIds: [10],
          updatedAt: '2026-11-01T11:00:00Z',
        },
      ],
    });
    const ledger = makeLedger();
    const intake = intakeFor(server, ledger);

    const task = await intake.next(signal);
    expect(task).not.toBeNull();
    expect(task?.source).toBe('board');
    expect(task?.instanceName).toBe('work');
    expect(task?.projectRef).toBe('work/APP');
    expect(task?.runId).toMatch(/^b-work-run_/);
    expect(task?.issue).toMatchObject({ id: 1, identifier: 'APP-1', title: 'Fix the login flow' });
    expect(task?.attempt).toBe(1);
    expect(task?.prompt).toContain('APP-1');
    expect(task?.prompt).toContain('Fix the login flow');
    expect(task?.prompt).toContain('Login fails on Safari.');

    const run = ledger.getRun(task!.runId);
    expect(run?.status).toBe('pending');
    expect(run?.issueRef).toBe('work/APP:1');
    expect(run?.agent).toBe('claude');
    expect(run?.source).toBe('board');

    const issueRow = ledger.getIssue('work/APP:1');
    expect(issueRow?.identifier).toBe('APP-1');
    expect(issueRow?.stateHash).toBe('1:2026-11-01T10:00:00Z');
    expect<string | null | undefined>(stateHash({ columnId: '1', updatedAt: '2026-11-01T10:00:00Z' })).toBe(issueRow?.stateHash);

    const lease = ledger.leases.get('issue:work/APP:1');
    expect(lease?.runId).toBe(task!.runId);

    // A second scan skips APP-1 (held by its run lease, unchanged hash) and
    // claims the other eligible issue instead.
    const second = await intake.next(signal);
    expect(second?.issue?.identifier).toBe('APP-2');

    // With every eligible issue claimed, another scan finds nothing to run.
    expect(await intake.next(signal)).toBeNull();

    // Heartbeat renews the lease and reports cancel requests.
    const beat = await intake.heartbeat(task!);
    expect(beat.canceled).toBe(false);
    const renewed = ledger.leases.get('issue:work/APP:1');
    expect(renewed?.expiresAt).toBeGreaterThanOrEqual(lease?.expiresAt ?? 0);

    ledger.markCancelRequested(task!.runId);
    expect((await intake.heartbeat(task!)).canceled).toBe(true);

    // Release frees the issue lease.
    await intake.release?.(task!);
    expect(ledger.leases.get('issue:work/APP:1')).toBeNull();
  });

  it('returns null when the scan finds no eligible issue', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: [{ id: 10, name: 'agent' }],
      issues: [{ id: 1, identifier: 'APP-1', columnId: 2, labelIds: [10] }],
    });
    const ledger = makeLedger();

    expect(await intakeFor(server, ledger).next(signal)).toBeNull();
    expect(ledger.listRuns()).toHaveLength(0);
  });

  it('reports through the board comment route and reads the agent from the run row', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: [{ id: 10, name: 'agent' }],
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1, labelIds: [10], updatedAt: '2026-11-01T10:00:00Z' }],
    });
    const ledger = makeLedger();
    const intake = intakeFor(server, ledger);

    const task = await intake.next(signal);
    expect(task).not.toBeNull();

    await intake.report(task!, {
      status: 'success',
      summary: 'All done.',
      checks: [],
      prs: [],
      commits: ['abc'],
    });

    const bodies = server.commentBodies(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`itsaplan-acp:run id=${task!.runId} agent=claude status=success`);
    expect(bodies[0]).toContain('commits=abc');
    expect(bodies[0]).toContain('**Pushed:** no');
  });

  it('skips issues held by another lease', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: [{ id: 10, name: 'agent' }],
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1, labelIds: [10], updatedAt: '2026-11-01T10:00:00Z' }],
    });
    const ledger = makeLedger();
    ledger.acquireLease('issue:work/APP:1', 'run_other', { ttlMs: 60_000 });

    expect(await intakeFor(server, ledger).next(signal)).toBeNull();
    expect(ledger.listRuns({ issueRef: 'work/APP:1' })).toHaveLength(0);
  });

  it('baselines the ledger hash after its own success move so the next scan skips it', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: [{ id: 10, name: 'agent' }],
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1, labelIds: [10], updatedAt: '2026-11-01T10:00:00Z' }],
    });
    const ledger = makeLedger();
    // The moved-to column stays eligible, so only the dedupe hash can stop
    // a re-run.
    const intake = intakeFor(server, ledger, {
      board: boardConfig({ columns: ['To Do', 'In Review'] }),
      reporting: { comment: true, moveTo: 'In Review' },
    });

    const task = await intake.next(signal);
    expect(task).not.toBeNull();
    expect(ledger.getIssue('work/APP:1')?.stateHash).toBe('1:2026-11-01T10:00:00Z');

    await intake.report(task!, { status: 'success', summary: 'Done.', checks: [], prs: [], commits: [] });

    // The issue moved; the ledger now carries the moved state, not the
    // claim-time state.
    expect(server.issues[0]!.columnId).toBe(2);
    const movedHash = stateHash({ columnId: '2', updatedAt: '2026-11-01T10:00:00Z' });
    expect(ledger.getIssue('work/APP:1')?.stateHash).toBe(movedHash);

    // A second scan of the moved (still eligible) issue does not re-run it.
    await intake.release(task!);
    expect(await intake.next(signal)).toBeNull();
  });
});
