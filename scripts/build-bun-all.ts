#!/usr/bin/env bun
/**
 * Cross-compile the single-file Bun binary for every supported target.
 * Output: dist/bin/<os>-<arch>/itsaplan-acp[.exe]
 *
 * Cross-compilation downloads the target Bun runtime; the resulting binaries
 * are not committed (dist/ is ignored).
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const targets = [
  { os: 'darwin', arch: 'arm64' },
  { os: 'darwin', arch: 'x64' },
  { os: 'linux', arch: 'x64' },
  { os: 'linux', arch: 'arm64' },
  { os: 'windows', arch: 'x64' },
];

let failed = false;
for (const target of targets) {
  const label = `${target.os}-${target.arch}`;
  const outDir = path.join('dist', 'bin', label);
  mkdirSync(outDir, { recursive: true });
  const outfile = path.join(outDir, target.os === 'windows' ? 'itsaplan-acp.exe' : 'itsaplan-acp');
  process.stdout.write(`\n==> building ${label} -> ${outfile}\n`);
  const result = Bun.spawnSync(
    ['bun', 'build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--minify', 'src/cli.ts', `--target=bun-${label}`, '--outfile', outfile],
    { stdio: ['inherit', 'inherit', 'inherit'] },
  );
  if (result.exitCode !== 0) {
    failed = true;
    process.stderr.write(`build failed for ${label}\n`);
  }
}

if (failed) process.exit(1);
process.stdout.write('\nall bun targets built\n');
