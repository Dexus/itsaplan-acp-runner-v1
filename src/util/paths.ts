import path from 'node:path';

/**
 * The directory the process started in. `Bun.cwd` is a string on Bun 1.4.5
 * that bun-types 1.4.5 does not declare, hence the cast. It is a start-up
 * snapshot, which equals the live directory because nothing here calls chdir.
 */
export function currentDir(): string {
  return (Bun as typeof Bun & { cwd: string }).cwd;
}

/**
 * True when `target` is `root` itself or nested inside it. The relative
 * path is checked properly: a sibling named `..foo` inside the root is not
 * mistaken for a parent escape, and `../x` (or another drive) never passes.
 */
export function pathContains(root: string, target: string): boolean {
  if (target === root) return true;
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
