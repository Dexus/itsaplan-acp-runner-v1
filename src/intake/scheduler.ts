import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  apiIssueRef,
  expandHome,
  identifierIssueRef,
  projectRef,
  sanitizePathSegment,
  type InstanceConfig,
} from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';
import type { RunRecord } from '../ledger/types.js';
import type { Backend, RunEvent, RunOutcome, RunTask, Workspace } from '../backends/types.js';
import { AcpBackend, ledgerHandoff } from '../backends/acp.js';
import { OrcaBackend, type OrcaCliOptions } from '../backends/orca.js';
import { AcpSessionStore } from '../acp/sessions.js';
import { ItsaplanApiError, TrackerClient } from '../tracker/client.js';
import { createQueueIntake, QUEUE_CLAIM_TIMEOUT_MS } from '../tracker/queue.js';
import { createBoardIntake } from '../tracker/board.js';
import { createChatIntake, CHAT_CLAIM_TIMEOUT_MS } from '../tracker/chat.js';
import type { Intake, IntakeFactoryContext } from './types.js';
import { worklogEntry } from '../report/worklog.js';
import { WorkspaceManager, branchNameFor, isProcessAlive, resultFilePath } from '../workspace/index.js';
import { buildHandoff, type HandoffComment, type HandoffRun } from '../workspace/handoff.js';
import { OrcaWorkspaceProvider } from '../workspace/orca.js';
import { headSha, remoteExists, pushBranch, statusPorcelain } from '../workspace/git.js';
import type { EnsureResult } from '../workspace/worktree.js';
import { AppError, isAbortError } from '../util/errors.js';
import { silentLogger, type Logger } from '../util/log.js';

/** Server heartbeat cadence (plan: every 60s). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
/** Local cancel-flag poll; `cancel <run>` must take effect within 5s. */
export const DEFAULT_CANCEL_POLL_MS = 2_000;
/** Lease renew cadence with the 60s TTL (plan: renew every 20s). */
export const DEFAULT_LEASE_RENEW_MS = 20_000;
/** How long a claimed task waits for a busy issue lease before giving up. */
export const DEFAULT_LEASE_WAIT_MS = 60_000;
/** Pause after a failed claim/scan cycle before retrying. */
export const CLAIM_RETRY_DELAY_MS = 5_000;
/**
 * Pause after an empty claim on a long-poll source. Real servers hold the
 * claim open, so this only paces the loop between long polls.
 */
export const CLAIM_IDLE_MS = 200;

export interface SchedulerOptions {
  ledger: Ledger;
  instances: InstanceConfig[];
  /** One claim-and-run pass per enabled intake, then return. */
  once?: boolean;
  logger?: Logger;
  env?: NodeJS.ProcessEnv;
  /** State dir (config `stateDir`); used for the Orca run registry. */
  stateDir?: string;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable sleep for tests; must wake on abort is not required. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetch?: typeof fetch;
  heartbeatIntervalMs?: number;
  cancelPollMs?: number;
  leaseRenewMs?: number;
  leaseTtlMs?: number;
  leaseWaitMs?: number;
  /** Orca CLI overrides; `binary` also honors $ITSAPLAN_ORCA_BINARY. */
  orca?: OrcaCliOptions;
}

export interface SchedulerRunCounts {
  claimed: number;
  started: number;
  succeeded: number;
  failed: number;
  canceled: number;
  dropped: number;
}

export interface SchedulerSummary {
  instances: Array<{
    name: string;
    sources: string[];
    concurrency: number;
    counts: SchedulerRunCounts;
  }>;
  recovered: { runningMarkedFailed: number; pendingMarkedFailed: number; reapedLeases: number; sweptLeases: number };
}

interface ActiveRun {
  task: RunTask;
  controller: AbortController;
  source: RunTask['source'];
  started: boolean;
}

interface InstanceRunner {
  instance: InstanceConfig;
  ledger: Ledger;
  logger: Logger;
  machine: string;
  gate: Semaphore;
  intakes: Intake[];
  queueIntake?: Intake;
  boardIntake?: Intake;
  chatIntake?: Intake;
  workspaceManager: WorkspaceManager;
  orcaWorkspace?: OrcaWorkspaceProvider;
  sessions: AcpSessionStore;
  client: TrackerClient;
  agentName: string;
  /** Per-API-key worklog clients (queue key, board key). */
  worklogClients: Map<string, TrackerClient>;
  counts: SchedulerRunCounts;
}

/** Counting semaphore: at most `limit` runs per instance, across all sources. */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  async acquire(signal?: AbortSignal): Promise<boolean> {
    if (this.active < this.limit) {
      this.active += 1;
      return true;
    }
    if (signal?.aborted) return false;
    return await new Promise<boolean>((resolve) => {
      const waiter = (): void => {
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted) {
          resolve(false);
          return;
        }
        this.active += 1;
        resolve(true);
      };
      const onAbort = (): void => {
        const index = this.waiters.indexOf(waiter);
        if (index !== -1) this.waiters.splice(index, 1);
        resolve(false);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const waiter = this.waiters.shift();
    if (waiter) waiter();
  }

  get inFlight(): number {
    return this.active;
  }
}

function abortAwareSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Intake scheduler. Builds the enabled intakes per instance, claims work
 * (queue first, then board, then chat), enforces per-issue leases and a
 * per-instance concurrency limit, runs the selected backend, pushes on
 * success, reports, and releases everything it took.
 */
export class Scheduler {
  private readonly ledger: Ledger;
  private readonly instances: InstanceConfig[];
  private readonly once: boolean;
  private readonly logger: Logger;
  private readonly env: NodeJS.ProcessEnv;
  private readonly stateDir: string | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly cancelPollMs: number;
  private readonly leaseRenewMs: number;
  private readonly leaseTtlMs: number;
  private readonly leaseWaitMs: number;
  private readonly orcaCli: OrcaCliOptions | undefined;

  private readonly active = new Map<string, ActiveRun>();
  private claimController = new AbortController();
  private runController = new AbortController();
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.ledger = options.ledger;
    this.instances = options.instances;
    this.once = options.once ?? false;
    this.logger = options.logger ?? silentLogger;
    this.env = options.env ?? process.env;
    this.stateDir = options.stateDir;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortAwareSleep;
    this.fetchImpl = options.fetch;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.cancelPollMs = options.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS;
    this.leaseRenewMs = options.leaseRenewMs ?? DEFAULT_LEASE_RENEW_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.leaseWaitMs = options.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS;
    this.orcaCli = options.orca;
  }

  /** Stop claiming, cancel active runs, and let `run` return. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.claimController.abort();
    this.runController.abort();
    for (const run of this.active.values()) {
      run.controller.abort(
        new AppError('shutting down', { code: 'aborted', exitCode: 130 }),
      );
    }
  }

  get claimSignal(): AbortSignal {
    return this.claimController.signal;
  }

  /**
   * Run until stopped (signal) or, in `--once` mode, one pass per enabled
   * intake. Returns a per-instance summary. Never resolves in long-run mode
   * until `stop()` fires or the passed signal aborts.
   */
  async run(signal?: AbortSignal): Promise<SchedulerSummary> {
    if (signal) {
      const forward = (): void => this.stop();
      if (signal.aborted) this.stop();
      else signal.addEventListener('abort', forward, { once: true });
    }

    const recovered = this.recover();
    const runners = this.instances.map((instance) => this.buildRunner(instance));

    this.logger.info('scheduler starting', {
      instances: runners.map((runner) => runner.instance.name),
      once: this.once,
      machine: runners[0]?.machine ?? os.hostname(),
    });

    try {
      if (this.once) {
        await Promise.all(runners.map((runner) => this.runOncePasses(runner)));
      } else {
        await Promise.all(runners.map((runner) => this.runLoops(runner)));
      }
    } finally {
      // Give in-flight runs a bounded moment to settle after stop().
      const deadline = Date.now() + 15_000;
      while (this.active.size > 0 && Date.now() < deadline) {
        await abortAwareSleep(100);
      }
    }

    return {
      instances: runners.map((runner) => ({
        name: runner.instance.name,
        sources: runner.intakes.map((intake) => intake.source),
        concurrency: runner.gate.inFlight,
        counts: { ...runner.counts },
      })),
      recovered,
    };
  }

  // --- startup ------------------------------------------------------------

  /**
   * Startup recovery: reap expired leases, sweep leases owned by dead
   * processes, and mark orphaned running/pending runs failed. Worktrees are
   * never touched.
   */
  recover(): SchedulerSummary['recovered'] {
    const reaped = this.ledger.reapExpiredLeases(this.now());

    let swept = 0;
    for (const lease of this.ledger.listLeases()) {
      if (!isProcessAlive(lease.ownerPid)) {
        this.ledger.releaseLease(lease.resource, lease.runId);
        swept += 1;
      }
    }

    let runningMarkedFailed = 0;
    for (const run of this.ledger.listRuns({ status: 'running', limit: 1000 })) {
      if (this.issueLeaseAlive(run)) continue;
      this.ledger.updateRun(run.id, {
        status: 'failed',
        endedAt: this.now(),
        error: 'runner restarted',
      });
      this.ledger.appendEvent(run.id, 'error', { text: 'runner restarted' });
      this.logger.warn('marked orphaned running run failed', {
        runId: run.id,
        issueRef: run.issueRef,
        error: 'runner restarted',
      });
      runningMarkedFailed += 1;
    }

    let pendingMarkedFailed = 0;
    for (const run of this.ledger.listRuns({ status: 'pending', limit: 1000 })) {
      if (this.issueLeaseAlive(run)) continue;
      this.ledger.updateRun(run.id, {
        status: 'failed',
        endedAt: this.now(),
        error: 'runner restarted',
      });
      this.ledger.appendEvent(run.id, 'error', { text: 'runner restarted' });
      this.logger.warn('marked orphaned pending run failed', {
        runId: run.id,
        issueRef: run.issueRef,
        error: 'runner restarted',
      });
      pendingMarkedFailed += 1;
    }

    return { runningMarkedFailed, pendingMarkedFailed, reapedLeases: reaped, sweptLeases: swept };
  }

  private issueLeaseAlive(run: RunRecord): boolean {
    const lease = this.ledger.leases.get(`issue:${run.issueRef}`);
    return lease !== null && lease.expiresAt > this.now() && isProcessAlive(lease.ownerPid);
  }

  // --- runner construction --------------------------------------------------

  private buildRunner(instance: InstanceConfig): InstanceRunner {
    const logger = this.logger.child({ instance: instance.name });
    const machine = instance.machine ?? os.hostname();

    const enabled: Array<[RunTask['source'], string | undefined]> = [];
    if (instance.intake.queue.enabled) enabled.push(['queue', instance.apiKeys.queue]);
    if (instance.intake.board.enabled) enabled.push(['board', instance.apiKeys.board]);
    if (instance.intake.chat.enabled) enabled.push(['chat', instance.apiKeys.chat]);

    const missing = enabled.filter(([, key]) => key === undefined).map(([source]) => source);
    if (missing.length > 0) {
      throw new AppError(
        `instance "${instance.name}" enables ${missing.join(', ')} intake but has no matching api key` +
          ` (apiKeys.${missing.join(', apiKeys.')}); fix itsaplan-acp.json or disable the intake`,
        { code: 'config', details: { instance: instance.name, missing } },
      );
    }

    const baseContext: IntakeFactoryContext = {
      instanceName: instance.name,
      projectRef: projectRef(instance.name, instance.project),
      baseUrl: instance.url,
      apiKey: '',
      project: instance.project,
      signal: this.claimController.signal,
    };

    const runner: InstanceRunner = {
      instance,
      ledger: this.ledger,
      logger,
      machine,
      gate: new Semaphore(Math.max(1, instance.intake.queue.concurrency)),
      intakes: [],
      workspaceManager: new WorkspaceManager({
        ledger: this.ledger,
        repo: path.resolve(expandHome(instance.repo)),
        root: path.resolve(expandHome(instance.workspace.root)),
        base: instance.workspace.base,
        branchTemplate: instance.workspace.branchTemplate,
        sync: instance.workspace.sync,
        push: instance.workspace.push,
        logger,
        leaseTtlMs: this.leaseTtlMs,
        leaseWaitMs: this.leaseWaitMs,
      }),
      sessions: new AcpSessionStore(this.ledger),
      client: new TrackerClient({
        baseUrl: instance.url,
        apiKey: instance.apiKeys.board ?? instance.apiKeys.queue ?? instance.apiKeys.chat ?? '',
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      }),
      agentName: instance.agent.preset,
      worklogClients: new Map<string, TrackerClient>(),
      counts: { claimed: 0, started: 0, succeeded: 0, failed: 0, canceled: 0, dropped: 0 },
    };

    if (instance.intake.queue.enabled) {
      runner.queueIntake = createQueueIntake(
        { ...baseContext, apiKey: instance.apiKeys.queue! },
        {
          logger,
          ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          claimTimeoutMs: this.once ? Math.min(QUEUE_CLAIM_TIMEOUT_MS, 5_000) : undefined,
          onServerClose: (task) => this.abortTask(task.runId, 'server closed the run'),
        },
      );
      runner.intakes.push(runner.queueIntake);
    }
    if (instance.intake.board.enabled) {
      runner.boardIntake = createBoardIntake(
        {
          ...baseContext,
          apiKey: instance.apiKeys.board!,
          board: instance.intake.board,
          reporting: instance.reporting.board,
          ledger: this.ledger,
          agent: runner.agentName,
          machine,
          logger,
          client: new TrackerClient({
            baseUrl: instance.url,
            apiKey: instance.apiKeys.board!,
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          }),
        },
      );
      runner.intakes.push(runner.boardIntake);
    }
    if (instance.intake.chat.enabled) {
      runner.chatIntake = createChatIntake(
        { ...baseContext, apiKey: instance.apiKeys.chat! },
        {
          logger,
          agent: runner.agentName,
          sessions: this.ledger.chatThreads,
          flushIntervalMs: 200,
          claimTimeoutMs: this.once ? Math.min(CHAT_CLAIM_TIMEOUT_MS, 5_000) : undefined,
          ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          onServerClose: (task) => this.abortTask(task.runId, 'server closed the chat'),
        },
      );
      runner.intakes.push(runner.chatIntake);
    }

    if (instance.workspace.provider === 'orca') {
      runner.orcaWorkspace = new OrcaWorkspaceProvider({
        ledger: this.ledger,
        logger,
        cli: this.orcaCliOptions(),
      });
    }

    return runner;
  }

  private orcaCliOptions(): OrcaCliOptions {
    const base = this.orcaCli ?? {};
    const binary = this.env['ITSAPLAN_ORCA_BINARY'];
    return { ...base, env: this.env, ...(binary ? { binary } : {}) };
  }

  // --- claim loops -----------------------------------------------------------

  private async runLoops(runner: InstanceRunner): Promise<void> {
    // The queue wins over board for the same issue: the board and chat loops
    // wait for the queue's first claim pass (which acquires the issue lease
    // before returning) before their first scan.
    let queueFirstPass: Promise<void> = Promise.resolve();
    let queueLoop: Promise<void> = Promise.resolve();
    if (runner.queueIntake) {
      let releaseFirstPass!: () => void;
      queueFirstPass = new Promise<void>((resolve) => {
        releaseFirstPass = resolve;
      });
      queueLoop = this.loopSource(runner, runner.queueIntake, 0, releaseFirstPass);
    }

    const rest = (async (): Promise<void> => {
      await queueFirstPass;
      const loops: Array<Promise<void>> = [];
      if (runner.boardIntake) {
        loops.push(this.loopSource(runner, runner.boardIntake, runner.instance.intake.board.intervalMs));
      }
      if (runner.chatIntake) loops.push(this.loopSource(runner, runner.chatIntake, 0));
      await Promise.all(loops);
    })();

    await Promise.all([queueLoop, rest]);
  }

  private async runOncePasses(runner: InstanceRunner): Promise<void> {
    // Queue first so the queue wins over board for the same issue.
    if (runner.queueIntake) await this.claimOnce(runner, runner.queueIntake);
    if (runner.boardIntake) await this.claimOnce(runner, runner.boardIntake);
    if (runner.chatIntake) await this.claimOnce(runner, runner.chatIntake);
  }

  private async claimOnce(runner: InstanceRunner, intake: Intake): Promise<void> {
    const signal = this.claimController.signal;
    let task: RunTask | null = null;
    try {
      task = await intake.next(signal);
    } catch (error) {
      if (!isAbortError(error) && !signal.aborted) {
        runner.logger.warn('claim failed', { source: intake.source, error });
      }
      return;
    }
    if (task) await this.processTask(runner, intake, task);
  }

  private async loopSource(
    runner: InstanceRunner,
    intake: Intake,
    intervalMs: number,
    firstPassDone?: () => void,
  ): Promise<void> {
    const signal = this.claimController.signal;
    let firstPending = firstPassDone !== undefined;
    const markFirstPass = (): void => {
      if (!firstPending) return;
      firstPending = false;
      firstPassDone?.();
    };
    while (!signal.aborted) {
      let task: RunTask | null = null;
      try {
        task = await intake.next(signal);
      } catch (error) {
        markFirstPass();
        if (signal.aborted || isAbortError(error)) break;
        runner.logger.warn('claim failed; backing off', { source: intake.source, error });
        await this.sleep(CLAIM_RETRY_DELAY_MS, signal);
        continue;
      }
      if (task) {
        try {
          await this.processTask(runner, intake, task, markFirstPass);
        } catch (error) {
          markFirstPass();
          runner.logger.error('task processing failed', {
            source: intake.source,
            runId: task.runId,
            error,
          });
        }
      } else {
        markFirstPass();
        if (intervalMs === 0 && !signal.aborted) {
          await this.sleep(CLAIM_IDLE_MS, signal);
        }
      }
      if (intervalMs > 0 && !signal.aborted) {
        await this.sleep(intervalMs, signal);
      }
    }
    markFirstPass();
  }

  // --- one task --------------------------------------------------------------

  private async processTask(
    runner: InstanceRunner,
    intake: Intake,
    task: RunTask,
    afterLease?: () => void,
  ): Promise<void> {
    const log = runner.logger.child({
      source: task.source,
      runId: task.runId,
      issue: task.issue?.identifier,
      agent: runner.agentName,
      machine: runner.machine,
    });
    runner.counts.claimed += 1;
    log.info('task claimed', { trigger: task.trigger, attempt: task.attempt });

    const controller = new AbortController();
    const handle: ActiveRun = { task, controller, source: task.source, started: false };
    this.active.set(task.runId, handle);

    const runSignal = AbortSignal.any([controller.signal, this.runController.signal]);
    const heartbeat = this.startHeartbeat(runner, intake, task, controller, log);

    let issueLeaseHeld = false;
    let worktreeLeaseHeld = false;
    let worktreeResource: string | null = null;
    let slotAcquired = false;

    try {
      const issueRef = this.issueRefFor(runner.instance, task);
      const identifier = this.taskIdentifier(task);
      const run = this.ensureRunRow(runner, task, issueRef);

      // Issue lease for the whole run: queue wins over board for the same
      // issue, and chat shares it. A board claim already holds it.
      issueLeaseHeld = await this.acquireIssueLease(runner, issueRef, task, runSignal, log);
      afterLease?.();
      if (!issueLeaseHeld) {
        runner.counts.dropped += 1;
        log.warn('issue lease busy; dropping claim for redelivery', { issueRef });
        await this.releaseClaim(runner, intake, task, issueRef, 'issue lease busy');
        return;
      }

      slotAcquired = await runner.gate.acquire(runSignal);
      if (!slotAcquired) {
        runner.counts.dropped += 1;
        log.info('shutting down before start; releasing claim', {});
        await this.releaseClaim(runner, intake, task, issueRef, 'shutting down');
        return;
      }

      // A shutdown before the backend starts: report or drop per source.
      if (runSignal.aborted) {
        runner.counts.dropped += 1;
        await this.releaseClaim(runner, intake, task, issueRef, 'shutting down');
        return;
      }

      let workspace: EnsureResult;
      try {
        workspace = await this.ensureWorkspace(runner, task, issueRef, identifier);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('workspace ensure failed', { issueRef, error });
        const outcome: RunOutcome = {
          status: 'failed',
          summary: `workspace could not be prepared: ${message}`,
          checks: [],
          prs: [],
          commits: [],
          error: message,
        };
        await this.finishTask(runner, intake, task, run, outcome, null, log);
        return;
      }

      worktreeResource = `worktree:${workspace.path}`;
      if (!this.ledger.acquireLease(worktreeResource, task.runId, { ttlMs: this.leaseTtlMs })) {
        const outcome: RunOutcome = {
          status: 'failed',
          summary: `the worktree ${workspace.path} is leased by another run`,
          checks: [],
          prs: [],
          commits: [],
          error: 'worktree lease busy',
        };
        log.warn('worktree lease busy', { path: workspace.path });
        await this.finishTask(runner, intake, task, run, outcome, workspace, log);
        return;
      }
      worktreeLeaseHeld = true;

      handle.started = true;
      runner.counts.started += 1;
      this.ledger.updateRun(run.id, {
        status: 'running',
        startedAt: this.now(),
        workspacePath: workspace.path,
        branch: workspace.branch,
      });
      log.info('run started', { branch: workspace.branch, base: workspace.base, path: workspace.path });

      const backend = await this.selectBackend(runner, issueRef);
      // The Orca backend embeds `task.prompt` in the worker spec, so the
      // handoff pack must be folded into the prompt here (the ACP backend
      // builds its own from the handoff provider).
      const effectiveTask =
        runner.instance.execution.provider === 'orca'
          ? { ...task, prompt: await this.buildOrcaPrompt(runner, task, issueRef, workspace) }
          : task;
      const priorSessionId = this.priorSession(runner, task, issueRef);
      let outcome: RunOutcome;
      try {
        outcome = await backend.run({
          task: effectiveTask,
          workspace,
          issueRef,
          ...(priorSessionId === null ? {} : { priorSessionId }),
          signal: runSignal,
          onEvent: (event) => this.onEvent(runner, intake, task, run.id, event),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('backend run failed', { error });
        outcome = {
          status: runSignal.aborted ? 'canceled' : 'failed',
          summary: message,
          checks: [],
          prs: [],
          commits: [],
          error: message,
        };
      }

      if (outcome.status === 'canceled' && runSignal.aborted) {
        log.info('run canceled', {});
      }

      // Push per policy; a failed push never fails the run.
      const pushed = await this.pushWorkspace(runner, workspace, outcome.status);
      if (pushed.error) log.warn('push failed', { branch: workspace.branch, error: pushed.error });
      else if (pushed.pushed) log.info('branch pushed', { branch: workspace.branch });
      workspace = { ...workspace, pushed: pushed.pushed };

      await this.finishTask(runner, intake, task, run, outcome, workspace, log);
    } finally {
      heartbeat.stop();
      this.active.delete(task.runId);
      if (worktreeLeaseHeld && worktreeResource) {
        this.ledger.releaseLease(worktreeResource, task.runId);
      }
      if (slotAcquired) runner.gate.release();
    }
  }

  private issueRefFor(instance: InstanceConfig, task: RunTask): string {
    if (task.issue?.id !== null && task.issue?.id !== undefined) {
      return apiIssueRef(instance.name, instance.project, task.issue.id);
    }
    const identifier = this.taskIdentifier(task);
    return identifierIssueRef(instance.name, instance.project, identifier);
  }

  private taskIdentifier(task: RunTask): string {
    if (task.issue?.identifier && task.issue.identifier.trim().length > 0) {
      return task.issue.identifier.trim();
    }
    if (task.chat) return `chat-${sanitizePathSegment(task.chat.threadId)}`;
    return `run-${sanitizePathSegment(task.runId)}`;
  }

  private ensureRunRow(runner: InstanceRunner, task: RunTask, issueRef: string): RunRecord {
    const existing = this.ledger.getRun(task.runId);
    if (existing) {
      // Redelivery of the same server run id (queue/chat) or the board
      // intake's pre-created claim row: reuse it. A fresh attempt clears the
      // stale error and any cancel left over from the previous delivery.
      this.ledger.updateRun(task.runId, { error: null, cancelRequested: false });
      return this.ledger.getRun(task.runId)!;
    }
    const attempt = task.attempt ?? this.ledger.listRuns({ issueRef, limit: 1000 }).length + 1;
    return this.ledger.createRun({
      id: task.runId,
      issueRef,
      source: task.source,
      trigger: task.trigger,
      agent: runner.agentName,
      attempt,
      status: 'pending',
    });
  }

  private async acquireIssueLease(
    runner: InstanceRunner,
    issueRef: string,
    task: RunTask,
    signal: AbortSignal,
    log: Logger,
  ): Promise<boolean> {
    const resource = `issue:${issueRef}`;
    const deadline = this.now() + this.leaseWaitMs;
    for (;;) {
      if (this.ledger.acquireLease(resource, task.runId, { ttlMs: this.leaseTtlMs })) {
        log.debug('issue lease acquired', { issueRef });
        return true;
      }
      if (signal.aborted) return false;
      if (this.now() >= deadline) return false;
      await this.sleep(100, signal);
    }
  }

  private async ensureWorkspace(
    runner: InstanceRunner,
    task: RunTask,
    issueRef: string,
    identifier: string,
  ): Promise<EnsureResult> {
    const instance = runner.instance;
    const input = {
      instanceName: instance.name,
      projectRef: projectRef(instance.name, instance.project),
      issueId: task.issue?.id ?? null,
      identifier,
    };
    if (runner.orcaWorkspace) {
      // Orca may rename the branch on create; prefer the ledger-persisted
      // actual branch so a second ensure finds the same worktree.
      const persisted = this.ledger.getIssue(issueRef)?.branch;
      const desired = branchNameFor(instance.workspace.branchTemplate, identifier);
      const workspace = await runner.orcaWorkspace.ensure({
        repo: path.resolve(expandHome(instance.repo)),
        branch: persisted ?? desired,
        base: instance.workspace.base,
        identifier,
        instanceName: instance.name,
        projectRef: projectRef(instance.name, instance.project),
        issueId: task.issue?.id ?? null,
      });
      // Reuse the WorkspaceManager only for status details (no mutations).
      return this.decorateWorkspace(runner, workspace);
    }
    return runner.workspaceManager.ensure(input, { leaseOwner: task.runId });
  }

  private async decorateWorkspace(runner: InstanceRunner, workspace: Workspace): Promise<EnsureResult> {
    const [dirty, head] = await Promise.all([
      statusPorcelain(workspace.path).catch(() => ''),
      headSha(workspace.path).catch(() => null),
    ]);
    return {
      ...workspace,
      ahead: 0,
      behind: 0,
      dirty: dirty.length > 0,
      commits: [],
      log: [],
      statusPorcelain: dirty,
      diffStat: '',
      head,
      reused: !workspace.created,
    };
  }

  private async buildOrcaPrompt(
    runner: InstanceRunner,
    task: RunTask,
    issueRef: string,
    workspace: EnsureResult,
  ): Promise<string> {
    const priorRuns: HandoffRun[] = this.ledger
      .listRuns({ issueRef, limit: 20 })
      .map((run) => ({
        id: run.id,
        status: run.status,
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        resultJson: run.resultJson,
        error: run.error,
      }));
    const comments = await this.fetchHandoffComments(runner, task);
    return buildHandoff({ task, workspace, status: workspace, priorRuns, comments });
  }

  /** Best-effort structured issue comments for the handoff pack. */
  private async fetchHandoffComments(runner: InstanceRunner, task: RunTask): Promise<HandoffComment[]> {
    const issueId = task.issue?.id;
    if (issueId === null || issueId === undefined) return [];
    try {
      // Route-generation tolerant: issue-scoped comments route, the issue
      // feed, then the project-scoped shape.
      const comments = await runner.client.commentsForIssue(issueId, runner.instance.project);
      return comments.map((comment) => ({
        body: comment.body ?? comment.content,
        author:
          typeof comment.author === 'string'
            ? comment.author
            : comment.author && typeof comment.author === 'object'
              ? comment.author
              : undefined,
        createdAt: comment.createdAt,
      }));
    } catch {
      return [];
    }
  }

  private async selectBackend(runner: InstanceRunner, issueRef: string): Promise<Backend> {
    const instance = runner.instance;
    if (instance.execution.provider === 'orca') {
      return new OrcaBackend({
        agent: instance.agent.preset,
        orcaAgent: instance.agent.orcaAgent ?? null,
        model: instance.agent.model,
        effort: instance.agent.effort,
        stateDir: this.stateDir,
        timeoutMs: instance.execution.timeoutMs,
        logger: runner.logger,
        pollIntervalMs: 250,
        cli: this.orcaCliOptions(),
      });
    }
    return new AcpBackend({
      agent: instance.agent,
      permissions: instance.permissions,
      timeoutMs: instance.execution.timeoutMs,
      logger: runner.logger,
      handoff: ledgerHandoff(this.ledger, issueRef),
    });
  }

  private priorSession(runner: InstanceRunner, task: RunTask, issueRef: string): string | null {
    if (task.chat?.sessionId) return task.chat.sessionId;
    if (task.chat) return runner.sessions.chatSession(task.chat.threadId);
    if (task.issue) return runner.sessions.issueSession(issueRef, runner.agentName);
    return null;
  }

  private onEvent(
    runner: InstanceRunner,
    intake: Intake,
    task: RunTask,
    runId: string,
    event: RunEvent,
  ): void {
    try {
      this.ledger.appendEvent(runId, event.type, event);
    } catch {
      // Event persistence is best-effort.
    }
    const progressive = intake as Intake & { progress?: (task: RunTask, event: RunEvent) => Promise<void> };
    if (typeof progressive.progress === 'function') {
      void progressive.progress(task, event).catch(() => {});
    }
  }

  private async pushWorkspace(
    runner: InstanceRunner,
    workspace: EnsureResult,
    status: RunOutcome['status'],
  ): Promise<{ pushed: boolean; error?: string }> {
    const policy = runner.instance.workspace.push;
    if (policy === 'never') return { pushed: false };
    if (policy === 'on-success' && status !== 'success') return { pushed: false };
    if (runner.orcaWorkspace) {
      // Orca-managed worktrees still push the branch when a remote exists.
      try {
        if (!(await remoteExists('origin', workspace.path))) return { pushed: false, error: 'no origin remote configured' };
        await pushBranch(workspace.branch, workspace.path, 'origin');
        return { pushed: true };
      } catch (error) {
        return { pushed: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
    const result = await runner.workspaceManager.push(workspace);
    return { pushed: result.pushed, ...(result.error ? { error: result.error } : {}) };
  }

  private async finishTask(
    runner: InstanceRunner,
    intake: Intake,
    task: RunTask,
    run: RunRecord,
    outcome: RunOutcome,
    workspace: EnsureResult | null,
    log: Logger,
  ): Promise<void> {
    const endedAt = this.now();
    this.ledger.updateRun(task.runId, {
      status: outcome.status,
      endedAt,
      acpSessionId: outcome.sessionId ?? null,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
      resultJson: JSON.stringify(outcome),
    });
    if (outcome.status === 'success') runner.counts.succeeded += 1;
    else if (outcome.status === 'canceled') runner.counts.canceled += 1;
    else runner.counts.failed += 1;

    log.info('run finished', {
      status: outcome.status,
      branch: workspace?.branch,
      commits: outcome.commits.length,
      summary: outcome.summary.slice(0, 200),
    });

    // Report per source. Failures to report are logged, never thrown: the
    // ledger row is already final.
    try {
      if (task.source === 'queue') {
        const progressive = intake as unknown as {
          report: (task: RunTask, outcome: RunOutcome, context?: Record<string, unknown>) => Promise<void>;
        };
        let resultPath: string | undefined;
        if (workspace) {
          const candidate = path.join(workspace.path, resultFilePath(task.runId));
          if (await fs.stat(candidate).then(() => true, () => false)) resultPath = resultFilePath(task.runId);
        }
        await progressive.report(task, outcome, {
          ...(workspace?.branch ? { branch: workspace.branch } : {}),
          ...(workspace?.base ? { base: workspace.base } : {}),
          ...(workspace ? { pushed: workspace.pushed } : {}),
          ...(resultPath ? { resultPath } : {}),
          machine: runner.machine,
        });
      } else if (task.source === 'board') {
        const boardIntake = intake as unknown as {
          report: (
            task: RunTask,
            outcome: RunOutcome,
            extras?: {
              branch?: string;
              base?: string;
              workspacePath?: string;
              pushed?: boolean;
              commits?: string[];
            },
          ) => Promise<void>;
        };
        await boardIntake.report(task, outcome, {
          ...(workspace?.branch ? { branch: workspace.branch } : {}),
          ...(workspace?.base ? { base: workspace.base } : {}),
          ...(workspace ? { workspacePath: workspace.path, pushed: workspace.pushed } : {}),
          ...(workspace ? { commits: outcome.commits } : {}),
        });
      } else {
        await intake.report(task, outcome);
      }
      log.info('result reported', { status: outcome.status });
    } catch (error) {
      log.error('result report failed', { error });
    }

    // Worklog of invested time: queue and board runs bound to an issue, never
    // chat. Best-effort; a failure never fails the run.
    const finalRow = this.ledger.getRun(task.runId);
    await this.postWorklog(runner, task, outcome.status, finalRow?.startedAt ?? null, endedAt, log);

    await intake.release?.(task).catch(() => {});
    const issueRef = this.issueRefFor(runner.instance, task);
    this.ledger.releaseLease(`issue:${issueRef}`, task.runId);
    log.debug('leases released', { issueRef });
  }

  private async releaseClaim(
    runner: InstanceRunner,
    intake: Intake,
    task: RunTask,
    issueRef: string,
    reason: string,
  ): Promise<void> {
    if (task.source === 'chat') {
      const outcome: RunOutcome = {
        status: 'failed',
        summary: reason,
        checks: [],
        prs: [],
        commits: [],
        error: reason,
      };
      try {
        await intake.report(task, outcome);
      } catch (error) {
        runner.logger.warn('chat failure report failed', { runId: task.runId, error });
      }
    } else if (task.source === 'board') {
      this.ledger.updateRun(task.runId, { status: 'canceled', endedAt: this.now(), error: reason });
    } else {
      // Queue: drop the claim; the server redelivers after its timeout.
      runner.logger.debug('dropping queue claim', { runId: task.runId, reason });
    }
    await intake.release?.(task).catch(() => {});
    this.ledger.releaseLease(`issue:${issueRef}`, task.runId);
  }

  // --- worklog ---------------------------------------------------------------

  /**
   * Post one worklog entry for a finished issue-bound run (queue or board;
   * chat never posts). The queue's agent key is used for queue runs and the
   * board/personal key for board runs; a 401/403 tries the other configured
   * key once. Any failure is logged and swallowed — it can never fail the run.
   */
  private async postWorklog(
    runner: InstanceRunner,
    task: RunTask,
    status: RunOutcome['status'],
    startedAt: number | null,
    endedAt: number,
    log: Logger,
  ): Promise<void> {
    const instance = runner.instance;
    if (instance.reporting.worklog !== true) return;
    if (task.source !== 'queue' && task.source !== 'board') return;
    const issueId = task.issue?.id;
    if (issueId === null || issueId === undefined) {
      log.debug('run has no issue id; skipping worklog', {});
      return;
    }
    const entry = worklogEntry({
      runId: task.runId,
      agent: runner.agentName,
      status,
      startedAt,
      endedAt,
    });
    const primary = task.source === 'queue' ? instance.apiKeys.queue : instance.apiKeys.board;
    const fallback = task.source === 'queue' ? instance.apiKeys.board : instance.apiKeys.queue;
    try {
      await this.sendWorklog(runner, issueId, entry, primary!);
      log.info('worklog posted', { issueId, minutes: entry.minutes, spentOn: entry.spentOn });
    } catch (error) {
      const permissionDenied = error instanceof ItsaplanApiError && (error.status === 401 || error.status === 403);
      if (permissionDenied && fallback !== undefined && fallback !== primary) {
        try {
          await this.sendWorklog(runner, issueId, entry, fallback);
          log.info('worklog posted with the fallback key', { issueId, minutes: entry.minutes });
          return;
        } catch (fallbackError) {
          log.warn('worklog failed with both keys; continuing', {
            issueId,
            error: fallbackError instanceof Error ? fallbackError.message : String(fallbackError),
          });
          return;
        }
      }
      log.warn('worklog post failed; continuing', {
        issueId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sendWorklog(
    runner: InstanceRunner,
    issueId: number,
    entry: { minutes: number; spentOn: string; note: string },
    apiKey: string,
  ): Promise<void> {
    const client = this.worklogClient(runner, apiKey);
    await client.post(`/issues/${encodeURIComponent(String(issueId))}/worklogs`, entry);
  }

  private worklogClient(runner: InstanceRunner, apiKey: string): TrackerClient {
    let client = runner.worklogClients.get(apiKey);
    if (client === undefined) {
      client = new TrackerClient({
        baseUrl: runner.instance.url,
        apiKey,
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      });
      runner.worklogClients.set(apiKey, client);
    }
    return client;
  }

  private abortTask(runId: string, reason: string): void {
    const handle = this.active.get(runId);
    if (!handle || handle.controller.signal.aborted) return;
    handle.controller.abort(new AppError(reason, { code: 'aborted', exitCode: 130 }));
  }

  // --- heartbeat -------------------------------------------------------------

  private startHeartbeat(
    runner: InstanceRunner,
    intake: Intake,
    task: RunTask,
    controller: AbortController,
    log: Logger,
  ): { stop: () => void } {
    let stopped = false;
    let lastHeartbeat = 0;
    let lastRenew = 0;
    let issueRefCache: string | null = null;

    const issueRef = (): string => {
      issueRefCache ??= this.issueRefFor(runner.instance, task);
      return issueRefCache;
    };

    const tick = (): void => {
      if (stopped) return;
      const now = this.now();

      // Local `cancel <run>` flag: the owning worker cancels within 5s.
      if (!controller.signal.aborted && this.ledger.runs.isCancelRequested(task.runId)) {
        log.info('cancel requested locally', {});
        this.abortTask(task.runId, 'cancel requested');
      }

      if (now - lastRenew >= this.leaseRenewMs) {
        lastRenew = now;
        this.ledger.renewLease(`issue:${issueRef()}`, task.runId, { ttlMs: this.leaseTtlMs });
        const worktree = this.ledger.getRun(task.runId)?.workspacePath;
        if (worktree) this.ledger.renewLease(`worktree:${worktree}`, task.runId, { ttlMs: this.leaseTtlMs });
      }

      if (now - lastHeartbeat >= this.heartbeatIntervalMs && !controller.signal.aborted) {
        lastHeartbeat = now;
        void intake
          .heartbeat(task)
          .then((result) => {
            if (result.canceled) {
              log.info('canceled by server', {});
              this.abortTask(task.runId, 'canceled by server');
            }
          })
          .catch((error) => {
            log.warn('heartbeat failed', { error });
          });
      }
    };

    const timer = setInterval(tick, this.cancelPollMs);
    return {
      stop: () => {
        stopped = true;
        clearInterval(timer);
      },
    };
  }
}
