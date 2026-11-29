import type { AgentConfig } from '../config/schema.js';
import { NotImplementedError } from '../util/errors.js';
import type { Backend, BackendRunInput, RunOutcome } from './types.js';

export interface AcpBackendOptions {
  agent?: AgentConfig;
  timeoutMs?: number;
}

/** Default execution backend. Phase 2 replaces the body of `run`. */
export class AcpBackend implements Backend {
  readonly name = 'acp';
  readonly options: AcpBackendOptions;

  constructor(options: AcpBackendOptions = {}) {
    this.options = options;
  }

  async run(_input: BackendRunInput): Promise<RunOutcome> {
    throw new NotImplementedError('backends.acp.run');
  }
}
