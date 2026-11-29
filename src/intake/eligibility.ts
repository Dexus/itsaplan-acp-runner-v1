import { NotImplementedError } from '../util/errors.js';
import type { BoardIntakeConfig } from '../config/schema.js';
import type { TrackerIssue } from '../tracker/types.js';

export interface EligibilityContext {
  board: BoardIntakeConfig;
  project: string;
  agentLabels?: string[];
}

export function isEligible(_issue: TrackerIssue, _context: EligibilityContext): boolean {
  throw new NotImplementedError('intake.eligibility');
}
