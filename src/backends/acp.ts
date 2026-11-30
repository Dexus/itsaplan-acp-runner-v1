import path from 'node:path';
import type { AgentConfig, PermissionsConfig } from '../config/schema.js';
import { defaultAgent, defaultPermissions } from '../config/schema.js';
import type { Ledger } from '../ledger/db.js';
import type { RunRecord } from '../ledger/types.js';
import { readResultFile } from '../report/result.js';
import type { ResultFile } from '../report/types.js';
import { connectAcp, type HttpMcpServer } from '../acp/connection.js';
import { resolvePreset, type AcpPreset } from '../acp/presets.js';
import { createPermissionHandler } from '../acp/permissions.js';
import { buildHandoff, resultFilePath, type HandoffComment, type HandoffRun } from '../workspace/handoff.js';
import { commitsBetween } from '../workspace/git.js';
import { readWorkspaceStatus, type WorkspaceDetails, type WorkspaceStatus } from '../workspace/worktree.js';
import { silentLogger, type Logger } from '../util/log.js';
import type { Backend, BackendRunInput, RunOutcome, RunStatus, RunTask, Workspace } from './types.js';

export interface AcpBackendOptions {
  /** Agent config (preset/command/args/env); defaults to the claude preset. */
  agent?: AgentConfig;
  /** Permission policy; defaults to workspace mode. */
  permissions?: PermissionsConfig;
  /** Prompt timeout in ms; undefined disables the timeout. */
  timeoutMs?: number;
  logger?: Logger;
  /** Resolved preset; resolved from `agent` when omitted. */
  preset?: AcpPreset;
  /** The instance and the agent's key on it, for the MCP server and the run variables. */
  server?: PlanServer;
  /** Grace between session/cancel and SIGKILL (default 5s). */
  cancelGraceMs?: number;
  /** Supplies the ledger context for the handoff pack. */
  handoff?: AcpHandoffProvider;
}

export interface PlanServer {
  url: string;
  apiKey: string;
}

/** What the official runner sets, so that a command or an MCP config written for it works here. */
function taskEnvironment(task: RunTask, server: PlanServer, timeoutMs: number | undefined): Record<string, string> {
  return {
    ITSAPLAN_URL: server.url,
    ITSAPLAN_API_KEY: server.apiKey,
    ITSAPLAN_TRIGGER: task.trigger,
    ITSAPLAN_SYSTEM_PROMPT: task.systemPrompt ?? '',
    ...(timeoutMs === undefined ? {} : { ITSAPLAN_TIMEOUT_MS: String(timeoutMs) }),
    ...(task.chat
      ? {
          ITSAPLAN_THREAD_ID: task.chat.threadId,
          ITSAPLAN_MESSAGE_ID: task.serverId ?? '',
          ITSAPLAN_SESSION_ID: task.chat.sessionId ?? '',
        }
      : {
          ITSAPLAN_RUN_ID: task.serverId ?? '',
          ITSAPLAN_ISSUE: task.issue?.identifier ?? '',
          ITSAPLAN_ISSUE_ID: String(task.issue?.id ?? ''),
        }),
  };
}

/** It's a Plan's MCP server for one run. A random name: nothing written into a worktree can pose as it. */
function planMcpServer(task: RunTask, server: PlanServer): HttpMcpServer {
  return {
    type: 'http',
    name: `itsaplan${crypto.randomUUID().slice(0, 8)}`,
    url: `${server.url.replace(/\/+$/, '')}/mcp`,
    headers: [
      { name: 'Authorization', value: `Bearer ${server.apiKey}` },
      ...(task.source === 'queue' && task.serverId ? [{ name: 'X-Itsaplan-Run-Id', value: task.serverId }] : []),
    ],
  };
}

export interface AcpHandoffProvider {
  /** Last runs for the issue, newest first (max 5 are rendered). */
  priorRuns?: (task: BackendRunInput['task']) => HandoffRun[];
  /** Structured issue comments, oldest first; may fetch asynchronously. */
  comments?: (task: BackendRunInput['task']) => HandoffComment[] | Promise<HandoffComment[]>;
}

function toHandoffRun(run: RunRecord): HandoffRun {
  return {
    id: run.id,
    status: run.status,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    resultJson: run.resultJson,
    error: run.error,
  };
}

/**
 * Ledger-backed handoff provider. `priorRuns` come from the ledger; the
 * optional `comments` fetcher supplies the issue's server-side comments
 * (the scheduler passes the tracker client's).
 */
export function ledgerHandoff(
  ledger: Ledger,
  issueRef: string,
  comments?: (task: BackendRunInput['task']) => Promise<HandoffComment[]>,
): AcpHandoffProvider {
  return {
    priorRuns: () => ledger.listRuns({ issueRef, limit: 20 }).map(toHandoffRun),
    ...(comments ? { comments } : {}),
  };
}

function hasWorkspaceDetails(
  workspace: Workspace & Partial<WorkspaceDetails>,
): workspace is Workspace & WorkspaceDetails {
  return (
    typeof workspace.ahead === 'number' &&
    typeof workspace.behind === 'number' &&
    typeof workspace.dirty === 'boolean' &&
    Array.isArray(workspace.commits) &&
    Array.isArray(workspace.log) &&
    typeof workspace.statusPorcelain === 'string' &&
    typeof workspace.diffStat === 'string' &&
    (typeof workspace.head === 'string' || workspace.head === null) &&
    typeof workspace.reused === 'boolean'
  );
}

/**
 * Default execution backend: runs one prompt against an ACP agent inside the
 * issue's worktree, streams `session/update` as RunEvents, and reads the
 * agent-written result file. It never marks an issue complete and never
 * pushes; the scheduler owns both.
 */
export class AcpBackend implements Backend {
  readonly name = 'acp';
  readonly options: AcpBackendOptions;

  constructor(options: AcpBackendOptions = {}) {
    this.options = options;
  }

  async run(input: BackendRunInput): Promise<RunOutcome> {
    const logger = this.options.logger ?? silentLogger;
    const agent = this.options.agent ?? defaultAgent();
    const permissions = this.options.permissions ?? defaultPermissions();
    const preset = this.options.preset ?? (await resolvePreset(agent));
    logger.info('starting acp run', {
      runId: input.task.runId,
      agent: preset.preset,
      command: preset.command,
      workspace: input.workspace.path,
    });

    // Reuse the git snapshot `WorkspaceManager.ensure` already gathered for
    // handoff; only re-read git when the caller passed a bare `Workspace`.
    const workspace = input.workspace;
    const status: WorkspaceStatus = hasWorkspaceDetails(workspace)
      ? {
          path: workspace.path,
          branch: workspace.branch,
          base: workspace.base,
          ahead: workspace.ahead,
          behind: workspace.behind,
          dirty: workspace.dirty,
          commits: workspace.commits,
          log: workspace.log,
          statusPorcelain: workspace.statusPorcelain,
          diffStat: workspace.diffStat,
          head: workspace.head,
          reused: workspace.reused,
        }
      : await readWorkspaceStatus(workspace, { signal: input.signal });
    const task = input.task;
    const priorRuns = this.options.handoff?.priorRuns?.(task) ?? [];
    const comments = (await this.options.handoff?.comments?.(task)) ?? [];
    // The handoff pack embeds the task prompt and the result-file protocol. A chat
    // message is a conversation, not an issue: the server's text is all there is to say.
    const promptText = task.chat
      ? [task.systemPrompt, task.prompt].filter(Boolean).join('\n\n')
      : buildHandoff({ task, workspace: input.workspace, status, priorRuns, comments });

    // Only for what the server handed out: it alone asks for an answer through its tools.
    const server = task.source === 'queue' || task.source === 'chat' ? this.options.server : undefined;
    const mcpServer = server && planMcpServer(task, server);

    const permissionHandler = createPermissionHandler(permissions, input.workspace.path, {
      logger,
      signal: input.signal,
      mcpServer: mcpServer?.name,
    });

    const acp = await connectAcp(
      {
        command: preset.command,
        args: preset.args,
        cwd: input.workspace.path,
        env: { ...preset.env, ...agent.env, ...(server ? taskEnvironment(task, server, this.options.timeoutMs) : {}) },
        mcpServers: mcpServer ? [mcpServer] : [],
        loginHint: preset.loginCommand,
        logger,
        ...(this.options.cancelGraceMs === undefined ? {} : { cancelGraceMs: this.options.cancelGraceMs }),
      },
      {
        prompt: promptText,
        priorSessionId: input.priorSessionId ?? null,
        signal: input.signal,
        ...(this.options.timeoutMs === undefined ? {} : { timeoutMs: this.options.timeoutMs }),
        onEvent: input.onEvent,
        // Announce the session the moment it exists: the chat intake binds
        // the AG-UI stream to it from this hint, so even an early terminal
        // batch carries the session id instead of waiting for the result.
        onSession: (info) => {
          input.onEvent({ type: 'status', data: { sessionId: info.sessionId }, at: Date.now() });
        },
        permissions: permissionHandler,
      },
    );

    // An aborted run is canceled whatever stop reason the agent reported.
    if (acp.canceled || input.signal.aborted) {
      return {
        status: 'canceled',
        summary: 'run canceled before the agent finished',
        checks: [],
        prs: [],
        commits: [],
        sessionId: acp.sessionId,
      };
    }

    const resultPath = path.join(input.workspace.path, resultFilePath(task.runId));
    let resultFile: ResultFile | null = null;
    let resultError: string | null = null;
    try {
      resultFile = await readResultFile(resultPath, input.workspace.path);
    } catch (error) {
      // A missing or invalid result file is not an agent failure: the run
      // falls back to the stop reason below, and the status note records it.
      // (An `error` event here would surface as a terminal RUN_ERROR in the
      // AG-UI trace of a run that actually succeeded.)
      resultError = (error as Error).message;
    }

    const lastMessage = acp.lastMessage.trim();
    let runStatus: RunStatus;
    let summary: string;
    let error: string | undefined;

    if (resultFile !== null) {
      runStatus = resultFile.status;
      summary = resultFile.summary.length > 0 ? resultFile.summary : lastMessage || `agent stopped (${acp.stopReason})`;
      if (runStatus === 'failed') {
        error = summary;
      }
    } else {
      runStatus = acp.stopReason === 'end_turn' ? 'success' : 'failed';
      summary = lastMessage || `agent stopped (${acp.stopReason})`;
      if (runStatus === 'failed') {
        error = lastMessage || `agent stopped with reason ${acp.stopReason}`;
      }
      if (resultError !== null) {
        input.onEvent({ type: 'status', text: `no usable result file: ${resultError}`, at: Date.now() });
      }
    }

    let commits = resultFile?.commits ?? [];
    if (commits.length === 0) {
      try {
        commits = await commitsBetween(input.workspace.base, input.workspace.branch, input.workspace.path, { signal: input.signal });
      } catch {
        commits = [];
      }
    }

    return {
      status: runStatus,
      summary,
      checks: resultFile?.checks ?? [],
      prs: resultFile?.prs ?? [],
      commits,
      ...(error === undefined ? {} : { error }),
      sessionId: acp.sessionId,
    };
  }
}
