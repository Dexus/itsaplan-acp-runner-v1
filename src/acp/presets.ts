import type { AgentConfig, AgentPreset } from '../config/schema.js';
import { hasPathSeparator } from '../util/exec.js';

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

/**
 * Resolve a command against PATH without a shell. Returns the absolute path of
 * the first executable match, or null. A command that already contains a path
 * separator is verified in place.
 */
export async function resolveOnPath(
  command: string,
  env: Record<string, string | undefined> = Bun.env,
): Promise<string | null> {
  if (command.length === 0) return null;
  if (hasPathSeparator(command)) {
    // Already a path: Bun.which verifies it in place, whatever PATH says.
    return Bun.which(command, { PATH: '' }) === null ? null : command;
  }
  return Bun.which(command, { PATH: env.PATH ?? env.Path });
}

function loginCommandFor(preset: AgentPreset): string | null {
  return PRESET_LOGIN_COMMANDS[preset] ?? null;
}

export interface ResolvePresetOptions {
  env?: Record<string, string | undefined>;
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
  const env = options.env ?? Bun.env;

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
