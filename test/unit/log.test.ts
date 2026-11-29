import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { createLogger, createRotatingFileWriter, logFilePath, type LineWriter } from '../../src/util/log.js';
import { rejection } from '../fixtures/assertions.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-log-');
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Collect console writes so tests can assert on them too. */
function capture(): { lines: string[]; writer: LineWriter } {
  const lines: string[] = [];
  return { lines, writer: { write: (line: string): void => { lines.push(line); } } };
}

function read(p: string): Promise<string> {
  return fs.readFile(p, 'utf8').catch(() => '');
}

describe('rotating log file', () => {
  it('rotates by size and keeps exactly maxFiles files', async () => {
    const dir = await tempDir();
    const filePath = path.join(dir, 'runner.log');
    const writer = createRotatingFileWriter({ filePath, maxBytes: 120, maxFiles: 5 });

    // ~60 bytes per line; 20 lines rotate several times.
    for (let index = 0; index < 20; index += 1) {
      writer.write(`line ${index} ${'x'.repeat(40)}\n`);
    }
    writer.close();

    const active = await fs.readFile(filePath, 'utf8');
    expect(active).toContain('line 19');
    for (let index = 1; index <= 4; index += 1) {
      const text = await read(`${filePath}.${index}`);
      expect(text.length).toBeGreaterThan(0);
    }
    expect(await read(`${filePath}.5`)).toBe('');
    expect(await rejection(fs.stat(`${filePath}.5`))).toMatchObject({ code: 'ENOENT' });
  });

  it('redacts a known API key, bearer tokens, and ${VAR} placeholders from the file', async () => {
    const dir = await tempDir();
    const filePath = logFilePath(dir);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const file = createRotatingFileWriter({ filePath });
    const console_ = capture();
    const knownKey = 'sk-live-abcdef1234567890';
    const logger = createLogger({
      level: 'debug',
      secrets: [knownKey],
      machine: 'runner-test-machine',
      stream: {
        write: (line: string): void => {
          console_.writer.write(line);
          file.write(line);
        },
      },
    });

    logger.info('claim failed', {
      url: `http://server/agent-runs/claim?key=${knownKey}`,
      header: 'Authorization: Bearer tok_verysecretvalue123',
      template: 'resolved from ${ITSAPLAN_QUEUE_KEY}',
    });
    logger.error(new Error(`request rejected with key ${knownKey}`).message);
    file.close();

    const fileText = await read(filePath);
    for (const output of [fileText, console_.lines.join('\n')]) {
      expect(output).not.toContain(knownKey);
      expect(output).not.toContain('tok_verysecretvalue123');
      expect(output).not.toContain('${ITSAPLAN_QUEUE_KEY}');
      expect(output).toContain('[REDACTED]');
    }
    expect(fileText).toContain('machine=runner-test-machine');
  });

  it('survives an unwritable log path without throwing', () => {
    const writer = createRotatingFileWriter({
      filePath: path.join('/definitely/not/a/real/path', 'runner.log'),
    });
    expect(() => writer.write('dropped\n')).not.toThrow();
    writer.close();
  });
});
