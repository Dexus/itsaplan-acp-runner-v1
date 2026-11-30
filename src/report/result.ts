import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { removeFile } from '../util/atomic.js';
import { AppError } from '../util/errors.js';
import { pathContains } from '../util/paths.js';
import type { PullRequestRef, RunCheck } from '../backends/types.js';
import type { ResultFile } from './types.js';

const STATUSES: readonly ResultFile['status'][] = ['success', 'failed'];
const CHECK_STATUSES: readonly RunCheck['status'][] = ['pass', 'fail', 'skip'];

/** A result file larger than this is rejected without being read. */
export const RESULT_FILE_MAX_BYTES = 1024 * 1024;

// Decoded the way the former utf8 string conversion did: a leading byte-order
// mark is kept (`ignoreBOM`), so such a file still fails to parse instead of being accepted.
const utf8 = new TextDecoder('utf-8', { ignoreBOM: true });

function fail(message: string): never {
  throw new AppError(message, { code: 'result_file', exitCode: 1 });
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    fail(`${where}: must be an object`);
  }
  return value as Record<string, unknown>;
}

function asStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) fail(`${where}: must be an array of strings`);
  return value.map((entry, index) => {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      fail(`${where}[${index}]: must be a non-empty string`);
    }
    return entry;
  });
}

function asCheck(value: unknown, where: string): RunCheck {
  const record = asRecord(value, where);
  const name = record.name;
  if (typeof name !== 'string' || name.trim().length === 0) fail(`${where}.name: must be a non-empty string`);
  const status = record.status;
  if (typeof status !== 'string' || !CHECK_STATUSES.includes(status as RunCheck['status'])) {
    fail(`${where}.status: must be one of ${CHECK_STATUSES.join(', ')}`);
  }
  const detail = record.detail;
  if (detail !== undefined && typeof detail !== 'string') fail(`${where}.detail: must be a string`);
  return detail === undefined ? { name, status: status as RunCheck['status'] } : { name, status: status as RunCheck['status'], detail };
}

function asPullRequest(value: unknown, where: string): PullRequestRef {
  const record = asRecord(value, where);
  const url = record.url;
  if (typeof url !== 'string' || url.trim().length === 0) fail(`${where}.url: must be a non-empty string`);
  const title = record.title;
  if (title !== undefined && typeof title !== 'string') fail(`${where}.title: must be a string`);
  return title === undefined ? { url } : { url, title };
}

/**
 * Validate and normalize the text of `.itsaplan/runs/<runId>.json` written by
 * an agent. Throws an `AppError` (code `result_file`) naming the bad field.
 */
export function parseResultFile(text: string): ResultFile {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    throw new AppError(`result file is not valid JSON: ${(error as Error).message}`, { code: 'result_file' });
  }
  const record = asRecord(raw, 'result file');

  const status = record.status;
  if (typeof status !== 'string' || !STATUSES.includes(status as ResultFile['status'])) {
    fail(`result file.status: must be one of ${STATUSES.join(', ')}`);
  }

  const summary = record.summary;
  if (typeof summary !== 'string') fail('result file.summary: must be a string');

  const checksRaw = record.checks;
  if (!Array.isArray(checksRaw)) fail('result file.checks: must be an array');
  const checks = checksRaw.map((entry, index) => asCheck(entry, `result file.checks[${index}]`));

  const prsRaw = record.prs;
  if (!Array.isArray(prsRaw)) fail('result file.prs: must be an array');
  const prs = prsRaw.map((entry, index) => asPullRequest(entry, `result file.prs[${index}]`));

  const commitsRaw = record.commits;
  if (!Array.isArray(commitsRaw)) fail('result file.commits: must be an array');
  const commits = asStringArray(commitsRaw, 'result file.commits');

  return { status: status as ResultFile['status'], summary, checks, prs, commits };
}

/**
 * Read and validate `.itsaplan/runs/<runId>.json` from disk. The file is
 * agent-written inside the worktree, so: the final component must not be a
 * symlink (`lstat`); the real path, including every parent directory, must
 * resolve inside the real worktree root; and the file is opened with
 * `O_NOFOLLOW` and read through the descriptor with the 1 MiB cap enforced on
 * the bytes actually read.
 */
export async function readResultFile(filePath: string, worktreeRoot: string): Promise<ResultFile> {
  const stat = await fs.lstat(filePath);
  if (stat.isSymbolicLink()) {
    fail(`result file is a symlink and will not be followed: ${filePath}`);
  }
  if (!stat.isFile()) {
    fail(`result file is not a regular file: ${filePath}`);
  }
  const realPath = await fs.realpath(filePath);
  if (!pathContains(await fs.realpath(worktreeRoot), realPath)) {
    fail(`result file resolves outside the worktree: ${filePath}`);
  }
  // shortcut: realpath and open are two calls, so a parent directory swapped
  // between them still escapes; closing that needs openat-style resolution.
  const handle = await fs.open(realPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) {
      fail(`result file is not a regular file: ${filePath}`);
    }
    // Read one byte past the cap so an oversized file is detected, not truncated.
    const buffer = new Uint8Array(RESULT_FILE_MAX_BYTES + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > RESULT_FILE_MAX_BYTES) {
        fail(`result file is larger than 1 MiB: ${filePath}`);
      }
    }
    return parseResultFile(utf8.decode(buffer.subarray(0, total)));
  } finally {
    await handle.close();
  }
}

/**
 * Delete a previous attempt's result file. The directory must resolve inside
 * the worktree first, otherwise a symlinked `.itsaplan` could make the runner
 * delete a file outside it; in that case nothing is removed.
 */
export async function removeResultFile(worktreeRoot: string, filePath: string): Promise<void> {
  const realDir = await fs.realpath(path.dirname(filePath)).catch(() => null);
  if (realDir === null || !pathContains(await fs.realpath(worktreeRoot), realDir)) return;
  await removeFile(filePath);
}
