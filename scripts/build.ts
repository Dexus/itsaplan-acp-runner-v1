#!/usr/bin/env bun
/**
 * Bundle src/cli.ts into dist/cli.js: the npm package's bin, launched by Bun
 * through its shebang. Nothing imports the package as a library, so the
 * bundle ships without .d.ts files.
 */
import { chmodSync } from 'node:fs';
import path from 'node:path';

// Absolute paths keep the output in <repo>/dist whatever the cwd is.
const root = path.resolve(import.meta.dir, '..');
const outdir = path.join(root, 'dist');
const outfile = path.join(outdir, 'cli.js');
// The flags keep Bun from using the current folder's `.env`, `bunfig.toml` (its preload runs code)
// and `tsconfig.json` or `jsconfig.json` (their `paths` swap this file for another one).
const SHEBANG = '#!/usr/bin/env -S bun --no-env-file --config=/dev/null --tsconfig-override=/dev/null';

// throw: false hands a failed bundle back as { success: false, logs }.
const bundle = await Bun.build({
  entrypoints: [path.join(root, 'src/cli.ts')],
  outdir,
  target: 'bun',
  sourcemap: 'linked',
  throw: false,
});

if (!bundle.success) {
  for (const log of bundle.logs) console.error(log);
  process.exit(1);
}

// `bun build` copies the shebang of the entry file to line 1, before `// @bun`;
// the bin runs under Bun only, so the bundle must start with the Bun shebang.
const code = await Bun.file(outfile).text();
if (!code.startsWith(`${SHEBANG}\n`)) {
  console.error(`${outfile}: line 1 is not "${SHEBANG}", found "${code.split('\n', 1)[0] ?? ''}"`);
  process.exit(1);
}
chmodSync(outfile, 0o755);
