export { spawnAcpAgent, type SpawnAcpOptions, type SpawnedAgent, type AgentExit } from './spawn.js';
export {
  connectAcp,
  probeAcp,
  type ConnectAcpOptions,
  type AcpPromptSpec,
  type AcpPromptOutcome,
  type AcpSessionInfo,
  type AcpProbeResult,
} from './connection.js';
export {
  resolvePreset,
  resolveOnPath,
  agentFromOverride,
  PRESET_NAMES,
  type AcpPreset,
  type AcpPresetSource,
  type ResolvePresetOptions,
} from './presets.js';
export {
  createPermissionHandler,
  decidePermission,
  destructiveCommandLabel,
  type PermissionRequest,
  type PermissionDecision,
  type PermissionOutcome,
  type PermissionHandlerOptions,
} from './permissions.js';
export { mapSessionUpdate, contentText, SessionUpdateQueue } from './updates.js';
export { AcpSessionStore } from './sessions.js';
export { AcpError, AcpSpawnError, AcpAuthRequiredError, AcpTimeoutError, AcpCrashError } from './errors.js';
