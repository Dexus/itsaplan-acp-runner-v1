import path from 'node:path';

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
