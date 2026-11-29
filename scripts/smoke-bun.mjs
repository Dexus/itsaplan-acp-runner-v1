#!/usr/bin/env node
/**
 * Compile the host Bun binary, verify `--help`, then run `doctor --json`
 * without a config. Doctor is allowed to exit non-zero (no config yet), but it
 * must emit the JSON envelope.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

function run(command, args) {
  return spawnSync(command, args, { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
}

const build = run('bun', ['build', '--compile', '--minify', 'src/cli.ts', '--outfile', 'dist/itsaplan-acp']);
if (build.status !== 0) {
  process.stderr.write(build.stderr || 'bun build failed\n');
  process.exit(1);
}

const binary = path.resolve('dist', process.platform === 'win32' ? 'itsaplan-acp.exe' : 'itsaplan-acp');
const help = run(binary, ['--help']);
if (help.status !== 0 || !help.stdout.includes('itsaplan-acp')) {
  process.stderr.write(help.stderr || help.stdout || 'compiled --help failed\n');
  process.exit(1);
}
process.stdout.write('compiled --help ok\n');

const doctor = run(binary, [
  'doctor',
  '--json',
  '--config',
  path.join(process.cwd(), 'dist', '.smoke-missing-config.json'),
]);
if (!doctor.stdout.trim().startsWith('{')) {
  process.stderr.write(doctor.stderr || doctor.stdout || 'compiled doctor --json did not emit JSON\n');
  process.exit(1);
}
const envelope = JSON.parse(doctor.stdout);
if (!envelope || typeof envelope !== 'object' || !('ok' in envelope)) {
  process.stderr.write('compiled doctor --json emitted an unexpected envelope\n');
  process.exit(1);
}
process.stdout.write(`compiled doctor --json ok (exit ${doctor.status ?? 0})\n`);
