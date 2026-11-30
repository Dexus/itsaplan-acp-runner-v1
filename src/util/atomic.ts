import { promises as fs } from 'node:fs';
import path from 'node:path';

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/** Delete one file if present: `Bun.file().delete()` throws `ENOENT` for a missing path. */
export async function removeFile(filePath: string): Promise<void> {
  try {
    await Bun.file(filePath).delete();
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
}

// `Bun.file().text()` strips a leading byte-order mark; `fs.readFile(p, 'utf8')` kept it.
const utf8KeepBom = new TextDecoder('utf-8', { ignoreBOM: true });

/** File text decoded as `fs.readFile(p, 'utf8')` did: a leading byte-order mark is kept, not stripped. */
export async function readTextFile(filePath: string): Promise<string> {
  return utf8KeepBom.decode(await Bun.file(filePath).bytes());
}

/** Lowercase hex of `count` random bytes: the suffix that keeps temp names apart. */
function randomHex(count: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(count));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Write a file atomically by renaming a sibling temp file into place. */
export async function writeFileAtomic(filePath: string, data: string, mode?: number): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomHex(6)}.tmp`);
  // node:fs on purpose: on Bun 1.4.5 `Bun.write` ignores its `mode` option, and init
  // writes its API-key config 0600 through here.
  await fs.writeFile(temp, data, { encoding: 'utf8', mode });
  try {
    await fs.rename(temp, filePath);
  } catch (error) {
    await removeFile(temp);
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown, mode?: number): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}
