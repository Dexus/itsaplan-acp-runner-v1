import { describe, expect, it } from 'bun:test';
import { thrown } from '../fixtures/assertions.js';
import { mapSessionUpdate, SessionUpdateQueue } from '../../src/acp/updates.js';

describe('mapSessionUpdate', () => {
  it('maps agent_message_chunk to a message event', () => {
    const event = mapSessionUpdate(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello ' } },
      1_000,
    );
    expect(event).toEqual({ type: 'message', text: 'hello ', at: 1_000 });
  });

  it('maps agent_thought_chunk to a thought event', () => {
    const event = mapSessionUpdate(
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
      2_000,
    );
    expect(event).toEqual({ type: 'thought', text: 'thinking', at: 2_000 });
  });

  it('maps tool_call preserving id, title, status, and raw data', () => {
    const raw = {
      sessionUpdate: 'tool_call',
      toolCallId: 'tool-1',
      title: 'Bash command: echo hi',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'echo hi' },
    };
    const event = mapSessionUpdate(raw, 3_000);
    expect(event.type).toBe('tool_call');
    if (event.type !== 'tool_call') throw new Error('unreachable');
    expect(event.toolCallId).toBe('tool-1');
    expect(event.title).toBe('Bash command: echo hi');
    expect(event.status).toBe('pending');
    expect(event.data).toBe(raw);
    expect(event.at).toBe(3_000);
  });

  it('maps tool_call_update to a tool_result event', () => {
    const event = mapSessionUpdate(
      { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', status: 'completed', rawOutput: 'hi\n' },
      4_000,
    );
    expect(event.type).toBe('tool_result');
    if (event.type !== 'tool_result') throw new Error('unreachable');
    expect(event.toolCallId).toBe('tool-1');
    expect(event.status).toBe('completed');
  });

  it('maps plan and usage_update to their own event types', () => {
    const plan = mapSessionUpdate(
      { sessionUpdate: 'plan', entries: [{ content: 'step', priority: 'high', status: 'pending' }] },
      5_000,
    );
    expect(plan.type).toBe('plan');
    const usage = mapSessionUpdate({ sessionUpdate: 'usage_update', used: 10, size: 100 }, 6_000);
    expect(usage.type).toBe('usage');
  });

  it('maps unknown variants to a status event carrying the raw update', () => {
    const raw = { sessionUpdate: 'compaction_update', whatever: true };
    const event = mapSessionUpdate(raw, 7_000);
    expect(event).toEqual({ type: 'status', data: raw, text: 'compaction_update', at: 7_000 });
  });

  it('maps malformed payloads to status without throwing', () => {
    const event = mapSessionUpdate('nonsense', 8_000);
    expect(event.type).toBe('status');
  });
});

describe('SessionUpdateQueue', () => {
  it('applies per-session work in arrival order', async () => {
    const queue = new SessionUpdateQueue();
    const order: string[] = [];
    const slow = (value: string, ms: number): (() => Promise<void>) => async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, ms);
      });
      order.push(value);
    };

    await Promise.all([
      queue.enqueue('s1', slow('a', 30)),
      queue.enqueue('s1', slow('b', 1)),
      queue.enqueue('s1', slow('c', 1)),
      queue.enqueue('s2', slow('x', 1)),
    ]);
    expect(order).toEqual(['x', 'a', 'b', 'c']);
  });

  it('keeps chaining after a failure', async () => {
    const queue = new SessionUpdateQueue();
    const seen: string[] = [];
    const failing = async (): Promise<void> => {
      throw new Error('boom');
    };
    const next = queue.enqueue('s', failing);
    expect(await thrown(next)).toThrow('boom');
    await queue.enqueue('s', () => {
      seen.push('after');
    });
    expect(seen).toEqual(['after']);
  });

  it('drains per session', async () => {
    const queue = new SessionUpdateQueue();
    const seen: string[] = [];
    queue.enqueue('a', async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 10);
      });
      seen.push('a1');
    });
    queue.enqueue('b', () => {
      seen.push('b1');
    });
    await queue.drain('a');
    expect(seen).toContain('a1');
  });
});
