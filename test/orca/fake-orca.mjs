#!/usr/bin/env node
/**
 * Fake `orca` CLI for tests. Records every invocation (argv + stdin) to
 * $FAKE_ORCA_LOG as JSON lines and keeps state in $FAKE_ORCA_STATE.
 *
 * Behavior knobs (read at process start):
 *   FAKE_ORCA_STATUS      'broken' | 'garbage' | 'stopped' | unset (healthy)
 *   FAKE_ORCA_SUFFIX      '1' -> worktree create appends '-2' to the branch
 *   FAKE_ORCA_OUTCOME     'success' | 'failed' | 'hang' (default success)
 *   FAKE_ORCA_POLLS       worker-show calls before a terminal state (default 2)
 *   FAKE_ORCA_TRANSCRIPT  JSON array of transcript lines for worker-read
 *   FAKE_ORCA_ROOT        base directory for created worktrees
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const logFile = process.env.FAKE_ORCA_LOG;
const stateFile = process.env.FAKE_ORCA_STATE;
const statusMode = process.env.FAKE_ORCA_STATUS ?? '';
const suffixBranch = process.env.FAKE_ORCA_SUFFIX === '1';
const outcome = process.env.FAKE_ORCA_OUTCOME ?? 'success';
const pollsToSettle = Number(process.env.FAKE_ORCA_POLLS ?? 2);
const root = process.env.FAKE_ORCA_ROOT ?? '/tmp/fake-orca-worktrees';

function flagValue(name) {
  const index = argv.indexOf(name);
  if (index === -1 || index + 1 >= argv.length) return undefined;
  return argv[index + 1];
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      data += chunk;
    });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', () => resolve(data));
  });
}

let state = {};
if (stateFile && existsSync(stateFile)) {
  try {
    state = JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    state = {};
  }
}
state.worktrees ??= {};
state.dispatches ??= {};
state.tasks ??= {};
state.runSeq ??= 0;
state.taskSeq ??= 0;
state.dispatchSeq ??= 0;

function saveState() {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(state));
}

function emit(value, exitCode = 0) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
  process.exitCode = exitCode;
}

function emitError(code, message, exitCode = 1) {
  emit({ ok: false, error: { code, message } }, exitCode);
}

const stdin = await readStdin();
if (logFile) appendFileSync(logFile, `${JSON.stringify({ argv, stdin })}\n`);

try {
  const [group, sub] = argv;

  if (group === 'status') {
    if (statusMode === 'garbage') {
      process.stdout.write('definitely not json\n');
      process.exitCode = 0;
    } else if (statusMode === 'broken') {
      emitError('internal_error', 'fake orca is broken');
    } else {
      emit({
        ok: true,
        result: {
          target: { kind: 'local' },
          app: { running: statusMode !== 'stopped', pid: 4242 },
          runtime: { state: 'ready', appVersion: '1.4.282-fake' },
        },
      });
    }
  } else if (group === 'worktree' && sub === 'create' && argv.includes('--help')) {
    process.stdout.write(
      [
        'orca worktree create',
        '',
        'Usage: orca worktree create --name <name> [--repo <selector>] [--branch <name>] [--base-branch <ref>] [--no-parent] [--json]',
        '',
        'Options:',
        '  --no-parent            Force no parent lineage for unrelated work',
        '  --json                 Emit machine-readable JSON',
        '',
      ].join('\n') + '\n',
    );
  } else if (group === 'worktree' && sub === 'show') {
    const selector = flagValue('--worktree') ?? '';
    const branch = selector.startsWith('branch:') ? selector.slice('branch:'.length) : null;
    if (branch === null) {
      emitError('invalid_argument', `unsupported selector "${selector}"`);
    } else {
      const worktree = state.worktrees[branch];
      if (worktree) {
        emit({ ok: true, result: { worktree } });
      } else {
        emitError('selector_not_found', 'selector_not_found');
      }
    }
  } else if (group === 'worktree' && sub === 'create') {
    const name = flagValue('--name');
    const requestedBranch = flagValue('--branch');
    const base = flagValue('--base-branch');
    const repo = flagValue('--repo');
    if (!name || !requestedBranch) {
      emitError('invalid_argument', 'name and branch are required');
    } else {
      const actualBranch = suffixBranch ? `${requestedBranch}-2` : requestedBranch;
      const worktreePath = `${root}/${name}`;
      mkdirSync(worktreePath, { recursive: true });
      const worktree = {
        id: `repo-fake::${worktreePath}`,
        path: worktreePath,
        branch: `refs/heads/${actualBranch}`,
        baseRef: base ?? 'main',
        displayName: name,
        repoRequested: repo ?? null,
        usedNoParent: argv.includes('--no-parent'),
        requestedBranch,
      };
      state.worktrees[actualBranch] = worktree;
      emit({ ok: true, result: { worktree } });
    }
  } else if (group === 'orchestration' && sub === 'run-create') {
    const objective = flagValue('--objective') ?? '';
    state.runSeq += 1;
    const runId = `run_fake_${state.runSeq}`;
    emit({ ok: true, result: { runId, objective, state: 'open' } });
  } else if (group === 'orchestration' && sub === 'task-create') {
    state.taskSeq += 1;
    const taskId = `task_fake_${state.taskSeq}`;
    state.tasks[taskId] = {
      runId: flagValue('--run') ?? null,
      spec: stdin,
      taskTitle: flagValue('--task-title') ?? null,
      displayName: flagValue('--display-name') ?? null,
    };
    emit({ ok: true, result: { taskId, status: 'ready' } });
  } else if (group === 'orchestration' && sub === 'worker-start') {
    const dispatch = {
      taskId: flagValue('--task') ?? null,
      runId: flagValue('--run') ?? null,
      agent: flagValue('--agent') ?? null,
      worktree: flagValue('--worktree') ?? null,
      name: flagValue('--name') ?? null,
      model: flagValue('--model') ?? null,
      effort: flagValue('--effort') ?? null,
      timeoutMs: flagValue('--timeout-ms') ?? null,
      state: 'ready',
      shows: 0,
      stopped: false,
    };
    state.dispatchSeq += 1;
    const dispatchId = `ctx_fake_${state.dispatchSeq}`;
    state.dispatches[dispatchId] = dispatch;
    emit({ ok: true, result: { dispatchId, taskId: dispatch.taskId, runId: dispatch.runId, state: 'ready', stage: 'input_accepted' } });
  } else if (group === 'orchestration' && sub === 'worker-show') {
    const dispatchId = flagValue('--dispatch');
    const dispatch = dispatchId ? state.dispatches[dispatchId] : undefined;
    if (!dispatch) {
      emitError('dispatch_not_found', `no dispatch ${dispatchId}`);
    } else {
      dispatch.shows += 1;
      if (process.env.FAKE_ORCA_POLL_ERROR_ONCE === '1' && dispatch.shows === 1) {
        emitError('internal_error', 'transient poll failure');
      } else {
        dispatch.goodShows = (dispatch.goodShows ?? 0) + 1;
        let viewState = 'ready';
        if (dispatch.stopped) {
          viewState = 'stopped';
        } else if (outcome !== 'hang' && dispatch.goodShows >= pollsToSettle) {
          viewState = outcome === 'failed' ? 'failed' : 'succeeded';
          dispatch.state = viewState;
        }
        emit({
          ok: true,
          result: {
            dispatchId,
            taskId: dispatch.taskId,
            runId: dispatch.runId,
            state: viewState,
            stage: viewState === 'ready' ? 'input_accepted' : 'settled',
            liveness: viewState === 'ready' ? 'live' : 'exited',
            terminal: viewState === 'ready' ? 'active' : 'retained',
          },
        });
      }
    }
  } else if (group === 'orchestration' && sub === 'worker-read') {
    const dispatchId = flagValue('--dispatch');
    const dispatch = dispatchId ? state.dispatches[dispatchId] : undefined;
    if (!dispatch) {
      emitError('dispatch_not_found', `no dispatch ${dispatchId}`);
    } else {
      let tail = ['worker output line'];
      if (process.env.FAKE_ORCA_TRANSCRIPT) {
        try {
          const parsed = JSON.parse(process.env.FAKE_ORCA_TRANSCRIPT);
          if (Array.isArray(parsed)) tail = parsed.map((line) => String(line));
        } catch {
          // keep default tail
        }
      } else if (outcome === 'failed') {
        tail = ['⏺ Ran: pnpm test', '⎿ exit 1', 'worker blew up: boom'];
      } else {
        tail = ['⏺ Ran: pnpm build', '⎿ exit 0', 'worker finished its task'];
      }
      emit({
        ok: true,
        result: {
          dispatchId,
          source: 'transcript',
          terminal: { handle: `term_fake_${dispatchId}`, status: 'retained', tail },
          cursor: '1',
        },
      });
    }
  } else if (group === 'orchestration' && sub === 'worker-stop') {
    const dispatchId = flagValue('--dispatch');
    const dispatch = dispatchId ? state.dispatches[dispatchId] : undefined;
    if (!dispatch) {
      emitError('dispatch_not_found', `no dispatch ${dispatchId}`);
    } else {
      dispatch.stopped = true;
      dispatch.state = 'stopped';
      emit({
        ok: true,
        result: { dispatchId, state: 'stopped', liveness: 'exited', processAction: 'closed_agent_terminal' },
      });
    }
  } else {
    emitError('unimplemented_command', `fake orca cannot handle: ${argv.join(' ')}`);
  }
} finally {
  saveState();
}
