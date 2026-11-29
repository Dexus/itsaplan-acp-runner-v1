import { spawn } from 'node:child_process';

export interface GitOptions {
  signal?: AbortSignal;
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  env?: NodeJS.ProcessEnv;
}

export interface GitRawResult {
  stdout: string;
  stderr: string;
  code: number;
}

/** A failed git invocation. `command` includes the arguments, `stderr` is raw. */
export class GitError extends Error {
  readonly command: string;
  readonly args: string[];
  readonly stderr: string;
  readonly stdout: string;
  readonly code: number | null;

  constructor(args: string[], result: { code: number | null; stdout: string; stderr: string }, message: string) {
    super(message);
    this.name = 'GitError';
    this.args = [...args];
    this.command = ['git', ...args].join(' ');
    this.stdout = result.stdout;
    this.stderr = result.stderr;
    this.code = result.code;
  }
}

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    ...extra,
  };
}

/** Run git and return the raw result; never rejects for a non-zero exit. */
export function gitTry(args: string[], options: GitOptions = {}): Promise<GitRawResult> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const child = spawn('git', args, {
      cwd: options.cwd,
      env: gitEnv(options.env),
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let failure = '';
    // Kill the git process group too: fetch/push can leave a transport child holding pipes.
    const abort = (): void => {
      failure ||= 'git aborted';
      if (process.platform !== 'win32' && child.pid !== undefined) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      } else {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      failure = 'git timed out';
      abort();
    }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const maxBuffer = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
    for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]] as const) {
      let bytes = 0;
      stream.setEncoding('utf8');
      stream.on('data', (chunk: string) => {
        bytes += Buffer.byteLength(chunk);
        if (bytes > maxBuffer) {
          failure = `git ${name} maxBuffer exceeded`;
          abort();
        } else if (name === 'stdout') stdout += chunk;
        else stderr += chunk;
      });
    }
    child.on('error', (error) => { failure = error.message; });
    child.on('close', (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      resolve({ stdout, stderr: stderr || failure, code: failure ? (code || 1) : (code ?? 1) });
    });
    options.signal?.addEventListener('abort', abort, { once: true });
  });
}

/** Run git, trimming surrounding whitespace, and throw GitError on failure. */
export async function git(args: string[], options: GitOptions = {}): Promise<string> {
  const result = await gitTry(args, options);
  if (result.code !== 0) {
    throw new GitError(
      args,
      result,
      `git ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim() || 'no stderr'}`,
    );
  }
  return result.stdout.trim();
}

/** Run git and return stdout with only trailing newlines removed. */
export async function gitPreserveLeading(args: string[], options: GitOptions = {}): Promise<string> {
  const result = await gitTry(args, options);
  if (result.code !== 0) {
    throw new GitError(
      args,
      result,
      `git ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim() || 'no stderr'}`,
    );
  }
  return result.stdout.replace(/\n+$/, '');
}

export interface WorktreeInfo {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
}

/** Parse `git worktree list --porcelain`. */
export function parseWorktreePorcelain(output: string): WorktreeInfo[] {
  const worktrees: WorktreeInfo[] = [];
  let current: Partial<WorktreeInfo> | null = null;

  const flush = (): void => {
    if (!current?.path) return;
    worktrees.push({
      path: current.path,
      head: current.head ?? null,
      branch: current.branch ?? null,
      bare: current.bare ?? false,
      detached: current.detached ?? false,
      locked: current.locked ?? false,
      prunable: current.prunable ?? false,
    });
    current = null;
  };

  for (const rawLine of output.split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.length === 0) {
      flush();
      continue;
    }
    const separator = line.indexOf(' ');
    const key = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1);
    if (key === 'worktree') {
      flush();
      current = { path: value };
    } else if (!current) {
      continue;
    } else if (key === 'HEAD') {
      current.head = value;
    } else if (key === 'branch') {
      current.branch = value.startsWith('refs/heads/') ? value.slice('refs/heads/'.length) : value;
    } else if (key === 'bare') {
      current.bare = true;
    } else if (key === 'detached') {
      current.detached = true;
    } else if (key === 'locked') {
      current.locked = true;
    } else if (key === 'prunable') {
      current.prunable = true;
    }
  }
  flush();
  return worktrees;
}

export async function revParse(ref: string, cwd: string, options: GitOptions = {}): Promise<string | null> {
  const result = await gitTry(['rev-parse', '--verify', '--quiet', ref], { ...options, cwd });
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  return value.length > 0 ? value : null;
}

export async function branchExists(branch: string, cwd: string, options: GitOptions = {}): Promise<boolean> {
  const result = await gitTry(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { ...options, cwd });
  return result.code === 0;
}

export async function worktreeList(cwd: string, options: GitOptions = {}): Promise<WorktreeInfo[]> {
  const output = await gitPreserveLeading(['worktree', 'list', '--porcelain'], { ...options, cwd });
  return parseWorktreePorcelain(output);
}

export async function worktreeAdd(path: string, branch: string, cwd: string, options: GitOptions = {}): Promise<void> {
  await git(['worktree', 'add', path, branch], { ...options, cwd });
}

export async function worktreeAddNew(
  path: string,
  branch: string,
  base: string,
  cwd: string,
  options: GitOptions = {},
): Promise<void> {
  await git(['worktree', 'add', '-b', branch, path, base], { ...options, cwd });
}

/** `git status --porcelain` preserving the leading status column of line one. */
export async function statusPorcelain(cwd: string, options: GitOptions = {}): Promise<string> {
  return gitPreserveLeading(['status', '--porcelain'], { ...options, cwd });
}

/**
 * `git status --porcelain --ignored`: like `statusPorcelain` but also lists
 * ignored files as `!!` entries. `git worktree remove` deletes ignored
 * files, so gc checks this before removing a worktree.
 */
export async function statusPorcelainIgnored(cwd: string, options: GitOptions = {}): Promise<string> {
  return gitPreserveLeading(['status', '--porcelain', '--ignored'], { ...options, cwd });
}

export async function logOneline(
  range: string,
  cwd: string,
  limit = 30,
  options: GitOptions = {},
): Promise<string[]> {
  const output = await git(['log', '--oneline', '-n', String(limit), range], { ...options, cwd });
  return output.length === 0 ? [] : output.split('\n').filter((line) => line.length > 0);
}

export async function diffStat(range: string, cwd: string, options: GitOptions = {}): Promise<string> {
  return git(['diff', '--stat', range], { ...options, cwd });
}

export async function commitsBetween(
  base: string,
  branch: string,
  cwd: string,
  options: GitOptions = {},
): Promise<string[]> {
  const output = await git(['rev-list', `${base}..${branch}`], { ...options, cwd });
  return output.length === 0 ? [] : output.split('\n').filter((line) => line.length > 0);
}

export async function currentBranch(cwd: string, options: GitOptions = {}): Promise<string | null> {
  const result = await gitTry(['rev-parse', '--abbrev-ref', 'HEAD'], { ...options, cwd });
  if (result.code !== 0) return null;
  const value = result.stdout.trim();
  return value.length === 0 || value === 'HEAD' ? null : value;
}

export async function remoteExists(remote: string, cwd: string, options: GitOptions = {}): Promise<boolean> {
  const result = await gitTry(['remote', 'get-url', remote], { ...options, cwd });
  return result.code === 0;
}

export async function fetchBranch(
  remote: string,
  branch: string,
  cwd: string,
  options: GitOptions = {},
): Promise<void> {
  await git(['fetch', '--no-tags', remote, branch], { ...options, cwd, timeoutMs: options.timeoutMs ?? 120_000 });
}

export async function isAncestor(
  ancestor: string,
  descendant: string,
  cwd: string,
  options: GitOptions = {},
): Promise<boolean> {
  const result = await gitTry(['merge-base', '--is-ancestor', ancestor, descendant], { ...options, cwd });
  if (result.code === 0) return true;
  if (result.code === 1) return false;
  throw new GitError(
    ['merge-base', '--is-ancestor', ancestor, descendant],
    result,
    `git merge-base --is-ancestor failed (exit ${result.code}): ${result.stderr.trim() || 'no stderr'}`,
  );
}

/** Push a branch without force. Callers apply the push policy. */
export async function pushBranch(
  branch: string,
  cwd: string,
  remote = 'origin',
  options: GitOptions = {},
): Promise<void> {
  await git(['push', remote, branch], { ...options, cwd, timeoutMs: options.timeoutMs ?? 120_000 });
}

export async function headSha(cwd: string, options: GitOptions = {}): Promise<string | null> {
  return revParse('HEAD', cwd, options);
}

export interface AheadBehind {
  ahead: number;
  behind: number;
}

/** Counts relative to `base`: behind = base-only commits, ahead = branch-only commits. */
export async function aheadBehind(base: string, branch: string, cwd: string, options: GitOptions = {}): Promise<AheadBehind> {
  const output = await git(['rev-list', '--left-right', '--count', `${base}...${branch}`], { ...options, cwd });
  const parts = output.split(/\s+/).filter((part) => part.length > 0);
  const behind = Number(parts[0] ?? 0);
  const ahead = Number(parts[1] ?? 0);
  return {
    ahead: Number.isFinite(ahead) ? ahead : 0,
    behind: Number.isFinite(behind) ? behind : 0,
  };
}

/** True when the path is inside a git work tree. */
export async function isInsideWorkTree(cwd: string, options: GitOptions = {}): Promise<boolean> {
  const result = await gitTry(['rev-parse', '--is-inside-work-tree'], { ...options, cwd });
  return result.code === 0 && result.stdout.trim() === 'true';
}
