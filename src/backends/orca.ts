import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../util/atomic.js';
import { DEFAULT_STATE_DIR, DEFAULT_TIMEOUT_MS, expandHome } from '../config/schema.js';
import { AppError } from '../util/errors.js';
import { silentLogger, type Logger } from '../util/log.js';
import { resultFilePath } from '../workspace/handoff.js';
import type { Backend, BackendRunInput, PullRequestRef, RunCheck, RunEvent, RunOutcome, RunStatus, RunTask, Workspace } from './types.js';

// ---------------------------------------------------------------------------
// Shared JSON helpers
// ---------------------------------------------------------------------------

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function firstString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

function firstBoolean(values: unknown[]): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/** Return a non-empty string field, or null. */
export function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Strip a `refs/heads/` prefix from a branch reference. */
export function normalizeBranchName(ref: string): string {
  return ref.replace(/^refs\/heads\//, '');
}

// ---------------------------------------------------------------------------
// OrcaError
// ---------------------------------------------------------------------------

export interface OrcaErrorOptions {
  /** Short command label, e.g. `orca worktree show`. */
  command: string;
  exitCode?: number | null;
  stderr?: string;
  stdout?: string;
  /** `error.code` from the orca JSON envelope when one was present. */
  orcaCode?: string | null;
  cause?: unknown;
}

/** A failed `orca` CLI invocation. Never contains shell text or secrets. */
export class OrcaError extends AppError {
  readonly command: string;
  /** Exit code of the `orca` process; null when it could not run or timed out. */
  readonly processExitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly orcaCode: string | null;

  constructor(message: string, options: OrcaErrorOptions) {
    super(message, {
      code: 'orca',
      exitCode: 1,
      details: {
        command: options.command,
        ...(options.exitCode === undefined ? {} : { exitCode: options.exitCode }),
        ...(options.orcaCode ? { orcaCode: options.orcaCode } : {}),
      },
      cause: options.cause,
    });
    this.name = 'OrcaError';
    this.command = options.command;
    this.processExitCode = options.exitCode ?? null;
    this.stderr = options.stderr ?? '';
    this.stdout = options.stdout ?? '';
    this.orcaCode = options.orcaCode ?? null;
  }
}

// ---------------------------------------------------------------------------
// CLI wrapper
// ---------------------------------------------------------------------------

export interface OrcaCliOptions {
  /** Orca executable; defaults to `orca` resolved through `env.PATH`. */
  binary?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Default per-call timeout (default 30s). */
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface OrcaCallOptions {
  /** Written to the child's stdin (used by `--spec-file -`). */
  input?: string;
  timeoutMs?: number;
}

interface RawExecution {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  failure?: 'spawn' | 'timeout';
  failureMessage?: string;
}

/**
 * Thin wrapper around the `orca` CLI. Every `call` appends `--json` and parses
 * the `{ ok, result, error }` envelope. Uses `execFile` only — never a shell —
 * and never logs the child environment.
 */
export class OrcaCli {
  readonly binary: string;
  private readonly cwd: string | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly maxBuffer: number;

  constructor(options: OrcaCliOptions = {}) {
    this.binary = options.binary ?? 'orca';
    this.cwd = options.cwd;
    this.env = options.env ?? process.env;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024;
  }

  /** Human-readable label for one invocation, e.g. `orca worktree show`. */
  commandLabel(args: string[]): string {
    const head: string[] = [];
    for (const arg of args) {
      if (arg.startsWith('--')) break;
      head.push(arg);
    }
    return [this.binary, ...head.slice(0, 2)].join(' ');
  }

  /** Run one orca subcommand with `--json` and return its `result` object. */
  async call(args: string[], options: OrcaCallOptions = {}): Promise<Record<string, unknown>> {
    const fullArgs = args.includes('--json') ? [...args] : [...args, '--json'];
    const raw = await this.exec(fullArgs, options);
    const label = this.commandLabel(fullArgs);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;

    let parsed: unknown = null;
    if (raw.stdout.trim().length > 0) {
      try {
        parsed = JSON.parse(raw.stdout);
      } catch {
        parsed = null;
      }
    }
    const envelope = asRecord(parsed);

    if (envelope && envelope.ok === true) {
      return asRecord(envelope.result) ?? {};
    }
    if (envelope && envelope.ok === false) {
      const error = asRecord(envelope.error);
      const orcaCode = optionalString(error ?? {}, 'code');
      const message = optionalString(error ?? {}, 'message') ?? 'command failed';
      throw new OrcaError(`${label} failed: ${message}`, {
        command: label,
        exitCode: raw.exitCode,
        orcaCode,
        stderr: raw.stderr,
        stdout: raw.stdout,
      });
    }
    if (!raw.failure) {
      if (raw.exitCode === 0 && envelope && envelope.result !== undefined) {
        // Exit 0 without an `ok` field: accept a bare result object.
        return asRecord(envelope.result) ?? {};
      }
      if (raw.exitCode !== 0) {
        const detail = raw.stderr.trim().slice(0, 200);
        throw new OrcaError(`${label} failed with exit code ${raw.exitCode}${detail ? `: ${detail}` : ''}`, {
          command: label,
          exitCode: raw.exitCode,
          stderr: raw.stderr,
          stdout: raw.stdout,
        });
      }
      throw new OrcaError(`${label} emitted an unexpected JSON shape`, {
        command: label,
        exitCode: raw.exitCode,
        stderr: raw.stderr,
        stdout: raw.stdout,
      });
    }
    if (raw.failure === 'spawn') {
      throw new OrcaError(`${this.binary} CLI not found on PATH`, {
        command: label,
        exitCode: null,
        stderr: raw.stderr,
        stdout: raw.stdout,
        cause: raw.failureMessage,
      });
    }
    throw new OrcaError(`${label} timed out after ${timeoutMs}ms`, {
      command: label,
      exitCode: null,
      stderr: raw.stderr,
      stdout: raw.stdout,
    });
  }

  /** Run one command without JSON expectations (help text, diagnostics). */
  async text(args: string[], options: OrcaCallOptions = {}): Promise<{ stdout: string; stderr: string }> {
    const raw = await this.exec(args, options);
    if (raw.failure === 'spawn') {
      throw new OrcaError(`${this.binary} CLI not found on PATH`, {
        command: this.commandLabel(args),
        exitCode: null,
        cause: raw.failureMessage,
      });
    }
    if (raw.failure === 'timeout') {
      throw new OrcaError(`${this.commandLabel(args)} timed out after ${options.timeoutMs ?? this.timeoutMs}ms`, {
        command: this.commandLabel(args),
        exitCode: null,
      });
    }
    return { stdout: raw.stdout, stderr: raw.stderr };
  }

  private exec(args: string[], options: OrcaCallOptions): Promise<RawExecution> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    return new Promise((resolve) => {
      const child = execFile(
        this.binary,
        args,
        {
          cwd: this.cwd,
          timeout: timeoutMs,
          maxBuffer: this.maxBuffer,
          encoding: 'utf8',
          env: this.env,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : '';
          const err = typeof stderr === 'string' ? stderr : '';
          if (!error) {
            resolve({ stdout: out, stderr: err, exitCode: 0 });
            return;
          }
          const exitCode = typeof error.code === 'number' ? error.code : null;
          let failure: 'spawn' | 'timeout' | undefined;
          if ((error as { killed?: boolean }).killed === true) failure = 'timeout';
          else if (exitCode === null) failure = 'spawn';
          resolve({
            stdout: out,
            stderr: err,
            exitCode,
            ...(failure ? { failure, failureMessage: error.message } : {}),
          });
        },
      );
      if (child.stdin) {
        // Always close stdin: a child that reads stdin would otherwise block
        // forever. The child may exit before reading; ignore EPIPE.
        child.stdin.on('error', () => {});
        child.stdin.end(options.input ?? '');
      }
    });
  }
}

// ---------------------------------------------------------------------------
// probe
// ---------------------------------------------------------------------------

export interface OrcaProbe {
  available: boolean;
  running: boolean;
  version: string | null;
  error?: string;
}

/**
 * Doctor probe for the Orca CLI. Never throws: a missing binary or a failing
 * `orca status --json` reports `{ available: false, error }`.
 */
export async function probeOrca(options: OrcaCliOptions = {}): Promise<OrcaProbe> {
  const cli = new OrcaCli(options);
  try {
    const result = await cli.call(['status']);
    const app = asRecord(result.app);
    const runtime = asRecord(result.runtime);
    const version = firstString([runtime?.appVersion, runtime?.version, app?.version]) ?? null;
    return { available: true, running: app?.running === true, version };
  } catch (error) {
    return {
      available: false,
      running: false,
      version: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// ---------------------------------------------------------------------------
// Agent id mapping
// ---------------------------------------------------------------------------

/** Runner agent presets mapped to Orca agent ids. */
export const ORCA_AGENT_IDS: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode2',
};

/**
 * Resolve the Orca agent id. An explicit `orcaAgent` wins; otherwise the
 * runner preset is mapped (`claude`, `codex`, `opencode` -> `opencode2`).
 */
export function resolveOrcaAgent(agent: string | null | undefined, orcaAgent: string | null | undefined): string {
  if (typeof orcaAgent === 'string' && orcaAgent.trim().length > 0) {
    return orcaAgent.trim();
  }
  const preset = typeof agent === 'string' && agent.trim().length > 0 ? agent.trim() : 'claude';
  const mapped = ORCA_AGENT_IDS[preset];
  if (!mapped) {
    throw new AppError(
      `cannot map agent "${preset}" to an Orca agent id; configure an explicit Orca agent id instead`,
      { code: 'config' },
    );
  }
  return mapped;
}

// ---------------------------------------------------------------------------
// Orchestration run registry (one Run per project)
// ---------------------------------------------------------------------------

export interface OrcaRunRegistryEntry {
  runId: string;
  objective: string;
  createdAt: number;
}

export interface OrcaRunRegistry {
  version: 1;
  runs: Record<string, OrcaRunRegistryEntry>;
}

/** Location of the per-machine run registry inside the state dir. */
export function orcaRunRegistryPath(stateDir: string): string {
  return path.join(stateDir, 'orca', 'runs.json');
}

async function readRunRegistry(filePath: string): Promise<OrcaRunRegistry> {
  try {
    const parsed = asRecord(JSON.parse(await fs.readFile(filePath, 'utf8')));
    const runs = asRecord(parsed?.runs);
    if (!runs) return { version: 1, runs: {} };
    const result: OrcaRunRegistry = { version: 1, runs: {} };
    for (const [key, value] of Object.entries(runs)) {
      const entry = asRecord(value);
      const runId = optionalString(entry ?? {}, 'runId');
      if (!runId) continue;
      result.runs[key] = {
        runId,
        objective: optionalString(entry ?? {}, 'objective') ?? '',
        createdAt: typeof entry?.createdAt === 'number' ? entry.createdAt : 0,
      };
    }
    return result;
  } catch {
    // Missing or corrupt registry: start over; a fresh Run is created below.
    return { version: 1, runs: {} };
  }
}

export function extractRunId(result: Record<string, unknown>): string | null {
  const run = asRecord(result.run);
  return optionalString(result, 'runId') ?? optionalString(run ?? {}, 'runId') ?? optionalString(run ?? {}, 'id') ?? optionalString(result, 'id');
}

export function extractTaskId(result: Record<string, unknown>): string | null {
  const task = asRecord(result.task);
  return optionalString(result, 'taskId') ?? optionalString(task ?? {}, 'taskId') ?? optionalString(task ?? {}, 'id') ?? optionalString(result, 'id');
}

export function extractDispatchId(result: Record<string, unknown>): string | null {
  const dispatch = asRecord(result.dispatch);
  return (
    optionalString(result, 'dispatchId') ??
    optionalString(dispatch ?? {}, 'dispatchId') ??
    optionalString(dispatch ?? {}, 'id') ??
    optionalString(result, 'id')
  );
}

/**
 * Return the orchestration Run id for one project, creating and persisting it
 * on first use. The registry lives at `<stateDir>/orca/runs.json` and is
 * written atomically. Concurrent creators may briefly duplicate work; the
 * last write wins and the extra Run is an unused namespace.
 */
export async function ensureOrcaRun(
  cli: OrcaCli,
  stateDir: string,
  projectRef: string,
  logger: Logger = silentLogger,
): Promise<string> {
  const filePath = orcaRunRegistryPath(stateDir);
  const registry = await readRunRegistry(filePath);
  const existing = registry.runs[projectRef];
  if (existing) {
    logger.debug('reusing orca orchestration run', { projectRef, runId: existing.runId });
    return existing.runId;
  }

  const args = ['orchestration', 'run-create', '--environment', 'local', '--objective', `${projectRef}: itsaplan-acp-runner`];
  const result = await cli.call(args);
  const runId = extractRunId(result);
  if (!runId) {
    throw new OrcaError('orchestration run-create returned no run id', {
      command: cli.commandLabel(args),
      stdout: JSON.stringify(result).slice(0, 400),
    });
  }
  const next: OrcaRunRegistry = {
    version: 1,
    runs: {
      ...registry.runs,
      [projectRef]: { runId, objective: `${projectRef}: itsaplan-acp-runner`, createdAt: Date.now() },
    },
  };
  await writeJsonAtomic(filePath, next);
  logger.info('created orca orchestration run', { projectRef, runId });
  return runId;
}

// ---------------------------------------------------------------------------
// Dispatch state parsing
// ---------------------------------------------------------------------------

export interface DispatchView {
  state: string;
  stage?: string;
  liveness?: string;
  outcome?: string;
  settled?: boolean;
  endedAt?: string;
}

const TERMINAL_STATES: ReadonlySet<string> = new Set([
  'succeeded',
  'success',
  'completed',
  'complete',
  'done',
  'settled',
  'failed',
  'failure',
  'error',
  'circuit_broken',
  'stopped',
  'canceled',
  'cancelled',
  'abandoned',
  'exited',
  'lost',
  'destroyed',
  'timeout',
  'timed_out',
]);

const SUCCESS_STATES: ReadonlySet<string> = new Set(['succeeded', 'success', 'completed', 'complete', 'done']);
const FAILED_STATES: ReadonlySet<string> = new Set([
  'failed',
  'failure',
  'error',
  'circuit_broken',
  'lost',
  'exited',
  'timeout',
  'timed_out',
]);
const CANCELED_STATES: ReadonlySet<string> = new Set(['stopped', 'canceled', 'cancelled', 'abandoned']);

/**
 * Parse a `worker-show` result defensively. Handles the concise shape
 * (`result.state`), the `--full` shape (`result.dispatch` / `result.worker`),
 * and tolerant alternatives (`status`, `settled`, `endedAt`).
 */
export function parseDispatchView(result: Record<string, unknown>): DispatchView {
  const dispatch = asRecord(result.dispatch);
  const worker = asRecord(result.worker);
  const container = dispatch ?? result;
  const state = firstString([container.state, container.status, worker?.state, worker?.status]) ?? 'unknown';
  const stage = firstString([container.stage, worker?.stage]);
  const liveness = firstString([container.liveness, worker?.liveness]);
  const outcome = firstString([container.outcome, worker?.outcome, result.outcome]);
  const settled = firstBoolean([container.settled, worker?.settled, result.settled]);
  const endedAt = firstString([container.endedAt, container.completedAt, worker?.endedAt, result.endedAt]);
  return {
    state,
    ...(stage === undefined ? {} : { stage }),
    ...(liveness === undefined ? {} : { liveness }),
    ...(outcome === undefined ? {} : { outcome }),
    ...(settled === undefined ? {} : { settled }),
    ...(endedAt === undefined ? {} : { endedAt }),
  };
}

export function isTerminalDispatch(view: DispatchView): boolean {
  if (view.settled === true) return true;
  if (view.endedAt !== undefined) return true;
  return TERMINAL_STATES.has(view.state.toLowerCase());
}

/** Map a terminal dispatch view to a run status. */
export function dispatchRunStatus(view: DispatchView): RunStatus {
  const state = view.state.toLowerCase();
  const outcome = view.outcome?.toLowerCase();
  if (CANCELED_STATES.has(state)) return 'canceled';
  if (FAILED_STATES.has(state) || outcome === 'failed' || outcome === 'failure' || outcome === 'error') return 'failed';
  if (SUCCESS_STATES.has(state) || outcome === 'succeeded' || outcome === 'success') return 'success';
  // Settled with an unknown outcome: never claim success without evidence.
  return 'failed';
}

// ---------------------------------------------------------------------------
// Result file mapping
// ---------------------------------------------------------------------------

export interface WorkerResultFile {
  status: 'success' | 'failed';
  summary: string;
  checks: RunCheck[];
  prs: PullRequestRef[];
  commits: string[];
  error?: string;
}

function coerceChecks(value: unknown): RunCheck[] {
  if (!Array.isArray(value)) return [];
  const checks: RunCheck[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (!record) continue;
    const name = optionalString(record, 'name');
    const status = optionalString(record, 'status');
    if (!name || (status !== 'pass' && status !== 'fail' && status !== 'skip')) continue;
    const detail = optionalString(record, 'detail');
    checks.push(detail ? { name, status, detail } : { name, status });
  }
  return checks;
}

function coercePrs(value: unknown): PullRequestRef[] {
  if (!Array.isArray(value)) return [];
  const prs: PullRequestRef[] = [];
  for (const item of value) {
    const url = typeof item === 'string' ? item : optionalString(asRecord(item) ?? {}, 'url');
    if (!url) continue;
    const title = optionalString(asRecord(item) ?? {}, 'title');
    prs.push(title ? { url, title } : { url });
  }
  return prs;
}

function coerceCommits(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

/** Parse `.itsaplan/runs/<runId>.json`; returns null when absent or invalid. */
export function parseWorkerResultFile(raw: unknown): WorkerResultFile | null {
  const object = asRecord(raw);
  if (!object) return null;
  const status = object.status;
  if (status !== 'success' && status !== 'failed') return null;
  const summary = typeof object.summary === 'string' ? object.summary : '';
  const error = optionalString(object, 'error');
  return {
    status,
    summary,
    checks: coerceChecks(object.checks),
    prs: coercePrs(object.prs),
    commits: coerceCommits(object.commits),
    ...(error ? { error } : {}),
  };
}

async function readResultFile(workspacePath: string, runId: string): Promise<WorkerResultFile | null> {
  const filePath = path.join(workspacePath, resultFilePath(runId));
  try {
    return parseWorkerResultFile(JSON.parse(await fs.readFile(filePath, 'utf8')));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Transcript handling
// ---------------------------------------------------------------------------

export type TranscriptLineKind = 'message' | 'tool_call' | 'tool_result';

const TOOL_CALL_LINE = /^\s*(?:[⏺▶▸●✚]|tool\b|command\b|bash\b|shell\b|exec\b)/i;
const TOOL_RESULT_LINE = /^\s*(?:[⎿→↳✓✔]|out\b|result\b|exit\b)/i;

/** Classify one transcript line for RunEvent emission. */
export function classifyTranscriptLine(line: string): TranscriptLineKind {
  if (TOOL_RESULT_LINE.test(line)) return 'tool_result';
  if (TOOL_CALL_LINE.test(line)) return 'tool_call';
  return 'message';
}

/** Pull bounded transcript text out of a `worker-read` result. */
export function extractTranscriptLines(result: Record<string, unknown>): string[] {
  const terminal = asRecord(result.terminal);
  const transcript = asRecord(result.transcript);
  const sources: unknown[] = [result.tail, terminal?.tail, result.lines, transcript?.lines, transcript?.rows];
  for (const source of sources) {
    if (!Array.isArray(source) || source.length === 0) continue;
    const lines: string[] = [];
    for (const item of source) {
      if (typeof item === 'string') {
        lines.push(item);
        continue;
      }
      const record = asRecord(item);
      const text =
        optionalString(record ?? {}, 'text') ??
        optionalString(record ?? {}, 'line') ??
        optionalString(record ?? {}, 'message');
      if (text) lines.push(text);
    }
    if (lines.length > 0) return lines;
  }
  return [];
}

function summarizeLines(lines: string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index]?.trim();
    if (line && line.length > 0) {
      return line.length > 300 ? `${line.slice(0, 300)}…` : line;
    }
  }
  return null;
}

function emitTranscriptEvents(onEvent: (event: RunEvent) => void, lines: string[], dispatchId: string, maxLines = 80): void {
  const recent = lines.slice(-maxLines);
  for (const [index, raw] of recent.entries()) {
    const line = raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
    if (line.trim().length === 0) continue;
    const kind = classifyTranscriptLine(line);
    const at = Date.now();
    if (kind === 'tool_call') {
      onEvent({ type: 'tool_call', toolCallId: `orca:${dispatchId}:${index}`, title: line.trim(), at });
    } else if (kind === 'tool_result') {
      onEvent({ type: 'tool_result', toolCallId: `orca:${dispatchId}:${index}`, status: 'done', data: line.trim(), at });
    } else {
      onEvent({ type: 'message', text: line, at });
    }
  }
}

// ---------------------------------------------------------------------------
// Spec building
// ---------------------------------------------------------------------------

/**
 * Build the worker spec from the run task and workspace. The caller embeds
 * the handoff pack in `task.prompt`; this adds the workspace coordinates and
 * the result-file protocol.
 */
export function buildSpec(task: RunTask, workspace: Workspace): string {
  const identifier = task.issue?.identifier ?? task.runId;
  const resultPath = resultFilePath(task.runId);
  const lines: string[] = [];
  lines.push(`# itsaplan-acp worker task — ${identifier}`);
  lines.push('');
  lines.push(task.prompt.trim().length > 0 ? task.prompt.trim() : '(no prompt supplied; infer the task from the issue)');
  if (task.systemPrompt && task.systemPrompt.trim().length > 0) {
    lines.push('', '## Additional instructions', '', task.systemPrompt.trim());
  }
  lines.push('', '## Workspace', '');
  lines.push(`- Path: \`${workspace.path}\``);
  lines.push(`- Branch: \`${workspace.branch}\``);
  lines.push(`- Base: \`${workspace.base}\``);
  lines.push('', '## Result protocol', '');
  lines.push(`1. Work only in \`${workspace.path}\` on branch \`${workspace.branch}\`.`);
  lines.push(`2. Write the result file \`${resultPath}\` (relative to the worktree) with this shape:`);
  lines.push('   ```json');
  lines.push('   { "status": "success", "summary": "what changed and why", "checks": [], "prs": [], "commits": [] }');
  lines.push('   ```');
  lines.push(`3. Print \`ITSAPLAN_RESULT: ${resultPath}\` as the last line of your output.`);
  lines.push('4. Never mark the issue complete, never force-push, never reset --hard, never clean the worktree.');
  lines.push('');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export interface OrcaBackendOptions {
  /** Runner agent preset (claude|codex|opencode) mapped to an Orca agent id. */
  agent?: string;
  /** Explicit Orca agent id; wins over the preset map. */
  orcaAgent?: string | null;
  model?: string | null;
  effort?: string | null;
  /** State dir holding `orca/runs.json`; defaults to `~/.itsaplan-acp`. */
  stateDir?: string;
  /** Worker timeout; defaults to the shared default (30 minutes). */
  timeoutMs?: number;
  /** worker-show poll interval; default 5s. */
  pollIntervalMs?: number;
  logger?: Logger;
  /** CLI overrides (binary, env, cwd, timeouts). */
  cli?: OrcaCliOptions;
}

interface SettledDispatch {
  reason: 'settled';
  view: DispatchView;
}

interface UnsettledDispatch {
  reason: 'timeout' | 'aborted';
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const onAbort = (): void => done();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Opt-in Orca execution backend. Creates one orchestration Run per project,
 * one Task per runner run, starts a supervised worker in the issue worktree,
 * and polls `worker-show` until the dispatch settles. Cancellation and
 * timeouts call `worker-stop` and map to `canceled`.
 */
export class OrcaBackend implements Backend {
  readonly name = 'orca';
  readonly options: OrcaBackendOptions;
  private readonly cli: OrcaCli;
  private readonly logger: Logger;
  private readonly stateDir: string;
  private readonly pollIntervalMs: number;

  constructor(options: OrcaBackendOptions = {}) {
    this.options = options;
    this.cli = new OrcaCli(options.cli ?? {});
    this.logger = options.logger ?? silentLogger;
    this.stateDir = path.resolve(expandHome(options.stateDir ?? DEFAULT_STATE_DIR));
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
  }

  async run(input: BackendRunInput): Promise<RunOutcome> {
    const { task, workspace, signal, onEvent } = input;
    const orcaAgent = resolveOrcaAgent(this.options.agent, this.options.orcaAgent);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

    const runId = await ensureOrcaRun(this.cli, this.stateDir, task.projectRef, this.logger);
    const taskId = await this.createTask(runId, task, buildSpec(task, workspace));
    const dispatchId = await this.startWorker(runId, taskId, task, workspace, orcaAgent);
    onEvent({
      type: 'status',
      data: { stage: 'dispatched', runId, taskId, dispatchId, agent: orcaAgent },
      at: Date.now(),
    });

    const settled = await this.awaitSettlement(dispatchId, signal, onEvent, Date.now() + timeoutMs);
    if (settled.reason !== 'settled') {
      const aborted = settled.reason === 'aborted';
      await this.stopWorker(dispatchId, onEvent);
      return {
        status: 'canceled',
        summary: aborted ? 'run canceled before the worker finished' : `timed out after ${timeoutMs}ms`,
        checks: [],
        prs: [],
        commits: [],
        error: aborted ? 'canceled' : `timed out after ${timeoutMs}ms`,
      };
    }

    const lines = await this.readTranscript(dispatchId);
    emitTranscriptEvents(onEvent, lines, dispatchId);
    const file = await readResultFile(workspace.path, task.runId);
    return this.mapOutcome(settled.view, file, lines);
  }

  private mapOutcome(view: DispatchView, file: WorkerResultFile | null, lines: string[]): RunOutcome {
    const transcriptSummary = summarizeLines(lines);
    if (file) {
      const summary =
        file.summary.length > 0 ? file.summary : transcriptSummary ?? `orca worker reported ${file.status}`;
      const failed = file.status === 'failed';
      return {
        status: file.status,
        summary,
        checks: file.checks,
        prs: file.prs,
        commits: file.commits,
        ...(failed ? { error: file.error ?? summary } : {}),
      };
    }
    const status = dispatchRunStatus(view);
    const summary = transcriptSummary ?? `orca worker ended in state "${view.state}"`;
    if (status === 'success') {
      return { status, summary, checks: [], prs: [], commits: [] };
    }
    if (status === 'canceled') {
      return { status, summary, checks: [], prs: [], commits: [], error: 'worker stopped' };
    }
    return { status, summary, checks: [], prs: [], commits: [], error: summary };
  }

  private async createTask(runId: string, task: RunTask, spec: string): Promise<string> {
    const identifier = task.issue?.identifier ?? task.runId;
    const title = task.issue?.title ?? task.trigger;
    const args = [
      'orchestration',
      'task-create',
      '--environment',
      'local',
      '--run',
      runId,
      '--spec-file',
      '-',
      '--task-title',
      identifier,
      '--display-name',
      `${identifier}: ${title}`,
    ];
    const result = await this.cli.call(args, { input: spec });
    const taskId = extractTaskId(result);
    if (!taskId) {
      throw new OrcaError('orchestration task-create returned no task id', {
        command: this.cli.commandLabel(args),
        stdout: JSON.stringify(result).slice(0, 400),
      });
    }
    return taskId;
  }

  private async startWorker(
    runId: string,
    taskId: string,
    task: RunTask,
    workspace: Workspace,
    orcaAgent: string,
  ): Promise<string> {
    const identifier = task.issue?.identifier ?? task.runId;
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const args = [
      'orchestration',
      'worker-start',
      '--environment',
      'local',
      '--run',
      runId,
      '--task',
      taskId,
      '--worktree',
      `path:${workspace.path}`,
      '--agent',
      orcaAgent,
      '--name',
      identifier,
      '--timeout-ms',
      String(timeoutMs),
    ];
    if (this.options.model) args.push('--model', this.options.model);
    if (this.options.effort) args.push('--effort', this.options.effort);
    let result: Record<string, unknown>;
    try {
      result = await this.cli.call(args);
    } catch (error) {
      // Orca rejects creation flags like `--name` when targeting an existing
      // worktree (`--worktree path:<existing>`); retry once without it rather
      // than fail a run whose workspace is already correct.
      if (error instanceof OrcaError && args.includes('--name')) {
        this.logger.warn('worker-start rejected creation flags; retrying without --name', {
          dispatchTarget: workspace.path,
          orcaCode: error.orcaCode,
        });
        const retryArgs = args.filter((arg, index) => !(arg === '--name' || (index > 0 && args[index - 1] === '--name')));
        result = await this.cli.call(retryArgs);
      } else {
        throw error;
      }
    }
    const dispatchId = extractDispatchId(result);
    if (!dispatchId) {
      throw new OrcaError('orchestration worker-start returned no dispatch id', {
        command: this.cli.commandLabel(args),
        stdout: JSON.stringify(result).slice(0, 400),
      });
    }
    return dispatchId;
  }

  private async awaitSettlement(
    dispatchId: string,
    signal: AbortSignal,
    onEvent: (event: RunEvent) => void,
    deadline: number,
  ): Promise<SettledDispatch | UnsettledDispatch> {
    let lastState = '';
    for (;;) {
      if (signal.aborted) return { reason: 'aborted' };
      if (Date.now() >= deadline) return { reason: 'timeout' };

      let view: DispatchView;
      try {
        view = parseDispatchView(await this.cli.call(['orchestration', 'worker-show', '--dispatch', dispatchId]));
      } catch (error) {
        // Transient CLI failure: report it and keep polling until the deadline.
        onEvent({ type: 'error', text: (error as Error).message, at: Date.now() });
        view = { state: lastState || 'unknown' };
      }
      if (view.state !== lastState) {
        lastState = view.state;
        onEvent({
          type: 'status',
          data: {
            state: view.state,
            ...(view.stage === undefined ? {} : { stage: view.stage }),
            ...(view.liveness === undefined ? {} : { liveness: view.liveness }),
          },
          at: Date.now(),
        });
      }
      if (isTerminalDispatch(view)) {
        return { reason: 'settled', view };
      }
      await sleepWithSignal(this.pollIntervalMs, signal);
    }
  }

  /** Best-effort stop; a `worker-stop` failure never masks the run result. */
  private async stopWorker(dispatchId: string, onEvent: (event: RunEvent) => void): Promise<void> {
    try {
      await this.cli.call(['orchestration', 'worker-stop', '--dispatch', dispatchId]);
      onEvent({ type: 'status', data: { state: 'stopped', dispatchId }, at: Date.now() });
    } catch (error) {
      this.logger.warn('orca worker-stop failed', { dispatchId, error });
      onEvent({ type: 'error', text: `worker-stop failed: ${(error as Error).message}`, at: Date.now() });
    }
  }

  /** Best-effort transcript read; failures degrade to an empty transcript. */
  private async readTranscript(dispatchId: string): Promise<string[]> {
    try {
      const result = await this.cli.call([
        'orchestration',
        'worker-read',
        '--dispatch',
        dispatchId,
        '--limit',
        '200',
      ]);
      return extractTranscriptLines(result);
    } catch (error) {
      this.logger.warn('orca worker-read failed; continuing without a transcript', { dispatchId, error });
      return [];
    }
  }
}
