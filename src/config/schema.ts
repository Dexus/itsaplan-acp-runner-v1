import os from 'node:os';
import path from 'node:path';

/** Supported workspace providers. */
export type WorkspaceProvider = 'git' | 'orca';
/** Supported agent execution providers. */
export type ExecutionProvider = 'acp' | 'orca';
export type SyncMode = 'ff' | 'none';
export type PushPolicy = 'on-success' | 'never' | 'always';
export type PermissionMode = 'workspace' | 'strict' | 'ask';
export type AgentPreset = 'claude' | 'codex' | 'opencode' | 'custom';
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface QueueIntakeConfig {
  enabled: boolean;
  concurrency: number;
}

export interface BoardIntakeConfig {
  enabled: boolean;
  columns: string[];
  labels: string[];
  intervalMs: number;
  /**
   * Optional assignee filter: a row is eligible only when its
   * `assigneeUserId` or `delegateUserId` equals this value (id or name).
   */
  assignee?: string | number | null;
  /**
   * Escape hatch from the delegation-first default: when false (default),
   * a board row is eligible only when its `assigneeUserId` or
   * `delegateUserId` equals one of the configured agents' user ids.
   * `true` restores the pre-delegation behavior (any assignee).
   */
  anyAssignee?: boolean;
}

export interface ChatIntakeConfig {
  enabled: boolean;
}

export interface IntakeConfig {
  /**
   * Instance-level cap on the total number of runs executing at once across
   * every agent and intake of this instance. Unset means no cap beyond the
   * per-agent limits.
   */
  concurrency?: number;
  queue: QueueIntakeConfig;
  board: BoardIntakeConfig;
  chat: ChatIntakeConfig;
}

export interface AgentConfig {
  preset: AgentPreset;
  command: string | null;
  args: string[];
  model: string | null;
  effort: string | null;
  /**
   * The agent's API key: the one It's a Plan shows once when you create the
   * external agent. One key per agent — it claims queue runs, answers chat,
   * reports results, and posts worklogs.
   */
  apiKey?: string;
  /**
   * Explicit Orca agent id for `execution.provider=orca`; wins over the
   * preset mapping (claude/codex, opencode -> opencode2).
   */
  orcaAgent?: string | null;
  env: Record<string, string>;
}

/**
 * One delegable agent of an instance. Each entry carries its own API key and
 * the unique `name` recorded on every ledger run, report, and comment.
 */
export interface AgentEntryConfig extends AgentConfig {
  /** Unique per instance; used in ledger runs, reports, and logs. */
  name: string;
  /** Per-agent queue concurrency; default is `intake.queue.concurrency`. */
  concurrency?: number;
}

export interface WorkspaceConfig {
  provider: WorkspaceProvider;
  branchTemplate: string;
  base: string;
  root: string;
  sync: SyncMode;
  push: PushPolicy;
}

export interface OrcaExecutionConfig {
  mode: 'worker';
  runPerProject: boolean;
}

export interface ExecutionConfig {
  provider: ExecutionProvider;
  orca: OrcaExecutionConfig;
  timeoutMs: number;
}

export interface PermissionsConfig {
  mode: PermissionMode;
  allow: string[];
  deny: string[];
}

export interface BoardReportingConfig {
  comment: boolean;
  moveTo: string | null;
}

export interface ReportingConfig {
  queue: boolean;
  board: BoardReportingConfig;
  chat: boolean;
  /**
   * Post a worklog of invested time (`POST /issues/{id}/worklogs`) after
   * every issue-bound queue or board run. Chat never posts one.
   */
  worklog: boolean;
}

export interface InstanceConfig {
  name: string;
  url: string;
  project: string;
  repo: string;
  /** Machine label included in logs and reports; defaults to the hostname. */
  machine?: string | null;
  /**
   * One optional personal API key (Account settings → API keys), for the
   * things an agent key may not do: board scanning and reading run traces
   * with `logs`. Only required when `intake.board.enabled` is true.
   */
  personalApiKey?: string;
  intake: IntakeConfig;
  /**
   * Delegable agents. The single `agent` shorthand parses to exactly one
   * entry named after its preset.
   */
  agents: AgentEntryConfig[];
  /**
   * Derived view of `agents[0]` (preset/command/args/model/effort/env);
   * kept for single-agent call sites such as `exec` and secret redaction.
   */
  agent: AgentConfig;
  workspace: WorkspaceConfig;
  execution: ExecutionConfig;
  permissions: PermissionsConfig;
  reporting: ReportingConfig;
}

export interface Config {
  stateDir: string;
  logLevel: LogLevel;
  instances: InstanceConfig[];
}

export const DEFAULT_STATE_DIR = '~/.itsaplan-acp';
export const DEFAULT_WORKTREE_ROOT = '~/.itsaplan-acp/worktrees';
export const DEFAULT_BRANCH_TEMPLATE = 'itsaplan/{identifier}';
export const DEFAULT_BASE_BRANCH = 'main';
export const DEFAULT_BOARD_INTERVAL_MS = 30_000;
export const DEFAULT_TIMEOUT_MS = 1_800_000;
export const DEFAULT_CONCURRENCY = 1;

export function defaultIntake(): IntakeConfig {
  return {
    queue: { enabled: true, concurrency: DEFAULT_CONCURRENCY },
    board: {
      // Delegation-first default: agents work only on what the server hands
      // them. Board users must opt in with `intake.board.enabled: true`.
      enabled: false,
      columns: [],
      labels: [],
      intervalMs: DEFAULT_BOARD_INTERVAL_MS,
    },
    chat: { enabled: true },
  };
}

export function defaultAgent(): AgentConfig {
  return {
    preset: 'claude',
    command: null,
    args: [],
    model: null,
    effort: null,
    env: {},
  };
}

export function defaultWorkspace(): WorkspaceConfig {
  return {
    provider: 'git',
    branchTemplate: DEFAULT_BRANCH_TEMPLATE,
    base: DEFAULT_BASE_BRANCH,
    root: DEFAULT_WORKTREE_ROOT,
    sync: 'ff',
    push: 'on-success',
  };
}

export function defaultExecution(): ExecutionConfig {
  return {
    provider: 'acp',
    orca: { mode: 'worker', runPerProject: true },
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
}

export function defaultPermissions(): PermissionsConfig {
  return { mode: 'workspace', allow: [], deny: [] };
}

export function defaultReporting(): ReportingConfig {
  return {
    queue: true,
    board: { comment: true, moveTo: 'In Review' },
    chat: true,
    worklog: true,
  };
}

/** Expand a leading `~` or `~/` to the current user's home directory. */
export function expandHome(input: string, home: string = os.homedir()): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2));
  }
  return input;
}

const INVALID_BRANCH_CHARS = /[\s~^:?*[\]\\]+/g;
const UNSAFE_BRANCH_CHARS = /[^A-Za-z0-9._/-]+/g;

/**
 * Produce a git-safe branch name. Case is preserved (uppercase identifiers are
 * normal), invalid characters become `-`, runs collapse, and the result is at
 * most 120 characters. The function never returns a name with `..`, a leading
 * or trailing separator, or a `.lock` suffix.
 */
export function sanitizeBranchName(input: string, maxLength = 120): string {
  let value = input
    .replace(INVALID_BRANCH_CHARS, '-')
    .replace(UNSAFE_BRANCH_CHARS, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/\/{2,}/g, '/')
    .replace(/-{2,}/g, '-')
    .replace(/\/-+/g, '/')
    .replace(/-+\//g, '/')
    .replace(/^[.\-/]+/, '')
    .replace(/[.\-/]+$/, '')
    .replace(/\.lock$/i, '');

  if (value.length > maxLength) {
    value = value.slice(0, maxLength).replace(/[.\-/]+$/, '');
  }
  return value;
}

/** Sanitize a single filesystem path segment (no slashes). */
export function sanitizePathSegment(input: string, fallback = 'unknown'): string {
  const value = sanitizeBranchName(input)
    .replace(/\//g, '-')
    .replace(/^[.\-/]+/, '')
    .replace(/[.\-/]+$/, '');
  return value.length > 0 ? value : fallback;
}

/** Stable reference for an instance/project pair, e.g. `work/APP`. */
export function projectRef(instanceName: string, project: string): string {
  return `${instanceName}/${project}`;
}

/** Ledger id for an API issue: `<projectRef>:<issueId>`. */
export function apiIssueRef(instanceName: string, project: string, issueId: number): string {
  return `${projectRef(instanceName, project)}:${issueId}`;
}

/** Ledger id for an issue referenced only by identifier: `<projectRef>:ident:<KEY>`. */
export function identifierIssueRef(instanceName: string, project: string, identifier: string): string {
  return `${projectRef(instanceName, project)}:ident:${identifier}`;
}

/**
 * Every configured secret value across the instances: each agent `apiKey`,
 * the optional `personalApiKey`, and all `agent.env` values. One shared
 * list feeds the log redactor and every server-bound payload redaction.
 */
export function configSecrets(config: Pick<Config, 'instances'>): string[] {
  const secrets: string[] = [];
  for (const instance of config.instances) {
    if (typeof instance.personalApiKey === 'string' && instance.personalApiKey.length > 0) {
      secrets.push(instance.personalApiKey);
    }
    for (const agent of instance.agents) {
      if (typeof agent.apiKey === 'string' && agent.apiKey.length > 0) secrets.push(agent.apiKey);
      for (const value of Object.values(agent.env)) {
        if (typeof value === 'string' && value.length > 0) secrets.push(value);
      }
    }
  }
  return [...new Set(secrets)];
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
