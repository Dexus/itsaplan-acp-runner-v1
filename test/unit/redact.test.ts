import { describe, expect, it } from 'bun:test';
import type { RunOutcome } from '../../src/backends/types.js';
import { redactOutcome, redactValue, StreamTextRedactor } from '../../src/util/redact.js';

function streamed(chunks: string[], secrets: string[]): string {
  const redactor = new StreamTextRedactor(secrets);
  return chunks.map((chunk) => redactor.feed(chunk)).join('') + redactor.flush();
}

describe('StreamTextRedactor', () => {
  it('does not garble text when a configured secret is split across chunks', () => {
    const output = streamed(['note token=SEC', 'RETVALUE123 done'], ['SECRETVALUE123']);
    expect(output).toBe('note token=[REDACTED] done');
  });

  it('holds back a generic token value split across chunks', () => {
    const output = streamed(['config token=ab', 'cdefgh-rest'], []);
    expect(output).toBe('config token=[REDACTED]');
    expect(output).not.toContain('cdefgh');
  });

  it('never sends a configured secret in pieces', () => {
    const secret = 'sk-live-abcdef123456';
    const output = streamed(['call with sk-live-', 'abcdef', '123456 ok'], [secret]);
    expect(output).toBe('call with [REDACTED] ok');
    expect(output).not.toContain('sk-live');
  });

  it('passes plain text through unchanged', () => {
    expect(streamed(['hello ', 'world'], ['sk-live-abcdef123456'])).toBe('hello world');
  });
});

describe('redactValue', () => {
  it('redacts object keys as well as values', () => {
    const secret = 'sk-live-abcdef123456';
    const out = redactValue({ [secret]: { nested: secret } }, [secret]);
    expect(JSON.stringify(out)).not.toContain(secret);
  });

  it('survives a cyclic object', () => {
    const node: Record<string, unknown> = { name: 'loop' };
    node.self = node;
    const out = redactValue(node, ['sk-live-abcdef123456']) as Record<string, unknown>;
    expect(out.self).toBe('[Circular]');
    expect(JSON.stringify(out)).toContain('loop');
  });

  it('keeps shared (non-cyclic) references intact and converts bigint for JSON', () => {
    const shared = { a: 1 };
    const out = redactValue({ x: shared, y: shared, big: 10n }, []) as Record<string, unknown>;
    expect(out.x).toEqual({ a: 1 });
    expect(out.y).toEqual({ a: 1 });
    expect(() => JSON.stringify(out)).not.toThrow();
  });
});

describe('redactOutcome', () => {
  const outcome = (secret: string): RunOutcome => ({
    status: 'success',
    summary: `summary ${secret}`,
    checks: [{ name: `name ${secret}`, status: 'pass', detail: `detail ${secret}` }, { name: 'plain', status: 'fail' }],
    prs: [{ url: `https://example.com/${secret}`, title: `title ${secret}` }],
    commits: [`commit ${secret}`],
    error: `error ${secret}`,
    sessionId: `session-${secret}`,
  });

  it('redacts every text of an outcome and nothing that identifies it', () => {
    expect(redactOutcome(outcome('sekret-123'), ['sekret-123'])).toEqual({ ...outcome('[REDACTED]'), sessionId: 'session-sekret-123' });
  });

  it('leaves keys and statuses alone when a secret is one of their words', () => {
    const words = ['status', 'success', 'pass', 'fail', 'summary', 'checks', 'name', 'detail', 'prs', 'url', 'title', 'commits', 'error', 'sessionId'];
    const { status, checks, prs, commits } = redactOutcome(outcome('x'), words);
    expect(status).toBe('success');
    expect(checks.map((check) => check.status)).toEqual(['pass', 'fail']);
    expect(Object.keys(prs[0]!)).toEqual(['url', 'title']);
    expect(commits).toHaveLength(1);
  });
});
