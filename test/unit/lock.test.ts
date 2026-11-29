import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LockError, StateLock, readLock } from '../../src/workspace/lock.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

async function stateDir(): Promise<string> {
  const dir = await makeTempDir('itsaplan-lock-');
  cleanups.push(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('StateLock', () => {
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
    await expect(lock.acquire()).rejects.toBeInstanceOf(LockError);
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
    await expect(lock.acquire()).rejects.toBeInstanceOf(LockError);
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
