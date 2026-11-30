#!/usr/bin/env bun
/**
 * Compile the Claude and Codex ACP adapters into single files next to `itsaplan-acp`,
 * so that the presets need no npx and no Node.
 * Usage: bun scripts/build-adapters.ts [os-arch]   (host -> dist/, target -> dist/bin/<os-arch>/)
 *
 * The agent CLIs (`claude`, `codex`) are not included; `--omit=optional` leaves their
 * native packages out. claude-agent-acp contains Anthropic's claude-agent-sdk, which is
 * not open source: check its terms before handing that binary to anyone.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dir, '..');
const target = process.argv[2];
const outDir = target === undefined ? path.join(root, 'dist') : path.join(root, 'dist', 'bin', target);
const suffix = (target ?? process.platform).startsWith('win') ? '.exe' : '';

function bun(args: string[], cwd: string): void {
  const { exitCode } = Bun.spawnSync([process.execPath, ...args], { cwd, stdio: ['ignore', 'inherit', 'inherit'] });
  if (exitCode !== 0) process.exit(1);
}

const adapters = path.join(root, 'adapters');
bun(['install', '--frozen-lockfile', '--ignore-scripts', '--omit=optional'], adapters);
mkdirSync(outDir, { recursive: true });
for (const name of ['claude-agent-acp', 'codex-acp']) {
  const source = path.join('node_modules', '@agentclientprotocol', name);
  bun(
    [
      'build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--minify',
      path.join(source, 'dist', 'index.js'),
      ...(target === undefined ? [] : [`--target=bun-${target}`]),
      '--outfile', path.join(outDir, `${name}${suffix}`),
    ],
    adapters,
  );
  // Apache-2.0 asks for the license text to come along.
  await Bun.write(path.join(outDir, `${name}.LICENSE`), Bun.file(path.join(adapters, source, 'LICENSE')));
}
