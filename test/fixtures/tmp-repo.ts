import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface TempRepo {
  path: string;
  git(args: string[]): Promise<string>;
  write(relativePath: string, content: string): Promise<void>;
  commit(relativePath: string, content: string, message: string): Promise<string>;
  cleanup(): Promise<void>;
}

const GIT_IDENTITY = [
  '-c',
  'user.name=Itsaplan Test',
  '-c',
  'user.email=itsaplan-test@example.com',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'tag.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
];

function gitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  };
}

export function runGit(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GIT_IDENTITY, ...args],
      { cwd, encoding: 'utf8', env: gitEnv(), maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(`git ${args.join(' ')} failed: ${stderr || error.message}`));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

export async function makeTempDir(prefix = 'itsaplan-test-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function createTempRepo(prefix = 'itsaplan-repo-'): Promise<TempRepo> {
  const repoPath = await makeTempDir(prefix);
  const git = (args: string[]): Promise<string> => runGit(repoPath, args);
  await git(['init', '-b', 'main']);
  await fs.writeFile(path.join(repoPath, 'README.md'), '# temp repo\n', 'utf8');
  await git(['add', '.']);
  await git(['commit', '-m', 'initial']);

  return {
    path: repoPath,
    git,
    async write(relativePath, content) {
      const target = path.join(repoPath, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
    },
    async commit(relativePath, content, message) {
      const target = path.join(repoPath, relativePath);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
      await git(['add', relativePath]);
      await git(['commit', '-m', message]);
      return git(['rev-parse', 'HEAD']);
    },
    async cleanup() {
      await fs.rm(repoPath, { recursive: true, force: true });
    },
  };
}

export async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

export interface TestConfigOptions {
  stateDir?: string;
  worktreeRoot?: string;
  repo?: string;
  base?: string;
  branchTemplate?: string;
  url?: string;
  apiKey?: string;
  name?: string;
  project?: string;
}

export function buildTestConfig(options: TestConfigOptions): Record<string, unknown> {
  const stateDir = options.stateDir ?? path.join(os.tmpdir(), 'itsaplan-state');
  return {
    stateDir,
    logLevel: 'error',
    instances: [
      {
        name: options.name ?? 'test',
        url: options.url ?? 'http://127.0.0.1:9',
        project: options.project ?? 'APP',
        repo: options.repo ?? '/tmp/repo',
        apiKeys: { board: options.apiKey ?? 'test-key' },
        agent: { preset: 'claude' },
        workspace: {
          provider: 'git',
          branchTemplate: options.branchTemplate ?? 'itsaplan/{identifier}',
          base: options.base ?? 'main',
          root: options.worktreeRoot ?? path.join(stateDir, 'worktrees'),
          sync: 'ff',
          push: 'never',
        },
        execution: { provider: 'acp', timeoutMs: 30_000 },
        permissions: { mode: 'workspace' },
        reporting: { queue: false, board: { comment: true, moveTo: null }, chat: false },
      },
    ],
  };
}

export async function writeTestConfig(dir: string, options: TestConfigOptions): Promise<string> {
  const file = path.join(dir, 'itsaplan-acp.json');
  await writeJsonFile(file, buildTestConfig(options));
  return file;
}
