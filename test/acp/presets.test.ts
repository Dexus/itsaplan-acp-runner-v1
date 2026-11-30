import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'bun:test';
import { resolveOnPath, resolvePreset, agentFromOverride, type AcpPreset } from '../../src/acp/presets.js';
import type { AgentConfig } from '../../src/config/schema.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

async function makeBin(name: string): Promise<{ dir: string; path: string; env: Record<string, string | undefined> }> {
  const dir = await makeTempDir('itsaplan-path-');
  const file = `${dir}/${name}`;
  // node:fs: the file must be executable, and Bun.write ignores `mode`.
  await fs.writeFile(file, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return { dir, path: file, env: { PATH: dir } };
}

function agent(overrides: Partial<AgentConfig>): AgentConfig {
  return { preset: 'claude', command: null, args: [], model: null, effort: null, env: {}, ...overrides };
}

describe('resolveOnPath', () => {
  it('finds executables without a shell', async () => {
    const bin = await makeBin('my-agent');
    expect(await resolveOnPath('my-agent', bin.env)).toBe(bin.path);
  });

  it('returns null for missing commands', async () => {
    const bin = await makeBin('my-agent');
    expect(await resolveOnPath('nope', bin.env)).toBeNull();
  });

  it('verifies explicit paths in place', async () => {
    const bin = await makeBin('my-agent');
    expect(await resolveOnPath(bin.path, { PATH: '' })).toBe(bin.path);
    expect(await resolveOnPath(`${bin.path}-missing`, { PATH: '' })).toBeNull();
  });
});

describe('resolvePreset', () => {
  it('prefers a local claude-agent-acp on PATH', async () => {
    const bin = await makeBin('claude-agent-acp');
    const preset = await resolvePreset(agent({}), { env: bin.env });
    expect(preset).toEqual({
      preset: 'claude',
      command: bin.path,
      args: [],
      source: 'local',
      loginCommand: 'claude login',
    } satisfies AcpPreset);
  });

  it('falls back to pinned npx packages when the local binary is missing', async () => {
    const preset = await resolvePreset(agent({}), { env: { PATH: '/nonexistent-itsaplan' } });
    expect(preset.command).toBe('npx');
    expect(preset.args).toEqual(['-y', '@agentclientprotocol/claude-agent-acp@0.113.0']);
    expect(preset.source).toBe('npx');
  });

  it('resolves codex to codex-acp or its pinned npx package', async () => {
    const local = await resolvePreset(agent({ preset: 'codex' }), { env: { PATH: '/nonexistent-itsaplan' } });
    expect(local.args).toEqual(['-y', '@agentclientprotocol/codex-acp@2.12.1']);

    const bin = await makeBin('codex-acp');
    const found = await resolvePreset(agent({ preset: 'codex' }), { env: bin.env });
    expect(found.command).toBe(bin.path);
    expect(found.source).toBe('local');
  });

  it('runs opencode acp', async () => {
    const missing = await resolvePreset(agent({ preset: 'opencode' }), { env: { PATH: '/nonexistent-itsaplan' } });
    expect(missing).toEqual({
      preset: 'opencode',
      command: 'opencode',
      args: ['acp'],
      source: 'command',
      loginCommand: 'opencode auth login',
    } satisfies AcpPreset);

    const bin = await makeBin('opencode');
    const found = await resolvePreset(agent({ preset: 'opencode' }), { env: bin.env });
    expect(found.command).toBe(bin.path);
    expect(found.source).toBe('local');
  });

  it('lets an explicit command win over the preset', async () => {
    const bin = await makeBin('my-agent');
    const preset = await resolvePreset(agent({ command: 'my-agent', args: ['--flag'] }), { env: bin.env });
    expect(preset.command).toBe(bin.path);
    expect(preset.args).toEqual(['--flag']);
    expect(preset.source).toBe('custom');
  });

  it('keeps an unresolvable explicit command as-is', async () => {
    const preset = await resolvePreset(agent({ command: 'some-custom-agent' }), {
      env: { PATH: '/nonexistent-itsaplan' },
    });
    expect(preset.command).toBe('some-custom-agent');
    expect(preset.source).toBe('custom');
  });
});

describe('agentFromOverride', () => {
  it('returns the base config without an override', () => {
    const base = agent({});
    expect(agentFromOverride(base, undefined)).toBe(base);
    expect(agentFromOverride(base, '  ')).toBe(base);
  });

  it('switches known presets and drops a custom command', () => {
    const overridden = agentFromOverride(agent({ command: 'old-command', args: ['x'] }), 'codex');
    expect(overridden.preset).toBe('codex');
    expect(overridden.command).toBeNull();
    expect(overridden.args).toEqual([]);
  });

  it('keeps the configured custom command for --agent custom', () => {
    const overridden = agentFromOverride(agent({ preset: 'custom', command: 'my-agent' }), 'custom');
    expect(overridden).toEqual(agent({ preset: 'custom', command: 'my-agent' }));
  });

  it('treats unknown values as an explicit command', () => {
    const overridden = agentFromOverride(agent({}), '/opt/agents/runner');
    expect(overridden.preset).toBe('custom');
    expect(overridden.command).toBe('/opt/agents/runner');
    expect(overridden.args).toEqual([]);
  });
});
