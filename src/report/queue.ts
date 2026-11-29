import { NotImplementedError } from '../util/errors.js';
import type { RunOutcome } from '../backends/types.js';
import type { ReportContext } from './types.js';

/** Queue result reporting (phase 3). */
export async function reportToQueue(_context: ReportContext, _outcome: RunOutcome): Promise<never> {
  throw new NotImplementedError('report.queue');
}
