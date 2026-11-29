import { NotImplementedError } from '../util/errors.js';
import type { Intake, IntakeFactoryContext } from '../intake/types.js';

/** Chat intake (phase 5). Replace this file; do not change the factory name. */
export function createChatIntake(_context: IntakeFactoryContext): Intake {
  throw new NotImplementedError('tracker.chat');
}
