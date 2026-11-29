import { NotImplementedError } from '../util/errors.js';

/** Phase 2: connect an ACP client to an agent over stdio. */
export interface ConnectAcpOptions {
  command: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

export async function connectAcp(_options: ConnectAcpOptions): Promise<never> {
  throw new NotImplementedError('acp.connect');
}

/** Doctor probe; the ACP phase replaces this. */
export async function probeAcp(): Promise<never> {
  throw new NotImplementedError('acp.probe');
}
