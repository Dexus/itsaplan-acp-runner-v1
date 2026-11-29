/**
 * Shared sleep helpers. `sleep` resolves early when the signal aborts
 * (pacing loops that re-check the signal); `abortAwareSleep` rejects with
 * the abort reason (retry loops that must stop on abort).
 */

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function abortErrorFrom(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('request aborted');
  error.name = 'AbortError';
  return error;
}

/** Sleep that wakes up (rejecting with the abort error) when the signal fires. */
export function abortAwareSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortErrorFrom(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort(): void {
      clearTimeout(timer);
      reject(abortErrorFrom(signal!));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
