import { NotImplementedError } from '../util/errors.js';
import type { InstanceConfig } from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';

export interface SchedulerOptions {
  ledger: Ledger;
  instances: InstanceConfig[];
  once?: boolean;
}

/** Phase 3-5: claim work, enforce concurrency, and run backends. */
export class Scheduler {
  constructor(_options: SchedulerOptions) {}

  async run(_signal: AbortSignal): Promise<never> {
    throw new NotImplementedError('intake.scheduler.run');
  }
}
