import { NotImplementedError } from '../util/errors.js';

/**
 * Orca workspace provider (phase 6). Later workers replace this file.
 */
export interface OrcaWorkspaceOptions {
  branch: string;
  repo: string;
}

export async function ensureOrcaWorktree(_options: OrcaWorkspaceOptions): Promise<never> {
  throw new NotImplementedError('workspace.orca');
}

export async function probeOrca(): Promise<never> {
  throw new NotImplementedError('workspace.orca.probe');
}
