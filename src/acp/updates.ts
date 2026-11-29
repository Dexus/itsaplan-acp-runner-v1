import { NotImplementedError } from '../util/errors.js';
import type { RunEvent } from '../backends/types.js';

export function mapSessionUpdate(_update: unknown, _at?: number): RunEvent {
  throw new NotImplementedError('acp.updates');
}
