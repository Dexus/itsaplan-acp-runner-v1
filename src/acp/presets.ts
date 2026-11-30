import { realpath } from 'node:fs/promises';
import path from 'node:path';
import type { AgentConfig, AgentPreset } from '../config/schema.js';
import { hasPathSeparator } from '../util/exec.js';

/** How the agent command was resolved. */
export type AcpPresetSource = 'local' | 'bundled' | 'npx' | 'command' | 'custom';

export interface AcpPreset {
  /** Preset the agent config selected. */
  preset: AgentPreset;
  /** Resolved executable (absolute when found on PATH). */
  command: string;
  args: string[];
  source: AcpPresetSource;
  /** Variables the command needs on top of the agent's own `env`. */
  env?: Record<string, string>;
  /** Command the user can run to authenticate the agent, when known. */
  loginCommand: string | null;
}

export const PRESET_NAMES: readonly AgentPreset[] = ['claude', 'codex', 'opencode', 'custom'];

/** Local binary names for the npx-backed presets. */
const PRESET_LOCAL_BINARIES: Partial<Record<AgentPreset, string>> = {
  claude: 'claude-agent-acp',
  codex: 'codex-acp',
};

/** Variable through which an adapter without `node_modules` finds the agent CLI of the same name as the preset. */
const PRESET_CLI_VARIABLES: Partial<Record<AgentPreset, string>> = {
  claude: 'CLAUDE_CODE_EXECUTABLE',
  codex: 'CODEX_PATH',
};

/** The folder of the compiled binary, where `scripts/build-adapters.ts` puts the adapters. */
function compiledDir(): string | undefined {
  // A compiled Bun program runs from a virtual folder (`B:\\~BUN` on Windows).
  return /^(?:\/\$bunfs|[A-Z]:[\\/]~BUN)[\\/]/.test(Bun.main) ? path.dirname(process.execPath) : undefined;
}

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
  /** Where the shipped adapters are; the compiled binary's folder by default. */
  adapterDir?: string;
}

/**
 * Resolve the agent config to a concrete command.
 *
 * - An explicit `agent.command` always wins.
 * - `claude`/`codex` prefer a local `claude-agent-acp`/`codex-acp` on PATH, then the
 *   one shipped next to the compiled binary if the agent's CLI is there for it, and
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
      const dir = options.adapterDir ?? compiledDir();
      const shipped = dir && (await resolveOnPath(path.join(dir, PRESET_LOCAL_BINARIES[agent.preset]!)));
      const local = await resolveOnPath(PRESET_LOCAL_BINARIES[agent.preset]!, env);
      // The shipped adapter is often on PATH as well; started without its variable it finds no CLI.
      if (local && !(shipped && (await realpath(local)) === (await realpath(shipped)))) {
        return { preset: agent.preset, command: local, args: [], source: 'local', loginCommand: loginCommandFor(agent.preset) };
      }
      const variable = PRESET_CLI_VARIABLES[agent.preset]!;
      const cli = agent.env[variable] ?? (await resolveOnPath(agent.preset, { ...env, ...agent.env }));
      if (shipped && cli) {
        return { preset: agent.preset, command: shipped, args: [], source: 'bundled', env: { [variable]: cli }, loginCommand: loginCommandFor(agent.preset) };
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
