import { NotImplementedError } from '../util/errors.js';
import type { PermissionsConfig } from '../config/schema.js';

export interface PermissionRequest {
  sessionId: string;
  toolCallId?: string;
  title?: string;
  rawInput?: unknown;
}

export function createPermissionHandler(_config: PermissionsConfig, _workspaceRoot: string): (request: PermissionRequest) => Promise<boolean> {
  throw new NotImplementedError('acp.permissions');
}
