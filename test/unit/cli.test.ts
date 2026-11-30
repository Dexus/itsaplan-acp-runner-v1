import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, spyOn } from 'bun:test';
import { main, type CliIo } from '../../src/cli.js';
import { Ledger } from '../../src/ledger/db.js';
import {
  createTempRepo,
  makeTempDir,
  writeTestConfig,
  buildTestConfig,
  writeJsonFile,
  type TempRepo,
} from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

interface Capture {
  io: CliIo;
  stdout(): string;
  stderr(): string;
}

function capture(cwd: string, env: Record<string, string | undefined> = {}): Capture {
  let out = '';
  let err = '';
  const stdout = {
    write(text: string): void {
      out += text;
    },
  };
  const stderr = {
    write(text: string): void {
      err += text;
    },
  };
  return {
    io: { stdout, stderr, cwd, env },
    stdout: () => out,
    stderr: () => err,
  };
}

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-cli-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('CLI', () => {
  it('--help lists commands and exits 0', async () => {
    const dir = await tempDir();
    const captureIo = capture(dir);
    const code = await main(['--help'], captureIo.io);
    expect(code).toBe(0);
    expect(captureIo.stdout()).toContain('Commands:');
    expect(captureIo.stdout()).toContain('branch');
    expect(captureIo.stdout()).toContain('doctor');
  });

  it('emits the JSON error envelope for an unknown command', async () => {
    const dir = await tempDir();
    const captureIo = capture(dir);
    const code = await main(['nope', '--json'], captureIo.io);
    expect(code).toBe(2);
    const envelope = JSON.parse(captureIo.stdout()) as { ok: boolean; error: { code: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe('usage');
  });

  it('init writes a template and refuses to overwrite without --force', async () => {
    const dir = await tempDir();
    const first = capture(dir);
    expect(await main(['init'], first.io)).toBe(0);
    const file = path.join(dir, 'itsaplan-acp.json');
    const text = await Bun.file(file).text();
    expect(text).toContain('"instances"');
    expect(text).toContain('itsaplan/{identifier}');

    const second = capture(dir);
    expect(await main(['init'], second.io)).toBe(1);
    expect(second.stderr()).toContain('refusing to overwrite');

    const forced = capture(dir);
    expect(await main(['init', '--force'], forced.io)).toBe(0);
    expect(forced.stdout()).toContain('overwrote');
  });

  it('init creates the config file with mode 0600', async () => {
    const dir = await tempDir();
    const file = path.join(dir, 'itsaplan-acp.json');
    const mode = async (): Promise<number> => (await Bun.file(file).stat()).mode & 0o777;

    expect(await main(['init'], capture(dir).io)).toBe(0);
    expect(await mode()).toBe(0o600);

    // An overwritten config is replaced, not rewritten in place: a looser
    // mode on the old file must not survive `--force`.
    await fs.chmod(file, 0o644);
    expect(await main(['init', '--force'], capture(dir).io)).toBe(0);
    expect(await mode()).toBe(0o600);
  });

  it('branch --print-path creates then reuses a worktree', async () => {
    const repo = await createTempRepo();
    cleanups.push(() => repo.cleanup());
    const dir = await tempDir();
    const configPath = await writeTestConfig(dir, {
      stateDir: path.join(dir, 'state'),
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: repo.path,
      apiKey: 'test-key',
    });

    const first = capture(dir);
    const firstCode = await main(['branch', 'APP-1', '--config', configPath, '--print-path'], first.io);
    expect(firstCode).toBe(0);
    const firstPath = first.stdout().trim();
    expect(firstPath).toBe(await fs.realpath(path.join(dir, 'worktrees', 'test', 'APP', 'APP-1')));
    expect((await Bun.file(firstPath).stat()).isDirectory()).toBe(true);
    expect(await repo.git(['show-ref', '--verify', 'refs/heads/itsaplan/APP-1'])).toContain('itsaplan/APP-1');

    const second = capture(dir);
    expect(await main(['branch', 'APP-1', '--config', configPath, '--print-path'], second.io)).toBe(0);
    expect(second.stdout().trim()).toBe(firstPath);
    const worktrees = await repo.git(['worktree', 'list', '--porcelain']);
    expect(worktrees.match(/^worktree /gm)).toHaveLength(2);
  });

  it('branch --json returns the workspace details', async () => {
    const repo = await createTempRepo();
    cleanups.push(() => repo.cleanup());
    const dir = await tempDir();
    const configPath = await writeTestConfig(dir, {
      stateDir: path.join(dir, 'state'),
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: repo.path,
      apiKey: 'test-key',
    });

    const captureIo = capture(dir);
    const code = await main(['branch', 'APP-2', '--config', configPath, '--json'], captureIo.io);
    expect(code).toBe(0);
    const envelope = JSON.parse(captureIo.stdout()) as {
      ok: boolean;
      result: { path: string; branch: string; created: boolean; dirty: boolean };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.result.branch).toBe('itsaplan/APP-2');
    expect(envelope.result.created).toBe(true);
    expect(envelope.result.dirty).toBe(false);
  });

  it('status --json reports ledger counts and a free lock', async () => {
    const repo = await createTempRepo();
    cleanups.push(() => repo.cleanup());
    const dir = await tempDir();
    const configPath = await writeTestConfig(dir, {
      stateDir: path.join(dir, 'state'),
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: repo.path,
      apiKey: 'test-key',
    });

    const captureIo = capture(dir);
    expect(await main(['status', '--config', configPath, '--json'], captureIo.io)).toBe(0);
    const envelope = JSON.parse(captureIo.stdout()) as {
      ok: boolean;
      result: { runs: Record<string, number>; lock: unknown; instances: unknown[] };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.result.runs).toMatchObject({ pending: 0, running: 0, success: 0 });
    expect(envelope.result.lock).toBeNull();
    expect(envelope.result.instances).toHaveLength(1);
  });

  it('status reports one line per configured agent with keys and last run', async () => {
    const repo = await createTempRepo();
    cleanups.push(() => repo.cleanup());
    const dir = await tempDir();
    const stateDir = path.join(dir, 'state');
    const raw = buildTestConfig({
      stateDir,
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: repo.path,
    });
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    instance['personalApiKey'] = 'board-key';
    instance['agents'] = [
      { name: 'claude-primary', preset: 'claude', apiKey: 'q-a' },
      { name: 'codex-reviewer', preset: 'codex', apiKey: 'q-b' },
    ];
    // The queue intake defaults on and both agents carry queue keys, so the
    // config is valid.
    const configPath = path.join(dir, 'itsaplan-acp.json');
    await writeJsonFile(configPath, raw);

    const captureIo = capture(dir);
    expect(await main(['status', '--config', configPath], captureIo.io)).toBe(0);
    const out = captureIo.stdout();
    expect(out).toContain('agent test/claude-primary: preset=claude apiKey=yes last-run=none');
    expect(out).toContain('agent test/codex-reviewer: preset=codex apiKey=yes last-run=none');

    // After a ledger run by one agent, only its line gains a last run.
    const ledger = new Ledger(path.join(stateDir, 'ledger.db'));
    ledger.createRun({
      id: 'run_x1',
      issueRef: 'test/APP:1',
      source: 'queue',
      trigger: 'queue',
      agent: 'codex-reviewer',
      attempt: 1,
      status: 'success',
    });
    // Same agent name in another instance: it must not show as this instance's last run.
    ledger.createRun({
      id: 'run_x2',
      issueRef: 'other/APP:9',
      source: 'queue',
      trigger: 'queue',
      agent: 'claude-primary',
      attempt: 1,
      status: 'success',
    });
    ledger.close();
    const second = capture(dir);
    expect(await main(['status', '--config', configPath, '--json'], second.io)).toBe(0);
    const envelope = JSON.parse(second.stdout()) as {
      result: { instances: Array<{ agents: Array<{ name: string; lastRun: { status: string } | null }> }> };
    };
    const agents = envelope.result.instances[0]!.agents;
    expect(agents.map((agent) => agent.name)).toEqual(['claude-primary', 'codex-reviewer']);
    expect(agents[0]!.lastRun).toBeNull();
    expect(agents[1]!.lastRun?.status).toBe('success');
  });

  it('run fails at startup when an enabled intake has no api key', async () => {
    const dir = await tempDir();
    // writeTestConfig enables all three intakes by default but only provides
    // the board key, so the queue intake must be a startup error.
    const configPath = await writeTestConfig(dir, {
      stateDir: path.join(dir, 'state'),
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: dir,
      apiKey: 'test-key',
    });
    const captureIo = capture(dir);
    const code = await main(['run', '--once', '--config', configPath, '--json'], captureIo.io);
    expect(code).toBe(1);
    const envelope = JSON.parse(captureIo.stdout()) as { ok: boolean; error: { code: string; message: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe('config');
    expect(envelope.error.message).toContain('queue');
    expect(envelope.error.message).toContain('apiKey');
    expect(envelope.error.message).toContain('claude');
  });

  it('run --once with every intake disabled completes with no work', async () => {
    const dir = await tempDir();
    const raw = buildTestConfig({
      stateDir: path.join(dir, 'state'),
      worktreeRoot: path.join(dir, 'worktrees'),
      repo: dir,
      apiKey: 'test-key',
    });
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    instance['intake'] = {
      queue: { enabled: false, concurrency: 1 },
      board: { enabled: false, columns: [], labels: [], intervalMs: 30_000 },
      chat: { enabled: false },
    };
    const configPath = path.join(dir, 'itsaplan-acp.json');
    await Bun.write(configPath, JSON.stringify(raw));
    const captureIo = capture(dir);
    const listeners = (): number[] => ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
    const before = listeners();
    const added = spyOn(process, 'on');
    const code = await main(['run', '--once', '--config', configPath, '--json'], captureIo.io);
    expect(code).toBe(0);
    // Taken down after the run.
    expect(added.mock.calls.map(([event]) => String(event))).toEqual(expect.arrayContaining(['SIGINT', 'SIGTERM']));
    added.mockRestore();
    expect(listeners()).toEqual(before);
    const envelope = JSON.parse(captureIo.stdout()) as {
      ok: boolean;
      result: { instances: Array<{ counts: { claimed: number; started: number } }> };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.result.instances[0]!.counts.claimed).toBe(0);
  });

  it('doctor --json without a config fails the config check but still emits checks', async () => {
    const dir = await tempDir();
    const captureIo = capture(dir, {});
    const missing = path.join(dir, 'missing.json');
    const code = await main(['doctor', '--config', missing, '--json'], captureIo.io);
    expect(code).toBe(1);
    const envelope = JSON.parse(captureIo.stdout()) as {
      ok: boolean;
      error: { code: string; details: { checks: Array<{ name: string; status: string }> } };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe('check_failed');
    const configCheck = envelope.error.details.checks.find((check) => check.name === 'config');
    expect(configCheck?.status).toBe('fail');
    const runtimeCheck = envelope.error.details.checks.find((check) => check.name === 'runtime');
    expect(runtimeCheck?.status).toBe('pass');
  });
});
