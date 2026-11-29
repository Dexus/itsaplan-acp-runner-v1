import { NotImplementedError } from '../util/errors.js';
import type { Backend, BackendRunInput, RunOutcome } from './types.js';

export interface OrcaBackendOptions {
  agent?: string;
  model?: string | null;
  effort?: string | null;
}

/** Opt-in Orca execution backend. Phase 6 replaces the body of `run`. */
export class OrcaBackend implements Backend {
  readonly name = 'orca';
  readonly options: OrcaBackendOptions;

  constructor(options: OrcaBackendOptions = {}) {
    this.options = options;
  }

  async run(_input: BackendRunInput): Promise<RunOutcome> {
    throw new NotImplementedError('backends.orca.run');
  }
}

/** Doctor probe for the Orca CLI. */
export async function probeOrca(): Promise<never> {
  throw new NotImplementedError('backends.orca.probe');
}
