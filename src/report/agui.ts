import { NotImplementedError } from '../util/errors.js';
import type { RunOutcome } from '../backends/types.js';
import type { ReportContext } from './types.js';

/** Chat AG-UI event reporting (phase 5). */
export async function reportToChat(_context: ReportContext, _outcome: RunOutcome): Promise<never> {
  throw new NotImplementedError('report.agui');
}
