import { promises as fs } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/util/errors.js';
import { parseResultFile, readResultFile } from '../../src/report/result.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const VALID = {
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
    expect(await readResultFile(file)).toEqual(VALID);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('rejects a missing file', async () => {
    await expect(readResultFile('/nonexistent/itsaplan/run.json')).rejects.toThrow();
  });
});
