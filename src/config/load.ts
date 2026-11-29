import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConfigError } from '../util/errors.js';
import {
  DEFAULT_BASE_BRANCH,
  DEFAULT_BOARD_INTERVAL_MS,
  DEFAULT_BRANCH_TEMPLATE,
  DEFAULT_CONCURRENCY,
  DEFAULT_STATE_DIR,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WORKTREE_ROOT,
  defaultAgent,
  defaultExecution,
  defaultIntake,
  defaultPermissions,
  defaultReporting,
  defaultWorkspace,
  expandHome,
  isHttpUrl,
  type AgentConfig,
  type AgentEntryConfig,
  type AgentPreset,
  type BoardIntakeConfig,
  type ChatIntakeConfig,
  type Config,
  type ExecutionConfig,
  type ExecutionProvider,
  type InstanceConfig,
  type IntakeConfig,
  type LogLevel,
  type PermissionMode,
  type PermissionsConfig,
  type PushPolicy,
  type QueueIntakeConfig,
  type ReportingConfig,
  sanitizePathSegment,
  type SyncMode,
  type WorkspaceConfig,
  type WorkspaceProvider,
} from './schema.js';

export const CONFIG_ENV_VAR = 'ITSAPLAN_ACP_CONFIG';
export const CONFIG_FILE_NAME = 'itsaplan-acp.json';

/** Published JSON Schema for `itsaplan-acp.json`; written as `$schema` by init. */
export const SCHEMA_URL = 'https://raw.githubusercontent.com/Dexus/itsaplan-acp-runner-v1/main/schema/itsaplan-acp.schema.json';

export interface LoadConfigOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}

export interface ConfigLocation {
  path: string;
  source: 'flag' | 'env' | 'cwd' | 'home';
}

const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];
const WORKSPACE_PROVIDERS: readonly WorkspaceProvider[] = ['git', 'orca'];
const EXECUTION_PROVIDERS: readonly ExecutionProvider[] = ['acp', 'orca'];
const SYNC_MODES: readonly SyncMode[] = ['ff', 'none'];
const PUSH_POLICIES: readonly PushPolicy[] = ['on-success', 'never', 'always'];
const PERMISSION_MODES: readonly PermissionMode[] = ['workspace', 'strict', 'ask'];
const AGENT_PRESETS: readonly AgentPreset[] = ['claude', 'codex', 'opencode', 'custom'];
const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(jsonPath: string, message: string): never {
  throw new ConfigError(`${jsonPath}: ${message}`, { path: jsonPath });
}

/** Resolve the config file using the documented discovery order. */
export async function findConfigFile(explicitPath?: string, options: LoadConfigOptions = {}): Promise<ConfigLocation | null> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const candidates: Array<{ value: string | undefined; source: ConfigLocation['source'] }> = [
    { value: explicitPath, source: 'flag' },
    { value: env[CONFIG_ENV_VAR], source: 'env' },
    { value: path.join(cwd, CONFIG_FILE_NAME), source: 'cwd' },
    { value: path.join(home, '.itsaplan-acp', 'config.json'), source: 'home' },
  ];

  for (const candidate of candidates) {
    if (!candidate.value) continue;
    const resolved = path.resolve(cwd, expandHome(candidate.value, home));
    try {
      const stat = await fs.stat(resolved);
      if (stat.isFile()) return { path: resolved, source: candidate.source };
    } catch {
      if (candidate.source === 'flag' || candidate.source === 'env') {
        // An explicitly requested file must exist; discovery candidates may be absent.
        throw new ConfigError(`config file not found: ${resolved}`, {
          details: { path: resolved, source: candidate.source },
        });
      }
    }
  }
  return null;
}

/** Interpolate `${VAR}` in every string value. */
export function interpolateConfig(value: unknown, env: NodeJS.ProcessEnv = process.env, jsonPath = '$'): unknown {
  if (typeof value === 'string') {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
      const resolved = env[name];
      if (resolved === undefined) {
        fail(jsonPath, `missing environment variable "${name}"`);
      }
      return resolved;
    });
  }
  if (Array.isArray(value)) {
    return value.map((item, index) => interpolateConfig(item, env, `${jsonPath}[${index}]`));
  }
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = interpolateConfig(item, env, jsonPath === '$' ? key : `${jsonPath}.${key}`);
    }
    return result;
  }
  return value;
}

function requiredObject(value: unknown, jsonPath: string): Record<string, unknown> {
  if (!isRecord(value)) fail(jsonPath, 'must be an object');
  return value;
}

function optionalObject(value: unknown, jsonPath: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) fail(jsonPath, 'must be an object');
  return value;
}

function requiredString(object: Record<string, unknown>, key: string, jsonPath: string): string {
  const value = object[key];
  if (value === undefined || value === null) fail(jsonPath, 'is required');
  if (typeof value !== 'string') fail(jsonPath, 'must be a string');
  if (value.trim().length === 0) fail(jsonPath, 'must not be empty');
  return value;
}

function optionalString(object: Record<string, unknown>, key: string, jsonPath: string): string | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') fail(jsonPath, 'must be a string');
  if (value.trim().length === 0) fail(jsonPath, 'must not be empty');
  return value;
}

function optionalNullableString(object: Record<string, unknown>, key: string, jsonPath: string): string | null | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'string') fail(jsonPath, 'must be a string or null');
  if (value.trim().length === 0) fail(jsonPath, 'must not be empty');
  return value;
}

function optionalBoolean(object: Record<string, unknown>, key: string, jsonPath: string): boolean | undefined {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') fail(jsonPath, 'must be a boolean');
  return value;
}

function optionalPositiveInteger(
  object: Record<string, unknown>,
  key: string,
  jsonPath: string,
  fallback: number,
): number {
  const value = object[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(jsonPath, 'must be a positive integer');
  }
  return value;
}

function optionalStringArray(object: Record<string, unknown>, key: string, jsonPath: string, fallback: string[] = []): string[] {
  const value = object[key];
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value)) fail(jsonPath, 'must be an array of strings');
  return value.map((item, index) => {
    if (typeof item !== 'string') fail(`${jsonPath}[${index}]`, 'must be a string');
    if (item.trim().length === 0) fail(`${jsonPath}[${index}]`, 'must not be empty');
    return item;
  });
}

function optionalEnum<T extends string>(
  object: Record<string, unknown>,
  key: string,
  jsonPath: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = object[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    fail(jsonPath, `must be one of ${allowed.map((entry) => JSON.stringify(entry)).join(', ')}`);
  }
  return value as T;
}

function parseIntake(value: unknown, jsonPath: string): IntakeConfig {
  const defaults = defaultIntake();
  const object = optionalObject(value, jsonPath);
  if (!object) return defaults;

  const concurrency = optionalPositiveInteger(object, 'concurrency', `${jsonPath}.concurrency`, Number.NaN);
  if (!Number.isNaN(concurrency)) defaults.concurrency = concurrency;

  const queueObject = optionalObject(object.queue, `${jsonPath}.queue`) ?? {};
  const queue: QueueIntakeConfig = {
    enabled: optionalBoolean(queueObject, 'enabled', `${jsonPath}.queue.enabled`) ?? defaults.queue.enabled,
    concurrency: optionalPositiveInteger(
      queueObject,
      'concurrency',
      `${jsonPath}.queue.concurrency`,
      defaults.queue.concurrency,
    ),
  };

  const boardObject = optionalObject(object.board, `${jsonPath}.board`) ?? {};
  const board: BoardIntakeConfig = {
    enabled: optionalBoolean(boardObject, 'enabled', `${jsonPath}.board.enabled`) ?? defaults.board.enabled,
    columns: optionalStringArray(boardObject, 'columns', `${jsonPath}.board.columns`, defaults.board.columns),
    labels: optionalStringArray(boardObject, 'labels', `${jsonPath}.board.labels`, defaults.board.labels),
    intervalMs: optionalPositiveInteger(
      boardObject,
      'intervalMs',
      `${jsonPath}.board.intervalMs`,
      defaults.board.intervalMs,
    ),
  };
  if (boardObject.assignee !== undefined) {
    const assignee = boardObject.assignee;
    if (assignee !== null && typeof assignee !== 'string' && typeof assignee !== 'number') {
      fail(`${jsonPath}.board.assignee`, 'must be a string, number, or null');
    }
    if (typeof assignee === 'string' && assignee.trim().length === 0) {
      fail(`${jsonPath}.board.assignee`, 'must not be empty');
    }
    board.assignee = assignee;
  }
  if (boardObject.anyAssignee !== undefined) {
    if (typeof boardObject.anyAssignee !== 'boolean') {
      fail(`${jsonPath}.board.anyAssignee`, 'must be a boolean');
    }
    board.anyAssignee = boardObject.anyAssignee;
  }

  const chatObject = optionalObject(object.chat, `${jsonPath}.chat`) ?? {};
  const chat: ChatIntakeConfig = {
    enabled: optionalBoolean(chatObject, 'enabled', `${jsonPath}.chat.enabled`) ?? defaults.chat.enabled,
  };

  return {
    ...(defaults.concurrency !== undefined ? { concurrency: defaults.concurrency } : {}),
    queue,
    board,
    chat,
  };
}

function parseAgent(value: unknown, jsonPath: string): AgentConfig {
  const defaults = defaultAgent();
  const object = optionalObject(value, jsonPath);
  if (!object) return defaults;

  const preset = optionalEnum(object, 'preset', `${jsonPath}.preset`, AGENT_PRESETS, defaults.preset);
  const command = optionalNullableString(object, 'command', `${jsonPath}.command`) ?? defaults.command;
  if (preset === 'custom' && (command === null || command.trim().length === 0)) {
    fail(`${jsonPath}.command`, 'is required when preset is "custom"');
  }
  const args = optionalStringArray(object, 'args', `${jsonPath}.args`, defaults.args);
  const model = optionalNullableString(object, 'model', `${jsonPath}.model`) ?? defaults.model;
  const effort = optionalNullableString(object, 'effort', `${jsonPath}.effort`) ?? defaults.effort;
  const orcaAgent = optionalNullableString(object, 'orcaAgent', `${jsonPath}.orcaAgent`);

  const envObject = optionalObject(object.env, `${jsonPath}.env`) ?? {};
  const env: Record<string, string> = {};
  for (const [key, entry] of Object.entries(envObject)) {
    if (typeof entry !== 'string') fail(`${jsonPath}.env.${key}`, 'must be a string');
    env[key] = entry;
  }

  const apiKey = optionalString(object, 'apiKey', `${jsonPath}.apiKey`);

  return {
    preset,
    command,
    args,
    model,
    effort,
    env,
    ...(orcaAgent === undefined ? {} : { orcaAgent }),
    ...(apiKey !== undefined ? { apiKey } : {}),
  };
}

function parseWorkspace(value: unknown, jsonPath: string, home: string): WorkspaceConfig {
  const defaults = defaultWorkspace();
  const object = optionalObject(value, jsonPath);
  if (!object) {
    return { ...defaults, root: expandHome(defaults.root, home) };
  }

  const branchTemplate =
    optionalString(object, 'branchTemplate', `${jsonPath}.branchTemplate`) ?? DEFAULT_BRANCH_TEMPLATE;
  if (!branchTemplate.includes('{identifier}')) {
    fail(`${jsonPath}.branchTemplate`, 'must include the {identifier} placeholder');
  }
  const base = optionalString(object, 'base', `${jsonPath}.base`) ?? DEFAULT_BASE_BRANCH;
  const root = expandHome(optionalString(object, 'root', `${jsonPath}.root`) ?? DEFAULT_WORKTREE_ROOT, home);

  return {
    provider: optionalEnum(object, 'provider', `${jsonPath}.provider`, WORKSPACE_PROVIDERS, defaults.provider),
    branchTemplate,
    base,
    root,
    sync: optionalEnum(object, 'sync', `${jsonPath}.sync`, SYNC_MODES, defaults.sync),
    push: optionalEnum(object, 'push', `${jsonPath}.push`, PUSH_POLICIES, defaults.push),
  };
}

function parseExecution(value: unknown, jsonPath: string): ExecutionConfig {
  const defaults = defaultExecution();
  const object = optionalObject(value, jsonPath);
  if (!object) return defaults;

  const orcaObject = optionalObject(object.orca, `${jsonPath}.orca`) ?? {};
  const orcaMode = orcaObject.mode;
  if (orcaMode !== undefined && orcaMode !== 'worker') {
    fail(`${jsonPath}.orca.mode`, 'must be "worker"');
  }

  return {
    provider: optionalEnum(object, 'provider', `${jsonPath}.provider`, EXECUTION_PROVIDERS, defaults.provider),
    orca: { mode: 'worker' },
    timeoutMs: optionalPositiveInteger(object, 'timeoutMs', `${jsonPath}.timeoutMs`, DEFAULT_TIMEOUT_MS),
  };
}

function parsePermissions(value: unknown, jsonPath: string): PermissionsConfig {
  const defaults = defaultPermissions();
  const object = optionalObject(value, jsonPath);
  if (!object) return defaults;
  return {
    mode: optionalEnum(object, 'mode', `${jsonPath}.mode`, PERMISSION_MODES, defaults.mode),
    allow: optionalStringArray(object, 'allow', `${jsonPath}.allow`, defaults.allow),
    deny: optionalStringArray(object, 'deny', `${jsonPath}.deny`, defaults.deny),
  };
}

function parseReporting(value: unknown, jsonPath: string): ReportingConfig {
  const defaults = defaultReporting();
  const object = optionalObject(value, jsonPath);
  if (!object) return defaults;

  const boardObject = optionalObject(object.board, `${jsonPath}.board`) ?? {};
  const moveTo = optionalNullableString(boardObject, 'moveTo', `${jsonPath}.board.moveTo`);

  return {
    board: {
      comment: optionalBoolean(boardObject, 'comment', `${jsonPath}.board.comment`) ?? defaults.board.comment,
      moveTo: moveTo === undefined ? defaults.board.moveTo : moveTo,
    },
    worklog: optionalBoolean(object, 'worklog', `${jsonPath}.worklog`) ?? defaults.worklog,
  };
}

/** Agent-config portion of an entry (no name/keys); the derived `agent` view. */
function agentConfigOf(entry: AgentEntryConfig): AgentConfig {
  const config: AgentConfig = {
    preset: entry.preset,
    command: entry.command,
    args: entry.args,
    model: entry.model,
    effort: entry.effort,
    env: entry.env,
  };
  if (entry.orcaAgent !== undefined) config.orcaAgent = entry.orcaAgent;
  if (entry.apiKey !== undefined) config.apiKey = entry.apiKey;
  return config;
}

/**
 * Parse one `agents` entry: the shared agent fields plus a unique `name`,
 * the agent's own `apiKey`, and an optional `concurrency`.
 */
function parseAgentEntry(value: unknown, jsonPath: string): AgentEntryConfig {
  const object = requiredObject(value, jsonPath);
  const name = requiredString(object, 'name', `${jsonPath}.name`);
  if (!INSTANCE_NAME.test(name)) {
    fail(`${jsonPath}.name`, 'must match [A-Za-z0-9][A-Za-z0-9._-]*');
  }
  const config = parseAgent(object, jsonPath);
  const apiKey = optionalString(object, 'apiKey', `${jsonPath}.apiKey`);
  const concurrency = optionalPositiveInteger(object, 'concurrency', `${jsonPath}.concurrency`, Number.NaN);
  const entry: AgentEntryConfig = { name, ...config, ...(apiKey !== undefined ? { apiKey } : {}) };
  // `optionalPositiveInteger` falls back on `undefined` only; NaN marks "absent".
  if (!Number.isNaN(concurrency)) entry.concurrency = concurrency;
  return entry;
}

function parseInstance(value: unknown, index: number, home: string): InstanceConfig {
  const jsonPath = `instances[${index}]`;
  const object = requiredObject(value, jsonPath);

  const name = requiredString(object, 'name', `${jsonPath}.name`);
  if (!INSTANCE_NAME.test(name)) {
    fail(`${jsonPath}.name`, 'must match [A-Za-z0-9][A-Za-z0-9._-]*');
  }

  const url = requiredString(object, 'url', `${jsonPath}.url`);
  if (!isHttpUrl(url)) fail(`${jsonPath}.url`, 'must be an http(s) URL');

  const project = requiredString(object, 'project', `${jsonPath}.project`);
  const repo = expandHome(requiredString(object, 'repo', `${jsonPath}.repo`), home);
  const machine = optionalNullableString(object, 'machine', `${jsonPath}.machine`);
  const personalApiKey = optionalString(object, 'personalApiKey', `${jsonPath}.personalApiKey`);
  for (const deprecated of ['apiKeys'] as const) {
    if (object[deprecated] !== undefined) {
      fail(
        `${jsonPath}.${deprecated}`,
        'was replaced by one apiKey per agents entry and the optional instance personalApiKey',
      );
    }
  }

  // Agents: an explicit `agents` array, or the single-agent `agent`
  // shorthand as a one-entry list.
  const hasExplicitAgents = object.agents !== undefined;
  if (hasExplicitAgents && object.agent !== undefined) {
    fail(`${jsonPath}.agent`, 'conflicts with "agents"; configure one or the other');
  }

  let agents: AgentEntryConfig[];
  if (hasExplicitAgents) {
    if (!Array.isArray(object.agents)) fail(`${jsonPath}.agents`, 'must be an array');
    if (object.agents.length === 0) fail(`${jsonPath}.agents`, 'must contain at least one agent');
    agents = object.agents.map((entry, agentIndex) =>
      parseAgentEntry(entry, `${jsonPath}.agents[${agentIndex}]`),
    );
  } else {
    const shorthand = parseAgent(object.agent, `${jsonPath}.agent`);
    // The shorthand agent is named after its preset, matching the agent name
    // recorded on runs by earlier versions.
    agents = [{ name: shorthand.preset, ...shorthand }];
  }

  const seenAgents = new Set<string>();
  agents.forEach((agent, agentIndex) => {
    if (seenAgents.has(agent.name)) {
      const path = hasExplicitAgents
        ? `${jsonPath}.agents[${agentIndex}].name`
        : `${jsonPath}.agent.preset`;
      fail(path, `duplicate agent name "${agent.name}"`);
    }
    seenAgents.add(agent.name);
  });

  const intake = parseIntake(object.intake, `${jsonPath}.intake`);
  // Key requirements (queue/chat need an agent apiKey, board needs
  // personalApiKey) are enforced where they matter: scheduler startup.

  return {
    name,
    url: url.replace(/\/+$/, ''),
    project,
    repo,
    ...(personalApiKey !== undefined ? { personalApiKey } : {}),
    ...(machine === undefined ? {} : { machine }),
    intake,
    agents,
    agent: agentConfigOf(agents[0]!),
    workspace: parseWorkspace(object.workspace, `${jsonPath}.workspace`, home),
    execution: parseExecution(object.execution, `${jsonPath}.execution`),
    permissions: parsePermissions(object.permissions, `${jsonPath}.permissions`),
    reporting: parseReporting(object.reporting, `${jsonPath}.reporting`),
  };
}

/** Validate an already-interpolated raw config object and apply defaults. */
export function parseConfig(raw: unknown, options: { home?: string } = {}): Config {
  const home = options.home ?? os.homedir();
  const object = requiredObject(raw, '$');

  const stateDirValue = optionalString(object, 'stateDir', 'stateDir') ?? DEFAULT_STATE_DIR;
  const logLevel = optionalEnum(object, 'logLevel', 'logLevel', LOG_LEVELS, 'info');

  if (object.instances === undefined) fail('instances', 'is required');
  if (!Array.isArray(object.instances)) fail('instances', 'must be an array');
  if (object.instances.length === 0) fail('instances', 'must contain at least one instance');

  const instances = object.instances.map((instance, index) => parseInstance(instance, index, home));
  // Local run ids use the sanitized name, so names that sanitize alike would share ids.
  const seen = new Map<string, string>();
  instances.forEach((instance, index) => {
    const key = sanitizePathSegment(instance.name);
    const earlier = seen.get(key);
    if (earlier === undefined) {
      seen.set(key, instance.name);
    } else if (earlier === instance.name) {
      fail(`instances[${index}].name`, `duplicate instance name "${instance.name}"`);
    } else {
      fail(`instances[${index}].name`, `"${instance.name}" collides with "${earlier}" in local run ids`);
    }
  });

  return {
    stateDir: expandHome(stateDirValue, home),
    logLevel,
    instances,
  };
}

export interface LoadedConfig {
  config: Config;
  path: string | null;
  location: ConfigLocation | null;
}

/**
 * Load, interpolate, and validate the config. Discovery order is `--config`,
 * `ITSAPLAN_ACP_CONFIG`, `./itsaplan-acp.json`, then
 * `~/.itsaplan-acp/config.json`.
 */
export async function loadConfig(configPath?: string, options: LoadConfigOptions = {}): Promise<Config> {
  const loaded = await loadConfigWithSource(configPath, options);
  return loaded.config;
}

/** 1-based line and column of a character offset in `text`. */
function lineColumn(text: string, position: number): string {
  const before = text.slice(0, position);
  return `line ${before.split('\n').length} column ${position - before.lastIndexOf('\n')}`;
}

export async function loadConfigWithSource(configPath?: string, options: LoadConfigOptions = {}): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const location = await findConfigFile(configPath, { ...options, env, home });
  if (!location) {
    throw new ConfigError(
      `no config file found (looked for --config, $${CONFIG_ENV_VAR}, ./${CONFIG_FILE_NAME}, ~/.itsaplan-acp/config.json)`,
      { details: { envVar: CONFIG_ENV_VAR } },
    );
  }

  let text: string;
  try {
    text = await fs.readFile(location.path, 'utf8');
  } catch (error) {
    throw new ConfigError(`failed to read config file: ${location.path}`, { cause: error });
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch (error) {
    // SyntaxError messages can quote the offending input, which may hold an
    // inline apiKey. Only the numeric position is kept, re-derived as line/column.
    const position = /position (\d+)/.exec((error as Error).message)?.[1];
    const where = position === undefined ? '' : ` (${lineColumn(text, Number(position))})`;
    throw new ConfigError(`failed to parse config file: ${location.path}${where}`, { cause: error });
  }

  const interpolated = interpolateConfig(raw, env);
  const config = parseConfig(interpolated, { home });
  return { config, path: location.path, location };
}

/** Render the JSON config template written by `itsaplan-acp init`. */
export function configTemplate(): string {
  const template = {
    $schema: SCHEMA_URL,
    stateDir: DEFAULT_STATE_DIR,
    logLevel: 'info',
    instances: [
      {
        name: 'work',
        url: 'https://itsaplan.example.com',
        project: 'APP',
        repo: '~/src/app',
        // Optional personal API key (Account settings -> API keys). Only
        // needed for board intake and for reading run traces with `logs`.
        // personalApiKey: '${ITSAPLAN_PERSONAL_KEY}',
        agents: [
          {
            // The agent's name is recorded on every run, comment, and worklog.
            name: 'claude',
            preset: 'claude',
            command: null,
            args: [],
            model: null,
            effort: null,
            env: {},
            // One key per agent: the one It's a Plan shows once when you
            // create the external agent. It claims that agent's queue runs
            // and answers its chat. Add more entries to run more agents.
            apiKey: '${ITSAPLAN_AGENT_KEY}',
          },
        ],
        intake: {
          queue: { enabled: true, concurrency: DEFAULT_CONCURRENCY },
          // Board intake is off by default: agents work only on what the
          // server delegates to them. Set enabled: true to also scan the
          // board (issues assigned or delegated to a configured agent).
          board: { enabled: false, columns: [], labels: [], intervalMs: DEFAULT_BOARD_INTERVAL_MS },
          chat: { enabled: true },
        },
        workspace: {
          provider: 'git',
          branchTemplate: DEFAULT_BRANCH_TEMPLATE,
          base: DEFAULT_BASE_BRANCH,
          root: DEFAULT_WORKTREE_ROOT,
          sync: 'ff',
          push: 'on-success',
        },
        execution: {
          provider: 'acp',
          orca: { mode: 'worker' },
          timeoutMs: DEFAULT_TIMEOUT_MS,
        },
        permissions: { mode: 'workspace', allow: [], deny: [] },
        reporting: {
          board: { comment: true, moveTo: 'In Review' },
          worklog: true,
        },
      },
    ],
  };
  return `${JSON.stringify(template, null, 2)}\n`;
}
