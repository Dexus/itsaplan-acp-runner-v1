import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { FakeItsaplanServer } from './server.js';
import { buildHarness, makeRemoteRepo, waitFor, type Harness, type RemoteRepo } from './harness.js';

const CLI = path.resolve(import.meta.dir, '../../src/cli.ts');
const SLOW_MESSAGE = path.resolve(import.meta.dir, '../fixtures/slow-signal-message.ts');

describe('e2e signals', () => {
  let server: FakeItsaplanServer;
  let remote: RemoteRepo;
  let harness: Harness;
  let child: Bun.Subprocess<'ignore', 'pipe', 'pipe'> | undefined;

  beforeAll(async () => {
    server = new FakeItsaplanServer();
    await server.start();
  });

  afterAll(async () => {
    await server.stop();
  });

  afterEach(async () => {
    // The agent ends with its stdin, which dies with the CLI.
    child?.kill('SIGKILL');
    await child?.exited;
    await harness.cleanup();
    await remote.cleanup();
  });

  /** A CLI process whose agent is in the middle of a turn. */
  async function startTurn(command: 'exec' | 'run', mode: string) {
    remote = await makeRemoteRepo();
    const log = path.join(remote.root, 'requests.log');
    harness = await buildHarness({
      remote,
      serverUrl: server.baseUrl,
      enable: { queue: true },
      push: 'never',
      agentEnv: { FAKE_ACP_MODE: mode, FAKE_ACP_LOG: log },
    });
    const id = crypto.randomUUID();
    if (command === 'run') server.enqueueRun({ id, issueId: 1, issueIdentifier: 'APP-1' });
    const args = command === 'run' ? ['run'] : ['exec', '--issue', 'APP-1'];
    const started = Bun.spawn([process.execPath, '--preload', SLOW_MESSAGE, CLI, ...args, '--config', await harness.configPath()], {
      env: process.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    child = started;
    let stderr = '';
    const collected = (async () => {
      for await (const chunk of started.stderr.pipeThrough(new TextDecoderStream())) stderr += chunk;
    })();
    await waitFor(() => fs.readFile(log, 'utf8').then((text) => text.includes('session/prompt'), () => false), 30_000, 20);
    return {
      kill: (signal: NodeJS.Signals) => started.kill(signal),
      seen: (text: string) => waitFor(() => stderr.includes(text), 20_000, 5),
      async ended() {
        await Promise.all([started.exited, collected]);
        return { code: started.exitCode, signal: started.signalCode, forced: stderr.includes('forcing exit\n') };
      },
    };
  }

  it.each([
    ['exec', 'SIGINT', 'SIGINT'],
    ['run', 'SIGINT', 'SIGINT'],
    ['run', 'SIGTERM', 'SIGTERM'],
    ['run', 'SIGINT', 'SIGTERM'],
    ['run', 'SIGTERM', 'SIGINT'],
  ] as const)('%s: %s and %s while the first is being handled force the exit, with the line', async (command, first, second) => {
    const cli = await startTurn(command, 'ignore-cancel');
    cli.kill(first);
    await cli.seen('to force)');
    cli.kill(second);
    expect(await cli.ended()).toEqual({ code: 130, signal: null, forced: true });
  });

  it('exec: a second SIGINT long after the first forces the exit, with the line', async () => {
    const cli = await startTurn('exec', 'ignore-cancel');
    cli.kill('SIGINT');
    await cli.seen('to force)');
    await Bun.sleep(1_500);
    cli.kill('SIGINT');
    expect(await cli.ended()).toEqual({ code: 130, signal: null, forced: true });
  });

  it.each([
    ['exec', 'SIGINT', 1],
    ['run', 'SIGINT', 0],
    ['run', 'SIGTERM', 0],
  ] as const)('%s: one %s cancels the agent run and exits by itself', async (command, signal, code) => {
    const cli = await startTurn(command, 'slow');
    cli.kill(signal);
    expect(await cli.ended()).toEqual({ code, signal: null, forced: false });
    expect(harness.ledger.listRuns({ limit: 10 }).map((run) => run.status)).toEqual(['canceled']);
  });
});
