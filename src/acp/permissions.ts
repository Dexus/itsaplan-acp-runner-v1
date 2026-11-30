import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PermissionsConfig, PermissionMode } from '../config/schema.js';
import { silentLogger, type Logger } from '../util/log.js';
import { pathContains } from '../util/paths.js';

/** The subset of an ACP permission request the policy inspects. */
export interface PermissionRequest {
  sessionId: string;
  toolCallId?: string;
  title?: string;
  /** Programmatic tool name, when the agent provides one. */
  toolName?: string | null;
  /** ACP tool kind: read | edit | delete | move | search | execute | think | fetch | ... */
  kind?: string | null;
  /** Raw tool input; path-like fields are inspected on a best-effort basis. */
  rawInput?: unknown;
  /** File locations the tool call touches, when provided. */
  locations?: Array<{ path: string }>;
  /** Options the agent offered; the answer must select one of them. */
  options: Array<{ optionId: string; name?: string; kind?: string }>;
}

export type PermissionOutcome = 'allow' | 'deny' | 'cancelled';

export interface PermissionDecision {
  outcome: PermissionOutcome;
  reason: string;
  /** Option chosen when outcome is allow/deny (mapped onto offered options). */
  optionId?: string;
}

export interface PermissionHandlerOptions {
  logger?: Logger;
  /** When aborted, every pending and future request answers `cancelled`. */
  signal?: AbortSignal;
  /** Streams for `ask` mode prompting; defaults to the process terminal. */
  streams?: { stdin: ReadableStream<Uint8Array>; stderr: { write(text: string): unknown } };
  /** Force the interactive path in tests (ask mode only). */
  interactive?: boolean;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

const PATH_FIELDS = ['path', 'file', 'filePath', 'filename', 'target', 'cwd', 'directory', 'dir', 'root'];
const PATH_LIST_FIELDS = ['paths', 'files', 'locations', 'directories'];

const DEVICE_PATHS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);

/** `cd`, `pushd` and `popd` move the working directory; the analyzer cannot follow that. */
const DIRECTORY_CHANGES = new Set(['cd', 'pushd', 'popd']);

/** Git global options whose value is the next token (`--git-dir <p>`); `--opt=value` is one token. */
const GIT_GLOBAL_OPTIONS_WITH_VALUE = new Set([
  '-C',
  '-c',
  '--exec-path',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
]);

/** A short-option cluster such as `-f` or `-uf` that contains `letter`. */
function hasShortFlag(token: string, letter: string): boolean {
  return /^-[a-zA-Z]+$/.test(token) && token.includes(letter);
}

/**
 * Split a command into argv segments the way a POSIX shell reads them:
 * backslash escapes, adjacent quoted and unquoted parts, and `;`, `&`, `|`,
 * newline and parentheses as separators. Returns null for syntax the policy
 * cannot resolve (`~`, `$`, backtick, unterminated quotes or a trailing `\`).
 */
function shellSegments(command: string): string[][] | null {
  const segments: string[][] = [];
  let argv: string[] = [];
  // Redirect targets are moved to the end of their segment, so a redirect
  // before the command word (`> out cd src`) cannot hide the command word.
  let targets: string[] = [];
  let redirectNext = false;
  let word: string | null = null;
  const endWord = (): void => {
    if (word === null) return;
    if (redirectNext) targets.push(word);
    else argv.push(word);
    redirectNext = false;
    word = null;
  };
  const endSegment = (): void => {
    endWord();
    if (argv.length + targets.length > 0) segments.push([...argv, ...targets]);
    argv = [];
    targets = [];
    redirectNext = false;
  };
  let i = 0;
  while (i < command.length) {
    const ch = command[i]!;
    if (ch === ' ' || ch === '\t') {
      endWord();
      i += 1;
    } else if (ch === '\n' || ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')') {
      endSegment();
      i += 1;
    } else if (ch === '<' || ch === '>') {
      // A redirection ends the word; its target is the next word and is checked as an argument.
      // A digit right before the operator is a file descriptor (`2>file`), not a command word.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      while (command[i] === '<' || command[i] === '>' || command[i] === '&') i += 1;
      redirectNext = true;
    } else if (ch === '\\') {
      const next = command[i + 1];
      if (next === undefined) return null;
      if (next !== '\n') word = (word ?? '') + next;
      i += 2;
    } else if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) return null;
      word = (word ?? '') + command.slice(i + 1, end);
      i = end + 1;
    } else if (ch === '"') {
      let text = '';
      i += 1;
      while (command[i] !== '"') {
        if (i >= command.length) return null;
        const c = command[i]!;
        const next = command[i + 1];
        if (c === '\\' && next !== undefined && '$`"\\\n'.includes(next)) {
          if (next !== '\n') text += next;
          i += 2;
        } else {
          text += c;
          i += 1;
        }
      }
      word = (word ?? '') + text;
      i += 1;
    } else if (ch === '~' || ch === '$' || ch === '`') {
      return null;
    } else {
      word = (word ?? '') + ch;
      i += 1;
    }
  }
  endSegment();
  return segments;
}

/** The git subcommand and its arguments, after skipping every global option before it. */
function gitInvocation(argv: string[]): string[] | null {
  const gitIndex = argv.indexOf('git');
  if (gitIndex === -1) return null;
  let index = gitIndex + 1;
  while (index < argv.length && argv[index]!.startsWith('-')) {
    index += GIT_GLOBAL_OPTIONS_WITH_VALUE.has(argv[index]!) ? 2 : 1;
  }
  return index < argv.length ? argv.slice(index) : null;
}

/**
 * `checkout .`, `checkout <tree> <path>`, `checkout -f` and `checkout -B`
 * discard working-tree changes or rewrite a branch. A single plain word is a
 * branch switch; a single path-like word is a pathspec restore.
 */
function checkoutRewrites(args: string[]): boolean {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === '-B' || hasLong([token], '--force') || hasShortFlag(token, 'f')) return true;
    if (token === '-b') {
      i += 1; // the new branch name
      continue;
    }
    if (!token.startsWith('-')) positionals.push(token);
  }
  if (positionals.length >= 2) return true;
  return positionals.length === 1 && /[.*?\[\\]/.test(positionals[0]!);
}

interface GitRule {
  test: (subcommand: string, args: string[]) => boolean;
  label: string;
}

const GIT_RULES: GitRule[] = [
  {
    test: (sub, args) => sub === 'push' && (hasLong(args, '--force') || args.some((t) => hasShortFlag(t, 'f'))),
    label: 'git push with --force',
  },
  {
    // A refspec starting with `+` (`git push origin +main`) forces the push.
    test: (sub, args) => sub === 'push' && args.some((t) => t.startsWith('+')),
    label: 'git push with a force refspec (+ref)',
  },
  {
    // `git push --delete/-d <branch>` and the empty-source refspec
    // (`git push origin :branch`) remove a remote branch.
    test: (sub, args) =>
      sub === 'push' && (hasLong(args, '--delete') || args.some((t) => hasShortFlag(t, 'd') || t.startsWith(':'))),
    label: 'git push --delete (removes a remote branch)',
  },
  {
    test: (sub, args) => sub === 'reset' && hasLong(args, '--hard'),
    label: 'git reset --hard',
  },
  {
    test: (sub, args) => sub === 'clean' && args.some((t) => t.startsWith('-') && t.includes('f')),
    label: 'git clean -f',
  },
  {
    // `git checkout -- <path>` discards uncommitted worktree changes.
    test: (sub, args) => sub === 'checkout' && args.includes('--'),
    label: 'git checkout -- (discards worktree changes)',
  },
  {
    test: (sub, args) => sub === 'checkout' && checkoutRewrites(args),
    label: 'git checkout restore/force form (discards worktree changes)',
  },
  {
    // `switch` is checkout under another name: -f/--discard-changes discards
    // worktree changes, -C/--force-create resets an existing branch.
    test: (sub, args) =>
      sub === 'switch' &&
      args.some(
        (t) =>
          hasLong([t], '--discard-changes') ||
          hasLong([t], '--force') ||
          hasLong([t], '--force-create') ||
          hasShortFlag(t, 'f') ||
          hasShortFlag(t, 'C'),
      ),
    label: 'git switch -f / -C (discards worktree changes or resets a branch)',
  },
  {
    test: (sub, args) => sub === 'push' && hasLong(args, '--mirror'),
    label: 'git push --mirror (force-updates and prunes every remote ref)',
  },
  {
    // `git restore` rewrites working-tree files from another source; there is
    // no non-destructive form except `--staged`, which just unstages.
    test: (sub, args) => sub === 'restore' && !(args.includes('--staged') && !args.includes('--worktree')),
    label: 'git restore (rewrites working-tree files)',
  },
  {
    test: (sub, args) =>
      sub === 'branch' &&
      args.some((t) => t === '-D' || t === '-d' || hasLong([t], '--delete') || hasLong([t], '--force-delete')) &&
      args.some((t) => t === '-D' || hasLong([t], '--force')),
    label: 'git branch -D (deletes branches)',
  },
  {
    test: (sub, args) =>
      sub === 'branch' && args.some((t) => hasLong([t], '--force') || hasShortFlag(t, 'f') || hasShortFlag(t, 'M')),
    label: 'git branch -f (moves or overwrites a branch)',
  },
  {
    test: (sub) => sub === 'update-ref' || sub === 'symbolic-ref' || sub === 'replace',
    label: 'git update-ref / symbolic-ref / replace (rewrites refs)',
  },
];

function gitLabel(argv: string[]): string | null {
  const invocation = gitInvocation(argv);
  if (invocation === null) return null;
  const [subcommand = '', ...args] = invocation;
  return GIT_RULES.find((rule) => rule.test(subcommand, args))?.label ?? null;
}

/** `rm -r` aimed at the worktree root or `.git` wipes the repository. */
function rmLabel(argv: string[]): string | null {
  if (argv[0] !== 'rm') return null;
  const rest = argv.slice(1);
  const recursive = rest.some((t) => t === '--recursive' || hasShortFlag(t, 'r') || hasShortFlag(t, 'R'));
  if (!recursive) return null;
  // Case-folded: macOS volumes are case-insensitive, so `.GIT` is `.git`. A glob
  // starting with `.` (`.*`, `.[!.]*`) can match `.git`, so it counts as a hit.
  const hits = rest
    .filter((t) => !t.startsWith('-'))
    .some((t) => {
      const normal = path.posix.normalize(t).replace(/\/+$/, '').toLowerCase();
      if (t.split('/').some((part) => part.startsWith('.') && /[*?[]/.test(part))) return true;
      return normal === '.' || normal === '.git' || normal.startsWith('.git/');
    });
  return hits ? 'rm -r on the worktree root or .git' : null;
}

/** Detect commands that rewrite or destroy shared history/state. */
export function destructiveCommandLabel(command: string): string | null {
  // Every segment of a compound command is analyzed on its own: a later
  // `git push --force` after a benign first segment must not hide it.
  for (const argv of shellSegments(command) ?? []) {
    const label = rmLabel(argv) ?? gitLabel(argv);
    if (label !== null) return label;
  }
  return null;
}

/**
 * A command token the policy cannot resolve: `~` prefixes expand to the real
 * home in the agent's shell, and `$`/backtick tokens expand to arbitrary
 * values — either way the containment check would inspect a path that is not
 * the one the shell acts on.
 */
function unverifiableExpansion(command: string): string | null {
  for (const token of command.trim().split(/\s+/)) {
    if (token.length === 0) continue;
    const bare = token.replace(/^["']|["']$/g, '');
    if (bare.startsWith('~')) return `tilde in "${token}"`;
    if (token.includes('$')) return `variable expansion in "${token}"`;
    if (token.includes('`')) return `command substitution in "${token}"`;
  }
  return null;
}

/** Shell syntax or a directory change the policy cannot confine to the worktree. */
function unverifiableShell(command: string): string | null {
  const segments = shellSegments(command);
  if (segments === null) return 'shell syntax the policy cannot read (escape, quote, or expansion)';
  // Only a command word changes directory: `echo cd` and `grep cd src/` do not.
  if (segments.some((argv) => DIRECTORY_CHANGES.has(commandWord(argv) ?? ''))) {
    return 'directory change (cd/pushd/popd) the policy cannot confine';
  }
  return null;
}

/** Words a shell accepts before the command word: wrappers, keywords, and `NAME=value` assignments. */
const COMMAND_PREFIXES = new Set([
  'builtin', 'command', 'exec', 'env', 'nohup', 'time', '!', '{', '(',
  'if', 'then', 'elif', 'else', 'while', 'until', 'do',
]);

/**
 * The word that runs a segment: skip every prefix the shell accepts before it.
 * No command word starts with `-`, so wrapper options (`env -i`) are skipped too.
 */
function commandWord(argv: string[]): string | undefined {
  let index = 0;
  while (index < argv.length) {
    const word = argv[index]!;
    if (!(COMMAND_PREFIXES.has(word) || word.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word))) break;
    index += 1;
  }
  return argv[index];
}

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/**
 * Command strings a segment hands to another interpreter: `eval a b` runs
 * `a b`, and `<shell> -c "cmd"` (any path to the shell, any flag cluster with
 * `c`) runs `cmd`.
 */
function embeddedCommands(argv: string[]): string[] {
  const found: string[] = [];
  argv.forEach((word, index) => {
    const name = path.posix.basename(word);
    if (name === 'eval') found.push(argv.slice(index + 1).join(' '));
    if (SHELL_NAMES.has(name)) {
      // Options may sit between `-c` and the command string (`bash -c -o
      // pipefail "cmd"`), so every later argument is analyzed as a command.
      const rest = argv.slice(index + 1);
      if (rest.some((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t))) found.push(rest.join(' '), ...rest);
    }
  });
  return found;
}

/** Most distinct embedded command strings analyzed for one request; more is denied. */
const EMBEDDED_LIMIT = 256;

/**
 * Every command the input runs, including those handed to `eval` or a shell,
 * recursively. Distinct strings are analyzed once; the walk stops past
 * EMBEDDED_LIMIT so nested `eval`s cannot blow up.
 */
function withEmbedded(input: string[]): string[] {
  const seen = new Set<string>();
  const queue = [...input];
  while (queue.length > 0 && seen.size <= EMBEDDED_LIMIT) {
    const command = queue.shift()!;
    if (seen.has(command)) continue;
    seen.add(command);
    for (const argv of shellSegments(command) ?? []) queue.push(...embeddedCommands(argv));
  }
  return [...seen];
}

/** git takes any unambiguous prefix of a long option (`--mir` is `--mirror`); `=value` is ignored. */
function hasLong(args: string[], option: string): boolean {
  return args.some((t) => {
    if (!t.startsWith('--') || t.length < 3) return false;
    const name = t.split('=')[0]!;
    return option.startsWith(name) || name.startsWith(option);
  });
}

/** Words that name a path: anything with a separator, plus bare `.` and `..`. */
function pathWordsIn(command: string): string[] {
  const segments = shellSegments(command);
  const words = segments !== null ? segments.flat() : (command.match(/[^\s'"]+/g) ?? []);
  return words
    .flatMap((word) => word.split(/\s+/))
    .filter((word) => word.includes('/') || word.includes('\\') || word === '.' || word === '..')
    // Redirecting to the null/stdio devices is harmless and very common (`2>/dev/null`).
    .filter((word) => !DEVICE_PATHS.has(word));
}

function pushPath(targets: string[], value: unknown): void {
  if (typeof value !== 'string' || value.length === 0) return;
  targets.push(value);
}

function collectPaths(request: PermissionRequest): string[] {
  const targets: string[] = [];
  for (const location of request.locations ?? []) {
    pushPath(targets, location?.path);
  }

  const raw = request.rawInput;
  if (typeof raw === 'string') {
    // A raw command string: treat absolute paths it mentions as targets.
    targets.push(...pathWordsIn(raw));
  } else if (raw !== null && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    for (const field of PATH_FIELDS) pushPath(targets, record[field]);
    for (const field of PATH_LIST_FIELDS) {
      const value = record[field];
      if (Array.isArray(value)) {
        for (const entry of value) {
          if (typeof entry === 'string') pushPath(targets, entry);
          else if (entry !== null && typeof entry === 'object') pushPath(targets, (entry as Record<string, unknown>).path);
        }
      }
    }
    const commandLike = record.command ?? record.cmd ?? record.script;
    if (typeof commandLike === 'string') {
      targets.push(...pathWordsIn(commandLike));
    }
  }

  // Titles like `Edit file: /abs/path` or `Read file: src/x.ts`.
  const title = request.title;
  if (title !== undefined && title.includes(':')) {
    const suffix = title.slice(title.indexOf(':') + 1).trim();
    if (suffix.length > 0 && !suffix.includes(' ')) pushPath(targets, suffix);
  }

  return targets;
}

function collectCommands(request: PermissionRequest): string[] {
  const commands: string[] = [];
  const raw = request.rawInput;
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  for (const field of ['command', 'cmd', 'script', 'commands']) {
    const value = record[field];
    if (typeof value === 'string') commands.push(value);
    else if (Array.isArray(value)) {
      for (const entry of value) if (typeof entry === 'string') commands.push(entry);
    }
  }
  const title = request.title ?? '';
  const match = /^(?:Bash|Shell|Terminal)\s*(?:command)?:\s*(.+)$/i.exec(title);
  if (match) commands.push(match[1]!);
  if (typeof raw === 'string' && raw.trim().length > 0) commands.push(raw);
  return commands;
}

function categoryOf(request: PermissionRequest): { kind: string; execute: boolean } {
  const kind = request.kind ?? '';
  if (kind === 'execute') return { kind, execute: true };
  if (request.title !== undefined && /^(?:Bash|Shell|Terminal)\s*(?:command)?/i.test(request.title)) {
    return { kind: kind || 'execute', execute: true };
  }
  return { kind, execute: false };
}

async function resolveRoot(root: string): Promise<string> {
  try {
    return await fs.realpath(root);
  } catch {
    return path.resolve(root);
  }
}

async function resolveTarget(candidate: string, root: string): Promise<string> {
  const absolute = path.isAbsolute(candidate) ? candidate : path.resolve(root, candidate);
  try {
    return await fs.realpath(absolute);
  } catch {
    // The target may not exist yet (an edit creates it). Walk up to the
    // deepest existing ancestor and realpath that, so symlinked prefixes
    // (e.g. /var -> /private/var on macOS) normalize exactly like the root.
    const segments = path.normalize(absolute).split(path.sep);
    for (let depth = segments.length; depth > 1; depth -= 1) {
      const ancestor = segments.slice(0, depth).join(path.sep) || path.sep;
      try {
        const real = await fs.realpath(ancestor);
        const remainder = segments.slice(depth).join(path.sep);
        return remainder.length === 0 ? real : path.join(real, remainder);
      } catch {
        continue;
      }
    }
    return path.resolve(absolute);
  }
}

function entryMatches(entry: string, request: PermissionRequest): boolean {
  const names = [request.toolName ?? '', request.title ?? ''].filter((value) => value.length > 0);
  if (entry.endsWith('*')) {
    const prefix = entry.slice(0, -1);
    return names.some((name) => name.startsWith(prefix));
  }
  return names.some((name) => name === entry);
}

function allowOption(request: PermissionRequest): string | undefined {
  const allow = request.options.find((option) => option.kind === 'allow_once' || option.kind === 'allow_always');
  if (allow) return allow.optionId;
  return request.options.find(
    (option) => /^allow/i.test(option.optionId) || /^allow/i.test(option.name ?? ''),
  )?.optionId;
}

function denyOption(request: PermissionRequest): string | undefined {
  const deny = request.options.find((option) => option.kind === 'reject_once' || option.kind === 'reject_always');
  if (deny) return deny.optionId;
  return request.options.find(
    (option) => /^(?:deny|reject|block)/i.test(option.optionId) || /^(?:deny|reject|block)/i.test(option.name ?? ''),
  )?.optionId;
}

export interface DecideOptions {
  /** Synchronous abort check (the handler also checks before deciding). */
  aborted?: () => boolean;
  /** Resolve the workspace root once for many decisions. */
  resolvedRoot?: string;
}

/** Decide one permission request under the configured mode. */
export async function decidePermission(
  config: PermissionsConfig,
  workspaceRoot: string,
  request: PermissionRequest,
  options: DecideOptions = {},
): Promise<PermissionDecision> {
  if (options.aborted?.() === true) {
    return { outcome: 'cancelled', reason: 'run aborted' };
  }

  const root = options.resolvedRoot ?? (await resolveRoot(workspaceRoot));
  const title = request.title ?? request.toolName ?? request.toolCallId ?? 'unknown tool';
  const describe = (outcome: PermissionOutcome, reason: string): PermissionDecision => ({
    outcome,
    reason,
    optionId: outcome === 'allow' ? allowOption(request) : outcome === 'deny' ? denyOption(request) : undefined,
  });

  const mode: PermissionMode = config.mode;

  const commands = withEmbedded(collectCommands(request));
  if (commands.length > EMBEDDED_LIMIT) {
    return describe('deny', 'too many nested shell or eval commands to analyze');
  }

  if (mode !== 'ask') {
    // workspace and strict: a token the policy cannot resolve (~, $, or a
    // backtick) makes the whole command unverifiable and unconfinable, so
    // it is denied even when a strict allow-list entry matched the title.
    for (const command of commands) {
      const expansion = unverifiableExpansion(command);
      if (expansion !== null) {
        return describe('deny', `unverifiable command token (${expansion})`);
      }
      const shell = unverifiableShell(command);
      if (shell !== null) {
        return describe('deny', `unverifiable command (${shell})`);
      }
    }
  }

  if (mode === 'strict') {
    const denied = config.deny.find((entry) => entryMatches(entry, request));
    if (denied !== undefined) {
      return describe('deny', `matched deny-list entry "${denied}"`);
    }
    const allowed = config.allow.find((entry) => entryMatches(entry, request));
    if (allowed !== undefined) {
      return describe('allow', `matched allow-list entry "${allowed}"`);
    }
    return describe('deny', 'strict mode: no allow-list entry matched');
  }

  // workspace and ask modes share the same workspace-confined analysis; ask
  // additionally defers the decision to the user.
  for (const command of commands) {
    const destructive = destructiveCommandLabel(command);
    if (destructive !== null) {
      return describe('deny', `destructive command (${destructive})`);
    }
  }

  const { kind, execute } = categoryOf(request);
  // Embedded command strings carry their own paths: check them too.
  const paths = [...collectPaths(request), ...commands.flatMap(pathWordsIn)];
  const outside: string[] = [];
  for (const candidate of paths) {
    const resolved = await resolveTarget(candidate, root);
    if (!pathContains(root, resolved)) outside.push(candidate);
  }
  if (outside.length > 0) {
    return describe('deny', `target outside the worktree root: ${outside.join(', ')}`);
  }

  if (READ_ONLY_KINDS.has(kind) && !execute) {
    return describe('allow', `read-only tool inside the worktree (${kind || 'read'})`);
  }

  if (execute || commands.length > 0) {
    return describe('allow', 'command confined to the worktree');
  }

  if (paths.length > 0) {
    return describe('allow', 'edit target inside the worktree');
  }

  return describe('deny', 'unable to verify the target stays inside the worktree');
}

function summarize(request: PermissionRequest): string {
  return request.title ?? request.toolName ?? request.toolCallId ?? request.sessionId;
}

type LineReader = { read(): Promise<{ done: boolean; value?: Uint8Array }> };

/**
 * One reader per stdin stream, shared by every handler that prompts on it.
 * `Bun.stdin.stream()` is one stream for the whole process and a reader locks
 * its stream, so a second `getReader()` (a concurrent prompt, or the next
 * run's handler) would throw. Reads on the shared reader queue up: each
 * prompt gets its own line.
 */
const stdinReaders = new WeakMap<ReadableStream<Uint8Array>, LineReader>();

function readerFor(stdin: ReadableStream<Uint8Array>): LineReader {
  let reader = stdinReaders.get(stdin);
  if (reader === undefined) {
    reader = stdin.getReader();
    stdinReaders.set(stdin, reader);
  }
  return reader;
}

/**
 * Build the `session/request_permission` handler for one run. Every decision
 * is logged with the tool title and the reason.
 */
export function createPermissionHandler(
  config: PermissionsConfig,
  workspaceRoot: string,
  options: PermissionHandlerOptions = {},
): (request: PermissionRequest) => Promise<{ outcome: { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string } }> {
  const logger = options.logger ?? silentLogger;
  let rootPromise: Promise<string> | undefined;
  const resolvedRoot = (): Promise<string> => {
    rootPromise ??= resolveRoot(workspaceRoot);
    return rootPromise;
  };

  const promptUser = async (request: PermissionRequest): Promise<PermissionDecision> => {
    // `Bun.stdin` has no `isTTY`, so the terminal check stays on `process.stdin`.
    const streams = options.streams ?? { stdin: Bun.stdin.stream(), stderr: Bun.stderr };
    const interactive = options.interactive ?? process.stdin.isTTY === true;
    if (!interactive) {
      return { outcome: 'deny', reason: 'ask mode: non-interactive, defaulting to deny' };
    }
    streams.stderr.write(`\n[permission] ${summarize(request)}\n  allow? [y/N] `);
    // One read is one line on a terminal. A closed stdin reads `undefined`,
    // which denies like an empty answer.
    const { value } = await readerFor(streams.stdin).read();
    const answer = (value === undefined ? '' : new TextDecoder().decode(value)).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') {
      return { outcome: 'allow', reason: 'approved by user', optionId: allowOption(request) };
    }
    return { outcome: 'deny', reason: 'denied by user', optionId: denyOption(request) };
  };

  return async (request: PermissionRequest) => {
    let decision: PermissionDecision;
    if (options.signal?.aborted) {
      decision = { outcome: 'cancelled', reason: 'run aborted' };
    } else if (config.mode === 'ask') {
      // The workspace analysis runs first: what it denies (destructive
      // commands, targets outside the worktree) stays denied, and only a
      // request the analysis would allow reaches the user prompt.
      const analysis = await decidePermission(config, workspaceRoot, request, {
        aborted: () => options.signal?.aborted === true,
        resolvedRoot: await resolvedRoot(),
      });
      if (options.signal?.aborted) {
        decision = { outcome: 'cancelled', reason: 'run aborted' };
      } else if (analysis.outcome === 'deny') {
        decision = analysis;
      } else {
        decision = await promptUser(request);
        if (options.signal?.aborted) {
          decision = { outcome: 'cancelled', reason: 'run aborted' };
        }
      }
    } else {
      decision = await decidePermission(config, workspaceRoot, request, {
        aborted: () => options.signal?.aborted === true,
        resolvedRoot: await resolvedRoot(),
      });
    }

    logger.info(`permission ${decision.outcome}: ${summarize(request)}`, {
      mode: config.mode,
      reason: decision.reason,
      sessionId: request.sessionId,
      toolCallId: request.toolCallId,
    });

    if (decision.outcome === 'cancelled') {
      return { outcome: { outcome: 'cancelled' } };
    }
    const optionId = decision.optionId ?? (decision.outcome === 'allow' ? allowOption(request) : denyOption(request));
    if (optionId === undefined) {
      // The agent offered no option matching the decision; cancelled is the
      // only answer that does not pick a nonexistent option.
      logger.warn('permission options do not match the decision; answering cancelled', {
        outcome: decision.outcome,
        reason: decision.reason,
      });
      return { outcome: { outcome: 'cancelled' } };
    }
    return { outcome: { outcome: 'selected', optionId } };
  };
}
