import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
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
  streams?: { stdin: NodeJS.ReadableStream; stderr: NodeJS.WritableStream };
  /** Force the interactive path in tests (ask mode only). */
  interactive?: boolean;
}

const READ_ONLY_KINDS = new Set(['read', 'search', 'think', 'fetch']);

const PATH_FIELDS = ['path', 'file', 'filePath', 'filename', 'target', 'cwd', 'directory', 'dir', 'root'];
const PATH_LIST_FIELDS = ['paths', 'files', 'locations', 'directories'];

/** Commands that are denied outright regardless of target path. */
const DESTRUCTIVE_COMMAND_PATTERNS: Array<{ test: (tokens: string[]) => boolean; label: string }> = [
  {
    test: (tokens) =>
      tokens[0] === 'git' && tokens[1] === 'push' && tokens.slice(2).some((t) => t === '--force' || t === '-f' || t === '--force-with-lease'),
    label: 'git push with --force',
  },
  {
    // A refspec starting with `+` (`git push origin +main`) forces the push.
    test: (tokens) => tokens[0] === 'git' && tokens[1] === 'push' && tokens.slice(2).some((t) => t.startsWith('+')),
    label: 'git push with a force refspec (+ref)',
  },
  {
    // `git push --delete/-d <branch>` and the empty-source refspec
    // (`git push origin :branch`) remove a remote branch.
    test: (tokens) =>
      tokens[0] === 'git' &&
      tokens[1] === 'push' &&
      tokens.slice(2).some((t) => t === '--delete' || t === '-d' || t.startsWith(':')),
    label: 'git push --delete (removes a remote branch)',
  },
  {
    test: (tokens) => tokens[0] === 'git' && tokens[1] === 'reset' && tokens.slice(2).includes('--hard'),
    label: 'git reset --hard',
  },
  {
    test: (tokens) => tokens[0] === 'git' && tokens[1] === 'clean' && tokens.slice(2).some((t) => t.startsWith('-') && t.includes('f')),
    label: 'git clean -f',
  },
  {
    // `git checkout -- <path>` discards uncommitted worktree changes.
    test: (tokens) => tokens[0] === 'git' && tokens[1] === 'checkout' && tokens.slice(2).includes('--'),
    label: 'git checkout -- (discards worktree changes)',
  },
  {
    // `git restore` rewrites working-tree files from another source; there is
    // no non-destructive form except `--staged`, which just unstages.
    test: (tokens) =>
      tokens[0] === 'git' &&
      tokens[1] === 'restore' &&
      !(tokens.slice(2).includes('--staged') && !tokens.slice(2).includes('--worktree')),
    label: 'git restore (rewrites working-tree files)',
  },
  {
    test: (tokens) =>
      tokens[0] === 'git' &&
      tokens[1] === 'branch' &&
      tokens.slice(2).some((t) => t === '-D' || t === '-d' || t === '--delete' || t === '--force-delete') &&
      tokens.slice(2).some((t) => t === '-D' || t === '--force' || t === '--force-delete'),
    label: 'git branch -D (deletes branches)',
  },
];

function tokenize(command: string): string[] {
  return command
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^["']|["']$/g, ''))
    .filter((token) => token.length > 0);
}

/** Split a compound command into its `&&`/`||`/`;`/`|` segments. */
function commandSegments(command: string): string[] {
  return command
    .split(/&&|\|\||;|\|/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Normalize one command segment to the git invocation it contains, with the
 * subcommand first: `git -C . reset --hard` and `git -c x=y push --force`
 * become `['git', 'reset', '--hard']` / `['git', 'push', '--force']`.
 * Returns null when the segment mentions no `git`.
 */
function normalizedGitTokens(tokens: string[]): string[] | null {
  const gitIndex = tokens.indexOf('git');
  if (gitIndex === -1) return null;
  let index = gitIndex + 1;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token === '-C' || token === '-c') {
      index += 2; // the option and its value
      continue;
    }
    if (/^-[Cc]./.test(token)) {
      index += 1; // attached form: -C<path> / -c<k=v>
      continue;
    }
    break;
  }
  if (index >= tokens.length) return null;
  return ['git', ...tokens.slice(index)];
}

/** Detect commands that rewrite or destroy shared history/state. */
export function destructiveCommandLabel(command: string): string | null {
  // Every segment of a compound command is analyzed on its own: a later
  // `git push --force` after a benign first segment must not hide it.
  for (const segment of commandSegments(command)) {
    const normalized = normalizedGitTokens(tokenize(segment));
    if (normalized === null) continue;
    for (const pattern of DESTRUCTIVE_COMMAND_PATTERNS) {
      if (pattern.test(normalized)) return pattern.label;
    }
  }
  // `rm -rf` is only denied when its target resolves outside the worktree;
  // the path rules below decide that case.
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

function absolutePathsIn(command: string): string[] {
  // Any token that names a path (absolute or relative with separators) is a
  // target candidate; relative candidates resolve against the worktree root.
  const tokens = command.match(/[^\s'"]+/g) ?? [];
  return tokens.filter((token) => token.includes('/') || token.includes('\\'));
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
    targets.push(...absolutePathsIn(raw));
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
      targets.push(...absolutePathsIn(commandLike));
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

  const commands = collectCommands(request);

  if (mode !== 'ask') {
    // workspace and strict: a token the policy cannot resolve (~, $, or a
    // backtick) makes the whole command unverifiable and unconfinable, so
    // it is denied even when a strict allow-list entry matched the title.
    for (const command of commands) {
      const expansion = unverifiableExpansion(command);
      if (expansion !== null) {
        return describe('deny', `unverifiable command token (${expansion})`);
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
  const paths = collectPaths(request);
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
    const streams = options.streams ?? { stdin: process.stdin, stderr: process.stderr };
    const interactive = options.interactive ?? Boolean((streams.stdin as { isTTY?: boolean }).isTTY);
    if (!interactive) {
      return { outcome: 'deny', reason: 'ask mode: non-interactive, defaulting to deny' };
    }
    streams.stderr.write(`\n[permission] ${summarize(request)}\n  allow? [y/N] `);
    const answer = await new Promise<string>((resolve) => {
      const interface_ = createInterface({ input: streams.stdin as NodeJS.ReadableStream });
      interface_.once('line', (line: string) => {
        // Resolve before closing: `close()` runs the close handler
        // synchronously, and that fallback resolve must not win.
        resolve(line.trim().toLowerCase());
        interface_.close();
      });
      interface_.once('close', () => resolve(''));
    });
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
