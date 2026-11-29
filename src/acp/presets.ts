import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AgentConfig, AgentPreset } from '../config/schema.js';

/** How the agent command was resolved. */
export type AcpPresetSource = 'local' | 'npx' | 'command' | 'custom';

export interface AcpPreset {
  /** Preset the agent config selected. */
  preset: AgentPreset;
  /** Resolved executable (absolute when found on PATH). */
  command: string;
  args: string[];
  source: AcpPresetSource;
  /** Command the user can run to authenticate the agent, when known. */
  loginCommand: string | null;
}

export const PRESET_NAMES: readonly AgentPreset[] = ['claude', 'codex', 'opencode', 'custom'];

/** Local binary names for the npx-backed presets. */
const PRESET_LOCAL_BINARIES: Partial<Record<AgentPreset, string>> = {
  claude: 'claude-agent-acp',
  codex: 'codex-acp',
};

/**
 * npx fallbacks when the local binary is not on PATH. Pinned to exact
 * versions so a spawn never silently switches agent versions; set
 * `agent.command` to run a different or newer adapter.
 */
const PRESET_NPX_PACKAGES: Partial<Record<AgentPreset, string>> = {
  claude: '@agentclientprotocol/claude-agent-acp@0.113.0',
  codex: '@agentclientprotocol/codex-acp@2.12.1',
};

/** Login command advertised when the preset agent requires authentication. */
const PRESET_LOGIN_COMMANDS: Partial<Record<AgentPreset, string>> = {
  claude: 'claude login',
  codex: 'codex login',
  opencode: 'opencode auth login',
};

function isExecutableFile(candidate: string): Promise<boolean> {
  return fs
    .access(candidate, fs.constants.X_OK)
    .then(() => true)
    .catch(() => false);
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    const stat = await fs.stat(candidate);
    return stat.isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve a bare command name against PATH without a shell. Returns the
 * absolute path of the first executable match, or null. Paths that already
 * contain a separator are verified in place.
 */
export async function resolveOnPath(command: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (command.length === 0) return null;

  if (command.includes('/') || command.includes('\\')) {
    if (await isFile(command)) {
      if (process.platform !== 'win32' || (await isExecutableFile(command))) return command;
    }
    return null;
  }

  const pathValue = env.PATH ?? env.Path ?? '';
  const directories = pathValue.split(path.delimiter).filter((entry) => entry.length > 0);
  const extensions =
    process.platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .filter((entry) => entry.length > 0)
      : [''];

  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = path.join(directory, `${command}${extension}`);
      if (process.platform === 'win32') {
        if (await isExecutableFile(candidate)) return candidate;
        continue;
      }
      if ((await isFile(candidate)) && (await isExecutableFile(candidate))) return candidate;
    }
  }
  return null;
}

function loginCommandFor(preset: AgentPreset): string | null {
  return PRESET_LOGIN_COMMANDS[preset] ?? null;
}

export interface ResolvePresetOptions {
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the agent config to a concrete command.
 *
 * - An explicit `agent.command` always wins.
 * - `claude`/`codex` prefer a local `claude-agent-acp`/`codex-acp` on PATH and
 *   fall back to `npx -y <package>`.
 * - `opencode` runs `opencode acp`.
 * - `custom` requires a configured command (validated at config load).
 */
export async function resolvePreset(agent: AgentConfig, options: ResolvePresetOptions = {}): Promise<AcpPreset> {
  const env = options.env ?? process.env;

  if (agent.command) {
    const resolved = await resolveOnPath(agent.command, env);
    return {
      preset: agent.preset,
      command: resolved ?? agent.command,
      args: [...agent.args],
      source: 'custom',
      loginCommand: loginCommandFor(agent.preset),
    };
  }

  switch (agent.preset) {
    case 'claude':
    case 'codex': {
      const local = await resolveOnPath(PRESET_LOCAL_BINARIES[agent.preset]!, env);
      if (local) {
        return { preset: agent.preset, command: local, args: [], source: 'local', loginCommand: loginCommandFor(agent.preset) };
      }
      return {
        preset: agent.preset,
        command: 'npx',
        args: ['-y', PRESET_NPX_PACKAGES[agent.preset]!],
        source: 'npx',
        loginCommand: loginCommandFor(agent.preset),
      };
    }
    case 'opencode': {
      const local = await resolveOnPath('opencode', env);
      return {
        preset: 'opencode',
        command: local ?? 'opencode',
        args: ['acp'],
        source: local ? 'local' : 'command',
        loginCommand: loginCommandFor('opencode'),
      };
    }
    case 'custom':
      return {
        preset: 'custom',
        command: '',
        args: [],
        source: 'custom',
        loginCommand: null,
      };
  }
}

/**
 * Apply an `--agent` override to an instance's agent config. Known preset
 * names switch the preset (dropping a configured custom command); anything
 * else is treated as an explicit command.
 */
export function agentFromOverride(base: AgentConfig, override: string | undefined): AgentConfig {
  if (override === undefined) return base;
  const value = override.trim();
  if (value.length === 0) return base;
  if (value === 'custom') return { ...base, preset: 'custom' };
  if ((PRESET_NAMES as readonly string[]).includes(value)) {
    return { ...base, preset: value as AgentPreset, command: null, args: [] };
  }
  return { ...base, preset: 'custom', command: value, args: [] };
}
