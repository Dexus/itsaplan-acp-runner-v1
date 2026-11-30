/**
 * Preloaded into the CLI by signals.test.ts: holds up the message of the first
 * signal, so that a second signal arrives while the handler is still running.
 */
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = ((text: string) => {
  const result = write(text);
  if (/to force\)/.test(text)) Bun.sleepSync(500);
  return result;
}) as typeof process.stderr.write;
