/**
 * Runs `ask` mode prompts on the real process terminal for ask-terminal.test.ts.
 * argv: the scenario. SIGUSR2 is the test's "go on"; it keeps nothing alive.
 */
import { existsSync } from 'node:fs';
import { createPermissionHandler } from '../../src/acp/permissions.js';

const signals: Array<() => void> = [];
process.on('SIGUSR2', () => signals.shift()?.());
const go = (): Promise<void> => new Promise((resolve) => signals.push(resolve));

async function ask(name: string, signal?: AbortSignal): Promise<void> {
  const handler = createPermissionHandler({ mode: 'ask', allow: [], deny: [] }, process.cwd(), { signal });
  const { outcome } = await handler({
    sessionId: name,
    title: `tool ${name}`,
    kind: 'read',
    options: [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ],
  });
  process.stdout.write(`RESULT ${name} ${outcome.outcome === 'selected' ? outcome.optionId : outcome.outcome}\n`);
}

const controller = new AbortController();

switch (process.argv[2]) {
  case 'one':
    await ask('A');
    break;
  case 'late': {
    // The test types before the prompt exists, then says go.
    const alive = setInterval(() => {}, 60_000);
    process.stdout.write('READY\n');
    await go();
    clearInterval(alive);
    await ask('A');
    break;
  }
  case 'stall': {
    // The process stalls just before the nth timer of the discard phase fires, until the
    // test made the file: what is typed meanwhile is unread when the timer's code runs.
    const [nth, file] = [Number(process.argv[3]), process.argv[4]!];
    const timer = globalThis.setTimeout;
    let count = 0;
    globalThis.setTimeout = ((callback: () => void, ms: number) =>
      timer(() => {
        if (process.stdin.isRaw && (count += 1) === nth) {
          process.stdout.write('STALLED\n');
          // Long enough to count as a stall however fast the test is.
          do Bun.sleepSync(50);
          while (!existsSync(file));
        }
        callback();
      }, ms)) as typeof setTimeout;
    await ask('A');
    break;
  }
  case 'abort-open':
    void go().then(() => controller.abort());
    await ask('A', controller.signal);
    await ask('B');
    break;
  case 'two': {
    // B is asked while the prompt for A is open; a second go aborts B.
    const first = ask('A');
    await go();
    const second = ask('B', controller.signal);
    void go().then(() => controller.abort());
    process.stdout.write('ASKED B\n');
    await Promise.all([first, second]);
    break;
  }
  case 'quit':
    process.on('SIGQUIT', () => process.stdout.write('QUIT\n'));
    process.stdout.write('READY\n');
    await ask('A');
    break;
  case 'interrupt':
    process.once('SIGINT', () => {
      process.stdout.write('INTERRUPTED\n');
      controller.abort();
    });
    process.stdout.write('READY\n');
    await ask('A', controller.signal);
    break;
}
process.stdout.write('DONE\n');
