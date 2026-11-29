import { afterEach, describe, expect, it } from 'vitest';
import { BoardConfigError, BoardScanner } from '../../src/tracker/board.js';
import { TrackerClient } from '../../src/tracker/client.js';
import type { BoardIntakeConfig } from '../../src/config/schema.js';
import { startFakeServer, type FakeColumn, type FakeItsaplanServer, type FakeIssue, type FakeServerOptions } from './server.js';

const servers: FakeItsaplanServer[] = [];

async function startServer(options: FakeServerOptions): Promise<FakeItsaplanServer> {
  const server = await startFakeServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

function tracker(server: FakeItsaplanServer): TrackerClient {
  return new TrackerClient({ baseUrl: server.url, apiKey: server.apiKey });
}

const COLUMNS: FakeColumn[] = [
  { id: 1, name: 'To Do', stateType: 'start' },
  { id: 2, name: 'In Progress', stateType: 'in_progress' },
  { id: 3, name: 'Done', stateType: 'completed' },
  { id: 4, name: 'Cancelled', stateType: 'canceled' },
];

const LABELS = [
  { id: 10, name: 'agent' },
  { id: 11, name: 'bug' },
];

/**
 * Raw board intake config for tests. `assignee` is not declared in
 * `BoardIntakeConfig` yet; the scanner reads it structurally at runtime.
 */
type RawBoardConfig = BoardIntakeConfig & { assignee?: unknown };

function boardConfig(overrides: Partial<BoardIntakeConfig> & { assignee?: unknown } = {}): RawBoardConfig {
  return {
    enabled: true,
    columns: ['To Do'],
    labels: ['agent'],
    intervalMs: 30_000,
    ...overrides,
  };
}

function issue(partial: Partial<FakeIssue> & Pick<FakeIssue, 'id' | 'identifier'>): FakeIssue {
  return {
    columnId: 1,
    labelIds: [10],
    priority: 'normal',
    updatedAt: '2026-11-01T10:00:00Z',
    ...partial,
  };
}

function scannerFor(
  server: FakeItsaplanServer,
  board: BoardIntakeConfig,
  fallbackLimit?: number,
): BoardScanner {
  return new BoardScanner({
    client: tracker(server),
    project: 'APP',
    board,
    ...(fallbackLimit === undefined ? {} : { fallbackLimit }),
  });
}

describe('BoardScanner', () => {
  it('scans board shapes with columns, labels, and assignee, returning only eligible issues', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1', title: 'first', assigneeUserId: 7 }),
        issue({ id: 2, identifier: 'APP-2' }), // no assignee fields
        issue({ id: 3, identifier: 'APP-3', assigneeUserId: 7, columnId: 2 }), // wrong column
        issue({ id: 4, identifier: 'APP-4', assigneeUserId: 7, labelIds: [11] }), // wrong label
        issue({ id: 5, identifier: 'APP-5', delegateUserId: 7 }), // eligible via delegate
        issue({ id: 6, identifier: 'APP-6', assigneeUserId: 8 }), // wrong assignee
        issue({ id: 7, identifier: 'APP-7', assigneeUserId: 7, archivedAt: '2026-11-02T00:00:00Z' }), // archived
        issue({ id: 8, identifier: 'APP-8', assigneeUserId: 7, columnId: 3 }), // completed column
        issue({ id: 9, identifier: 'APP-9', assigneeUserId: 7, columnId: 4 }), // canceled column
        { id: 'not-a-number', identifier: 'APP-10', columnId: 1, labelIds: [10] } as unknown as FakeIssue, // invalid id
        { id: 11 } as unknown as FakeIssue, // invalid: no identifier
      ],
    });

    const result = await scannerFor(server, boardConfig({ assignee: 7 })).scan();

    expect(result.issues.map((row) => row.id)).toEqual([1, 5]);
    expect(result.issues.map((row) => row.identifier)).toEqual(['APP-1', 'APP-5']);
    expect(result.complete).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.source).toBe('board');
    expect(result.reason).toBeUndefined();
    expect(result.counts).toEqual({
      total: 11,
      invalid: 2,
      archived: 1,
      done: 2,
      unknownColumn: 0,
      column: 1,
      label: 1,
      assignee: 2,
      eligible: 2,
    });
    expect(server.requests.length).toBeGreaterThan(0);
    for (const request of server.requests) {
      expect(request.headers['x-api-key']).toBe(server.apiKey);
    }
  });

  it('matches a string assignee config against numeric user ids', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1', assigneeUserId: 7 }),
        issue({ id: 2, identifier: 'APP-2', assigneeUserId: 8 }),
      ],
    });

    const result = await scannerFor(server, boardConfig({ assignee: '7' })).scan();

    expect(result.issues.map((row) => row.id)).toEqual([1]);
    expect(result.counts.assignee).toBe(1);
  });

  it('treats a well-formed empty board as complete', async () => {
    const server = await startServer({ columns: COLUMNS, labels: LABELS, issues: [] });

    const result = await scannerFor(server, boardConfig()).scan();

    expect(result.issues).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.counts.total).toBe(0);
  });

  it('errors clearly on an unknown column name', async () => {
    const server = await startServer({ columns: COLUMNS, labels: LABELS, issues: [] });

    let caught: unknown;
    try {
      await scannerFor(server, boardConfig({ columns: ['To Do', 'Nonexistent'] })).scan();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BoardConfigError);
    const error = caught as BoardConfigError;
    expect(error.message).toContain('unknown column name(s)');
    expect(error.message).toContain('"Nonexistent"');
    expect(error.message).toContain('"To Do"');
    expect(error.details).toMatchObject({ kind: 'column', missing: ['Nonexistent'] });
  });

  it('errors clearly on an unknown label name', async () => {
    const server = await startServer({ columns: COLUMNS, labels: LABELS, issues: [] });

    let caught: unknown;
    try {
      await scannerFor(server, boardConfig({ labels: ['nope'] })).scan();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BoardConfigError);
    const error = caught as BoardConfigError;
    expect(error.message).toContain('unknown label name(s)');
    expect(error.message).toContain('"nope"');
    expect(error.message).toContain('"agent"');
    expect(error.details).toMatchObject({ kind: 'label', missing: ['nope'] });
  });

  it('yields no eligible issues when no columns are configured', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [issue({ id: 1, identifier: 'APP-1' })],
    });

    const result = await scannerFor(server, boardConfig({ columns: [], labels: [] })).scan();

    expect(result.issues).toEqual([]);
    expect(result.complete).toBe(true);
    expect(result.counts.column).toBe(1);
    expect(result.counts.eligible).toBe(0);
  });

  it('passes every label when none are configured', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1', labelIds: [] }),
        issue({ id: 2, identifier: 'APP-2', labelIds: [11] }),
      ],
    });

    const result = await scannerFor(server, boardConfig({ labels: [] })).scan();

    expect(result.issues.map((row) => row.id)).toEqual([1, 2]);
    expect(result.counts.label).toBe(0);
  });

  it('falls back to /issues?limit=500 when the board endpoint fails, reporting incompleteness', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [],
      listIssues: [
        issue({ id: 1, identifier: 'APP-1' }),
        issue({ id: 2, identifier: 'APP-2', columnId: 2 }), // wrong column
        issue({ id: 3, identifier: 'APP-3', archivedAt: '2026-11-02T00:00:00Z' }), // archived
        issue({ id: 4, identifier: 'APP-4', labelIds: [11] }), // wrong label
      ],
      boardBehavior: 'fail',
    });

    const result = await scannerFor(server, boardConfig()).scan();

    expect(result.complete).toBe(false);
    expect(result.source).toBe('fallback');
    expect(result.truncated).toBe(false);
    expect(result.reason).toContain('board call failed');
    expect(result.reason).toContain('fallback');
    expect(result.counts).toEqual({
      total: 4,
      invalid: 0,
      archived: 1,
      done: 0,
      unknownColumn: 0,
      column: 1,
      label: 1,
      assignee: 0,
      eligible: 1,
    });
    expect(result.issues.map((row) => row.id)).toEqual([1]);

    const paths = server.requests.map((request) => request.path);
    expect(paths).toContain('/projects/APP/issues/board');
    expect(server.requests.some((request) => request.url === '/projects/APP/issues?limit=500')).toBe(true);
  });

  it('falls back when the board response has no issues array', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [],
      listIssues: [issue({ id: 1, identifier: 'APP-1' })],
      boardBehavior: 'malformed',
    });

    const result = await scannerFor(server, boardConfig()).scan();

    expect(result.complete).toBe(false);
    expect(result.source).toBe('fallback');
    expect(result.reason).toContain('issues');
    expect(result.issues.map((row) => row.id)).toEqual([1]);
  });

  it('marks the fallback as truncated when it returns a full page', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [],
      listIssues: [
        issue({ id: 1, identifier: 'APP-1' }),
        issue({ id: 2, identifier: 'APP-2' }),
        issue({ id: 3, identifier: 'APP-3' }),
      ],
      boardBehavior: 'fail',
    });

    const result = await scannerFor(server, boardConfig(), 3).scan();

    expect(result.complete).toBe(false);
    expect(result.truncated).toBe(true);
    expect(result.source).toBe('fallback');
    expect(result.counts.total).toBe(3);
    expect(result.reason).toContain('truncated');
    expect(server.requests.some((request) => request.url === '/projects/APP/issues?limit=3')).toBe(true);
  });

  it('excludes issues whose column is missing from the project metadata', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [issue({ id: 1, identifier: 'APP-1', columnId: 999 })],
    });

    const result = await scannerFor(server, boardConfig()).scan();

    expect(result.issues).toEqual([]);
    expect(result.counts.unknownColumn).toBe(1);
    expect(result.complete).toBe(true);
  });

  it('delegation mode: only issues assigned or delegated to a configured agent, every column eligible', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1', assigneeUserId: 'user-a', labelIds: [], columnId: 2 }),
        issue({ id: 2, identifier: 'APP-2', delegateUserId: 'user-b', labelIds: [], columnId: 1 }),
        issue({ id: 3, identifier: 'APP-3' }), // unassigned: never picked
        issue({ id: 4, identifier: 'APP-4', assigneeUserId: 'foreign', labelIds: [] }),
        issue({ id: 5, identifier: 'APP-5', assigneeUserId: 'user-a', columnId: 3 }), // done column
      ],
    });

    // No explicit columns/labels: delegation-first makes every open column
    // eligible instead of nothing.
    const scanner = new BoardScanner({
      client: tracker(server),
      project: 'APP',
      board: boardConfig({ columns: [], labels: [] }),
      agentUserIds: () => new Set(['user-a', 'user-b']),
    });
    const result = await scanner.scan();

    expect(result.issues.map((row) => row.id)).toEqual([1, 2]);
    expect(result.counts.assignee).toBe(2); // unassigned + foreign
    expect(result.counts.done).toBe(1);
  });

  it('delegation mode with configured columns still applies the column filter', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1', assigneeUserId: 'user-a' }),
        issue({ id: 2, identifier: 'APP-2', assigneeUserId: 'user-a', columnId: 2 }),
      ],
    });

    const scanner = new BoardScanner({
      client: tracker(server),
      project: 'APP',
      board: boardConfig(),
      agentUserIds: () => new Set(['user-a']),
    });
    const result = await scanner.scan();

    expect(result.issues.map((row) => row.id)).toEqual([1]);
    expect(result.counts.column).toBe(1);
  });

  it('an empty identity set in delegation mode makes nothing eligible', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [issue({ id: 1, identifier: 'APP-1', assigneeUserId: 'user-a' })],
    });

    const scanner = new BoardScanner({
      client: tracker(server),
      project: 'APP',
      board: boardConfig(),
      agentUserIds: () => new Set<string>(),
    });
    const result = await scanner.scan();

    expect(result.issues).toEqual([]);
    expect(result.counts.assignee).toBe(1);
  });

  it('anyAssignee opts out of the delegation filter and restores the old behavior', async () => {
    const server = await startServer({
      columns: COLUMNS,
      labels: LABELS,
      issues: [
        issue({ id: 1, identifier: 'APP-1' }), // unassigned: eligible again
        issue({ id: 2, identifier: 'APP-2', assigneeUserId: 'foreign' }),
      ],
    });

    const scanner = new BoardScanner({
      client: tracker(server),
      project: 'APP',
      board: boardConfig({ anyAssignee: true }),
      agentUserIds: () => new Set(['user-a']),
    });
    const result = await scanner.scan();

    expect(result.issues.map((row) => row.id)).toEqual([1, 2]);
    expect(result.counts.assignee).toBe(0);
  });
});
