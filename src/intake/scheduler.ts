import os from 'node:os';
import path from 'node:path';
import {
  apiIssueRef,
  configSecrets,
  expandHome,
  identifierIssueRef,
  projectRef,
  sanitizePathSegment,
  type AgentEntryConfig,
  type InstanceConfig,
} from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';
import type { RunDbStatus, RunRecord } from '../ledger/types.js';
import type { Backend, RunEvent, RunOutcome, RunTask, Workspace } from '../backends/types.js';
import { AcpBackend, ledgerHandoff } from '../backends/acp.js';
import { OrcaBackend, type OrcaCliOptions } from '../backends/orca.js';
import { AcpSessionStore } from '../acp/sessions.js';
import { ItsaplanApiError, TrackerClient, meUser } from '../tracker/client.js';
import { createQueueIntake, QUEUE_CLAIM_TIMEOUT_MS } from '../tracker/queue.js';
import { createBoardIntake } from '../tracker/board.js';
import { createChatIntake, CHAT_CLAIM_TIMEOUT_MS } from '../tracker/chat.js';
import type { FetchLike } from '../tracker/types.js';
import type { Intake, IntakeFactoryContext } from './types.js';
import { worklogEntry } from '../report/worklog.js';
import { removeResultFile } from '../report/result.js';
import { WorkspaceManager, branchNameFor, isProcessAlive, resultFilePath } from '../workspace/index.js';
import { buildHandoff, type HandoffComment, type HandoffRun } from '../workspace/handoff.js';
import { OrcaWorkspaceProvider } from '../workspace/orca.js';
import { headSha, statusPorcelain } from '../workspace/git.js';
import type { EnsureResult } from '../workspace/worktree.js';
import { AppError, isAbortError } from '../util/errors.js';
import { redactValue } from '../util/redact.js';
import { silentLogger, type Logger } from '../util/log.js';
import { sleep } from '../util/sleep.js';

/** Server heartbeat cadence (plan: every 60s). */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 60_000;
/** Local cancel-flag poll; `cancel <run>` must take effect within 5s. */
export const DEFAULT_CANCEL_POLL_MS = 2_000;
/** Lease renew cadence with the 60s TTL (plan: renew every 20s). */
export const DEFAULT_LEASE_RENEW_MS = 20_000;
/** How long a claimed task waits for a busy issue lease before giving up. */
export const DEFAULT_LEASE_WAIT_MS = 60_000;
/** Agent identity (/me user id) refresh cadence; the plan says hourly. */
export const DEFAULT_IDENTITY_REFRESH_MS = 60 * 60_000;
/** Pause after a failed claim/scan cycle before retrying. */
export const CLAIM_RETRY_DELAY_MS = 5_000;
/**
 * Pause after an empty claim on a long-poll source. Real servers hold the
 * claim open, so this only paces the loop between long polls.
 */
export const CLAIM_IDLE_MS = 200;
/** Startup recovery reads runs in pages of this size. */
const RUN_PAGE_SIZE = 500;

export interface SchedulerOptions {
  ledger: Ledger;
  instances: InstanceConfig[];
  /** One claim-and-run pass per enabled intake, then return. */
  once?: boolean;
  logger?: Logger;
  env?: Record<string, string | undefined>;
  /** State dir (config `stateDir`); used for the Orca run registry. */
  stateDir?: string;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Injectable sleep for tests; must wake on abort is not required. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  fetch?: FetchLike;
  heartbeatIntervalMs?: number;
  cancelPollMs?: number;
  leaseRenewMs?: number;
  leaseTtlMs?: number;
  leaseWaitMs?: number;
  /** Orca CLI overrides; `binary` also honors $ITSAPLAN_ORCA_BINARY. */
  orca?: OrcaCliOptions;
  /** Agent identity (/me user id) refresh cadence; default 1 hour. */
  identityRefreshMs?: number;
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
    counts: SchedulerRunCounts;
    agents: Array<{
      name: string;
      counts: SchedulerRunCounts;
    }>;
  }>;
  recovered: { runningMarkedFailed: number; pendingMarkedFailed: number; reapedLeases: number; sweptLeases: number };
}

interface ActiveRun {
  task: RunTask;
  controller: AbortController;
  source: RunTask['source'];
  started: boolean;
}

/** One delegable agent: its own claim loops, gate, and run counter. */
interface AgentRunner {
  instance: InstanceConfig;
  agent: AgentEntryConfig;
  /** Agent entry name; recorded on every run, report, and worklog. */
  agentName: string;
  ledger: Ledger;
  logger: Logger;
  machine: string;
  /** Per-agent run cap; mirrors the gate limit. */
  limit: number;
  gate: Semaphore;
  /** Shared instance-level cap (`intake.concurrency`); null when uncapped. */
  instanceGate: Semaphore | null;
  queueIntake?: Intake;
  chatIntake?: Intake;
  sessions: AcpSessionStore;
  /** Per-API-key worklog clients (queue key, board key). */
  worklogClients: Map<string, TrackerClient>;
  /** Launched-but-unfinished runs; paces concurrent claim loops. */
  inFlight: Set<Promise<void>>;
  counts: SchedulerRunCounts;
}

/** One instance: shared workspace services, the board scanner, its agents. */
interface InstanceRunner {
  instance: InstanceConfig;
  ledger: Ledger;
  logger: Logger;
  machine: string;
  /** Instance-level board/personal key used by the one board scanner. */
  boardKey: string | undefined;
  boardIntake?: Intake;
  /** Live agent name -> user id map, resolved via /me and refreshed hourly. */
  identities: Map<string, string | null>;
  agents: AgentRunner[];
  workspaceManager: WorkspaceManager;
  orcaWorkspace?: OrcaWorkspaceProvider;
  sessions: AcpSessionStore;
  client: TrackerClient;
}

/** Counting semaphore: at most `limit` runs per instance, across all sources. */
class Semaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(readonly limit: number) {}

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
}

/** Enabled intake sources of an instance across all its agents. */
function instanceSources(runner: InstanceRunner): string[] {
  const sources: string[] = [];
  if (runner.instance.intake.queue.enabled && runner.agents.some((agent) => agent.queueIntake)) {
    sources.push('queue');
  }
  if (runner.boardIntake) sources.push('board');
  if (runner.instance.intake.chat.enabled && runner.agents.some((agent) => agent.chatIntake)) {
    sources.push('chat');
  }
  return sources;
}

function sumCounts(agents: AgentRunner[]): SchedulerRunCounts {
  return agents.reduce<SchedulerRunCounts>(
    (total, agent) => ({
      claimed: total.claimed + agent.counts.claimed,
      started: total.started + agent.counts.started,
      succeeded: total.succeeded + agent.counts.succeeded,
      failed: total.failed + agent.counts.failed,
      canceled: total.canceled + agent.counts.canceled,
      dropped: total.dropped + agent.counts.dropped,
    }),
    { claimed: 0, started: 0, succeeded: 0, failed: 0, canceled: 0, dropped: 0 },
  );
}

/**
 * Intake scheduler. Builds the enabled intakes per instance — one queue loop
 * and one chat loop per configured agent, each claiming with that agent's
 * key, plus ONE board scanner per project — enforces per-issue leases and a
 * per-agent concurrency limit, runs the selected backend, pushes on success,
 * reports, and releases everything it took.
 */
export class Scheduler {
  private readonly ledger: Ledger;
  private readonly instances: InstanceConfig[];
  private readonly once: boolean;
  private readonly logger: Logger;
  private readonly env: Record<string, string | undefined>;
  private readonly stateDir: string | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly fetchImpl: FetchLike | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly cancelPollMs: number;
  private readonly leaseRenewMs: number;
  private readonly leaseTtlMs: number;
  private readonly leaseWaitMs: number;
  private readonly orcaCli: OrcaCliOptions | undefined;
  private readonly identityRefreshMs: number;
  /** Every configured secret; intakes redact server-bound payloads with it. */
  private readonly secrets: string[];

  private readonly active = new Map<string, ActiveRun>();
  private claimController = new AbortController();
  private runController = new AbortController();
  private readonly drainController = new AbortController();
  private drainTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;

  constructor(options: SchedulerOptions) {
    this.ledger = options.ledger;
    this.instances = options.instances;
    this.once = options.once ?? false;
    this.logger = options.logger ?? silentLogger;
    this.env = options.env ?? Bun.env;
    this.stateDir = options.stateDir;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? sleep;
    // Include requests already in flight when shutdown starts, including reports.
    this.fetchImpl = (input, init) =>
      (options.fetch ?? globalThis.fetch)(input, {
        ...init,
        signal: AbortSignal.any([this.drainController.signal, ...(init?.signal ? [init.signal] : [])]),
      });
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.cancelPollMs = options.cancelPollMs ?? DEFAULT_CANCEL_POLL_MS;
    this.leaseRenewMs = options.leaseRenewMs ?? DEFAULT_LEASE_RENEW_MS;
    this.leaseTtlMs = options.leaseTtlMs ?? 60_000;
    this.leaseWaitMs = options.leaseWaitMs ?? DEFAULT_LEASE_WAIT_MS;
    this.orcaCli = options.orca;
    this.identityRefreshMs = options.identityRefreshMs ?? DEFAULT_IDENTITY_REFRESH_MS;
    this.secrets = configSecrets({ instances: options.instances });
  }

  /** Stop claiming, cancel active runs, and let `run` return. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.drainTimer = setTimeout(() => this.drainController.abort(), 15_000);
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

    // Delegation identities: each agent's user id via /me with its queue key.
    // Board eligibility and per-issue agent matching read the live map.
    await Promise.all(runners.map((runner) => this.resolveIdentities(runner)));
    let identityTimer: ReturnType<typeof setTimeout> | undefined;
    if (!this.once) {
      identityTimer = setInterval(() => {
        void Promise.all(runners.map((runner) => this.resolveIdentities(runner))).catch(() => {});
      }, this.identityRefreshMs);
    }

    this.logger.info('scheduler starting', {
      instances: runners.map((runner) => runner.instance.name),
      agents: runners.map(
        (runner) => `${runner.instance.name}[${runner.agents.map((agent) => agent.agentName).join(', ')}]`,
      ),
      once: this.once,
      machine: runners[0]?.machine ?? os.hostname(),
    });

    const loops = runners.map((runner) => this.once ? this.runOncePasses(runner) : this.runLoops(runner));
    try {
      await Promise.all(loops);
    } finally {
      if (identityTimer !== undefined) clearInterval(identityTimer);
      this.stop();
      // Keep the lock and SQLite open until each task's finally block has run.
      await Promise.allSettled(loops);
      await Promise.allSettled(runners.flatMap((runner) => runner.agents.flatMap((agent) => [...agent.inFlight])));
      if (this.drainTimer !== undefined) clearTimeout(this.drainTimer);
    }

    return {
      instances: runners.map((runner) => ({
        name: runner.instance.name,
        sources: instanceSources(runner),
        counts: sumCounts(runner.agents),
        agents: runner.agents.map((agent) => ({ name: agent.agentName, counts: { ...agent.counts } })),
      })),
      recovered,
    };
  }

  /**
   * Resolve every agent's user id with `GET /me` on its key. A missing key
   * or a failed lookup leaves the identity null: that agent never matches
   * delegation (board claims fall to the first agent only in anyAssignee
   * mode).
   */
  private async resolveIdentities(runner: InstanceRunner): Promise<void> {
    await Promise.all(
      runner.agents.map(async (agent) => {
        const apiKey = agent.agent.apiKey;
        if (apiKey === undefined) {
          runner.identities.set(agent.agentName, null);
          return;
        }
        try {
          const client = new TrackerClient({
            baseUrl: runner.instance.url,
            apiKey,
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          });
          // Community wraps /me as {authenticated, user}; Pro returns the
          // flat user. `meUser` normalizes both.
          const user = meUser(await client.me({ signal: this.claimController.signal }));
          const id = user.id;
          runner.identities.set(agent.agentName, id === undefined ? null : String(id));
          this.logger.debug('resolved agent identity', {
            instance: runner.instance.name,
            agent: agent.agentName,
            hasId: id !== undefined,
          });
        } catch (error) {
          runner.identities.set(agent.agentName, null);
          runner.logger.warn('agent identity resolution failed; delegation will not match this agent', {
            agent: agent.agentName,
            error,
          });
        }
      }),
    );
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
    for (const run of this.runsWithStatus('running')) {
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
    for (const run of this.runsWithStatus('pending')) {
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

  /** Every run in `status`, read in pages so no startup pass is capped. */
  private runsWithStatus(status: RunDbStatus): RunRecord[] {
    const runs: RunRecord[] = [];
    for (let offset = 0; ; offset += RUN_PAGE_SIZE) {
      const page = this.ledger.listRuns({ status, limit: RUN_PAGE_SIZE, offset });
      runs.push(...page);
      if (page.length < RUN_PAGE_SIZE) return runs;
    }
  }

  private issueLeaseAlive(run: RunRecord): boolean {
    const lease = this.ledger.leases.get(`issue:${run.issueRef}`);
    return lease !== null && lease.expiresAt > this.now() && isProcessAlive(lease.ownerPid);
  }

  // --- runner construction --------------------------------------------------

  private buildRunner(instance: InstanceConfig): InstanceRunner {
    const logger = this.logger.child({ instance: instance.name });
    const machine = instance.machine ?? os.hostname();

    const baseContext: IntakeFactoryContext = {
      instanceName: instance.name,
      projectRef: projectRef(instance.name, instance.project),
      baseUrl: instance.url,
      apiKey: '',
      project: instance.project,
      signal: this.claimController.signal,
      reportSignal: this.drainController.signal,
      secrets: this.secrets,
    };

    // The single board scanner runs on the optional personal key.
    const boardKey = instance.personalApiKey;

    if (instance.intake.board.enabled && boardKey === undefined) {
      throw new AppError(
        `instance "${instance.name}" enables board intake but has no personalApiKey` +
          '; fix itsaplan-acp.json or disable the intake',
        { code: 'config', details: { instance: instance.name } },
      );
    }
    if (instance.intake.queue.enabled) {
      const missing = instance.agents.filter((agent) => agent.apiKey === undefined);
      if (missing.length > 0) {
        throw new AppError(
          `instance "${instance.name}" enables queue intake but agent(s) ` +
            `${missing.map((agent) => agent.name).join(', ')} have no apiKey; ` +
            'fix itsaplan-acp.json or disable the intake',
          { code: 'config', details: { instance: instance.name, missing: missing.length } },
        );
      }
    }
    if (instance.intake.chat.enabled && !instance.agents.some((agent) => agent.apiKey !== undefined)) {
      throw new AppError(
        `instance "${instance.name}" enables chat intake but no agent has an apiKey` +
          '; fix itsaplan-acp.json or disable the intake',
        { code: 'config', details: { instance: instance.name } },
      );
    }

    const sessions = new AcpSessionStore(this.ledger);
    const worklogClients = new Map<string, TrackerClient>();
    const identities = new Map<string, string | null>();

    // One shared gate per instance caps total in-flight runs across agents.
    const instanceGate =
      instance.intake.concurrency !== undefined
        ? new Semaphore(Math.max(1, instance.intake.concurrency))
        : null;

    const agents: AgentRunner[] = instance.agents.map((agent) => {
      const agentLogger = logger.child({ agent: agent.name });
      const limit = Math.max(1, agent.concurrency ?? instance.intake.queue.concurrency);
      const runner: AgentRunner = {
        instance,
        agent,
        agentName: agent.name,
        ledger: this.ledger,
        logger: agentLogger,
        machine,
        limit,
        gate: new Semaphore(limit),
        instanceGate,
        sessions,
        worklogClients,
        inFlight: new Set(),
        counts: { claimed: 0, started: 0, succeeded: 0, failed: 0, canceled: 0, dropped: 0 },
      };
      if (instance.intake.queue.enabled && agent.apiKey !== undefined) {
        runner.queueIntake = createQueueIntake(
          { ...baseContext, apiKey: agent.apiKey },
          {
            logger: agentLogger,
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
            claimTimeoutMs: this.once ? Math.min(QUEUE_CLAIM_TIMEOUT_MS, 5_000) : undefined,
            onServerClose: (task) => this.abortTask(task.runId, 'server closed the run'),
          },
        );
      }
      if (instance.intake.chat.enabled && agent.apiKey !== undefined) {
        runner.chatIntake = createChatIntake(
          { ...baseContext, apiKey: agent.apiKey },
          {
            logger: agentLogger,
            agent: agent.name,
            sessions: this.ledger.chatThreads,
            flushIntervalMs: 200,
            claimTimeoutMs: this.once ? Math.min(CHAT_CLAIM_TIMEOUT_MS, 5_000) : undefined,
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
            onServerClose: (task) => this.abortTask(task.runId, 'server closed the chat'),
          },
        );
      }
      return runner;
    });

    const instanceRunner: InstanceRunner = {
      instance,
      ledger: this.ledger,
      logger,
      machine,
      boardKey,
      identities,
      agents,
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
        git: { signal: this.runController.signal },
      }),
      sessions,
      client: new TrackerClient({
        baseUrl: instance.url,
        apiKey: boardKey ?? instance.agents[0]?.apiKey ?? '',
        ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
      }),
    };

    if (instance.intake.board.enabled) {
      instanceRunner.boardIntake = createBoardIntake(
        {
          ...baseContext,
          apiKey: boardKey!,
          board: instance.intake.board,
          reporting: instance.reporting.board,
          ledger: this.ledger,
          agent: instance.agents[0]?.name,
          agentNames: instance.agents.map((agent) => agent.name),
          identities,
          machine,
          logger,
          client: new TrackerClient({
            baseUrl: instance.url,
            apiKey: boardKey!,
            ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
          }),
        },
      );
    }

    if (instance.workspace.provider === 'orca') {
      instanceRunner.orcaWorkspace = new OrcaWorkspaceProvider({
        ledger: this.ledger,
        logger,
        cli: this.orcaCliOptions(),
      });
    }

    return instanceRunner;
  }

  private orcaCliOptions(): OrcaCliOptions {
    const base = this.orcaCli ?? {};
    const binary = this.env['ITSAPLAN_ORCA_BINARY'];
    return { ...base, env: this.env, signal: this.drainController.signal, ...(binary ? { binary } : {}) };
  }

  // --- claim loops -----------------------------------------------------------

  private async runLoops(runner: InstanceRunner): Promise<void> {
    // Every agent's queue loop claims first: the queue wins over board for
    // the same issue, and the board and chat loops wait for all first
    // passes (which acquire the issue lease before returning) before
    // their first scan.
    const firstPassPromises: Array<Promise<void>> = [];
    const queueLoops: Array<Promise<void>> = [];
    for (const agent of runner.agents) {
      if (!agent.queueIntake) continue;
      let releaseFirstPass!: () => void;
      firstPassPromises.push(
        new Promise<void>((resolve) => {
          releaseFirstPass = resolve;
        }),
      );
      queueLoops.push(
        this.loopSource(runner, () => agent, agent.queueIntake, 0, releaseFirstPass, true),
      );
    }
    const firstPass = Promise.all(firstPassPromises);

    const rest = (async (): Promise<void> => {
      await firstPass;
      const loops: Array<Promise<void>> = [];
      // ONE board scanner per project, shared across the agents.
      if (runner.boardIntake) {
        loops.push(this.loopSource(runner, (task) => this.agentForTask(runner, task), runner.boardIntake,
          runner.instance.intake.board.intervalMs));
      }
      for (const agent of runner.agents) {
        if (agent.chatIntake) {
          loops.push(this.loopSource(runner, () => agent, agent.chatIntake, 0, undefined, true));
        }
      }
      await Promise.all(loops);
    })();

    await Promise.all([...queueLoops, rest]);
  }

  private async runOncePasses(runner: InstanceRunner): Promise<void> {
    // Every agent's queue pass first so the queue wins over board.
    for (const agent of runner.agents) {
      if (agent.queueIntake) await this.claimOnce(runner, () => agent, agent.queueIntake);
    }
    if (runner.boardIntake) {
      await this.claimOnce(runner, (task) => this.agentForTask(runner, task), runner.boardIntake);
    }
    for (const agent of runner.agents) {
      if (agent.chatIntake) await this.claimOnce(runner, () => agent, agent.chatIntake);
    }
  }

  /** The agent that executes a claimed task; board claims carry their match. */
  private agentForTask(runner: InstanceRunner, task: RunTask | null): AgentRunner {
    if (task?.agent !== undefined) {
      const match = runner.agents.find((agent) => agent.agentName === task.agent);
      if (match !== undefined) return match;
      runner.logger.warn('claimed task names an unknown agent; using the first', {
        agent: task.agent,
        configured: runner.agents.map((agent) => agent.agentName),
      });
    }
    return runner.agents[0]!;
  }

  private async claimOnce(
    runner: InstanceRunner,
    pick: (task: RunTask | null) => AgentRunner,
    intake: Intake,
  ): Promise<void> {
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
    if (task) await this.processTask(runner, pick(task), intake, task);
  }

  private async loopSource(
    runner: InstanceRunner,
    pick: (task: RunTask | null) => AgentRunner,
    intake: Intake,
    intervalMs: number,
    firstPassDone?: () => void,
    concurrent = false,
  ): Promise<void> {
    const signal = this.claimController.signal;
    let firstPending = firstPassDone !== undefined;
    const markFirstPass = (): void => {
      if (!firstPending) return;
      firstPending = false;
      firstPassDone?.();
    };
    while (!signal.aborted) {
      // A concurrent loop keeps claiming while capacity remains and paces
      // itself on its own in-flight work instead of awaiting each run; a
      // serial loop (the one board scanner) awaits every claim it takes.
      if (concurrent && !this.hasCapacity(runner, pick(null))) {
        await this.waitForCapacity(runner, pick(null), signal);
        if (signal.aborted) break;
        continue;
      }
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
        if (concurrent) {
          this.launchTask(runner, pick(task), intake, task, markFirstPass);
        } else {
          try {
            await this.processTask(runner, pick(task), intake, task, markFirstPass);
          } catch (error) {
            markFirstPass();
            runner.logger.error('task processing failed', {
              source: intake.source,
              runId: task.runId,
              error,
            });
          }
        }
      } else {
        markFirstPass();
        if (intervalMs === 0 && !signal.aborted) {
          await this.sleep(CLAIM_IDLE_MS, signal);
        }
      }
      if (intervalMs > 0 && task === null && !signal.aborted) {
        // Only an empty scan waits out the interval: after a processed task
        // the loop rescans immediately so a queue of eligible issues is
        // claimed back-to-back.
        await this.sleep(intervalMs, signal);
      }
    }
    markFirstPass();
  }

  /**
   * True while the agent still has a free slot (its own limit and the
   * instance cap). Counted from launched runs, not gate internals: a claim
   * parks on the issue lease before it ever reaches the gate.
   */
  private hasCapacity(runner: InstanceRunner, agent: AgentRunner): boolean {
    const instanceUsed = runner.agents.reduce((total, other) => total + other.inFlight.size, 0);
    const instanceLimit = runner.instance.intake.concurrency;
    if (instanceLimit !== undefined && instanceUsed >= Math.max(1, instanceLimit)) return false;
    return agent.inFlight.size < agent.limit;
  }

  /** Wait until one in-flight run settles (or the claim signal aborts). */
  private async waitForCapacity(runner: InstanceRunner, agent: AgentRunner, signal: AbortSignal): Promise<void> {
    if (agent.inFlight.size === 0) {
      // Instance cap reached by other agents: wait for any of their runs.
      const any = runner.agents.flatMap((other) => [...other.inFlight]);
      if (any.length === 0) return;
      await this.raceInFlight(any, signal);
      return;
    }
    await this.raceInFlight([...agent.inFlight], signal);
  }

  private async raceInFlight(promises: Array<Promise<void>>, signal: AbortSignal): Promise<void> {
    if (promises.length === 0) return;
    const onAbort = (): void => resolveAbort();
    let resolveAbort!: () => void;
    const aborted = new Promise<void>((resolve) => {
      resolveAbort = resolve;
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      await Promise.race([aborted, ...promises]);
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** Run one claimed task without awaiting it; tracked until it settles. */
  private launchTask(
    runner: InstanceRunner,
    agent: AgentRunner,
    intake: Intake,
    task: RunTask,
    afterLease?: () => void,
  ): void {
    const promise = this.processTask(runner, agent, intake, task, afterLease).catch((error) => {
      agent.logger.error('task processing failed', {
        source: intake.source,
        runId: task.runId,
        error,
      });
      // The first-pass gate must not hang on a claim that never reached its
      // issue lease.
      afterLease?.();
    });
    agent.inFlight.add(promise);
    void promise.finally(() => {
      agent.inFlight.delete(promise);
    });
  }

  // --- one task --------------------------------------------------------------

  private async processTask(
    instanceRunner: InstanceRunner,
    runner: AgentRunner,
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

    if (this.active.has(task.runId)) {
      runner.counts.dropped += 1;
      afterLease?.();
      return;
    }

    const controller = new AbortController();
    const handle: ActiveRun = { task, controller, source: task.source, started: false };
    this.active.set(task.runId, handle);

    const runSignal = AbortSignal.any([controller.signal, this.runController.signal]);
    const heartbeat = this.startHeartbeat(runner, intake, task, controller, log);

    let issueLeaseHeld = false;
    let worktreeLeaseHeld = false;
    let worktreeResource: string | null = null;
    let slotAcquired = false;
    let instanceSlotAcquired = false;
    let finished = false;

    const issueRef = this.issueRefFor(runner.instance, task);
    try {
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

      if (runner.instanceGate) {
        instanceSlotAcquired = await runner.instanceGate.acquire(runSignal);
        if (!instanceSlotAcquired) {
          runner.counts.dropped += 1;
          log.info('shutting down before start; releasing claim', {});
          await this.releaseClaim(runner, intake, task, issueRef, 'shutting down');
          return;
        }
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
        workspace = await this.ensureWorkspace(instanceRunner, task, issueRef, identifier);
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
        await this.finishTask(instanceRunner, runner, intake, task, run, outcome, null, log);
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
        await this.finishTask(instanceRunner, runner, intake, task, run, outcome, workspace, log);
        return;
      }
      worktreeLeaseHeld = true;

      // A previous attempt on this run id may have left its result file in
      // the reused worktree; without this deletion a redelivered attempt
      // would report the stale file as its own success.
      await removeResultFile(workspace.path, path.join(workspace.path, resultFilePath(task.runId))).catch(() => {});

      handle.started = true;
      runner.counts.started += 1;
      this.ledger.updateRun(run.id, {
        status: 'running',
        startedAt: this.now(),
        workspacePath: workspace.path,
        branch: workspace.branch,
      });
      log.info('run started', { branch: workspace.branch, base: workspace.base, path: workspace.path });

      const backend = await this.selectBackend(instanceRunner, runner, issueRef);
      // The Orca backend embeds `task.prompt` in the worker spec, so the
      // handoff pack must be folded into the prompt here (the ACP backend
      // builds its own from the handoff provider).
      const effectiveTask =
        runner.instance.execution.provider === 'orca'
          ? { ...task, prompt: await this.buildOrcaPrompt(instanceRunner, task, issueRef, workspace) }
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
        // Redacted first: a key must not be cut in half. The board comments all of it.
        const text = error instanceof Error ? error.message : String(error);
        const message = (redactValue(text, this.secrets) as string).slice(0, 2_000);
        if (!runSignal.aborted) log.error('backend run failed', { error });
        outcome = {
          status: runSignal.aborted ? 'canceled' : 'failed',
          summary: message,
          checks: [],
          prs: [],
          commits: [],
          error: message,
        };
      }

      // Ahead of everything that stores, cuts or hands it on: the agent holds its key, and the
      // ledger row ends up in the prompt of the next agent on this issue.
      // Field by field: a config value can be a word like "error" or "success", which must not
      // rewrite a key or the status.
      const clean = <T>(value: T): T => redactValue(value, this.secrets) as T;
      outcome = {
        ...outcome,
        summary: clean(outcome.summary),
        checks: outcome.checks.map((check) => ({ ...check, name: clean(check.name), detail: clean(check.detail) })),
        prs: outcome.prs.map((pr) => ({ ...pr, url: clean(pr.url), title: clean(pr.title) })),
        commits: clean(outcome.commits),
        ...(outcome.error === undefined ? {} : { error: clean(outcome.error) }),
      };

      // An aborted run is canceled whatever the backend reported, and is never pushed.
      if (runSignal.aborted) {
        outcome = { ...outcome, status: 'canceled' };
        log.info('run canceled', {});
      }

      // Push per policy; a failed push never fails the run.
      const pushed: { pushed: boolean; error?: string } = runSignal.aborted
        ? { pushed: false }
        : await this.pushWorkspace(instanceRunner, workspace, outcome.status);
      if (pushed.error) log.warn('push failed', { branch: workspace.branch, error: pushed.error });
      else if (pushed.pushed) log.info('branch pushed', { branch: workspace.branch });
      workspace = { ...workspace, pushed: pushed.pushed };

      await this.finishTask(instanceRunner, runner, intake, task, run, outcome, workspace, log);
      finished = true;
    } catch (error) {
      // A crash between the run's start and its report must not strand the
      // row in `running` holding the issue lease: finish it as failed (or
      // canceled when we are shutting down) so the next pass can retry.
      if (!finished && handle.started) {
        const message = error instanceof Error ? error.message : String(error);
        log.error('task processing crashed; failing the run', { error: message });
        const outcome: RunOutcome = {
          status: runSignal.aborted ? 'canceled' : 'failed',
          summary: `runner error: ${message}`,
          checks: [],
          prs: [],
          commits: [],
          error: message,
        };
        const row = this.ledger.getRun(task.runId);
        if (row !== null) {
          await this.finishTask(instanceRunner, runner, intake, task, row, outcome, null, log).catch(() => {});
        }
      } else {
        // Before the run started there is nothing to reconcile; keep the
        // failure visible instead of silently swallowing it.
        log.error('task processing failed before the run started', { error });
        // Drop the claim so the next scan or redelivery can take the issue again.
        await this.releaseClaim(runner, intake, task, issueRef, 'runner error').catch((releaseError: unknown) => {
          log.error('claim release failed', { error: releaseError });
        });
      }
    } finally {
      heartbeat.stop();
      this.active.delete(task.runId);
      if (worktreeLeaseHeld && worktreeResource) {
        this.ledger.releaseLease(worktreeResource, task.runId);
      }
      if (slotAcquired) runner.gate.release();
      if (instanceSlotAcquired && runner.instanceGate) runner.instanceGate.release();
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

  private ensureRunRow(runner: AgentRunner, task: RunTask, issueRef: string): RunRecord {
    const existing = this.ledger.getRun(task.runId);
    if (existing === null) {
      return this.ledger.createRun({
        id: task.runId,
        issueRef,
        source: task.source,
        trigger: task.trigger,
        agent: runner.agentName,
        attempt: task.attempt ?? this.ledger.countRunsFor(issueRef) + 1,
        status: 'pending',
      });
    }
    // The board's pre-created claim row, or a live attempt of this id: reuse it
    // untouched, so its cancel request and recorded error survive.
    if (existing.status === 'pending' || existing.status === 'running') return existing;
    // A settled row redelivered is a fresh attempt; a cancel on the old one does not carry over.
    return this.ledger.updateRun(task.runId, { status: 'pending', cancelRequested: false })!;
  }

  private async acquireIssueLease(
    runner: AgentRunner,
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
      statusPorcelain(workspace.path, { signal: this.runController.signal }).catch(() => ''),
      headSha(workspace.path, { signal: this.runController.signal }).catch(() => null),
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
      const comments = await runner.client.commentsForIssue(issueId, runner.instance.project, { signal: this.runController.signal });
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

  private async selectBackend(instanceRunner: InstanceRunner, runner: AgentRunner, issueRef: string): Promise<Backend> {
    const instance = runner.instance;
    const agent = runner.agent;
    if (instance.execution.provider === 'orca') {
      return new OrcaBackend({
        agent: agent.preset,
        orcaAgent: agent.orcaAgent ?? null,
        model: agent.model,
        effort: agent.effort,
        stateDir: this.stateDir,
        timeoutMs: instance.execution.timeoutMs,
        logger: runner.logger,
        pollIntervalMs: 250,
        cli: this.orcaCliOptions(),
      });
    }
    return new AcpBackend({
      agent,
      permissions: instance.permissions,
      timeoutMs: instance.execution.timeoutMs,
      ...(agent.apiKey === undefined ? {} : { server: { url: instance.url, apiKey: agent.apiKey } }),
      logger: runner.logger,
      // Prior ledger runs AND the issue's server-side comments feed the
      // handoff pack, so a fresh machine still sees prior summaries.
      handoff: ledgerHandoff(this.ledger, issueRef, (task) =>
        this.fetchHandoffComments(instanceRunner, task),
      ),
    });
  }

  private priorSession(runner: AgentRunner, task: RunTask, issueRef: string): string | null {
    // Chat resolved the session for this thread — including a refusal
    // (null, a stored session that belongs to another agent). That answer
    // is final; falling back to the stored row would resume the session
    // chat just refused.
    if (task.chat) return task.chat.sessionId;
    if (task.issue) return runner.sessions.issueSession(issueRef, runner.agentName);
    return null;
  }

  private onEvent(
    runner: AgentRunner,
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
    // Everything goes through WorkspaceManager.push: it applies the same
    // no-force push for git and Orca-managed worktrees alike. A failed push
    // is returned as `error`, never thrown.
    if (runner.instance.workspace.push === 'on-success' && status !== 'success') return { pushed: false };
    const result = await runner.workspaceManager.push(workspace);
    return { pushed: result.pushed, ...(result.error ? { error: result.error } : {}) };
  }

  private async finishTask(
    instanceRunner: InstanceRunner,
    runner: AgentRunner,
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
          if (await Bun.file(candidate).exists()) resultPath = resultFilePath(task.runId);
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
    await this.postWorklog(instanceRunner, runner, task, outcome.status, finalRow?.startedAt ?? null, endedAt, log);

    await intake.release?.(task).catch(() => {});
    const issueRef = this.issueRefFor(runner.instance, task);
    this.ledger.releaseLease(`issue:${issueRef}`, task.runId);
    log.debug('leases released', { issueRef });
  }

  private async releaseClaim(
    runner: AgentRunner,
    intake: Intake,
    task: RunTask,
    issueRef: string,
    reason: string,
  ): Promise<void> {
    // Only this claim's own pending row is touched; a live attempt under the same id keeps its row.
    const pending = this.ledger.getRun(task.runId)?.status === 'pending';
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
      if (pending) {
        this.ledger.updateRun(task.runId, { status: 'failed', endedAt: this.now(), error: reason });
      }
    } else if (task.source === 'board') {
      // Never mark a dropped board claim canceled: dedupe would skip the
      // issue forever. Delete the pending row and undo the claim's hash.
      if (pending) {
        this.ledger.deleteRun(task.runId);
        await intake.unclaim?.(task).catch(() => {});
      }
    } else {
      // Queue: the server redelivers after its timeout, so the pending row must not count as an attempt.
      if (pending) this.ledger.deleteRun(task.runId);
      runner.logger.debug('dropping queue claim', { runId: task.runId, reason });
    }
    await intake.release?.(task).catch(() => {});
    this.ledger.releaseLease(`issue:${issueRef}`, task.runId);
  }

  // --- worklog ---------------------------------------------------------------

  /**
   * Post one worklog entry for a finished issue-bound run (queue or board;
   * chat never posts). The run's agent queue key is used for queue runs and
   * the board/personal key for board runs; a 401/403 tries the other
   * configured key once. Any failure is logged and swallowed — it can never
   * fail the run.
   */
  private async postWorklog(
    instanceRunner: InstanceRunner,
    runner: AgentRunner,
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
      // The note travels to the server: name the run the server knows.
      runId: task.serverId ?? task.runId,
      agent: runner.agentName,
      status,
      startedAt,
      endedAt,
    });
    const primary = task.source === 'queue' ? runner.agent.apiKey : instanceRunner.boardKey;
    const fallback = task.source === 'queue' ? instanceRunner.boardKey : runner.agent.apiKey;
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
    runner: AgentRunner,
    issueId: number,
    entry: { minutes: number; spentOn: string; note: string },
    apiKey: string,
  ): Promise<void> {
    const client = this.worklogClient(runner, apiKey);
    await client.post(`/issues/${encodeURIComponent(String(issueId))}/worklogs`, entry, { signal: this.runController.signal });
  }

  private worklogClient(runner: AgentRunner, apiKey: string): TrackerClient {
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
    runner: AgentRunner,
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
