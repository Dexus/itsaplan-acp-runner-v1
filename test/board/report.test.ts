import { afterEach, describe, expect, it } from 'vitest';
import type { RunOutcome } from '../../src/backends/types.js';
import type { BoardReportingConfig } from '../../src/config/schema.js';
import {
  BOARD_RUN_MARKER_PREFIX,
  BOARD_RUN_START_MARKER_PREFIX,
  formatBoardRunComment,
  formatBoardStartComment,
  reportBoardStart,
  reportToBoard,
  type BoardReportContext,
} from '../../src/report/board.js';
import { TrackerClient } from '../../src/tracker/client.js';
import type { Logger } from '../../src/util/log.js';
import { startFakeServer, type FakeColumn, type FakeItsaplanServer, type FakeServerOptions } from './server.js';

const servers: FakeItsaplanServer[] = [];

async function startServer(options: FakeServerOptions): Promise<FakeItsaplanServer> {
  const server = await startFakeServer(options);
  servers.push(server);
  return server;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

const COLUMNS: FakeColumn[] = [
  { id: 1, name: 'To Do', stateType: 'start' },
  { id: 2, name: 'In Review', stateType: 'in_progress' },
  { id: 3, name: 'Done', stateType: 'completed' },
  { id: 4, name: 'Cancelled', stateType: 'canceled' },
];

interface LogEntry {
  level: 'debug' | 'info' | 'warn' | 'error';
  message: string;
  fields?: Record<string, unknown>;
}

function captureLogger(): { entries: LogEntry[]; logger: Logger } {
  const entries: LogEntry[] = [];
  const logger: Logger = {
    level: 'debug',
    debug: (message, fields) => entries.push({ level: 'debug', message, fields }),
    info: (message, fields) => entries.push({ level: 'info', message, fields }),
    warn: (message, fields) => entries.push({ level: 'warn', message, fields }),
    error: (message, fields) => entries.push({ level: 'error', message, fields }),
    child: () => logger,
  };
  return { entries, logger };
}

function contextFor(
  server: FakeItsaplanServer,
  overrides: Partial<BoardReportContext> = {},
): BoardReportContext {
  return {
    runId: 'run_test1',
    agent: 'claude',
    branch: 'itsaplan/APP-1',
    base: 'main',
    workspacePath: '/tmp/worktrees/APP-1',
    pushed: true,
    commits: ['abc123', 'def456'],
    client: new TrackerClient({ baseUrl: server.url, apiKey: server.apiKey }),
    project: 'APP',
    issueId: 1,
    reporting: { comment: true, moveTo: null },
    ...overrides,
  };
}

function outcome(status: RunOutcome['status'] = 'success'): RunOutcome {
  return {
    status,
    summary: 'Fixed the login flow.',
    checks: [{ name: 'tests', status: 'pass', detail: 'pnpm test' }],
    prs: [{ url: 'https://github.com/org/repo/pull/9', title: 'Fix login' }],
    commits: ['abc123', 'def456'],
  };
}

describe('comment formatting', () => {
  it('renders the start comment with branch and agent', () => {
    const body = formatBoardStartComment({
      runId: 'run_test1',
      agent: 'claude',
      branch: 'itsaplan/APP-1',
      base: 'main',
      workspacePath: '/tmp/wt',
      pushed: false,
      commits: [],
      machine: 'coordinator.local',
    });
    expect(body).toContain(
      '<!-- itsaplan-acp:run-start id=run_test1 agent=claude branch=itsaplan/APP-1 machine=coordinator.local -->',
    );
    expect(body).toContain('run started');
    expect(body).toContain('claude');
    expect(body).toContain('itsaplan/APP-1');
    expect(body).toContain('main');
    expect(body).toContain('coordinator.local');
  });

  it('renders the finish comment with the marker, commits, checks, PRs, and pushed', () => {
    const body = formatBoardRunComment(
      {
        runId: 'run_test1',
        agent: 'claude',
        branch: 'itsaplan/APP-1',
        base: 'main',
        workspacePath: '/tmp/wt',
        pushed: true,
        commits: ['abc123', 'def456'],
      },
      outcome(),
    );
    expect(body).toContain(
      '<!-- itsaplan-acp:run id=run_test1 agent=claude status=success branch=itsaplan/APP-1 commits=abc123,def456 -->',
    );
    expect(body).toContain('Fixed the login flow.');
    expect(body).toContain('pass — tests — pnpm test');
    expect(body).toContain('https://github.com/org/repo/pull/9');
    expect(body).toContain('**Pushed:** yes');
  });
});

describe('reportBoardStart', () => {
  it('posts the run started comment', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });

    await reportBoardStart(contextFor(server));

    const bodies = server.commentBodies(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(`${BOARD_RUN_START_MARKER_PREFIX} id=run_test1`);
    expect(bodies[0]).toContain('run started');
    expect(bodies[0]).toContain('claude');
    expect(bodies[0]).toContain('itsaplan/APP-1');
  });

  it('skips the start comment when reporting.board.comment is false', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });

    await reportBoardStart(contextFor(server, { reporting: { comment: false, moveTo: null } }));

    expect(server.commentBodies(1)).toEqual([]);
  });

  it('is idempotent for the same run id', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });
    const context = contextFor(server);

    await reportBoardStart(context);
    await reportBoardStart(context);

    expect(server.commentBodies(1)).toHaveLength(1);
  });
});

describe('reportToBoard', () => {
  it('posts one comment with the marker and commits, and is idempotent on retry', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });
    const context = contextFor(server);

    await reportToBoard(context, outcome());
    await reportToBoard(context, outcome());

    const bodies = server.commentBodies(1);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain(
      '<!-- itsaplan-acp:run id=run_test1 agent=claude status=success branch=itsaplan/APP-1 commits=abc123,def456 -->',
    );
    expect(bodies[0]).toContain('abc123');
    expect(bodies[0]).toContain('def456');
  });

  it('skips the comment but still moves when reporting.board.comment is false', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }] });

    await reportToBoard(
      contextFor(server, { reporting: { comment: false, moveTo: 'In Review' } }),
      outcome(),
    );

    expect(server.commentBodies(1)).toEqual([]);
    expect(server.patches).toEqual([{ issueId: 1, body: { columnId: 2 } }]);
    expect(server.issues.find((issue) => issue.id === 1)?.columnId).toBe(2);
  });

  it('redacts the comment body with the configured secret set', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });
    const secret = 'sk-live-boardsecret01';
    const leaky = outcome();
    leaky.summary = `Fixed it using token ${secret}.`;
    leaky.error = `agent echoed ${secret}`;

    await reportToBoard(contextFor(server, { secrets: [secret] }), leaky);

    const body = server.commentBodies(1)[0]!;
    expect(body).not.toContain(secret);
    expect(body).toContain('[REDACTED]');
  });

  it('moves the issue to the configured column on success and re-reads it', async () => {
    const server = await startServer({
      columns: COLUMNS,
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }],
    });
    const { entries, logger } = captureLogger();

    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'In Review' }, logger }),
      outcome(),
    );

    expect(server.patches).toEqual([{ issueId: 1, body: { columnId: 2 } }]);
    expect(server.issues.find((issue) => issue.id === 1)?.columnId).toBe(2);

    const patchIndex = server.requests.findIndex(
      (request) => request.method === 'PATCH' && request.path === '/issues/1',
    );
    expect(patchIndex).toBeGreaterThan(-1);
    const afterPatch = server.requests.slice(patchIndex + 1);
    expect(afterPatch.some((request) => request.method === 'GET' && request.path === '/issues/1')).toBe(true);
    expect(entries.some((entry) => entry.message.includes('moved issue 1 to column "In Review"'))).toBe(true);
  });

  it('refuses to move into a completed column and still comments', async () => {
    const server = await startServer({
      columns: COLUMNS,
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }],
    });
    const { entries, logger } = captureLogger();

    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'Done' }, logger }),
      outcome(),
    );

    expect(server.patches).toEqual([]);
    expect(server.issues.find((issue) => issue.id === 1)?.columnId).toBe(1);
    expect(
      entries.some(
        (entry) => entry.level === 'warn' && entry.message.includes('refusing to move (never mark an issue complete)'),
      ),
    ).toBe(true);
    expect(server.commentBodies(1)).toHaveLength(1);
  });

  it('refuses to move into a canceled column', async () => {
    const server = await startServer({
      columns: COLUMNS,
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }],
    });

    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'Cancelled' } }),
      outcome(),
    );

    expect(server.patches).toEqual([]);
  });

  it('never moves on failure or cancel', async () => {
    const server = await startServer({
      columns: COLUMNS,
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }],
    });

    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'In Review' } }),
      outcome('failed'),
    );
    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'In Review' }, runId: 'run_test2' }),
      outcome('canceled'),
    );

    expect(server.patches).toEqual([]);
    const bodies = [...server.commentBodies(1)];
    expect(bodies.some((body) => body.includes(`${BOARD_RUN_MARKER_PREFIX} id=run_test1`))).toBe(true);
    expect(bodies.some((body) => body.includes(`${BOARD_RUN_MARKER_PREFIX} id=run_test2`))).toBe(true);
    expect(bodies.some((body) => body.includes('status=failed'))).toBe(true);
    expect(bodies.some((body) => body.includes('status=canceled'))).toBe(true);
  });

  it('warns and skips the move when the configured column does not exist', async () => {
    const server = await startServer({
      columns: COLUMNS,
      issues: [{ id: 1, identifier: 'APP-1', columnId: 1 }],
    });
    const { entries, logger } = captureLogger();

    await reportToBoard(
      contextFor(server, { reporting: { comment: true, moveTo: 'Nonexistent' }, logger }),
      outcome(),
    );

    expect(server.patches).toEqual([]);
    expect(
      entries.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message.includes('reporting.board.moveTo column "Nonexistent" does not exist'),
      ),
    ).toBe(true);
    expect(server.commentBodies(1)).toHaveLength(1);
  });

  it('includes machine and error detail when provided', async () => {
    const server = await startServer({ columns: COLUMNS, issues: [{ id: 1, identifier: 'APP-1' }] });

    const failed = outcome('failed');
    failed.error = 'agent crashed mid-run';
    await reportToBoard(contextFor(server, { machine: 'runner-42' }), failed);

    const body = server.commentBodies(1)[0] ?? '';
    expect(body).toContain('status=failed');
    expect(body).toContain('agent crashed mid-run');
    expect(body).toContain('runner-42');
  });
});
