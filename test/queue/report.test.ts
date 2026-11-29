import { describe, expect, it } from 'vitest';
import type { RunOutcome } from '../../src/backends/types.js';
import { formatQueueOutput, outcomeToQueueResult, reportToQueue } from '../../src/report/queue.js';
import type { ReportContext } from '../../src/report/types.js';

const SUCCESS: RunOutcome = {
  status: 'success',
  summary: 'Implemented the login fix.',
  checks: [
    { name: 'build', status: 'pass' },
    { name: 'tests', status: 'fail', detail: '2 failing specs' },
  ],
  prs: [{ url: 'https://git.example/app/pr/9', title: 'APP-456 fix login' }],
  commits: ['a1b2c3d', 'e4f5g6h'],
};

const REPORT_CONTEXT: ReportContext = {
  runId: 'run_123',
  agent: 'claude',
  branch: 'itsaplan/APP-456',
  base: 'main',
  workspacePath: '/tmp/worktrees/APP-456',
  pushed: true,
  commits: ['a1b2c3d'],
};

describe('outcomeToQueueResult', () => {
  it('builds a success payload with a compact markdown output', () => {
    const result = outcomeToQueueResult(SUCCESS, {
      branch: 'itsaplan/APP-456',
      base: 'main',
      pushed: true,
      resultPath: '.itsaplan/runs/run_123.json',
    });

    expect(result.status).toBe('success');
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('**Agent run succeeded**');
    expect(result.output).toContain('Implemented the login fix.');
    expect(result.output).toContain('- **Branch**: `itsaplan/APP-456` (base `main`)');
    expect(result.output).toContain('- **Pushed**: yes');
    expect(result.output).toContain('`a1b2c3d`, `e4f5g6h`');
    expect(result.output).toContain('[APP-456 fix login](https://git.example/app/pr/9)');
    expect(result.output).toContain('| build | pass |');
    expect(result.output).toContain('| tests | fail — 2 failing specs |');
    expect(result.output).toContain('- **Result file**: `.itsaplan/runs/run_123.json`');
  });

  it('omits branch/pushed/result-file lines when no context is given', () => {
    const output = formatQueueOutput(SUCCESS);
    expect(output).not.toContain('Branch');
    expect(output).not.toContain('Pushed');
    expect(output).not.toContain('Result file');
    expect(output).toContain('Commits');
  });

  it('maps a failed outcome to failed and keeps a clamped, single-line error', () => {
    const result = outcomeToQueueResult({
      status: 'failed',
      summary: 'Crashed midway.',
      checks: [],
      prs: [],
      commits: [],
      error: 'first line\nsecond line',
    });
    expect(result.status).toBe('failed');
    expect(result.error).toBe('first line second line');
    expect(result.output).toContain('**Agent run failed**');
  });

  it('maps a canceled outcome to failed with error "canceled"', () => {
    const result = outcomeToQueueResult({
      status: 'canceled',
      summary: 'Stopped.',
      checks: [],
      prs: [],
      commits: [],
      error: 'timeout',
    });
    expect(result.status).toBe('failed');
    expect(result.error).toBe('canceled');
    expect(result.output).toContain('**Agent run canceled**');
  });

  it('escapes pipes and newlines in check cells so the table stays intact', () => {
    const output = formatQueueOutput({
      status: 'failed',
      summary: 's',
      checks: [{ name: 'a|b', status: 'pass', detail: 'x\ny' }],
      prs: [],
      commits: [],
    });
    expect(output).toContain('| a\\|b | pass — x y |');
    expect(output.match(/\| Check \| Status \|/)).not.toBeNull();
  });

  it('caps the commit list and clamps long free text', () => {
    const commits = Array.from({ length: 35 }, (_unused, index) => `commit-${index}`);
    const longDetail = 'x'.repeat(500);
    const output = formatQueueOutput({
      status: 'success',
      summary: 'y'.repeat(5000),
      checks: [{ name: 'checks', status: 'fail', detail: longDetail }],
      prs: [],
      commits,
    });
    expect(output).toContain('(+5 more)');
    expect(output).not.toContain('commit-34');
    expect(output).toContain('commit-29');
    const summaryLine = output.split('\n')[2] ?? '';
    expect(summaryLine.length).toBeLessThanOrEqual(2_001);
    expect(output).toContain('x'.repeat(200));
    expect(output).not.toContain('x'.repeat(201));
  });
});

describe('reportToQueue', () => {
  it('folds the ReportContext workspace facts into the payload', async () => {
    const result = await reportToQueue(REPORT_CONTEXT, SUCCESS);
    expect(result.status).toBe('success');
    expect(result.output).toContain('`itsaplan/APP-456` (base `main`)');
    expect(result.output).toContain('- **Pushed**: yes');
  });
});
