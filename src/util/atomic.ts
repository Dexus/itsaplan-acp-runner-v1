import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/** Write a file atomically by renaming a sibling temp file into place. */
export async function writeFileAtomic(filePath: string, data: string, mode?: number): Promise<void> {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const temp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  await fs.writeFile(temp, data, { encoding: 'utf8', mode });
  try {
    await fs.rename(temp, filePath);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
}

export async function writeJsonAtomic(filePath: string, value: unknown, mode?: number): Promise<void> {
  await writeFileAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, mode);
}
