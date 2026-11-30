import { promises as fs } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { makeTempDir } from '../fixtures/tmp-repo.js';

const CHILD = path.join(import.meta.dir, '..', 'fixtures', 'ask-terminal.ts');
/** How long a child that should be gone may take before the test calls it stuck. */
const EXIT_DEADLINE_MS = 20_000;

const open: Array<() => Promise<void>> = [];

/** One scenario of the fixture on a real pseudo terminal. */
function start(...scenario: string[]) {
  return launch([process.execPath, CHILD, ...scenario]);
}

/** The scenario 'one' behind a redirection; then the shell shows its output file and the next line on the terminal. */
async function redirected(redirection: string) {
  const dir = await makeTempDir('itsaplan-ask-');
  open.push(() => fs.rm(dir, { recursive: true, force: true }));
  const script = `"$0" "$1" one ${redirection}; cat "$2" 2>/dev/null; read -r line; echo "LEFT <$line>"`;
  return launch(['sh', '-c', script, process.execPath, CHILD, path.join(dir, 'out')]);
}

function launch(argv: string[]) {
  let text = '';
  const child = Bun.spawn(argv, {
    terminal: {
      data(_terminal, data) {
        text += new TextDecoder().decode(data);
      },
    },
  });
  const terminal = child.terminal!;
  open.push(async () => {
    child.kill('SIGKILL');
    await child.exited;
    terminal.close();
  });
  return {
    terminal,
    signal: () => child.signalCode,
    text: () => text,
    type: (input: string) => void terminal.write(input),
    go: () => child.kill('SIGUSR2'),
    async seen(expected: string): Promise<void> {
      while (!text.includes(expected)) {
        // A signal leaves the exit code null.
        if (child.exitCode !== null || child.signalCode !== null) throw new Error(`exited without ${JSON.stringify(expected)}: ${text}`);
        await Bun.sleep(5);
      }
    },
    /** The exit code, or 'still running': nothing may keep the process alive once the prompts are done. */
    async exited(): Promise<number | string> {
      const deadline = Promise.withResolvers<string>();
      const timer = setTimeout(() => deadline.resolve('still running'), EXIT_DEADLINE_MS);
      const result = await Promise.race([child.exited, deadline.promise]);
      clearTimeout(timer);
      return result;
    },
  };
}

afterEach(async () => {
  for (const close of open.splice(0)) await close();
});

describe('ask mode on a terminal', () => {
  async function two() {
    const run = start('two');
    await run.seen('tool A');
    run.go();
    await run.seen('ASKED B');
    return run;
  }

  it('exits after the last answered prompt', async () => {
    const run = start('one');
    await run.seen('tool A');
    run.type('y\n');
    await run.seen('DONE');
    expect(await run.exited()).toBe(0);
    expect(run.text()).toContain('RESULT A allow');
  });

  it('gives the line typed after an aborted prompt to the next prompt', async () => {
    const run = start('abort-open');
    await run.seen('tool A');
    run.go();
    await run.seen('RESULT A cancelled');
    await run.seen('tool B');
    run.type('y\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT B allow');
    expect(await run.exited()).toBe(0);
  });

  it('shows the second prompt only after the first is answered', async () => {
    const run = await two();
    run.type('n\n');
    await run.seen('RESULT A deny');
    await run.seen('tool B');
    run.type('y\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT B allow');
    expect(run.text().indexOf('tool B')).toBeGreaterThan(run.text().indexOf('RESULT A'));
  });

  it('settles an aborted queued prompt at once, without showing it or touching the open one', async () => {
    const run = await two();
    run.go();
    await run.seen('RESULT B cancelled');
    expect(run.text()).not.toContain('RESULT A');
    run.type('y\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A allow');
    expect(run.text()).not.toContain('tool B');
    expect(await run.exited()).toBe(0);
  });

  it('does not let the rest of a pasted block answer the next prompt', async () => {
    const run = await two();
    run.type('y\ny\ny\n');
    await run.seen('RESULT A allow');
    await run.seen('tool B');
    run.type('n\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT B deny');
  });

  it('does not let a line typed before the prompt answer it', async () => {
    const run = start('late');
    await run.seen('READY');
    run.type('y\n');
    // The terminal echoes a line when it takes it in, before anyone reads it.
    await run.seen('y\r\n');
    run.go();
    await run.seen('tool A');
    run.type('n\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A deny');
  });

  it('does not complete an answer half-typed before the first prompt', async () => {
    const run = start('late');
    await run.seen('READY');
    run.type('y');
    await run.seen('READY\r\ny');
    run.go();
    await run.seen('tool A');
    run.type('\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A deny');
  });

  it.each([
    ['stderr', '2>/dev/null'],
    ['stdout and stderr', '>"$2" 2>&1'],
  ])('denies without reading stdin when %s is redirected: nobody sees the question', async (_streams, redirection) => {
    const run = await redirected(redirection);
    const { localFlags } = run.terminal;
    run.type('early\n');
    await run.seen('early\r\n');
    // A prompt nobody sees would take one of these for its answer.
    const typing = setInterval(() => run.type('y\n'), 700);
    await run.seen('RESULT A');
    clearInterval(typing);
    expect(run.text()).toContain('RESULT A deny');
    expect(run.terminal.localFlags).toBe(localFlags);
    await run.seen('LEFT <');
    expect(run.text()).toContain('LEFT <early>');
    expect(run.text()).not.toContain('tool A');
  });

  it('prompts when only stdout is redirected', async () => {
    const run = await redirected('>"$2"');
    await run.seen('tool A');
    run.type('y\n');
    await run.seen('RESULT A allow');
  });

  it.each([
    ['a line', 'the quiet wait', 1, 'y\n', 'n\n'],
    ['half an answer', 'the quiet wait', 1, 'y', '\n'],
    ['a line', 'the last look', 2, 'y\n', 'n\n'],
    ['half an answer', 'the last look', 2, 'y', '\n'],
  ] as const)('does not take %s typed during a stall in %s as the answer', async (_what, _where, nth, early, answer) => {
    const dir = await makeTempDir('itsaplan-ask-');
    open.push(() => fs.rm(dir, { recursive: true, force: true }));
    const go = path.join(dir, 'go');
    const run = start('stall', String(nth), go);
    await run.seen('STALLED');
    run.type(early);
    await Bun.write(go, '');
    await run.seen('tool A');
    run.type(answer);
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A deny');
  });

  it('does not complete a half-typed answer to an aborted prompt', async () => {
    const run = start('abort-open');
    await run.seen('tool A');
    run.type('y');
    await run.seen('[y/N] y');
    run.go();
    await run.seen('tool B');
    run.type('\n');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT B deny');
  });

  it('denies the open and the queued prompt on EOF, and exits', async () => {
    const run = await two();
    run.type('\x04');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A deny');
    expect(run.text()).toContain('RESULT B deny');
    expect(await run.exited()).toBe(0);
  });

  it('denies a half-typed answer when the input ends', async () => {
    const run = start('one');
    await run.seen('tool A');
    run.type('y');
    await run.seen('[y/N] y');
    // The first ctrl-d hands over the "y" without a newline, the second ends the input.
    run.type('\x04\x04');
    await run.seen('DONE');
    expect(run.text()).toContain('RESULT A deny');
    expect(await run.exited()).toBe(0);
  });

  /** A run in the middle of the discard phase: steady input holds it (raw mode) open until it shows up here. */
  async function discarding(scenario: string) {
    const run = start(scenario);
    const cooked = run.terminal.localFlags;
    await run.seen('READY');
    while (run.terminal.localFlags === cooked && !run.text().includes('tool A')) {
      run.type('x');
      await Bun.sleep(5);
    }
    return { ...run, cooked };
  }

  it('lets ctrl-\\ quit while typed-ahead input is discarded, with the terminal restored', async () => {
    const run = await discarding('interrupt');
    run.type('\x1c');
    await run.exited();
    expect(run.signal()).toBe('SIGQUIT');
    expect(run.terminal.localFlags).toBe(run.cooked);
  });

  it('denies unseen when ctrl-\\ is caught: input typed after it could not be discarded', async () => {
    const run = await discarding('quit');
    run.type('\x1c');
    await run.seen('DONE');
    expect(run.text()).toContain('QUIT');
    expect(run.text()).toContain('RESULT A deny');
    expect(run.text()).not.toContain('tool A');
    expect(await run.exited()).toBe(0);
  });

  it('keeps ctrl-c working while typed-ahead input is discarded', async () => {
    const run = await discarding('interrupt');
    run.type('\x03');
    await run.seen('DONE');
    expect(run.text()).toContain('INTERRUPTED');
    expect(run.text()).toContain('RESULT A cancelled');
    expect(await run.exited()).toBe(0);
  });
});
