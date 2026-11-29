/**
 * Awaited alternatives to `expect(p).rejects…` / `expect(p).resolves…`.
 * bun:test evaluates those matchers synchronously in a nested event loop,
 * which starves whatever the promise depends on (timers, servers, child
 * processes) and reports unrelated errors raised in that loop as its rejection.
 */
type Pending = Promise<unknown> | (() => Promise<unknown>);

/** The reason `pending` rejected with; throws if it resolves instead. */
export async function rejection(pending: Pending): Promise<unknown> {
  const promise = typeof pending === 'function' ? pending() : pending;
  return promise.then(
    (value) => {
      throw new Error(`expected the promise to reject, but it resolved with ${JSON.stringify(value) ?? String(value)}`);
    },
    (error: unknown) => error,
  );
}

/** The rejection reason of `pending`, wrapped for `expect(fn).toThrow(…)`. */
export async function thrown(pending: Pending): Promise<() => never> {
  const error = await rejection(pending);
  return () => {
    throw error;
  };
}
