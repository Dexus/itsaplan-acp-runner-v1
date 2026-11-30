import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { PermissionsConfig, PermissionMode } from '../config/schema.js';
import { silentLogger, type Logger } from '../util/log.js';
import { pathContains } from '../util/paths.js';
import { sleep } from '../util/sleep.js';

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
  /** MCP server of the tool, as the adapter reports it; undefined when the call is no MCP call. */
  mcpServer?: string;
  /** Options the agent offered; the answer must select one of them. */
  options: Array<{ optionId: string; name?: string; kind?: string }>;
  /** Fires when the request itself died: the connection closed or the agent withdrew it. */
  signal?: AbortSignal;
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
  /** The MCP server this run handed to the agent: the only one whose tools the policy allows. */
  mcpServer?: string;
  /** Streams for `ask` mode prompting; defaults to the process terminal. */
  streams?: PromptStreams;
  /** Force the interactive path in tests (ask mode only). */
  interactive?: boolean;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

const PATH_FIELDS = ['path', 'file', 'filePath', 'filename', 'target', 'cwd', 'directory', 'dir', 'root'];
const PATH_LIST_FIELDS = ['paths', 'files', 'locations', 'directories'];

const COMMAND_FIELDS = ['command', 'cmd', 'script', 'commands'];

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
  for (const field of COMMAND_FIELDS) {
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
  /** See `PermissionHandlerOptions.mcpServer`. */
  mcpServer?: string;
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

  // Ahead of the rest: what an MCP tool takes as `path` or `command` is nothing this policy can read.
  if (mode !== 'strict' && request.mcpServer !== undefined) {
    if (request.mcpServer !== options.mcpServer) return describe('deny', `MCP server "${request.mcpServer}" is not It's a Plan's`);
    const once = request.options.find((option) => option.kind === 'allow_once');
    return { ...describe('allow', "tool of It's a Plan's MCP server"), ...(once ? { optionId: once.optionId } : {}) };
  }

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

interface PromptStreams {
  stdin: NodeJS.ReadableStream & Partial<Pick<NodeJS.ReadStream, 'isTTY' | 'setRawMode' | 'readableEnded' | 'destroyed'>>;
  stderr: { write(text: string): unknown; columns?: number; isTTY?: boolean };
}

/** Everything but the plain space that moves the cursor, reorders text, or takes space or none unseen. */
const UNPRINTABLE = /(?! )[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const CONTINUED = '    + ';

/**
 * One line of the prompt: the value as JSON, so nothing in it can act on the
 * terminal. It is broken into rows here, marked as such, because a value the
 * terminal wraps could continue with something that looks like another line.
 */
function promptLine(label: string, value: unknown, columns: number): string {
  const text = JSON.stringify(value).replace(UNPRINTABLE, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
  const rows: string[] = [];
  let row = `  ${label}: `;
  let free = columns - 1 - row.length;
  for (const char of text) {
    const width = char > '~' ? 2 : 1;
    if (free < width) {
      rows.push(row);
      row = CONTINUED;
      free = columns - 1 - row.length;
    }
    row += char;
    free -= width;
  }
  return [...rows, row, ''].join('\n');
}

/**
 * What the operator is asked to approve: the title and kind the agent chose,
 * then every command and path the analysis reads from the call itself. The
 * title is left out of those, it proves nothing.
 */
function promptText(request: PermissionRequest, columns: number): string {
  const call = { ...request, title: undefined };
  const raw = request.rawInput;
  const record = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  // A command field is shown whole: an argv array loses its meaning word by word.
  const fields = COMMAND_FIELDS.map((field) => record[field]).filter((value) => value !== undefined);
  const commands = withEmbedded(collectCommands(call));
  const paths = new Set([...collectPaths(call), ...commands.flatMap(pathWordsIn)]);
  const isText = (value: unknown): boolean => typeof value === 'string';
  const other = Object.entries(record).filter(
    ([field, value]) =>
      !COMMAND_FIELDS.includes(field) &&
      !(PATH_FIELDS.includes(field) && isText(value)) &&
      !(PATH_LIST_FIELDS.includes(field) && Array.isArray(value) && value.every(isText)),
  );
  const lines = (label: string, values: unknown[]): string =>
    values.map((value) => promptLine(label, value, columns)).join('') || `  ${label}: none found\n`;
  return [
    '\n[permission]\n',
    lines("title (the agent's words)", [summarize(request)]),
    lines('kind', request.kind ? [request.kind] : []),
    lines('command', [...fields, ...commands.filter((command) => !fields.flat().includes(command))]),
    lines('path', [...paths]),
    other.length > 0 ? promptLine('other input, not shown', other.map(([field]) => field), columns) : '',
    '  allow? [y/N] ',
  ].join('');
}

/** No input for this long means everything typed before the prompt was read. */
const TYPED_AHEAD_QUIET_MS = 100;
/** A 1 ms wait this late means the process stalled; a machine that is always that slow still gets its prompt. */
const LATE_LOOK_MS = 5;
const MAX_LATE_LOOKS = 20;
const CTRL_C = 0x03;
const CTRL_BACKSLASH = 0x1c;

/**
 * Throw away what was typed ahead, up to the last look at the input: an answer
 * should be to the question on screen. Raw mode hands out a half-typed line as well, which
 * the terminal otherwise keeps back until Enter, after the prompt is shown.
 * False when the user quit instead and the process lives on.
 * shortcut: what is typed in the few milliseconds between the last look and the
 * prompt still answers it (longer after a stall there), as does input behind a stall
 * of less than LATE_LOOK_MS or MAX_LATE_LOOKS late looks. Show the question first,
 * then discard, then ask, when that bites.
 * shortcut: a SIGHUP, SIGQUIT or SIGTSTP sent from outside in this phase leaves the
 * terminal raw (a listener would end a process started with `nohup`: Bun cannot give
 * an ignored signal back), and a typed ctrl-z is lost (a half-typed line of the time
 * outside raw mode would not be discarded). Upgrade when Bun has `tcflush`.
 */
async function discardTypedAhead(stdin: PromptStreams['stdin'], signal: AbortSignal): Promise<boolean> {
  let quiet = false;
  let quit = false;
  let lateLooks = 0;
  const discard = (chunk: Uint8Array): void => {
    quiet = false;
    // Raw mode turns ctrl-c and ctrl-\ into bytes; they still have to cancel the run and quit.
    if (chunk.includes(CTRL_C)) process.kill(process.pid, 'SIGINT');
    if (chunk.includes(CTRL_BACKSLASH) && process.platform !== 'win32') {
      quit = true;
      stdin.setRawMode?.(false);
      process.kill(process.pid, 'SIGQUIT');
    }
  };
  // Before the listener: a read that started earlier never sees a half-typed line.
  stdin.setRawMode?.(true);
  stdin.on('data', discard);
  stdin.resume();
  try {
    while (!quiet && !quit && !signal.aborted) {
      quiet = true;
      await sleep(TYPED_AHEAD_QUIET_MS, signal);
      // After a stall a timer fires before the input of that time is read: look again, and
      // once more when the look itself came late.
      const look = performance.now();
      await sleep(1, signal);
      if (performance.now() - look > LATE_LOOK_MS && (lateLooks += 1) < MAX_LATE_LOOKS) quiet = false;
    }
  } finally {
    stdin.off('data', discard);
    stdin.setRawMode?.(false);
    stdin.pause();
  }
  return !quit;
}

/** Show one prompt and read its line. Empty on abort, EOF or a broken terminal, which all deny. */
async function readAnswer({ stdin, stderr }: PromptStreams, prompt: string, signal: AbortSignal): Promise<string> {
  const answer = Promise.withResolvers<string>();
  const closed = (): void => answer.resolve('');
  // Ahead of readline, which turns a half-typed line into an answer when the input ends.
  const endings = ['end', 'error', 'close'];
  for (const event of endings) stdin.on(event, closed);
  try {
    const ready = await discardTypedAhead(stdin, signal);
    // readline never reports the end of a stream that has already ended.
    if (!ready || signal.aborted || stdin.readableEnded || stdin.destroyed) return '';
    const lines = createInterface({ input: stdin, signal });
    lines.once('line', answer.resolve);
    lines.once('close', closed);
    lines.once('error', closed);
    try {
      stderr.write(prompt);
      return await answer.promise;
    } finally {
      // Also pauses stdin, which lets the process exit.
      lines.close();
    }
  } finally {
    for (const event of endings) stdin.off(event, closed);
  }
}

/** The prompt on screen, process-wide: the next one is shown only after it is settled. */
let openPrompt: Promise<unknown> = Promise.resolve();

/** Queue one prompt. Its line, or empty when the signal fires first, queued or open. */
async function ask(streams: PromptStreams, prompt: string, signal: AbortSignal): Promise<string> {
  const aborted = Promise.withResolvers<string>();
  const onAbort = (): void => aborted.resolve('');
  signal.addEventListener('abort', onAbort, { once: true });
  // A terminal that fails denies, and must not block the prompts behind it.
  const answer = openPrompt.then(() => (signal.aborted ? '' : readAnswer(streams, prompt, signal))).catch(() => '');
  openPrompt = answer;
  try {
    return await Promise.race([answer, aborted.promise]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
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

  const promptUser = async (request: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> => {
    const streams: PromptStreams = options.streams ?? { stdin: process.stdin, stderr: process.stderr };
    // Without stderr (`2>file`) an answer would be to a question nobody sees.
    const missing = (['stdin', 'stderr'] as const).filter((name) => streams[name].isTTY !== true);
    if (!(options.interactive ?? missing.length === 0)) {
      const reason = `ask mode: non-interactive (no terminal on ${missing.join(' and ')}), defaulting to deny`;
      return { outcome: 'deny', reason };
    }
    const prompt = promptText(request, streams.stderr.columns || 80);
    const answer = (await ask(streams, prompt, signal)).trim().toLowerCase();
    if (answer === 'y' || answer === 'yes') {
      return { outcome: 'allow', reason: 'approved by user', optionId: allowOption(request) };
    }
    return { outcome: 'deny', reason: 'denied by user', optionId: denyOption(request) };
  };

  return async (request: PermissionRequest) => {
    const signal = AbortSignal.any([options.signal, request.signal].filter((source) => source !== undefined));
    let decision: PermissionDecision;
    if (signal.aborted) {
      decision = { outcome: 'cancelled', reason: 'run aborted' };
    } else if (config.mode === 'ask') {
      // The workspace analysis runs first: what it denies (destructive
      // commands, targets outside the worktree) stays denied, and only a
      // request the analysis would allow reaches the user prompt.
      const analysis = await decidePermission(config, workspaceRoot, request, {
        aborted: () => signal.aborted,
        resolvedRoot: await resolvedRoot(),
        mcpServer: options.mcpServer,
      });
      if (signal.aborted) {
        decision = { outcome: 'cancelled', reason: 'run aborted' };
      } else if (analysis.outcome === 'deny') {
        decision = analysis;
      } else {
        decision = await promptUser(request, signal);
        if (signal.aborted) {
          decision = { outcome: 'cancelled', reason: 'run aborted' };
        }
      }
    } else {
      decision = await decidePermission(config, workspaceRoot, request, {
        aborted: () => signal.aborted,
        resolvedRoot: await resolvedRoot(),
        mcpServer: options.mcpServer,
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
