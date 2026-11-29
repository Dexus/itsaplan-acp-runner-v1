import { NotImplementedError } from '../util/errors.js';
import type { RunOutcome } from '../backends/types.js';
import type { ReportContext } from './types.js';

export function formatRunComment(_context: ReportContext, _outcome: RunOutcome): string {
  throw new NotImplementedError('report.comments.format');
}
