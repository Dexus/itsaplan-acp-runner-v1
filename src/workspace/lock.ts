import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AppError } from '../util/errors.js';
import { ensureDir, readTextFile } from '../util/atomic.js';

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
    return (error as { code?: string }).code === 'EPERM';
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
      text = await readTextFile(this.path);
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
      // Throws for a missing lock file just like `fs.stat`; the catch answers "unknown age".
      const stat = await Bun.file(this.path).stat();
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
    if (info.host === (Bun.env['HOSTNAME'] ?? 'localhost')) return false;
    const age = await this.ageMs();
    return age === null || age > this.staleAfterMs;
  }

  async acquire(): Promise<LockInfo> {
    await ensureDir(path.dirname(this.path));
    const info: LockInfo = {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      host: Bun.env['HOSTNAME'] ?? 'localhost',
      version: 1,
    };

    const temporary = `${this.path}.${crypto.randomUUID()}.tmp`;
    try {
      // node:fs on purpose: Bun has no exclusive-create (the lock must never
      // replace another owner's) and no hard-link API.
      await fs.writeFile(temporary, `${JSON.stringify(info, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          // Publish complete contents without replacing another owner's lock.
          await fs.link(temporary, this.path);
          this.held = true;
          return info;
        } catch (error) {
          if ((error as { code?: string }).code !== 'EEXIST') throw error;
          const existing = await this.read();
          if (existing?.pid === process.pid) {
            this.held = true;
            return existing;
          }
          if (await this.isStale(existing)) {
            try {
              await Bun.file(this.path).delete();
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
      await Bun.file(temporary).delete().catch(() => {});
    }
  }

  async release(): Promise<void> {
    const existing = await this.read();
    if (existing?.pid !== process.pid) {
      this.held = false;
      return;
    }
    try {
      await Bun.file(this.path).delete();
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
