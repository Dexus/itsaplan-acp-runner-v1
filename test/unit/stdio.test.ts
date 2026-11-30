import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const CLI = path.resolve(import.meta.dir, '../../src/cli.ts');
const LOG = path.resolve(import.meta.dir, '../../src/util/log.ts');
const LINES = Array.from({ length: 200 }, (_, index) => `line ${index}`);

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-stdio-');
  dirs.push(dir);
  return dir;
}

/** Run `code` in a child whose stdout and stderr both go to one regular file; returns its text. */
async function intoFile(code: string): Promise<string> {
  const dir = await tempDir();
  const script = path.join(dir, 'child.ts');
  await Bun.write(script, code);
  const out = path.join(dir, 'out');
  // The shell redirect shares one file offset, as a service manager's log file does.
  const child = Bun.spawn(['sh', '-c', 'exec "$0" "$1" > "$2" 2>&1', process.execPath, script, out]);
  await child.exited;
  return Bun.file(out).text();
}

describe('terminal output', () => {
  it('writes log lines to a regular file in order', async () => {
    const text = await intoFile(`
      const { createLogger } = await import(${JSON.stringify(LOG)});
      const logger = createLogger({ timestamps: false, machine: 'm' });
      for (const line of ${JSON.stringify(LINES)}) logger.info(line);
    `);
    expect(text).toBe(LINES.map((line) => `INFO ${line} machine=m\n`).join(''));
  });

  it.each(['stdout', 'stderr'])('writes command %s to a regular file in order, up to the last line before process.exit', async (name) => {
    const text = await intoFile(`
      const { defaultIo } = await import(${JSON.stringify(CLI)});
      const io = defaultIo();
      for (const line of ${JSON.stringify(LINES)}) io.${name}.write(line + '\\n');
      process.exit(3);
    `);
    expect(text).toBe(LINES.map((line) => `${line}\n`).join(''));
  });

  it('delivers the last line before process.exit to a pipe', async () => {
    const dir = await tempDir();
    const script = path.join(dir, 'child.ts');
    await Bun.write(script, `
      const { defaultIo } = await import(${JSON.stringify(CLI)});
      defaultIo().stderr.write('forcing exit\\n');
      process.exit(130);
    `);
    const child = Bun.spawn([process.execPath, script], { stderr: 'pipe' });
    expect(await new Response(child.stderr).text()).toBe('forcing exit\n');
    expect(await child.exited).toBe(130);
  });

  it('does not truncate a large result for a reader that starts late', async () => {
    const dir = await tempDir();
    const script = path.join(dir, 'child.ts');
    await Bun.write(script, `
      const { defaultIo } = await import(${JSON.stringify(CLI)});
      defaultIo().stdout.write('x'.repeat(4 * 1024 * 1024) + 'end\\n');
      process.exitCode = 1;
    `);
    // The reader sleeps while the pipe is full and the child has nothing left to do.
    const child = Bun.spawn(['sh', '-c', '"$0" "$1" | { sleep 1; wc -c; }', process.execPath, script], { stdout: 'pipe' });
    expect((await new Response(child.stdout).text()).trim()).toBe(String(4 * 1024 * 1024 + 4));
  });
});
