import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { OrcaCli, type OrcaError } from '../../src/backends/orca.js';
import { CommandError, runCommand, runRaw } from '../../src/util/exec.js';
import { gitTry, isAncestor } from '../../src/workspace/git.js';
import { rejection } from '../fixtures/assertions.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

/** Long enough for a loaded machine to start a shell; the holders outlive it by far. */
const TIMEOUT_MS = 2_000;
const HOLDER_SECONDS = 45;
/** Well below what the children and holders sleep: a call or a process that outlives it was not stopped. */
const STOP_DEADLINE_MS = 10_000;

const scripts: Script[] = [];

interface Script {
  dir: string;
  path: string;
  /** Pid of the background child that keeps the script's output pipes open. */
  holder(): Promise<number>;
}

/**
 * An executable shell script; `$HOLD` starts the background pipe holder and
 * records its pid, `$DETACH` starts it in a process group of its own.
 */
async function script(body: string, name = 'tool'): Promise<Script> {
  const dir = await makeTempDir('itsaplan-raw-');
  const file = path.join(dir, name);
  const pidFile = path.join(dir, 'holder.pid');
  const hold = `sleep ${HOLDER_SECONDS} & echo $! > '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'`;
  // node:fs: the script must be executable, and Bun.write ignores `mode`.
  const detach =
    `'${process.execPath}' -e 'const p = Bun.spawn(["sleep", "${HOLDER_SECONDS}"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); ` +
    `p.unref(); await Bun.write(Bun.argv.at(-1), String(p.pid))' '${pidFile}.tmp' && mv '${pidFile}.tmp' '${pidFile}'`;
  await fs.writeFile(file, `#!/bin/sh\n${body.replace('$HOLD', hold).replace('$DETACH', detach)}\n`, { mode: 0o700 });
  const result: Script = {
    dir,
    path: file,
    async holder() {
      while (!(await Bun.file(pidFile).exists())) await Bun.sleep(10);
      return Number(await Bun.file(pidFile).text());
    },
  };
  scripts.push(result);
  return result;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Waits for a killed process to be gone; one that was left alone is an error. */
async function gone(pid: number): Promise<void> {
  const deadline = Date.now() + STOP_DEADLINE_MS;
  while (alive(pid)) {
    if (Date.now() > deadline) throw new Error(`process ${pid} was not killed`);
    await Bun.sleep(10);
  }
}

/** The call's result; an error when it waits for a child it should have stopped. */
function promptly<T>(call: Promise<T>): Promise<T> {
  const late = Bun.sleep(STOP_DEADLINE_MS).then((): never => {
    throw new Error('the call waited for its child');
  });
  return Promise.race([call, late]);
}

afterEach(async () => {
  for (const { dir } of scripts.splice(0)) {
    const pidFile = Bun.file(path.join(dir, 'holder.pid'));
    const pid = (await pidFile.exists()) ? Number(await pidFile.text()) : 0;
    // kill(0) would hit the test runner's own process group.
    if (pid > 0) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const raw = { env: Bun.env, stdin: 'ignore' as const, timeoutMs: TIMEOUT_MS, maxBuffer: 1024 * 1024 };

// A call that returns while its pipe holder still lives did not wait for it.
describe('runRaw', () => {
  it('returns at the timeout while a background child still holds the pipes', async () => {
    const tool = await script('echo before\n$HOLD\nexec sleep 45');
    const result = await runRaw(tool.path, [], raw);
    expect(alive(await tool.holder())).toBe(true);
    expect(result).toMatchObject({ stdout: 'before\n', exitCode: null, timedOut: true, overflow: null });
  });

  it('reports a timeout for a child that catches SIGTERM and exits on its own', async () => {
    const tool = await script("trap 'exit 3' TERM\n$HOLD\nwait");
    const result = await runRaw(tool.path, [], raw);
    expect(result).toMatchObject({ exitCode: 3, timedOut: true });
  });

  it('rejects with the abort reason while a background child still holds the pipes', async () => {
    const tool = await script('$HOLD\nexec sleep 45');
    const controller = new AbortController();
    const reason = new Error('stop now');
    const call = rejection(runRaw(tool.path, [], { ...raw, timeoutMs: 60_000, signal: controller.signal }));
    const holder = await tool.holder();
    controller.abort(reason);
    expect(await call).toBe(reason);
    expect(alive(holder)).toBe(true);
  });

  it('kills background children only when the caller asks for a group kill', async () => {
    const tool = await script('$HOLD\nexec sleep 45');
    const result = await runRaw(tool.path, [], { ...raw, killGroup: true });
    expect(result.timedOut).toBe(true);
    await gone(await tool.holder());
  });

  it('rejects with the abort reason although the group is gone and a child of another group holds the pipes', async () => {
    const tool = await script('$DETACH\nexit 0');
    const controller = new AbortController();
    const reason = new Error('stop now');
    const call = rejection(runRaw(tool.path, [], { ...raw, timeoutMs: 60_000, signal: controller.signal, killGroup: true }));
    const holder = await tool.holder();
    // The script ends right after the holder's pid appears.
    await Bun.sleep(500);
    controller.abort(reason);
    expect(await promptly(call)).toBe(reason);
    expect(alive(holder)).toBe(true);
  });

  it('never starts the command when the signal has already fired', async () => {
    const tool = await script('echo started > "$0.ran"');
    const reason = new Error('too late');
    expect(await rejection(runRaw(tool.path, [], { ...raw, signal: AbortSignal.abort(reason) }))).toBe(reason);
    expect(await Bun.file(`${tool.path}.ran`).exists()).toBe(false);
  });

  it('stops a child that ignores SIGTERM on abort', async () => {
    const tool = await script("trap '' TERM\n$HOLD\nexec sleep 20");
    const controller = new AbortController();
    const call = rejection(runRaw(tool.path, [], { ...raw, timeoutMs: 60_000, signal: controller.signal }));
    await tool.holder();
    controller.abort(new Error('stop now'));
    expect(((await promptly(call)) as Error).message).toBe('stop now');
  });

  it('stops a child whose output goes over the limit', async () => {
    const tool = await script('head -c 200000 /dev/zero\nexec sleep 20');
    const result = await promptly(runRaw(tool.path, [], { ...raw, timeoutMs: 60_000, maxBuffer: 1000 }));
    expect(result).toMatchObject({ overflow: 'stdout', timedOut: false, exitCode: null });
  });

  it('keeps output up to the limit and fails above it, whatever the exit code', async () => {
    const tool = await script('head -c 1000 /dev/zero | tr "\\0" x');
    expect(await runRaw(tool.path, [], { ...raw, maxBuffer: 1000 })).toMatchObject({ overflow: null, exitCode: 0 });
    const over = await runRaw(tool.path, [], { ...raw, maxBuffer: 999 });
    expect(over.overflow).toBe('stdout');
    expect(over.stdout).toBe('x'.repeat(999));
  });
});

describe('runCommand', () => {
  it('succeeds at the deadline when the command exited 0 and only a background child is left', async () => {
    const tool = await script('echo ok\n$HOLD\nexit 0');
    const result = await runCommand(tool.path, [], { timeoutMs: TIMEOUT_MS });
    expect(result).toEqual({ stdout: 'ok\n', stderr: '', code: 0 });
    expect(alive(await tool.holder())).toBe(true);
  });

  it('rejects output above maxBuffer', async () => {
    const tool = await script('head -c 200000 /dev/zero');
    const error = await rejection(runCommand(tool.path, [], { maxBuffer: 199_000 }));
    expect(error).toBeInstanceOf(CommandError);
    expect((error as CommandError).code).toBeNull();
    expect((error as CommandError).message).toContain('stdout maxBuffer length exceeded');
  });
});

describe('OrcaCli process failures', () => {
  it('labels a call that catches SIGTERM as timed out', async () => {
    const tool = await script("trap 'exit 3' TERM\n$HOLD\nwait");
    const error = await rejection(new OrcaCli({ binary: tool.path, timeoutMs: TIMEOUT_MS }).call(['status']));
    expect((error as OrcaError).message).toBe(`${tool.path} status timed out after ${TIMEOUT_MS}ms`);
    expect((error as OrcaError).processExitCode).toBeNull();
  });

  it('leaves the background child of a timed-out call alone', async () => {
    const tool = await script('$HOLD\nexec sleep 45');
    const error = await rejection(new OrcaCli({ binary: tool.path, timeoutMs: TIMEOUT_MS }).call(['status']));
    expect((error as OrcaError).message).toContain('timed out after');
    expect(alive(await tool.holder())).toBe(true);
  });

  it('succeeds at the deadline when orca exited 0 and only a background child is left', async () => {
    const tool = await script("echo '{\"result\":{\"id\":1}}'\n$HOLD\nexit 0");
    expect(await new OrcaCli({ binary: tool.path, timeoutMs: TIMEOUT_MS }).call(['status'])).toEqual({ id: 1 });
    expect(alive(await tool.holder())).toBe(true);
  });

  it('classifies output above maxBuffer as a spawn failure', async () => {
    const tool = await script('head -c 200000 /dev/zero');
    const error = await rejection(new OrcaCli({ binary: tool.path, maxBuffer: 199_000 }).call(['status']));
    expect((error as OrcaError).message).toBe(`${tool.path} CLI not found on PATH`);
    expect((error as OrcaError).cause).toBe('stdout maxBuffer length exceeded');
  });

  it('reports the abort reason, not a label', async () => {
    const tool = await script('$HOLD\nexec sleep 45');
    const controller = new AbortController();
    const reason = new Error('run canceled');
    const call = rejection(new OrcaCli({ binary: tool.path, timeoutMs: 60_000, signal: controller.signal }).call(['status']));
    const holder = await tool.holder();
    controller.abort(reason);
    expect(await call).toBe(reason);
    expect(alive(holder)).toBe(true);
  });
});

describe('gitTry process handling', () => {
  const fakeGit = async (body: string): Promise<{ tool: Script; env: Record<string, string> }> => {
    const tool = await script(body, 'git');
    return { tool, env: { PATH: `${tool.dir}:${process.env.PATH}` } };
  };

  it('kills the whole process group on timeout', async () => {
    const { tool, env } = await fakeGit('$HOLD\nexec sleep 45');
    expect(await gitTry(['fetch'], { env, timeoutMs: TIMEOUT_MS })).toEqual({ stdout: '', stderr: 'git timed out', code: 1 });
    await gone(await tool.holder());
  });

  it('kills the whole process group on abort and rejects with the reason', async () => {
    const { tool, env } = await fakeGit('$HOLD\nexec sleep 45');
    const controller = new AbortController();
    const reason = new Error('shutting down');
    const call = rejection(gitTry(['fetch'], { env, signal: controller.signal }));
    const holder = await tool.holder();
    controller.abort(reason);
    expect(await call).toBe(reason);
    await gone(holder);
  });

  it('succeeds at the deadline when git exited 0 and only a background child is left, which is killed', async () => {
    const { tool, env } = await fakeGit('echo ok\n$HOLD\nexit 0');
    expect(await gitTry(['fetch'], { env, timeoutMs: TIMEOUT_MS })).toEqual({ stdout: 'ok\n', stderr: '', code: 0 });
    await gone(await tool.holder());
  });

  it('keeps the exit code of a git that failed before the deadline and left a background child', async () => {
    const { env } = await fakeGit('$HOLD\nexit 3');
    expect(await gitTry(['fetch'], { env, timeoutMs: TIMEOUT_MS })).toEqual({ stdout: '', stderr: 'git timed out', code: 3 });
  });

  it('never takes an exit 0 that came after the deadline for a success', async () => {
    // SIGKILL lets no trap run; git must not have exited before it either.
    const { env } = await fakeGit("trap 'exit 0' TERM\n$HOLD\nwait");
    expect(await gitTry(['fetch'], { env, timeoutMs: TIMEOUT_MS })).toMatchObject({ stderr: 'git timed out', code: 1 });
  });

  it('never reports success without the output when the runner itself stalled past the deadline', async () => {
    const { env } = await fakeGit('echo " M file.txt"');
    // Seen on Bun 1.4.5: only from the second call on is the output still unread at the timer.
    await gitTry(['status'], { env });
    const call = gitTry(['status'], { env, timeoutMs: 100 });
    // git writes and exits meanwhile; the timer fires before any of it is read.
    Bun.sleepSync(2_000);
    expect(await call).toEqual({ stdout: '', stderr: 'git timed out', code: 1 });
  });

  it('fails above maxBuffer although git exited 0', async () => {
    const { env } = await fakeGit('head -c 200000 /dev/zero\nexit 0');
    expect(await gitTry(['show'], { env, maxBuffer: 199_999 })).toMatchObject({ stderr: 'git stdout maxBuffer exceeded' });
    expect((await gitTry(['show'], { env, maxBuffer: 199_999 })).code).not.toBe(0);
  });

  it('rejects with the reason when the abort comes after git exited 0 and a background child is left', async () => {
    const { tool, env } = await fakeGit('$HOLD\nexit 0');
    const controller = new AbortController();
    const reason = new Error('shutting down');
    const call = rejection(gitTry(['fetch'], { env, signal: controller.signal }));
    await tool.holder();
    await Bun.sleep(500);
    controller.abort(reason);
    expect(await call).toBe(reason);
  });

  it('keeps output that a child of git writes after git itself exited', async () => {
    const { env } = await fakeGit('echo early\n(sleep 1; echo late) &\nexit 0');
    expect(await gitTry(['status'], { env })).toEqual({ stdout: 'early\nlate\n', stderr: '', code: 0 });
  });

  it('keeps a leading byte-order mark', async () => {
    const { env } = await fakeGit("printf '\\357\\273\\277text'");
    expect((await gitTry(['show'], { env })).stdout).toBe('﻿text');
  });

  it('never reports a git that could not start as exit 1, which isAncestor reads as "no"', async () => {
    expect(await gitTry(['status'], { env: { PATH: '' } })).toEqual({ stdout: '', stderr: 'spawn git ENOENT', code: 127 });
    const cwd = path.join(await makeTempDir('itsaplan-raw-'), 'missing');
    expect((await rejection(isAncestor('a', 'b', cwd)) as Error).message).toContain('spawn git ENOENT');
    await fs.rm(path.dirname(cwd), { recursive: true, force: true });
  });
});
