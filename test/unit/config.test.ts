import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { configTemplate, findConfigFile, loadConfig } from '../../src/config/load.js';
import {
  expandHome,
  projectRef,
  sanitizeBranchName,
  sanitizePathSegment,
} from '../../src/config/schema.js';
import { buildTestConfig, makeTempDir, writeJsonFile } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-config-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function writeConfig(dir: string, raw: unknown, name = 'itsaplan-acp.json'): Promise<string> {
  const file = path.join(dir, name);
  await writeJsonFile(file, raw);
  return file;
}

function baseConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...buildTestConfig({ stateDir: '/tmp/state', repo: '/tmp/repo', worktreeRoot: '/tmp/worktrees' }),
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('applies documented defaults and expands home paths', async () => {
    const dir = await tempDir();
    const home = path.join(dir, 'home');
    const raw = {
      stateDir: '~/.itsaplan-acp',
      instances: [
        {
          name: 'work',
          url: 'https://itsaplan.example.com/',
          project: 'APP',
          repo: '~/src/app',
          apiKeys: { board: 'secret-board-key' },
        },
      ],
    };
    const file = await writeConfig(dir, raw);
    const config = await loadConfig(file, { home });

    expect(config.stateDir).toBe(path.join(home, '.itsaplan-acp'));
    expect(config.logLevel).toBe('info');
    expect(config.instances).toHaveLength(1);
    const instance = config.instances[0]!;
    expect(instance.url).toBe('https://itsaplan.example.com');
    expect(instance.repo).toBe(path.join(home, 'src/app'));
    expect(instance.workspace).toEqual({
      provider: 'git',
      branchTemplate: 'itsaplan/{identifier}',
      base: 'main',
      root: path.join(home, '.itsaplan-acp/worktrees'),
      sync: 'ff',
      push: 'on-success',
    });
    expect(instance.intake.queue).toEqual({ enabled: true, concurrency: 1 });
    expect(instance.intake.board.intervalMs).toBe(30_000);
    expect(instance.agent.preset).toBe('claude');
    expect(instance.execution.timeoutMs).toBe(1_800_000);
    expect(instance.permissions.mode).toBe('workspace');
  });

  it('interpolates ${VAR} in every string value and reports missing variables with the JSON path', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    instance.repo = '${REPO_DIR}';
    instance.apiKeys = { board: '${BOARD_KEY}' };
    const file = await writeConfig(dir, raw);

    const config = await loadConfig(file, { env: { REPO_DIR: '/srv/app', BOARD_KEY: 'key-123' } });
    expect(config.instances[0]!.repo).toBe('/srv/app');
    expect(config.instances[0]!.apiKeys.board).toBe('key-123');

    await expect(loadConfig(file, { env: { REPO_DIR: '/srv/app' } })).rejects.toThrow(
      /instances\[0\]\.apiKeys\.board: missing environment variable "BOARD_KEY"/,
    );
  });

  it('validates required fields and names the exact JSON path', async () => {
    const dir = await tempDir();
    const cases: Array<{ mutate: (instance: Record<string, unknown>) => void; pattern: RegExp }> = [
      {
        mutate: (instance) => delete instance.repo,
        pattern: /instances\[0\]\.repo: is required/,
      },
      {
        mutate: (instance) => {
          instance.url = 'ftp://example.com';
        },
        pattern: /instances\[0\]\.url: must be an http\(s\) URL/,
      },
      {
        mutate: (instance) => {
          instance.project = '';
        },
        pattern: /instances\[0\]\.project: must not be empty/,
      },
      {
        mutate: (instance) => {
          instance.apiKeys = {};
        },
        pattern: /instances\[0\]\.apiKeys: at least one of queue, board, chat is required/,
      },
      {
        mutate: (instance) => {
          instance.workspace = { provider: 'svn' };
        },
        pattern: /instances\[0\]\.workspace\.provider: must be one of "git", "orca"/,
      },
      {
        mutate: (instance) => {
          instance.execution = { provider: 'ssh' };
        },
        pattern: /instances\[0\]\.execution\.provider: must be one of "acp", "orca"/,
      },
      {
        mutate: (instance) => {
          instance.permissions = { mode: 'yolo' };
        },
        pattern: /instances\[0\]\.permissions\.mode: must be one of "workspace", "strict", "ask"/,
      },
      {
        mutate: (instance) => {
          instance.workspace = { branchTemplate: 'itsaplan/fixed' };
        },
        pattern: /instances\[0\]\.workspace\.branchTemplate: must include the \{identifier\} placeholder/,
      },
      {
        mutate: (instance) => {
          instance.agent = { preset: 'custom' };
        },
        pattern: /instances\[0\]\.agent\.command: is required when preset is "custom"/,
      },
    ];

    for (const { mutate, pattern } of cases) {
      const raw = baseConfig();
      mutate((raw.instances as Array<Record<string, unknown>>)[0]!);
      const file = await writeConfig(dir, raw);
      await expect(loadConfig(file, { env: {} })).rejects.toThrow(pattern);
    }
  });

  it('rejects duplicate instance names', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const first = (raw.instances as Array<Record<string, unknown>>)[0]!;
    raw.instances = [first, { ...first }];
    const file = await writeConfig(dir, raw);
    await expect(loadConfig(file, { env: {} })).rejects.toThrow(
      /instances\[1\]\.name: duplicate instance name "test"/,
    );
  });

  it('discovers ./itsaplan-acp.json and lets ITSAPLAN_ACP_CONFIG win', async () => {
    const cwd = await tempDir();
    const other = await tempDir();
    const cwdConfig = baseConfig();
    (cwdConfig.instances as Array<Record<string, unknown>>)[0]!.project = 'CWD';
    const otherConfig = baseConfig();
    (otherConfig.instances as Array<Record<string, unknown>>)[0]!.project = 'ENV';

    await writeJsonFile(path.join(cwd, 'itsaplan-acp.json'), cwdConfig);
    const envFile = await writeConfig(other, otherConfig);

    const discovered = await loadConfig(undefined, { cwd, env: {} });
    expect(discovered.instances[0]!.project).toBe('CWD');

    const fromEnv = await loadConfig(undefined, {
      cwd,
      env: { ITSAPLAN_ACP_CONFIG: envFile },
    });
    expect(fromEnv.instances[0]!.project).toBe('ENV');

    const location = await findConfigFile(undefined, { cwd, env: { ITSAPLAN_ACP_CONFIG: envFile } });
    expect(location?.source).toBe('env');
    expect(location?.path).toBe(envFile);
  });

  it('errors when an explicit config path does not exist', async () => {
    const dir = await tempDir();
    await expect(loadConfig(path.join(dir, 'missing.json'), { env: {} })).rejects.toThrow(
      /config file not found/,
    );
  });

  it('writes a template that loads once its environment variables exist', async () => {
    const dir = await tempDir();
    const file = await writeConfig(dir, JSON.parse(configTemplate()) as unknown, 'template.json');
    const config = await loadConfig(file, {
      env: { ITSAPLAN_API_KEY: 'chat-key', ITSAPLAN_QUEUE_KEY: 'queue-key' },
    });
    const instance = config.instances[0]!;
    expect(instance.agents).toHaveLength(1);
    expect(instance.agents[0]!.apiKeys.queue).toBe('queue-key');
    expect(instance.agents[0]!.apiKeys.chat).toBe('chat-key');
    // Delegation-first default: the board intake is off out of the box.
    expect(instance.intake.board.enabled).toBe(false);
  });

  it('parses an explicit agents array with per-agent keys and concurrency', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    delete instance['apiKeys'];
    instance['apiKeys'] = { board: 'board-key' };
    instance['agents'] = [
      {
        name: 'claude-primary',
        preset: 'claude',
        concurrency: 2,
        env: { FOO: 'a' },
        apiKeys: { queue: 'claude-queue', chat: 'claude-chat' },
      },
      { name: 'codex-reviewer', preset: 'codex', model: 'gpt-x', apiKeys: { queue: 'codex-queue' } },
    ];
    const file = await writeConfig(dir, raw);
    const config = await loadConfig(file, { env: {} });

    const parsed = config.instances[0]!;
    expect(parsed.agents).toHaveLength(2);
    const [primary, reviewer] = parsed.agents;
    expect(primary!.name).toBe('claude-primary');
    expect(primary!.preset).toBe('claude');
    expect(primary!.concurrency).toBe(2);
    expect(primary!.env).toEqual({ FOO: 'a' });
    expect(primary!.apiKeys).toEqual({ board: 'board-key', queue: 'claude-queue', chat: 'claude-chat' });
    expect(reviewer!.name).toBe('codex-reviewer');
    expect(reviewer!.model).toBe('gpt-x');
    // The codex agent inherits the instance board key and has no chat key.
    expect(reviewer!.apiKeys).toEqual({ board: 'board-key', queue: 'codex-queue' });
    // The derived single-agent view is the first entry.
    expect(parsed.agent.preset).toBe('claude');
  });

  it('golden: the single-agent shorthand parses to exactly one preset-named agent', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    instance['agent'] = { preset: 'codex' };
    instance['apiKeys'] = { queue: 'q', board: 'b', chat: 'c' };
    const file = await writeConfig(dir, raw);
    const config = await loadConfig(file, { env: {} });

    const parsed = config.instances[0]!;
    expect(parsed.agents).toHaveLength(1);
    const agent = parsed.agents[0]!;
    expect(agent.name).toBe('codex');
    expect(agent.preset).toBe('codex');
    expect(agent.apiKeys).toEqual({ queue: 'q', board: 'b', chat: 'c' });
    expect(agent.concurrency).toBeUndefined();
  });

  it('rejects agents and agent in the same instance', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    instance['agents'] = [{ name: 'a', preset: 'claude' }];
    const file = await writeConfig(dir, raw);
    await expect(loadConfig(file, { env: {} })).rejects.toThrow(
      /instances\[0\]\.agent: conflicts with "agents"/,
    );
  });

  it('rejects an empty agents array', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    instance['agents'] = [];
    const file = await writeConfig(dir, raw);
    await expect(loadConfig(file, { env: {} })).rejects.toThrow(
      /instances\[0\]\.agents: must contain at least one agent/,
    );
  });

  it('rejects duplicate agent names with the exact JSON path', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    delete instance['apiKeys'];
    instance['agents'] = [
      { name: 'twin', preset: 'claude', apiKeys: { queue: 'q1' } },
      { name: 'twin', preset: 'codex', apiKeys: { queue: 'q2' } },
    ];
    const file = await writeConfig(dir, raw);
    await expect(loadConfig(file, { env: {} })).rejects.toThrow(
      /instances\[0\]\.agents\[1\]\.name: duplicate agent name "twin"/,
    );
  });

  it('rejects an agent without a queue key when queue intake is enabled', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    delete instance['apiKeys'];
    // Queue intake is on by default; the second agent has no queue key
    // anywhere (its apiKeys carry only chat, and the instance has none).
    instance['agents'] = [
      { name: 'queued', preset: 'claude', apiKeys: { queue: 'q1' } },
      { name: 'chat-only', preset: 'claude', apiKeys: { chat: 'c1' } },
    ];
    const file = await writeConfig(dir, raw);
    await expect(loadConfig(file, { env: {} })).rejects.toThrow(
      /instances\[0\]\.agents\[1\]\.apiKeys\.queue: is required when intake\.queue\.enabled is true/,
    );
  });

  it('allows a queue-keyless agent when queue intake is disabled', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    delete instance['agent'];
    delete instance['apiKeys'];
    instance['intake'] = { queue: { enabled: false, concurrency: 1 } };
    instance['agents'] = [{ name: 'chat-only', preset: 'claude', apiKeys: { chat: 'c1' } }];
    const file = await writeConfig(dir, raw);
    const config = await loadConfig(file, { env: {} });
    expect(config.instances[0]!.agents[0]!.apiKeys.chat).toBe('c1');
  });

  it('parses intake.board.anyAssignee', async () => {
    const dir = await tempDir();
    const raw = baseConfig();
    const instance = (raw.instances as Array<Record<string, unknown>>)[0]!;
    instance['intake'] = { board: { enabled: true, anyAssignee: true } };
    const file = await writeConfig(dir, raw);
    const config = await loadConfig(file, { env: {} });
    expect(config.instances[0]!.intake.board.anyAssignee).toBe(true);
    // Omitted stays delegation-first.
    const rawTwo = baseConfig();
    (rawTwo.instances as Array<Record<string, unknown>>)[0]!['intake'] = { board: { enabled: true } };
    const fileTwo = await writeConfig(dir, rawTwo, 'second.json');
    const configTwo = await loadConfig(fileTwo, { env: {} });
    expect(configTwo.instances[0]!.intake.board.anyAssignee).toBeUndefined();
  });
});

describe('config helpers', () => {
  it('expands only leading home markers', () => {
    expect(expandHome('~', '/home/me')).toBe('/home/me');
    expect(expandHome('~/src/app', '/home/me')).toBe('/home/me/src/app');
    expect(expandHome('/absolute/~/path', '/home/me')).toBe('/absolute/~/path');
  });

  it('sanitizes branch names while preserving case', () => {
    expect(sanitizeBranchName('itsaplan/APP-1')).toBe('itsaplan/APP-1');
    expect(sanitizeBranchName('APP 1')).toBe('APP-1');
    expect(sanitizeBranchName('feature/Hello World')).toBe('feature/Hello-World');
    expect(sanitizeBranchName('a//b')).toBe('a/b');
    expect(sanitizeBranchName('--a--b--')).toBe('a-b');
    expect(sanitizeBranchName('APP-1.lock')).toBe('APP-1');
    expect(sanitizeBranchName('a..b')).toBe('a.b');
    const long = sanitizeBranchName(`feature/${'x'.repeat(200)}`);
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith('-')).toBe(false);
  });

  it('sanitizes path segments and builds project refs', () => {
    expect(sanitizePathSegment('APP/one')).toBe('APP-one');
    expect(sanitizePathSegment('')).toBe('unknown');
    expect(projectRef('work', 'APP')).toBe('work/APP');
  });
});
