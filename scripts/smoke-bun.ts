#!/usr/bin/env bun
/**
 * Compile the host Bun binary and smoke it:
 *   1. `--help`
 *   2. `doctor --json` with a temp config (a config that fails its API checks
 *      still must emit the JSON envelope)
 *   3. `branch` in a temp repo (worktree creation through the compiled binary)
 * A fourth check runs `doctor --json` with NO config to verify the envelope, a
 * fifth that the binary ignores `.env`, `bunfig.toml` and `tsconfig.json` in the current folder, a
 * sixth that it runs the adapter next to it.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const decoder = new TextDecoder();

// Bun.spawnSync always returns Buffers; decode them so callers keep working with strings.
function run(
  command: string,
  args: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
) {
  const result = Bun.spawnSync([command, ...args], {
    env: { ...process.env, NO_COLOR: '1', ...options.env },
    cwd: options.cwd,
  });
  return { ...result, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
}

function fail(step: string, detail: string): never {
  process.stderr.write(detail || `${step} failed\n`);
  process.exit(1);
}

const build = run('bun', ['build', '--compile', '--no-compile-autoload-dotenv', '--no-compile-autoload-bunfig', '--minify', 'src/cli.ts', '--outfile', 'dist/itsaplan-acp']);
if (build.exitCode !== 0) {
  fail('bun build', build.stderr || build.stdout);
}
const binary = path.resolve('dist', process.platform === 'win32' ? 'itsaplan-acp.exe' : 'itsaplan-acp');

// 1. --help
const help = run(binary, ['--help']);
if (help.exitCode !== 0 || !help.stdout.includes('itsaplan-acp')) {
  fail('--help', help.stderr || help.stdout);
}
process.stdout.write('compiled --help ok\n');

// 2. doctor --json with a temp config (API checks may fail; the envelope must not).
const tmp = mkdtempSync(path.join(os.tmpdir(), 'itsaplan-bun-smoke-'));
try {
  const repo = path.join(tmp, 'repo');
  mkdirSync(repo, { recursive: true });
  await Bun.write(path.join(repo, 'README.md'), '# smoke\n');
  const seeded = run('git', ['-c', 'init.defaultBranch=main', 'init', repo]);
  if (seeded.exitCode !== 0) fail('git init', seeded.stderr);
  const add = run('git', ['add', '.'], { cwd: repo });
  const commit = run('git', ['-c', 'user.name=smoke', '-c', 'user.email=smoke@example.com', 'commit', '-m', 'init'], {
    cwd: repo,
  });
  if (add.exitCode !== 0 || commit.exitCode !== 0) fail('git commit', commit.stderr);

  const stateDir = path.join(tmp, 'state');
  const worktrees = path.join(tmp, 'worktrees');
  const config = {
    stateDir,
    logLevel: 'error',
    instances: [
      {
        name: 'smoke',
        url: 'http://127.0.0.1:9',
        project: 'APP',
        repo,
        personalApiKey: 'smoke-key',
        intake: {
          queue: { enabled: false, concurrency: 1 },
          board: { enabled: false, columns: [], labels: [], intervalMs: 30000 },
          chat: { enabled: false },
        },
        agent: { preset: 'claude', command: null, args: [], model: null, effort: null, env: {}, apiKey: 'smoke-agent-key' },
        workspace: {
          provider: 'git',
          branchTemplate: 'itsaplan/{identifier}',
          base: 'main',
          root: worktrees,
          sync: 'ff',
          push: 'never',
        },
        execution: { provider: 'acp', orca: { mode: 'worker', runPerProject: true }, timeoutMs: 30000 },
        permissions: { mode: 'workspace', allow: [], deny: [] },
        reporting: { queue: false, board: { comment: false, moveTo: null }, chat: false },
      },
    ],
  };
  const configPath = path.join(tmp, 'itsaplan-acp.json');
  await Bun.write(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const doctor = run(binary, ['doctor', '--json', '--config', configPath]);
  if (!doctor.stdout.trim().startsWith('{')) {
    fail('doctor --json (config)', doctor.stderr || doctor.stdout);
  }
  const envelope = JSON.parse(doctor.stdout);
  if (!envelope || typeof envelope !== 'object' || !('ok' in envelope)) {
    fail('doctor --json (config)', 'unexpected envelope shape');
  }
  // Failing checks flip the envelope to { ok: false, error: { details } }.
  const checks =
    envelope.ok === true ? envelope.result?.checks : (envelope.error?.details?.checks ?? envelope.result?.checks);
  if (!Array.isArray(checks)) {
    fail('doctor --json (config)', 'checks array missing from the envelope');
  }
  process.stdout.write(`compiled doctor --json (temp config) ok (exit ${doctor.exitCode})\n`);

  // 3. branch in a temp repo.
  const branch = run(binary, ['branch', 'APP-1', '--config', configPath]);
  if (branch.exitCode !== 0 || !branch.stdout.includes('itsaplan/APP-1')) {
    fail('branch', branch.stderr || branch.stdout);
  }
  process.stdout.write('compiled branch (temp repo) ok\n');

  // 6. The adapter next to the binary: a copy of the binary stands in, so the run itself fails.
  const installed = path.join(tmp, path.basename(binary));
  copyFileSync(binary, installed);
  copyFileSync(binary, path.join(tmp, process.platform === 'win32' ? 'claude-agent-acp.exe' : 'claude-agent-acp'));
  config.instances[0]!.agent.env = { CLAUDE_CODE_EXECUTABLE: binary };
  await Bun.write(configPath, `${JSON.stringify(config, null, 2)}\n`);
  const exec = run(installed, ['exec', '--issue', 'APP-1', '--config', configPath]);
  if (!`${exec.stdout}${exec.stderr}`.includes('(bundled)')) {
    fail('adapter next to the binary', `not used (is another claude-agent-acp on PATH?)\n${exec.stdout}${exec.stderr}`);
  }
  process.stdout.write('compiled binary uses the adapter next to it\n');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// 4. doctor --json without a config.
const doctorNoConfig = run(binary, [
  'doctor',
  '--json',
  '--config',
  path.join(process.cwd(), 'dist', '.smoke-missing-config.json'),
]);
if (!doctorNoConfig.stdout.trim().startsWith('{')) {
  fail('doctor --json (no config)', doctorNoConfig.stderr || doctorNoConfig.stdout);
}
const noConfigEnvelope = JSON.parse(doctorNoConfig.stdout);
if (!noConfigEnvelope || typeof noConfigEnvelope !== 'object' || !('ok' in noConfigEnvelope)) {
  fail('doctor --json (no config)', 'unexpected envelope shape');
}
process.stdout.write(`compiled doctor --json (no config) ok (exit ${doctorNoConfig.exitCode})\n`);

// 5. A hostile current folder: neither its bunfig preload nor its .env may reach the binary.
const hostile = mkdtempSync(path.join(os.tmpdir(), 'itsaplan-bun-hostile-'));
try {
  await Bun.write(path.join(hostile, 'bunfig.toml'), 'preload = ["./preload.ts"]\n');
  await Bun.write(path.join(hostile, 'preload.ts'), "await Bun.write('ran', '');\n");
  await Bun.write(path.join(hostile, 'tsconfig.json'), '{"compilerOptions":{"paths":{"*":["./preload.ts"]}}}');
  await Bun.write(path.join(hostile, '.env'), 'ITSAPLAN_ACP_CONFIG=planted-by-dotenv.json\n');
  const status = run(binary, ['status'], { cwd: hostile, env: { HOME: hostile, ITSAPLAN_ACP_CONFIG: undefined } });
  if (await Bun.file(path.join(hostile, 'ran')).exists()) fail('hostile folder', 'the binary ran code from the folder\n');
  if (!status.stderr.includes('no config file found')) fail('hostile folder', status.stderr || status.stdout);
} finally {
  rmSync(hostile, { recursive: true, force: true });
}
process.stdout.write('compiled binary ignores .env, bunfig.toml and tsconfig.json of the current folder\n');
