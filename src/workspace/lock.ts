import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError } from '../util/errors.js';
import { ensureDir } from '../util/atomic.js';

export interface LockInfo {
  pid: number;
  startedAt: string;
  host: string;
  version: 1;
}

export class LockError extends AppError {
  constructor(message: string, details?: unknown) {
    super(message, { code: 'locked', exitCode: 1, details });
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * PID lock for the state directory. A live owner PID never loses its lock —
 * age alone must not steal it. A dead PID is always stale; when the recorded
 * host differs (the PID cannot be verified as the owner here), only the age
 * fallback (`staleAfterMs`, default 24h) decides. Release only removes a lock
 * owned by this process.
 */
export class StateLock {
  readonly path: string;
  private readonly staleAfterMs: number;
  private held = false;

  constructor(stateDir: string, options: { fileName?: string; staleAfterMs?: number } = {}) {
    this.path = path.join(stateDir, options.fileName ?? 'runner.lock');
    this.staleAfterMs = options.staleAfterMs ?? 24 * 60 * 60 * 1000;
  }

  async read(): Promise<LockInfo | null> {
    let text: string;
    try {
      text = await fs.readFile(this.path, 'utf8');
    } catch {
      return null;
    }
    try {
      const parsed = JSON.parse(text) as Partial<LockInfo>;
      if (typeof parsed.pid !== 'number' || typeof parsed.startedAt !== 'string') return null;
      return {
        pid: parsed.pid,
        startedAt: parsed.startedAt,
        host: typeof parsed.host === 'string' ? parsed.host : 'unknown',
        version: 1,
      };
    } catch {
      return null;
    }
  }

  private async ageMs(): Promise<number | null> {
    try {
      const stat = await fs.stat(this.path);
      return Date.now() - stat.mtimeMs;
    } catch {
      return null;
    }
  }

  private async isStale(info: LockInfo | null): Promise<boolean> {
    if (info === null) return false;
    if (info.pid === process.pid) return false;
    // A dead owner is stale whatever the recorded host or age.
    if (!isProcessAlive(info.pid)) return true;
    // The PID is alive. On this host it is the owner: never steal its lock,
    // however old. On a foreign host it cannot be verified as the owner, so
    // only the age fallback may reclaim the lock.
    if (info.host === (process.env.HOSTNAME ?? 'localhost')) return false;
    const age = await this.ageMs();
    return age === null || age > this.staleAfterMs;
  }

  async acquire(): Promise<LockInfo> {
    await ensureDir(path.dirname(this.path));
    const info: LockInfo = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      host: process.env.HOSTNAME ?? 'localhost',
      version: 1,
    };

    const temporary = `${this.path}.${randomUUID()}.tmp`;
    try {
      await fs.writeFile(temporary, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // Publish complete contents without replacing another owner's lock.
          await fs.link(temporary, this.path);
          this.held = true;
          return info;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const existing = await this.read();
          if (existing?.pid === process.pid) {
            this.held = true;
            return existing;
          }
          if (await this.isStale(existing)) {
            try {
              await fs.unlink(this.path);
            } catch {
              // Another process may have removed it first.
            }
            continue;
          }
          throw new LockError(
            existing === null
              ? `runner lock at ${this.path} is unreadable; if no runner is active, delete the file and start again`
              : `another runner is active (pid ${existing.pid}) for ${path.dirname(this.path)}`,
            { path: this.path, pid: existing?.pid ?? null },
          );
        }
      }
      throw new LockError(`could not acquire runner lock at ${this.path}`, { path: this.path });
    } finally {
      await fs.unlink(temporary).catch(() => {});
    }
  }

  async release(): Promise<void> {
    const existing = await this.read();
    if (existing?.pid !== process.pid) {
      this.held = false;
      return;
    }
    try {
      await fs.unlink(this.path);
    } catch {
      // Already gone.
    }
    this.held = false;
  }

  get isHeld(): boolean {
    return this.held;
  }
}

export async function readLock(stateDir: string): Promise<LockInfo | null> {
  return new StateLock(stateDir).read();
}
