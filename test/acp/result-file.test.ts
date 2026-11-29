import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import type { ResultFile } from '../../src/report/types.js';
import { AppError } from '../../src/util/errors.js';
import {
  parseResultFile,
  readResultFile,
  removeResultFile,
  RESULT_FILE_MAX_BYTES,
} from '../../src/report/result.js';
import { thrown } from '../fixtures/assertions.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const VALID: ResultFile = {
  status: 'success',
  summary: 'did the thing',
  checks: [{ name: 'tests', status: 'pass', detail: 'pnpm test' }],
  prs: [{ url: 'https://example.com/pr/1', title: 'PR 1' }],
  commits: ['abc123'],
};

describe('parseResultFile', () => {
  it('parses a well-formed result file', () => {
    const result = parseResultFile(JSON.stringify(VALID));
    expect(result).toEqual(VALID);
  });

  it('accepts a minimal result file', () => {
    const result = parseResultFile('{"status":"failed","summary":"nope","checks":[],"prs":[],"commits":[]}');
    expect(result.status).toBe('failed');
    expect(result.checks).toEqual([]);
  });

  it('rejects invalid JSON', () => {
    expect(() => parseResultFile('not json')).toThrow(AppError);
  });

  it('rejects unknown statuses', () => {
    expect(() => parseResultFile('{"status":"weird","summary":"","checks":[],"prs":[],"commits":[]}')).toThrow(
      /status/,
    );
  });

  it('rejects malformed checks and prs', () => {
    expect(() => parseResultFile('{"status":"success","summary":"","checks":[{"name":"x","status":"maybe"}],"prs":[],"commits":[]}')).toThrow(
      /checks\[0\].status/,
    );
    expect(() => parseResultFile('{"status":"success","summary":"","checks":[],"prs":[{"title":"no url"}],"commits":[]}')).toThrow(
      /prs\[0\].url/,
    );
  });

  it('rejects non-string commits', () => {
    expect(() => parseResultFile('{"status":"success","summary":"","checks":[],"prs":[],"commits":[42]}')).toThrow(
      /commits\[0\]/,
    );
  });
});

describe('readResultFile', () => {
  it('reads and validates from disk', async () => {
    const dir = await makeTempDir('itsaplan-result-');
    const file = path.join(dir, 'run.json');
    await fs.writeFile(file, JSON.stringify(VALID), 'utf8');
    expect(await readResultFile(file, dir)).toEqual(VALID);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a missing file', async () => {
    expect(await thrown(readResultFile('/nonexistent/itsaplan/run.json', '/nonexistent'))).toThrow();
  });

  it('rejects a symlink instead of following it', async () => {
    const dir = await makeTempDir('itsaplan-result-');
    const target = path.join(dir, 'real.json');
    const link = path.join(dir, 'link.json');
    await fs.writeFile(target, JSON.stringify(VALID), 'utf8');
    await fs.symlink(target, link);
    expect(await thrown(readResultFile(link, dir))).toThrow(/symlink/);
    // The target itself still reads normally.
    expect(await readResultFile(target, dir)).toEqual(VALID);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a file reached through a symlinked parent directory outside the worktree', async () => {
    const root = await makeTempDir('itsaplan-result-');
    const outside = await makeTempDir('itsaplan-result-outside-');
    await fs.writeFile(path.join(outside, 'run.json'), JSON.stringify(VALID), 'utf8');
    // `.itsaplan` inside the worktree points at a directory outside it.
    await fs.symlink(outside, path.join(root, '.itsaplan'));
    const viaParent = path.join(root, '.itsaplan', 'run.json');
    expect(await thrown(readResultFile(viaParent, root))).toThrow(/outside the worktree/);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('removes a stale result file only when its directory is inside the worktree', async () => {
    const root = await makeTempDir('itsaplan-result-');
    const outside = await makeTempDir('itsaplan-result-outside-');
    const outsideFile = path.join(outside, 'run.json');
    await fs.writeFile(outsideFile, JSON.stringify(VALID), 'utf8');
    await fs.symlink(outside, path.join(root, '.itsaplan'));
    await removeResultFile(root, path.join(root, '.itsaplan', 'run.json'));
    // The escaping directory link must not let the retry cleanup delete outside the worktree.
    expect(await fs.stat(outsideFile).then(() => true, () => false)).toBe(true);
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('rejects a file over 1 MiB without reading it', async () => {
    const dir = await makeTempDir('itsaplan-result-');
    const file = path.join(dir, 'big.json');
    await fs.writeFile(file, `x`.repeat(RESULT_FILE_MAX_BYTES + 1), 'utf8');
    expect(await thrown(readResultFile(file, dir))).toThrow(/1 MiB/);
    await fs.rm(dir, { recursive: true, force: true });
  });
});
