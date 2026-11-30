import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { main, type CliIo } from '../../src/cli.js';
import { runtimeCheck } from '../../src/commands/doctor.js';
import { TrackerClient } from '../../src/tracker/client.js';
import { buildTestConfig, makeTempDir, writeJsonFile, type TestConfigOptions } from '../fixtures/tmp-repo.js';
import { startFakeServer, type FakeColumn, type FakeItsaplanServer } from '../board/server.js';
import { FakeItsaplanServer as E2eFakeItsaplanServer } from '../e2e/server.js';

const cleanups: Array<() => Promise<void>> = [];
const servers: FakeItsaplanServer[] = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  await Promise.all(servers.splice(0).map((server) => server.stop()));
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
  return { io: { stdout, stderr, cwd, env }, stdout: () => out, stderr: () => err };
}

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-doctor-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

interface DoctorEnvelope {
  ok: boolean;
  result?: { checks: Array<{ name: string; status: string; detail?: string }> };
  error?: { details: { checks: Array<{ name: string; status: string; detail?: string }> } };
}

function checksOf(envelope: DoctorEnvelope): Array<{ name: string; status: string; detail?: string }> {
  return envelope.result?.checks ?? envelope.error?.details.checks ?? [];
}

async function runDoctor(configPath: string): Promise<DoctorEnvelope> {
  const run = capture(path.dirname(configPath));
  await main(['doctor', '--config', configPath, '--json'], run.io);
  return JSON.parse(run.stdout()) as DoctorEnvelope;
}

async function writeConfig(dir: string, options: TestConfigOptions): Promise<string> {
  const file = path.join(dir, 'itsaplan-acp.json');
  await writeJsonFile(file, buildTestConfig(options));
  return file;
}

const COLUMNS: FakeColumn[] = [{ id: 1, name: 'Todo', stateType: 'start' }];

describe('doctor runtime check', () => {
  it.each([
    ['1.3.14', 'fail', 'bun 1.3.14 (need >= 1.4.3)'],
    ['1.4.2', 'fail', 'bun 1.4.2 (need >= 1.4.3)'],
    ['1.4.3', 'pass', 'bun 1.4.3'],
    ['1.5.0', 'pass', 'bun 1.5.0'],
  ] as const)('on Bun %s: %s', (version, status, detail) => {
    expect(runtimeCheck(version)).toEqual({ name: 'runtime', status, detail });
  });

  it('matches engines in package.json', async () => {
    const { engines } = await Bun.file(path.join(import.meta.dir, '../../package.json')).json();
    expect(engines.bun).toBe('>=1.4.3');
  });
});

describe('doctor hardening checks', () => {
  it('warns when the state dir is not 0700 and the config is not 0600', async () => {
    const dir = await tempDir();
    const stateDir = path.join(dir, 'state');
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo, { recursive: true });
    const configPath = await writeConfig(dir, { stateDir, repo });

    await fs.mkdir(stateDir, { recursive: true });
    await fs.chmod(stateDir, 0o755);
    await fs.chmod(configPath, 0o644);

    const envelope = await runDoctor(configPath);
    const stateCheck = checksOf(envelope).find((check) => check.name === 'state-dir-permissions');
    expect(stateCheck?.status).toBe('warn');
    expect(stateCheck?.detail).toContain('0700');
    const configCheck = checksOf(envelope).find((check) => check.name === 'config-permissions');
    expect(configCheck?.status).toBe('warn');
    expect(configCheck?.detail).toContain('0600');

    // Tight modes clear both warnings.
    await fs.chmod(stateDir, 0o700);
    await fs.chmod(configPath, 0o600);
    const tight = await runDoctor(configPath);
    expect(checksOf(tight).find((check) => check.name === 'state-dir-permissions')?.status).toBe('pass');
    expect(checksOf(tight).find((check) => check.name === 'config-permissions')?.status).toBe('pass');
  });

  it('warns when board run markers show another machine on the same project', async () => {
    const dir = await tempDir();
    const server = await startFakeServer({
      columns: COLUMNS,
      issues: [{ id: 7, identifier: 'APP-7', columnId: 1 }],
    });
    servers.push(server);
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo, { recursive: true });

    // A foreign machine left a run marker on the board issue.
    const client = new TrackerClient({ baseUrl: server.url, apiKey: server.apiKey });
    await client.post(
      '/issues/7/comments',
      {
        body:
          '<!-- itsaplan-acp:run id=run_x agent=claude status=success branch=itsaplan/APP-7 commits= machine=other-box -->\n\ndone',
      },
    );

    const configPath = await writeConfig(dir, {
      stateDir: path.join(dir, 'state'),
      repo,
      url: server.url,
      apiKey: server.apiKey,
    });
    const raw = (await Bun.file(configPath).json()) as Record<string, unknown>;
    const instance = (raw['instances'] as Array<Record<string, unknown>>)[0]!;
    instance['machine'] = 'local-box';
    (instance['intake'] as Record<string, unknown>) = {
      queue: { enabled: false, concurrency: 1 },
      board: { enabled: true, columns: ['Todo'], labels: [], intervalMs: 30000 },
      chat: { enabled: false },
    };
    await Bun.write(configPath, `${JSON.stringify(raw, null, 2)}\n`);

    const envelope = await runDoctor(configPath);
    const boardCheck = checksOf(envelope).find((check) => check.name === 'board-machines:test');
    expect(boardCheck?.status).toBe('warn');
    expect(boardCheck?.detail).toContain('other-box');
    expect(boardCheck?.detail).toContain('exactly one board scanner');

    // A marker from the local machine itself is fine.
    await client.post(
      '/issues/7/comments',
      {
        body:
          '<!-- itsaplan-acp:run id=run_y agent=claude status=success branch=itsaplan/APP-7 commits= machine=local-box -->',
      },
    );
    // The local run's doctor still warns about the other machine's marker,
    // but a project with only local markers passes.
    const cleanServer = await startFakeServer({
      columns: COLUMNS,
      issues: [{ id: 8, identifier: 'APP-8', columnId: 1 }],
    });
    servers.push(cleanServer);
    const cleanClient = new TrackerClient({ baseUrl: cleanServer.url, apiKey: cleanServer.apiKey });
    await cleanClient.post(
      '/issues/8/comments',
      {
        body: '<!-- itsaplan-acp:run id=run_z agent=claude status=success branch=itsaplan/APP-8 commits= machine=local-box -->',
      },
    );
    const cleanConfig = await writeConfig(dir, {
      stateDir: path.join(dir, 'state2'),
      repo,
      url: cleanServer.url,
      apiKey: cleanServer.apiKey,
    });
    const cleanRaw = (await Bun.file(cleanConfig).json()) as Record<string, unknown>;
    const cleanInstance = (cleanRaw['instances'] as Array<Record<string, unknown>>)[0]!;
    cleanInstance['machine'] = 'local-box';
    (cleanInstance['intake'] as Record<string, unknown>) = {
      queue: { enabled: false, concurrency: 1 },
      board: { enabled: true, columns: ['Todo'], labels: [], intervalMs: 30000 },
      chat: { enabled: false },
    };
    await Bun.write(cleanConfig, `${JSON.stringify(cleanRaw, null, 2)}\n`);
    const cleanEnvelope = await runDoctor(cleanConfig);
    const cleanCheck = checksOf(cleanEnvelope).find((check) => check.name === 'board-machines:test');
    expect(cleanCheck?.status).toBe('pass');
  });

  it('fails the board-columns check on a typo and passes on a real name', async () => {
    const dir = await tempDir();
    const server = await startFakeServer({
      columns: COLUMNS,
      issues: [{ id: 7, identifier: 'APP-7', columnId: 1 }],
    });
    servers.push(server);
    const repo = path.join(dir, 'repo');
    await fs.mkdir(repo, { recursive: true });

    async function boardConfigPath(columns: string[]): Promise<string> {
      const configPath = await writeConfig(dir, {
        stateDir: path.join(dir, `state-${columns.join('-') || 'none'}`),
        repo,
        url: server.url,
        apiKey: server.apiKey,
      });
      const raw = (await Bun.file(configPath).json()) as Record<string, unknown>;
      const instance = (raw['instances'] as Array<Record<string, unknown>>)[0]!;
      (instance['intake'] as Record<string, unknown>) = {
        queue: { enabled: false, concurrency: 1 },
        board: { enabled: true, columns, labels: [], intervalMs: 30000 },
        chat: { enabled: false },
      };
      await Bun.write(configPath, `${JSON.stringify(raw, null, 2)}\n`);
      return configPath;
    }

    // A typo'd column name fails the check and names both sides.
    const typoPath = await boardConfigPath(['Todo', 'In Revew']);
    const typoEnvelope = await runDoctor(typoPath);
    expect(typoEnvelope.ok).toBe(false);
    const typoCheck = checksOf(typoEnvelope).find((check) => check.name === 'board-columns:test');
    expect(typoCheck?.status).toBe('fail');
    expect(typoCheck?.detail).toContain('In Revew');
    expect(typoCheck?.detail).toContain('Todo');

    // The real column names pass, and empty columns pass too (delegation
    // reads them as "every open column").
    const okPath = await boardConfigPath(['Todo']);
    const okEnvelope = await runDoctor(okPath);
    const okCheck = checksOf(okEnvelope).find((check) => check.name === 'board-columns:test');
    expect(okCheck?.status).toBe('pass');
    expect(okCheck?.detail).toContain('Todo');

    const emptyPath = await boardConfigPath([]);
    const emptyEnvelope = await runDoctor(emptyPath);
    const emptyCheck = checksOf(emptyEnvelope).find((check) => check.name === 'board-columns:test');
    expect(emptyCheck?.status).toBe('pass');
    expect(emptyCheck?.detail).toContain('every open column');
  });

  it('runs one /me check per agent key and names the resolved user', async () => {    // The e2e fake server resolves /me per api key, like real external keys.
    const server = new E2eFakeItsaplanServer();
    await server.start();
    server.meByKey.set('q-a', { id: 'user-a', name: 'Agent A' });
    server.meByKey.set('q-b', { id: 'user-b', name: 'Agent B' });

    const dir = await tempDir();
    const raw = buildTestConfig({
      stateDir: path.join(dir, 'state'),
      repo: path.join(dir, 'repo'),
      url: server.baseUrl,
    });
    const instance = (raw['instances'] as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    instance['personalApiKey'] = 'board-key';
    instance['agents'] = [
      { name: 'claude-primary', preset: 'claude', apiKey: 'q-a' },
      { name: 'codex-reviewer', preset: 'codex', apiKey: 'q-b' },
    ];
    instance['intake'] = {
      queue: { enabled: true, concurrency: 1 },
      board: { enabled: false, columns: [], labels: [], intervalMs: 30_000 },
      chat: { enabled: false },
    };
    const configPath = path.join(dir, 'itsaplan-acp.json');
    await writeJsonFile(configPath, raw);

    try {
      const envelope = await runDoctor(configPath);
      const checks = checksOf(envelope);
      const queueA = checks.find((check) => check.name === 'api:test:claude-primary');
      expect(queueA?.status).toBe('pass');
      expect(queueA?.detail).toContain('Agent A');
      expect(queueA?.detail).toContain('user-a');
      const chatA = checks.find((check) => check.name === 'api:test:claude-primary');
      expect(chatA?.status).toBe('pass');
      const queueB = checks.find((check) => check.name === 'api:test:codex-reviewer');
      expect(queueB?.status).toBe('pass');
      expect(queueB?.detail).toContain('user-b');
      // The codex agent has no chat key: no check for it.
      expect(checks.find((check) => check.name === 'api:test:codex-reviewer:chat')).toBeUndefined();
      // The instance-level board key keeps its own check.
      expect(checks.find((check) => check.name === 'api:test:personal')?.status).toBe('pass');
    } finally {
      await server.stop();
    }
  });
});
