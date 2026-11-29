import { NotImplementedError } from '../util/errors.js';
import type { Intake, IntakeFactoryContext } from '../intake/types.js';

/** Queue intake (phase 3). Replace this file; do not change the factory name. */
export function createQueueIntake(_context: IntakeFactoryContext): Intake {
  throw new NotImplementedError('tracker.queue');
}
