import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config/load.js';
import { buildTestConfig } from '../fixtures/tmp-repo.js';
import { resolveAgentSelection } from '../../src/commands/exec.js';

/**
 * exec --agent: a configured agents[] entry name picks that entry (so
 * multi-agent configs are exec-able by name); anything else keeps the legacy
 * reading — preset name or explicit command.
 */
describe('resolveAgentSelection', () => {
  function instance() {
    const raw = buildTestConfig({ name: 'work' });
    const instance = (raw.instances as Record<string, unknown>[])[0]!;
    delete instance['agent'];
    instance['agents'] = [
      { name: 'claude-primary', preset: 'claude', apiKeys: { queue: 'k-claude' } },
      { name: 'codex-reviewer', preset: 'codex', model: 'gpt-x', apiKeys: { queue: 'k-codex' } },
    ];
    return parseConfig(raw).instances[0]!;
  }

  it('an agents[] entry name selects that entry and its name', () => {
    const { agent, name } = resolveAgentSelection(instance(), 'codex-reviewer');
    expect(name).toBe('codex-reviewer');
    expect(agent.preset).toBe('codex');
    expect(agent.model).toBe('gpt-x');
  });

  it('an entry name wins over a same-named preset reading', () => {
    // Entry names are matched exactly; a partial or preset-style name does
    // not accidentally pick an entry.
    const { name } = resolveAgentSelection(instance(), 'claude-primary-x');
    expect(name).not.toBe('claude-primary');
  });

  it('a preset name keeps the legacy override behavior', () => {
    const { agent, name } = resolveAgentSelection(instance(), 'opencode');
    expect(name).toBe('opencode');
    expect(agent.preset).toBe('opencode');
    expect(agent.command).toBeNull();
  });

  it('a non-preset value is an explicit command (legacy behavior)', () => {
    const { agent, name } = resolveAgentSelection(instance(), 'node agent.mjs');
    expect(name).toBe('custom');
    expect(agent.preset).toBe('custom');
    expect(agent.command).toBe('node agent.mjs');
  });

  it('no override uses the derived default agent', () => {
    const { agent, name } = resolveAgentSelection(instance(), undefined);
    expect(name).toBe('claude');
    expect(agent.preset).toBe('claude');
  });
});
