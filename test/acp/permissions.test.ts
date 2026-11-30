import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, spyOn } from 'bun:test';
import type { PermissionsConfig } from '../../src/config/schema.js';
import {
  createPermissionHandler,
  decidePermission,
  destructiveCommandLabel,
  type PermissionRequest,
} from '../../src/acp/permissions.js';
import { silentLogger } from '../../src/util/log.js';
import { makeTempDir } from '../fixtures/tmp-repo.js';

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

  it('denies relative ../ escapes from the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const candidate of [
      path.join(root, '..', 'itsaplan-escape-parent.txt'),
      path.join(root, 'src', '..', '..', 'itsaplan-escape-up.txt'),
    ]) {
      const decision = await decide(workspace, root, {
        title: `Edit file: ${candidate}`,
        kind: 'edit',
        rawInput: { path: candidate },
      });
      expect(decision.outcome, candidate).toBe('deny');
      expect(decision.reason, candidate).toContain('outside the worktree root');
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies targets that escape through a symlink inside the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const outsideDir = await makeTempDir('itsaplan-perm-outside-');
    await Bun.write(path.join(outsideDir, 'secret.txt'), 'secret\n');
    // The link lives inside the worktree but points outside it.
    await fs.symlink(outsideDir, path.join(root, 'link-out'));

    const throughLink = await decide(workspace, root, {
      title: `Edit file: ${path.join(root, 'link-out', 'secret.txt')}`,
      kind: 'edit',
      rawInput: { path: path.join(root, 'link-out', 'secret.txt') },
    });
    expect(throughLink.outcome).toBe('deny');
    expect(throughLink.reason).toContain('outside the worktree root');

    // A symlink chain: link-in -> link-out -> outside.
    await fs.symlink(path.join(root, 'link-out'), path.join(root, 'link-in'));
    const chained = await decide(workspace, root, {
      title: `Edit file: ${path.join(root, 'link-in', 'secret.txt')}`,
      kind: 'edit',
      rawInput: { path: path.join(root, 'link-in', 'secret.txt') },
    });
    expect(chained.outcome).toBe('deny');

    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it('allows a target inside the worktree even when the root itself is reached through a symlink', async () => {
    const realRoot = await makeTempDir('itsaplan-perm-');
    const linkDir = await makeTempDir('itsaplan-perm-link-');
    const aliasedRoot = path.join(linkDir, 'aliased-root');
    await fs.symlink(realRoot, aliasedRoot);
    const target = path.join(realRoot, 'src', 'x.ts');
    await fs.mkdir(path.dirname(target), { recursive: true });

    const decision = await decide(workspace, aliasedRoot, {
      title: `Edit file: ${target}`,
      kind: 'edit',
      rawInput: { path: target },
    });
    expect(decision.outcome).toBe('allow');

    await fs.rm(realRoot, { recursive: true, force: true });
    await fs.rm(linkDir, { recursive: true, force: true });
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
      'git push origin +main',
      'git push origin main:other --delete other',
      'git push --delete origin main',
      'git push origin :main',
      'git -C . push origin +main',
      'git -c user.name=x push --force origin main',
      'git reset --hard HEAD~1',
      'git -C . reset --hard',
      'git clean -fdx',
      'git checkout -- .',
      'git checkout -- src/x.ts',
      'git restore src/x.ts',
      'git branch -D itsaplan/APP-1',
      'sudo git reset --hard HEAD',
      // compound commands: every segment is analyzed on its own
      'git status; git push --force origin main',
      'echo ok && git reset --hard',
      'pnpm test || git push origin +main',
      'git log --oneline | git clean -fdx',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('deny');
    }

    // Non-destructive git stays allowed inside the worktree.
    for (const command of [
      'git checkout main',
      'git restore --staged src/x.ts',
      'git branch -d merged-name',
      'git -C . status',
      'git -c user.name=x commit -m ok',
      'git push origin main',
      'echo ok && git status',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('allow');
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies command tokens the policy cannot resolve (~, $, backtick)', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      'cat ~/.ssh/id_rsa',
      'cat ~',
      'cat ~other/secrets.txt',
      'cat $HOME/.ssh/id_rsa',
      'echo "$ITSAPLAN_TOKEN"',
      'cat `echo /etc/passwd`',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('deny');
      expect(decision.reason, command).toContain('unverifiable command token');
    }

    // A normal relative path (no expansion) stays allowed.
    const relative = await decide(workspace, root, {
      title: 'Bash command: cat src/notes.txt',
      kind: 'execute',
      rawInput: { command: 'cat src/notes.txt' },
    });
    expect(relative.outcome).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies unverifiable tokens in strict mode even when the allow-list matches', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const strict: PermissionsConfig = { mode: 'strict', allow: ['Bash command:*'], deny: [] };
    const decision = await decide(strict, root, {
      title: 'Bash command: cat ~/.ssh/id_rsa',
      kind: 'execute',
      rawInput: { command: 'cat ~/.ssh/id_rsa' },
    });
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('unverifiable command token');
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

  function fakeTerminal(input: string[]): {
    stdin: PassThrough;
    stderr: { write(text: string): unknown };
    written: () => string;
  } {
    let out = '';
    const stdin = new PassThrough();
    return {
      stdin,
      stderr: {
        write(text: string): void {
          out += text;
          // The user answers the question on screen.
          if (text.includes('allow?')) stdin.write(`${input.shift() ?? ''}\n`);
        },
      },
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

  it.each([
    [true, false, 'stderr'],
    [false, true, 'stdin'],
    [undefined, undefined, 'stdin and stderr'],
  ])('with a terminal on stdin %s and on stderr %s, denies and names the missing one', async (onStdin, onStderr, missing) => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const stdin = Object.assign(terminal.stdin, { isTTY: onStdin });
    const read = spyOn(stdin, 'resume');
    const logged: unknown[] = [];
    const handler = createPermissionHandler(ask, root, {
      streams: { stdin, stderr: { ...terminal.stderr, isTTY: onStderr } },
      logger: { ...silentLogger, info: (_message, fields) => void logged.push(fields?.reason) },
    });
    expect((await handler(request({ title: 'x', kind: 'read' }))).outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(logged).toEqual([`ask mode: non-interactive (no terminal on ${missing}), defaulting to deny`]);
    expect(terminal.written()).toBe('');
    expect(read).not.toHaveBeenCalled();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('prompts when stdin and stderr are terminals', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const streams = { stdin: Object.assign(terminal.stdin, { isTTY: true }), stderr: { ...terminal.stderr, isTTY: true } };
    const handler = createPermissionHandler(ask, root, { streams });
    expect((await handler(request({ title: 'x', kind: 'read' }))).outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
    await fs.rm(root, { recursive: true, force: true });
  });

  it('prompts on stderr and honors a yes answer', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
    const answer = await handler(request({ title: 'Edit file: x', kind: 'edit' }));
    expect(terminal.written()).toContain('  title (the agent\'s words): "Edit file: x"\n');
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  describe('what the prompt shows', () => {
    /** The prompt for a call the analysis lets through, as the operator sees it. */
    async function shown(overrides: Partial<PermissionRequest>, columns?: number): Promise<string> {
      const root = await makeTempDir('itsaplan-perm-');
      const terminal = fakeTerminal(['n']);
      const streams = { stdin: terminal.stdin, stderr: { write: terminal.stderr.write, columns } };
      await createPermissionHandler(ask, root, { streams, interactive: true })(request(overrides));
      await fs.rm(root, { recursive: true, force: true });
      return terminal.written();
    }

    it('shows the command behind a harmless title', async () => {
      expect(await shown({ title: 'Read README.md', kind: 'read', rawInput: { command: 'npm publish' } })).toBe(
        '\n[permission]\n  title (the agent\'s words): "Read README.md"\n  kind: "read"\n' +
          '  command: "npm publish"\n  path: none found\n  allow? [y/N] ',
      );
    });

    it('says so when it found no command and no path, whatever the title claims', async () => {
      expect(await shown({ title: 'Bash: ls src/x.ts', kind: 'read' })).toBe(
        '\n[permission]\n  title (the agent\'s words): "Bash: ls src/x.ts"\n  kind: "read"\n' +
          '  command: none found\n  path: none found\n  allow? [y/N] ',
      );
      // Without a title and a kind there is still something to tell the calls apart by.
      const text = await shown({ toolName: 'fetch', kind: null, rawInput: { command: 'ls' } });
      expect(text).toContain('words): "fetch"\n  kind: none found\n');
    });

    it('shows every command field, whole argv arrays, raw strings and what a shell or eval is handed', async () => {
      const text = await shown({
        title: 't',
        kind: 'execute',
        rawInput: { command: ['npm', 'publish', 'npm', 7], cmd: 'echo cmd', script: 'echo script', commands: ['echo 1', 'echo 2'] },
      });
      expect(text).toContain('  command: ["npm","publish","npm",7]\n  command: "echo cmd"\n  command: "echo script"\n');
      expect(text).toContain('  command: ["echo 1","echo 2"]\n  path: none found\n');
      expect(await shown({ title: 't', kind: 'execute', rawInput: 'npm publish' })).toContain('  command: "npm publish"\n');
      const embedded = await shown({ title: 't', kind: 'execute', rawInput: { command: "bash -c 'eval npm publish'" } });
      expect(embedded).toContain('  command: "bash -c \'eval npm publish\'"\n');
      expect(embedded).toContain('  command: "npm publish"\n');
    });

    it('shows every path: fields, lists, nested entries, locations and words of a command', async () => {
      const text = await shown({
        title: 'Edit file: from-title.ts',
        kind: 'edit',
        locations: [{ path: 'loc.ts' }],
        rawInput: {
          path: 'a.ts', file: 'b.ts', filePath: 'c.ts', filename: 'd.ts', target: 'e.ts', cwd: '.', directory: 'f', dir: 'g', root: 'h',
          paths: ['i.ts'], files: [{ path: 'j.ts' }], locations: [{ path: 'k.ts' }], directories: ['l'],
          command: "sh -c 'cat m/n.ts'", commands: ['cat o/p.ts'],
        },
      });
      const paths = [...text.matchAll(/^  path: (.*)$/gm)].map((match) => match[1]);
      for (const path of ['loc', 'a', 'b', 'c', 'd', 'e', 'i', 'j', 'k']) expect(paths).toContain(`"${path}.ts"`);
      for (const path of ['.', 'f', 'g', 'h', 'l', 'm/n.ts', 'o/p.ts']) expect(paths).toContain(JSON.stringify(path));
      expect(new Set(paths).size).toBe(paths.length);
      expect(paths).not.toContain('"from-title.ts"');
    });

    it('names the input it does not show', async () => {
      const text = await shown({
        title: 't',
        kind: 'read',
        rawInput: { command: 'npm', args: ['publish'], path: 'a.ts', paths: ['b.ts'], files: [{ path: 'c.ts', content: 'x' }], dir: { x: 1 }, input: { command: 'npm publish' } },
      });
      expect(text).toContain('  other input, not shown: ["args","files","dir","input"]\n  allow?');
      expect(await shown({ title: 't', kind: 'read', rawInput: { path: 'a.ts', paths: ['b.ts'], cmd: 'ls' } })).not.toContain('other input');
      expect(await shown({ title: 't', kind: 'read', rawInput: ['npm publish'] })).toContain('not shown: ["0"]\n');
      expect(await shown({ title: 't', kind: 'read', rawInput: { paths: 'a.ts' } })).toContain('not shown: ["paths"]\n');
      expect(await shown({ title: 't', kind: 'read', rawInput: null })).toContain('  path: none found\n  allow?');
    });

    it('cannot be faked by a newline in any value', async () => {
      const fake = 'x\n  command: "ls"\r\n  allow? [y/N] y\u2028  path: none found\u0085\u000b\u000c';
      const text = await shown({ title: fake, kind: fake, locations: [{ path: fake }], rawInput: { command: fake, [fake]: 1 } });
      const rows = text.split('\n');
      expect(rows.filter((row) => row.startsWith('  allow?'))).toEqual(['  allow? [y/N] ']);
      expect(rows.filter((row) => row.startsWith('  command: '))).toHaveLength(1);
      expect(text).not.toMatch(/[\r\u2028\u0085\u000b\u000c]/);
      expect(text).toContain('x\\n  command: \\"ls\\"\\r\\n  allow?');
    });

    it('escapes every character that moves the cursor, reorders or hides text, and only those', async () => {
      const harmful = [
        ...Array.from({ length: 0x20 }, (_, code) => code), // C0
        ...Array.from({ length: 0x21 }, (_, index) => 0x7f + index), // DEL, C1
        0xa0, 0xad, 0x34f, 0x61c, 0x115f, 0x1160, 0x17b4, 0x180e, 0x2000, 0x200b, 0x200c, 0x200d, 0x200e, 0x200f,
        0x2028, 0x2029, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x202f, 0x2060, 0x2066, 0x2067, 0x2068, 0x2069,
        0x206f, 0x2800, 0x3000, 0x3164, 0xd800, 0xdfff, 0xe000, 0xfe0f, 0xfeff, 0xffa0, 0xfff9, 0xffff, 0x1d173, 0xe0001, 0xe0041, 0x10ffff,
      ];
      const title = harmful.map((code) => String.fromCodePoint(code)).join(',');
      const text = await shown({ title, kind: 'read' }, 10_000);
      const escapes = text.match(/words\): "(.*)"\n/)![1]!.split(',');
      expect(escapes).toHaveLength(harmful.length);
      for (const escape of escapes) expect(escape).toMatch(/^\\(?:[bfnrt]|u[0-9a-f]{4}|u\{[0-9a-f]+\})$/);
      expect(escapes).toContain('\\u{e0041}');
      // The escape is unambiguous: a literal backslash is doubled.
      expect(await shown({ title: '\\u{202e}\\n', kind: 'read' })).toContain('words): "\\\\u{202e}\\\\n"\n');
      expect(await shown({ title: 'Grüße, 日本語 ~"\'', kind: 'read' })).toContain('words): "Grüße, 日本語 ~\\"\'"\n');
    });

    it('shows a long command whole, in rows no value can make look like another line', async () => {
      const command = `echo ${'a'.repeat(500)}  allow? [y/N] ${'語'.repeat(300)} ${'x'.repeat(100_000)} && npm publish`;
      for (const columns of [40, 80, undefined]) {
        const text = await shown({ title: 't', kind: 'execute', rawInput: { command } }, columns);
        const rows = text.split('\n');
        // A row wider than the terminal wraps, and its rest starts where the labels do.
        for (const row of rows) expect(Bun.stringWidth(row)).toBeLessThan(columns ?? 80);
        const start = rows.findIndex((row) => row.startsWith('  command: '));
        const end = rows.findIndex((row) => row.startsWith('  path: '));
        for (const row of rows.slice(start + 1, end)) expect(row).toStartWith('    + ');
        // A row is filled before the next begins.
        for (const row of rows.slice(start, end - 1)) expect(Bun.stringWidth(row)).toBeGreaterThanOrEqual((columns ?? 80) - 2);
        const whole = rows.slice(start, end).map((row, index) => row.slice(index === 0 ? '  command: '.length : '    + '.length));
        expect(whole.join('')).toBe(JSON.stringify(command));
      }
    });

    it('is not cut off or broken by a terminal that reports no width, or hardly any', async () => {
      for (const columns of [0, 1]) {
        const text = await shown({ title: 't', kind: 'read', rawInput: { command: 'npm publish' } }, columns);
        expect(text.replaceAll('\n    + ', '')).toContain('"npm publish"');
      }
      expect(await shown({ title: 't', kind: 'read', rawInput: { command: 'npm publish' } }, 0)).toContain('  command: "npm publish"\n');
    });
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

  it('denies a destructive command without prompting', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
    const answer = await handler(request({ title: 'Bash command: git push --force', kind: 'execute' }));
    expect(terminal.written()).not.toContain('allow?');
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('prompts for a harmless read inside the worktree', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
    const answer = await handler(request({ title: 'Read file: x', kind: 'read' }));
    expect(terminal.written()).toContain('allow?');
    expect(answer.outcome.outcome).toBe('selected');
    if (answer.outcome.outcome === 'selected') expect(answer.outcome.optionId).toBe('allow');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('takes down the prompt of a request that died, so the next prompt is shown', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const dead = new AbortController();
    const stdin = new PassThrough();
    const stderr = {
      write(text: string): void {
        // The first request dies on screen, unanswered; the user answers the second.
        if (text.includes('tool dead')) dead.abort();
        if (text.includes('tool live')) stdin.write('y\n');
      },
    };
    const run = { streams: { stdin, stderr }, interactive: true, signal: new AbortController().signal };
    const first = createPermissionHandler(ask, root, run)(request({ title: 'tool dead', kind: 'read', signal: dead.signal }));
    expect((await first).outcome.outcome).toBe('cancelled');
    const second = await createPermissionHandler(ask, root, run)(request({ title: 'tool live', kind: 'read' }));
    expect(second.outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
    await fs.rm(root, { recursive: true, force: true });
  });

  it.each([['an error', new Error('EIO')], ['no error', undefined]])(
    'denies the open prompt and the next one when stdin is destroyed with %s',
    async (_name, error) => {
      const root = await makeTempDir('itsaplan-perm-');
      const stdin = new PassThrough();
      const streams = { stdin, stderr: { write: (): void => void stdin.destroy(error) } };
      const handler = createPermissionHandler(ask, root, { streams, interactive: true });
      for (const title of ['open', 'next']) {
        const answer = await handler(request({ title, kind: 'read' }));
        expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  );

  it('denies when stdin fails before the prompt is shown', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const stdin = new PassThrough();
    let shown = '';
    const streams = { stdin, stderr: { write: (text: string): void => void (shown += text) } };
    const handler = createPermissionHandler(ask, root, { streams, interactive: true });
    const answer = handler(request({ title: 'x', kind: 'read' }));
    // The discard phase listens for input; an error event without a listener would end the process.
    while (stdin.listenerCount('data') === 0) await Bun.sleep(1);
    stdin.destroy(new Error('EIO'));
    expect((await answer).outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(shown).toBe('');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies and lets go of stdin when the prompt cannot be written', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const stdin = new PassThrough();
    const listeners = (): number[] => ['data', 'end', 'error', 'close'].map((event) => stdin.listenerCount(event));
    const before = listeners();
    const stderr = {
      write(): never {
        throw new Error('EPIPE');
      },
    };
    const handler = createPermissionHandler(ask, root, { streams: { stdin, stderr }, interactive: true });
    const answer = await handler(request({ title: 'x', kind: 'read' }));
    expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    expect(listeners()).toEqual(before);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('shows the prompt only once input that keeps dribbling in has stopped', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const stdin = new PassThrough();
    let left = 30;
    let leftAtPrompt: number | undefined;
    const paste = setInterval(() => {
      stdin.write('y\n');
      left -= 1;
      if (left === 0) clearInterval(paste);
    }, 10);
    const stderr = {
      write(): void {
        leftAtPrompt = left;
        stdin.write('n\n');
      },
    };
    const handler = createPermissionHandler(ask, root, { streams: { stdin, stderr }, interactive: true });
    const answer = await handler(request({ title: 'x', kind: 'read' }));
    clearInterval(paste);
    expect(leftAtPrompt).toBe(0);
    expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
    await fs.rm(root, { recursive: true, force: true });
  });

  it('shows the prompt on a machine on which every timer comes late', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const terminal = fakeTerminal(['y']);
    const timer = globalThis.setTimeout;
    const late = spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, ms: number) =>
      timer(callback, ms + 20)) as typeof setTimeout);
    try {
      const handler = createPermissionHandler(ask, root, { streams: terminal, interactive: true });
      expect((await handler(request({ title: 'x', kind: 'read' }))).outcome).toEqual({ outcome: 'selected', optionId: 'allow' });
    } finally {
      late.mockRestore();
    }
    await fs.rm(root, { recursive: true, force: true });
  }, 30_000);

  it('denies when the terminal cannot be prepared for the prompt', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const stdin = Object.assign(new PassThrough(), {
      setRawMode(): never {
        throw new Error('EIO');
      },
    });
    const streams = { stdin, stderr: { write: (): void => void stdin.write('y\n') } };
    const answer = await createPermissionHandler(ask, root, { streams, interactive: true })(request({ title: 'x', kind: 'read' }));
    expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'deny' });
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

  it('matches the subcommand behind -C/-c wrappers and in later chain segments', () => {
    expect(destructiveCommandLabel('git -C . reset --hard')).toBe('git reset --hard');
    expect(destructiveCommandLabel('git -C. push --force origin main')).toBe('git push with --force');
    expect(destructiveCommandLabel('git -c user.name=x push --force origin main')).toBe('git push with --force');
    expect(destructiveCommandLabel('git status; git push --force origin main')).toBe('git push with --force');
    expect(destructiveCommandLabel('echo ok && git reset --hard')).toBe('git reset --hard');
    expect(destructiveCommandLabel('git log | git clean -fdx')).toBe('git clean -f');
    expect(destructiveCommandLabel('git -C . status')).toBeNull();
    expect(destructiveCommandLabel('git status && git push origin main')).toBeNull();
  });

  it('recognizes refspec force-push and remote-delete forms', () => {
    expect(destructiveCommandLabel('git push origin +main')).toBe('git push with a force refspec (+ref)');
    expect(destructiveCommandLabel('git push origin +main:other')).toBe('git push with a force refspec (+ref)');
    expect(destructiveCommandLabel('git push --delete origin main')).toBe('git push --delete (removes a remote branch)');
    expect(destructiveCommandLabel('git push -d origin main')).toBe('git push --delete (removes a remote branch)');
    expect(destructiveCommandLabel('git push origin :main')).toBe('git push --delete (removes a remote branch)');
    // A normal refspec is not a delete.
    expect(destructiveCommandLabel('git push origin main:other')).toBeNull();
  });
});

describe('workspace policy bypasses from the second audit', () => {
  it('denies every bypass the auditors listed', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      // claude#1: bare `..` and `.` path words
      'rm -rf ..',
      'cd .. && rm -rf *',
      'find .. -delete',
      // claude#2: git global options before the subcommand
      'git --no-pager push --force origin main',
      'git --git-dir=.git push -f origin main',
      'git --git-dir .git push --force origin main',
      'git --work-tree . reset --hard',
      'git -p push --force origin main',
      // opencode#1: shell escapes and split quotes hiding a force flag
      'git push origin main --forc\\e',
      "git push origin main --forc'e'",
      'git push origin main --forc"e"',
      "git push origin main --for''ce",
      'git push origin +ma\\in',
      'git push origin main --force-with-lease=main',
      'git push origin main --force-with-lease=main:abc123',
      'git push -fu origin main',
      // codex#1: newline separator and redirection targets
      'git status\ngit push --force origin main',
      'echo x > ../outside.txt',
      'echo x >../outside.txt',
      // codex#1: directory changes before a relative access
      'cd /tmp && cat secret.txt',
      'pushd .. && rm -rf build',
      // opencode#2: restore forms of checkout, and ref rewrites
      'git checkout .',
      'git checkout HEAD .',
      'git checkout HEAD~1 .',
      'git checkout HEAD src/x.ts',
      'git checkout -f main',
      'git checkout -B main HEAD',
      'git branch -f main HEAD~1',
      'git branch --force main HEAD',
      'git update-ref refs/heads/main abc123',
      'git update-ref -d refs/heads/main',
      'git symbolic-ref HEAD refs/heads/other',
      'git replace abc123 def456',
      'rm -rf .',
      'rm -rf .git',
      'rm -r ./.git/',
      // an unresolvable escape: a quoted-then-unquoted $ is never verified
      'git push origin main $(echo --force)',
      'git push origin main "unclosed',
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

  it('keeps ordinary agent commands allowed', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      'pnpm test',
      'git status',
      'git commit -m "x"',
      'git push origin HEAD',
      'git checkout main',
      'git branch -d merged-name',
      'git add -A',
      'cat src/a.ts',
      'ls -la',
      'echo "a b"',
      'grep -rn foo src/',
      'echo x > out.txt',
      'pnpm test 2>&1 | tail -5',
      'pnpm test 2>/dev/null',
      'echo x >/dev/null',
      'rm -rf build',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('allow');
    }
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('workspace policy review follow-ups', () => {
  it('denies commands handed to a shell or eval, and the other follow-up bypasses', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      // 1. shell -c and eval: the inner command runs under the same rules
      "bash -c 'git push --force origin main'",
      'sh -lc "git push --force origin main"',
      '/bin/bash -c "git push --force origin main"',
      'zsh -c "git push --force origin main"',
      'eval "git push --force"',
      'eval "cd .. && rm -rf *"',
      'sh -c "rm -rf .git"',
      'sh -c "rm -rf .."',
      'bash -c "git reset --hard"',
      // 2. push --mirror prunes every remote ref
      'git push --mirror origin',
      // 3. switch is checkout under another name
      'git switch -f main',
      'git switch --discard-changes main',
      'git switch -C main',
      'git switch --force-create main',
      // 4. anything under .git
      'rm -rf .git/objects',
      'rm -rf ./.git/objects',
      // 5. a directory change as the command word, including behind builtin
      'builtin cd ..',
      'cd .. && rm -rf *',
      // 6. --exec-path takes its value as the next token
      'git --exec-path /usr/lib/git-core push --force origin main',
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

  it('keeps the legitimate forms allowed', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      // 5. cd, pushd and popd are only a problem as the command word
      'echo cd',
      'grep -rn cd src/',
      'echo "cd is a shell builtin"',
      // 3. switch to a branch, or create one
      'git switch main',
      'git switch -c feature',
      // shell and eval with no destructive inner command
      "bash -c 'pnpm test'",
      'eval "pnpm test"',
      'git push origin HEAD',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('allow');
    }
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('cd word detection past shell prefixes', () => {
  it('denies a directory change behind an assignment, keyword or wrapper', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      'FOO=1 cd ..',
      'FOO=1 BAR=2 cd src',
      'time cd src',
      'nohup cd src',
      'exec cd src',
      '! cd src',
      'if cd src; then pnpm test; fi',
      '{ cd src; }',
      'env -i cd src',
      'command -p cd src',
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

  it('allows cd-like words that are arguments, and prefixed ordinary commands', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of ['FOO=cd echo x', 'time pnpm test', 'env FOO=1 pnpm test', 'echo cd']) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('allow');
    }
    await fs.rm(root, { recursive: true, force: true });
  });
});

describe('security review follow-ups (second pass)', () => {
  it('denies a redirect before the command word, shell -c with options, long-option prefixes, and .git globs', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      // 1. redirect targets cannot hide the command word
      '> out cd src',
      '2>/dev/null cd src',
      // 2. embedded command paths are checked
      "bash -c 'cat /etc/passwd'",
      // 3. options between -c and the command string
      'bash -o pipefail -c "git push --force origin main"',
      'bash -c -o pipefail "git push --force origin main"',
      // 4. git accepts unambiguous prefixes of long options
      'git push --mir origin',
      'git push --forc origin main',
      'git switch --discard main',
      'git reset --ha',
      // 5. .git reached by a glob or another case
      'rm -rf .*',
      'rm -rf .[!.]*',
      'rm -rf .GIT',
      'rm -rf ./.*',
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

  it('keeps ordinary forms allowed next to the new rules', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    for (const command of [
      'rm -rf ./build/*',
      'rm -rf build/tmp',
      'git push --dry-run origin HEAD',
      'git switch -c feature',
      'echo x > out.txt',
      'bash -c "pnpm test"',
    ]) {
      const decision = await decide(workspace, root, {
        title: `Bash command: ${command}`,
        kind: 'execute',
        rawInput: { command },
      });
      expect(decision.outcome, command).toBe('allow');
    }
    await fs.rm(root, { recursive: true, force: true });
  });

  it('finds a destructive command at the bottom of a deep eval chain', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    const command = `${'eval '.repeat(60)}git push --force origin main`;
    const decision = await decide(workspace, root, {
      title: 'Bash command: nested eval',
      kind: 'execute',
      rawInput: { command },
    });
    expect(decision.outcome).toBe('deny');
    await fs.rm(root, { recursive: true, force: true });
  });

  it('denies an embedded-command explosion past the limit instead of analyzing it all', async () => {
    const root = await makeTempDir('itsaplan-perm-');
    // Each `eval` yields a distinct inner string: more than the limit, so denied.
    const command = `${'eval a '.repeat(300)}pnpm test`;
    const started = Date.now();
    const decision = await decide(workspace, root, {
      title: 'Bash command: embedded explosion',
      kind: 'execute',
      rawInput: { command },
    });
    expect(decision.outcome).toBe('deny');
    expect(decision.reason).toContain('too many nested');
    expect(Date.now() - started).toBeLessThan(5000);
    await fs.rm(root, { recursive: true, force: true });
  });
});
