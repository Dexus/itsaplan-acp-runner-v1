import { NotImplementedError } from '../util/errors.js';
import type { RunOutcome } from '../backends/types.js';
import type { ReportContext } from './types.js';

/** Board comment/column reporting (phase 4). */
export async function reportToBoard(_context: ReportContext, _outcome: RunOutcome): Promise<never> {
  throw new NotImplementedError('report.board');
}
