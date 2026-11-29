import { NotImplementedError } from '../util/errors.js';

/** Phase 2: spawn an ACP agent process. */
export interface SpawnAcpOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export async function spawnAcpAgent(_options: SpawnAcpOptions): Promise<never> {
  throw new NotImplementedError('acp.spawn');
}
