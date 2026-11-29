import { NotImplementedError } from '../util/errors.js';
import type { AgentConfig } from '../config/schema.js';

export interface AcpPreset {
  command: string;
  args: string[];
  source: 'local' | 'npx' | 'custom';
}

export function resolvePreset(_agent: AgentConfig): AcpPreset {
  throw new NotImplementedError('acp.presets.resolve');
}
