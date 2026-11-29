import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunEvent } from '../../src/backends/types.js';
import {
  connectAcp,
  type AcpPromptOutcome,
  type AcpSessionInfo,
} from '../../src/acp/connection.js';
import type { PermissionRequest } from '../../src/acp/permissions.js';
import type { RequestPermissionResponse } from '@agentclientprotocol/sdk';
import { makeTempDir } from '../fixtures/tmp-repo.js';

/** Path to the dependency-free fake ACP agent fixture. */
export const FAKE_AGENT = fileURLToPath(new URL('../fixtures/fake-acp-agent.mjs', import.meta.url));

/** The fake agent's session ids look like `fake-sess-<n>`. */
export const FAKE_SESSION_ID = /^fake-sess-\d+$/;

export async function tempWorkspace(prefix = 'itsaplan-acp-'): Promise<string> {
  return makeTempDir(prefix);
}

export interface FakeRunOptions {
  cwd: string;
  mode?: string;
  prompt?: string;
  priorSessionId?: string | null;
  timeoutMs?: number;
  env?: Record<string, string>;
  signal?: AbortSignal;
  loginHint?: string | null;
  cancelGraceMs?: number;
  onSession?: (info: AcpSessionInfo) => void;
  onEvent?: (event: RunEvent) => void;
  permissions?: (request: PermissionRequest) => Promise<RequestPermissionResponse>;
}

export interface FakeRunResult {
  outcome?: AcpPromptOutcome;
  error?: Error;
  events: RunEvent[];
}

/** Run one prompt against the fake agent through the real connection driver. */
export async function runFakeAgent(options: FakeRunOptions): Promise<FakeRunResult> {
  const events: RunEvent[] = [];
  try {
    const outcome = await connectAcp(
      {
        command: process.execPath,
        args: [FAKE_AGENT],
        cwd: options.cwd,
        env: {
          ...(options.env ?? {}),
          ...(options.mode === undefined ? {} : { FAKE_ACP_MODE: options.mode }),
        },
        ...(options.loginHint === undefined ? {} : { loginHint: options.loginHint }),
        ...(options.cancelGraceMs === undefined ? {} : { cancelGraceMs: options.cancelGraceMs }),
      },
      {
        prompt: options.prompt ?? '# Agent handoff — APP-1\n\n- Run: `run_test`\n\nDo the work.',
        priorSessionId: options.priorSessionId ?? null,
        signal: options.signal ?? new AbortController().signal,
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        onEvent: (event) => {
          events.push(event);
          options.onEvent?.(event);
        },
        ...(options.onSession === undefined ? {} : { onSession: options.onSession }),
        ...(options.permissions === undefined ? {} : { permissions: options.permissions }),
      },
    );
    return { outcome, events };
  } catch (error) {
    return { error: error as Error, events };
  }
}

/** Read the request log the fake agent appends to when FAKE_ACP_LOG is set. */
export async function readRequestLog(file: string): Promise<Array<Record<string, unknown>>> {
  try {
    const text = await fs.readFile(file, 'utf8');
    return text
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

export function resultFileEvent(events: RunEvent[]): RunEvent | undefined {
  return events.find((event) => event.type === 'message' && 'text' in event && event.text.includes('ITSAPLAN_RESULT'));
}

export type TextEvent = Extract<RunEvent, { text: string }>;

export function joinedMessages(events: RunEvent[]): string {
  return events
    .filter((event): event is TextEvent => event.type === 'message' || event.type === 'thought')
    .map((event) => event.text)
    .join('');
}

export function pathIn(dir: string, ...segments: string[]): string {
  return path.join(dir, ...segments);
}
