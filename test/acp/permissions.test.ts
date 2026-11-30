import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import type { PermissionsConfig } from '../../src/config/schema.js';
import {
  createPermissionHandler,
  decidePermission,
  destructiveCommandLabel,
  type PermissionRequest,
} from '../../src/acp/permissions.js';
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
    stdin: ReadableStream<Uint8Array>;
    stderr: { write(text: string): unknown };
    written: () => string;
  } {
    let out = '';
    const encoder = new TextEncoder();
    const stdin = new ReadableStream<Uint8Array>({
      start(controller): void {
        for (const line of input) controller.enqueue(encoder.encode(`${line}\n`));
        controller.close();
      },
    });
    return {
      stdin,
      stderr: {
        write(text: string): void {
          out += text;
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
