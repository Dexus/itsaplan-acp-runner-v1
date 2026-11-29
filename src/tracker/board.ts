import { NotImplementedError } from '../util/errors.js';
import type { Intake, IntakeFactoryContext } from '../intake/types.js';

/** Board intake (phase 4). Replace this file; do not change the factory name. */
export function createBoardIntake(_context: IntakeFactoryContext): Intake {
  throw new NotImplementedError('tracker.board');
}
