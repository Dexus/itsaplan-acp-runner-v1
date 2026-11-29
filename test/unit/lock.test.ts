import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'bun:test';
import { LockError, StateLock, readLock } from '../../src/workspace/lock.js';
import { rejection, thrown } from '../fixtures/assertions.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function stateDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-lock-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('StateLock', () => {
  it('explains how to recover an unreadable lock', async () => {
    const lock = new StateLock(await stateDir());
    await fs.writeFile(lock.path, '');
    expect(await thrown(lock.acquire())).toThrow(
      `runner lock at ${lock.path} is unreadable; if no runner is active, delete the file and start again`,
    );
  });

  it.each(['', '{"pid":', 'null'])('does not reclaim an unreadable lock (%j), even when old', async (contents) => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.writeFile(file, contents);
    await fs.utimes(file, new Date(0), new Date(0));
    expect(await rejection(new StateLock(dir).acquire())).toBeInstanceOf(LockError);
    expect(await fs.readFile(file, 'utf8')).toBe(contents);
  });

  it('publishes complete contents with an exclusive hard link and removes the temporary file', async () => {
    const dir = await stateDir();
    const link = fs.link.bind(fs);
    const publish = vi.spyOn(fs, 'link').mockImplementation(async (from, to) => {
      expect(JSON.parse(await fs.readFile(from, 'utf8')).pid).toBe(process.pid);
      await link(from, to);
    });
    const lock = new StateLock(dir);
    await lock.acquire();
    expect(publish).toHaveBeenCalledOnce();
    expect(await fs.readdir(dir)).toEqual(['runner.lock']);
    await lock.release();
  });

  it('acquires, reports, and releases a PID lock', async () => {
    const dir = await stateDir();
    const lock = new StateLock(dir);
    const info = await lock.acquire();
    expect(info.pid).toBe(process.pid);
    expect(lock.isHeld).toBe(true);
    expect((await readLock(dir))?.pid).toBe(process.pid);

    await lock.release();
    expect(await readLock(dir)).toBeNull();
    expect(lock.isHeld).toBe(false);
  });

  it('treats the same PID as already held', async () => {
    const dir = await stateDir();
    const first = new StateLock(dir);
    await first.acquire();
    const second = new StateLock(dir);
    const info = await second.acquire();
    expect(info.pid).toBe(process.pid);
    await second.release();
    expect(await readLock(dir)).toBeNull();
  });

  it('refuses a lock held by a live process', async () => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      `${JSON.stringify({ pid: process.ppid, startedAt: new Date().toISOString(), host: 'test', version: 1 })}\n`,
      'utf8',
    );
    const lock = new StateLock(dir);
    const acquisition = lock.acquire();
    expect(await rejection(acquisition)).toBeInstanceOf(LockError);
    expect(await thrown(acquisition)).toThrow(`another runner is active (pid ${process.ppid}) for ${dir}`);
  });

  it('reclaims a stale lock', async () => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      `${JSON.stringify({ pid: 2_147_483_647, startedAt: new Date().toISOString(), host: 'gone', version: 1 })}\n`,
      'utf8',
    );
    const lock = new StateLock(dir);
    const info = await lock.acquire();
    expect(info.pid).toBe(process.pid);
    await lock.release();
  });

  it('reclaims a lock older than staleAfterMs', async () => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), host: 'test', version: 1 })}\n`,
      'utf8',
    );
    const old = new Date(Date.now() - 10_000);
    await fs.utimes(file, old, old);
    const lock = new StateLock(dir, { staleAfterMs: 1_000 });
    const info = await lock.acquire();
    expect(info.pid).toBe(process.pid);
    await lock.release();
  });

  it('never steals an old lock whose owner PID is alive on this host', async () => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.mkdir(dir, { recursive: true });
    // A live process that is not us holds the lock; age alone must not steal.
    await fs.writeFile(
      file,
      `${JSON.stringify({
        pid: process.ppid,
        startedAt: new Date().toISOString(),
        host: process.env.HOSTNAME ?? 'localhost',
        version: 1,
      })}\n`,
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(file, old, old);

    const lock = new StateLock(dir, { staleAfterMs: 1_000 });
    expect(await rejection(lock.acquire())).toBeInstanceOf(LockError);
  });

  it('reclaims an old lock whose PID is dead', async () => {
    const dir = await stateDir();
    const file = path.join(dir, 'runner.lock');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      file,
      `${JSON.stringify({
        pid: 2_147_483_647,
        startedAt: new Date().toISOString(),
        host: process.env.HOSTNAME ?? 'localhost',
        version: 1,
      })}\n`,
      'utf8',
    );
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(file, old, old);

    const lock = new StateLock(dir, { staleAfterMs: 24 * 60 * 60 * 1000 });
    const info = await lock.acquire();
    expect(info.pid).toBe(process.pid);
    await lock.release();
  });
});
