import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { PermissionsConfig } from '../../src/config/schema.js';
import {
  createPermissionHandler,
  decidePermission,
  destructiveCommandLabel,
  type PermissionRequest,
} from '../../src/acp/permissions.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';
import { Readable, Writable } from 'node:stream';

function request(overrides: Partial<PermissionRequest>): PermissionRequest {
  return {
    sessionId: 'sess-1',
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
    ...overrides,
  };
}

async function decide(
  config: PermissionsConfig,
  root: string,
  overrides: Partial<PermissionRequest>,
  options?: { aborted?: () => boolean },
): Promise<{ outcome: string; reason: string }> {
  return decidePermission(config, root, request(overrides), options);
}

const workspace: PermissionsConfig = { mode: 'workspace', allow: [], deny: [] };

describe('workspace permission mode', () => {
  it('allows edits inside the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(workspace, root, {
      title: `Edit file: ${path.join(root, 'src/x.ts')}`,
      kind: 'edit',
      rawInput: { path: path.join(root, 'src/x.ts') },
    });
    expect(decision.outcome).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies edits outside the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const outside = path.join(os.tmpdir(), 'itsaplan-outside-target.txt');
    const decision = await decide(workspace, root, {
      title: `Edit file: ${outside}`,
      kind: 'edit',
      rawInput: { path: outside },
    });
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('outside the worktree root');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies reads outside the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const outside = path.join(os.tmpdir(), 'itsaplan-secrets.txt');
    const decision = await decide(workspace, root, {
      title: `Read file: ${outside}`,
      kind: 'read',
      rawInput: { path: outside },
    });
    expect(decision.outcome).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies destructive git commands wherever they point', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      'git push --force origin main',
      'git push -f origin main',
      'git reset --hard HEAD~1',
      'git clean -fdx',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('deny');
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('allows rm -rf inside the worktree but denies it outside', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const inside = await decide(workspace, root, {
      title: `Bash command: rm -rf ${path.join(root, 'build')}`,
      kind: 'execute',
      rawInput: { command: `rm -rf ${path.join(root, 'build')}` },
    });
    expect(inside.outcome).toBe('allow');

    const outside = await decide(workspace, root, {
      title: `Bash command: rm -rf ${path.join(os.tmpdir(), 'itsaplan-other')}`,
      kind: 'execute',
      rawInput: { command: `rm -rf ${path.join(os.tmpdir(), 'itsaplan-other')}` },
    });
    expect(outside.outcome).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('allows plain commands confined to the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(workspace, root, {
      title: 'Bash command: pnpm test',
      kind: 'execute',
      rawInput: { command: 'pnpm test' },
    });
    expect(decision.outcome).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('allows read-only tools without a local target', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(workspace, root, { title: 'Web search: acp protocol', kind: 'fetch' });
    expect(decision.outcome).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies when no target can be verified', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(workspace, root, { title: 'Do something', kind: 'other' });
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('unable to verify');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('answers cancelled when the run is aborted', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(
      workspace,
      root,
      { title: `Edit file: ${path.join(root, 'x')}`, kind: 'edit' },
      { aborted: () => true },
    );
    expect(decision.outcome).toBe('cancelled');
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('strict permission mode', () => {
  const strict: PermissionsConfig = {
    mode: 'strict',
    allow: ['Read file:*', 'safe-tool'],
    deny: ['dangerous-tool'],
  };

  it('allows only explicit allow-list entries', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const allowed = await decide(strict, root, { title: 'Read file: /any/where', kind: 'read', toolName: 'reader' });
    expect(allowed.outcome).toBe('allow');

    const byName = await decide(strict, root, { title: 'Mystery', toolName: 'safe-tool' });
    expect(byName.outcome).toBe('allow');

    const blocked = await decide(strict, root, { title: 'Edit file: x', kind: 'edit', toolName: 'editor' });
    expect(blocked.outcome).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('lets the deny-list win over the allow-list', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const decision = await decide(strict, root, {
      title: 'Run dangerous-tool',
      toolName: 'dangerous-tool',
    });
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('deny-list');
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('ask permission mode', () => {
  const ask: PermissionsConfig = { mode: 'ask', allow: [], deny: [] };

  function fakeTerminal(input: string[]): { stdin: NodeJS.ReadableStream; stderr: NodeJS.WritableStream; written: () => string } {
    let out = '';
    const stdin = new Readable({ read(): void {} });
    for (const line of input) stdin.push(`${line}\n`);
    stdin.push(null);
    return {
      stdin,
      stderr: new Writable({
        write(chunk, _encoding, callback): void {
          out += chunk.toString();
          callback();
        },
      }),
      written: () => out,
    };
  }

  it('defaults to deny when non-interactive', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: false });
    const answer = await handler(request({ title: 'Edit file: x', kind: 'edit' }));
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('deny');
    expect(terminal.written()).not.toContain('allow?');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('prompts on stderr and honors a yes answer', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
    const answer = await handler(request({ title: 'Edit file: x', kind: 'edit' }));
    expect(terminal.written()).toContain('[permission] Edit file: x');
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies on any answer other than yes', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['n']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
    const answer = await handler(request({ title: 'Edit file: x', kind: 'edit' }));
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('answers cancelled when the run is aborted', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const controller = new AbortController();
    controller.abort();
    const handler = createPermissionHandler(workspace, root, { signal: controller.signal });
    const answer = await handler(request({ title: 'Edit file: x', kind: 'edit' }));
    expect(answer.outcome.outcome).toBe('cancelled');
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('option mapping', () => {
  it('maps decisions onto offered option kinds', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const handler = createPermissionHandler(workspace, root);
    const answer = await handler(
      request({
        title: `Edit file: ${path.join(root, 'x')}`,
        kind: 'edit',
        rawInput: { path: path.join(root, 'x') },
        options: [
          { optionId: 'opt-deny', name: 'Deny', kind: 'reject_once' },
          { optionId: 'opt-allow', name: 'Allow', kind: 'allow_once' },
        ],
      }),
    );
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('opt-allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('answers cancelled when no offered option matches the decision', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const handler = createPermissionHandler(workspace, root);
    const answer = await handler(
      request({
        title: `Edit file: ${path.join(root, 'x')}`,
        kind: 'edit',
        rawInput: { path: path.join(root, 'x') },
        options: [{ optionId: 'only-deny', name: 'Deny', kind: 'reject_once' }],
      }),
    );
    expect(answer.outcome.outcome).toBe('cancelled');
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('destructiveCommandLabel', () => {
  it('recognizes history-destroying commands', () => {
    expect(destructiveCommandLabel('git push --force origin main')).toBe('git push with --force');
    expect(destructiveCommandLabel('git reset --hard')).toBe('git reset --hard');
    expect(destructiveCommandLabel('git clean -fdx')).toBe('git clean -f');
    expect(destructiveCommandLabel('git push origin main')).toBeNull();
    expect(destructiveCommandLabel('pnpm test')).toBeNull();
    // rm -rf is not label-deniable: it is denied by the path rules only when
    // its target resolves outside the worktree (see the rm test above).
    expect(destructiveCommandLabel('rm -rf build')).toBeNull();
  });
});
