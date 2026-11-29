export {
  WorkspaceManager,
  WorkspaceError,
  type EnsureInput,
  type EnsureOptions,
  type EnsureResult,
  type PushResult,
  type WorkspaceDetails,
  type WorkspaceManagerOptions,
  type WorkspaceStatus,
} from './worktree.js';
export { branchNameFor, issueKey, worktreeDirectoryName } from './branch.js';
export * from './git.js';
export { StateLock, LockError, readLock, isProcessAlive, type LockInfo } from './lock.js';
export { buildHandoff, resultFilePath, type HandoffComment, type HandoffInput, type HandoffRun } from './handoff.js';
export { syncWithRemote, type SyncInput } from './sync.js';
