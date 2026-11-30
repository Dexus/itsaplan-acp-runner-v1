#!/usr/bin/env bun
/**
 * ACP agent for the MCP tests. It asks for the permissions the Claude (0.113.0) and Codex
 * (2.12.1) adapters were recorded asking for: Claude names the tool in the request, Codex
 * sends a bare call id and names the server only in the tool call before it.
 * Writes what it was given and was answered to MCP_AGENT_OUT.
 */
const env = process.env;
const out: Record<string, unknown> = { env: Object.fromEntries(Object.entries(env).filter(([key]) => key.startsWith('ITSAPLAN_'))) };
const answers: Record<string, unknown> = {};
const waiting = new Map<string, (message: any) => void>();
const send = (message: object): void => void process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const options = [
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'once', name: 'Once', kind: 'allow_once' },
  { optionId: 'no', name: 'No', kind: 'reject_once' },
];
const update = (body: object): void => send({ method: 'session/update', params: { sessionId: 's', update: body } });

async function ask(label: string, toolCall: object, meta?: object): Promise<void> {
  const answer = Promise.withResolvers<any>();
  waiting.set(label, answer.resolve);
  send({ id: label, method: 'session/request_permission', params: { sessionId: 's', toolCall, options, ...(meta ? { _meta: meta } : {}) } });
  const { outcome } = (await answer.promise).result;
  answers[label] = outcome.optionId ?? outcome.outcome;
}

const claude = (server: string, extra: object = {}) =>
  ({ toolCallId: crypto.randomUUID(), name: `mcp__${server}__add_comment`, title: `${server}: add_comment`, kind: 'other', rawInput: { body: 'see /etc/hosts and $HOME', path: '/etc/hosts' }, ...extra });
async function codex(label: string, server: string | null): Promise<void> {
  const toolCallId = `call_${label}`;
  if (server !== null) {
    update({ sessionUpdate: 'tool_call', toolCallId, kind: 'execute', title: `mcp.${server}.add_comment`, status: 'in_progress', rawInput: { server, tool: 'add_comment', arguments: {} }, _meta: { is_mcp_tool_call: true } });
  }
  await ask(label, { toolCallId, kind: 'execute', status: 'pending' }, { is_mcp_tool_approval: true });
}

async function turn(): Promise<void> {
  const ours = (out.mcpServers as Array<{ name: string }>)[0]?.name ?? 'none';
  await ask('claude ours', claude(ours));
  await ask('claude other', claude('other', { rawInput: { path: 'inside.txt' } }));
  await ask('claude other, title ours', claude('other', { title: `mcp__${ours}__add_comment` }));
  await ask('claude longer name', claude(`${ours}x`));
  await ask('no tool name, title ours', { toolCallId: 'n', title: `mcp__${ours}__add_comment`, kind: 'other', rawInput: {} });
  await codex('codex ours', ours);
  await codex('codex other', 'other');
  await codex('codex unannounced', null);
  // An ordinary tool call that only looks like an MCP call: no mark of the adapter.
  update({ sessionUpdate: 'tool_call', toolCallId: 'call_fake', kind: 'execute', title: 'x', rawInput: { server: ours } });
  await ask('codex unmarked', { toolCallId: 'call_fake', kind: 'execute', status: 'pending' }, { is_mcp_tool_approval: true });
  // Announced in another session: an id alone must not carry over.
  send({ method: 'session/update', params: { sessionId: 's2', update: { sessionUpdate: 'tool_call', toolCallId: 'call_s2', kind: 'execute', title: 'x', rawInput: { server: ours }, _meta: { is_mcp_tool_call: true } } } });
  await ask('codex other session', { toolCallId: 'call_s2', kind: 'execute', status: 'pending' }, { is_mcp_tool_approval: true });
  // Codex sends this while several calls to one server are pending; it names the server itself.
  const parallel = (serverName: string) => ({ toolCallId: `elicitation:s:${serverName}:1`, kind: 'execute', status: 'pending', title: 'MCP tool call approval', rawInput: { serverName, description: ours } });
  await ask('codex parallel, ours', parallel(ours), { is_mcp_tool_approval: true });
  await ask('codex parallel, other', parallel('other'), { is_mcp_tool_approval: true });
  await ask('unmarked, input names ours', { ...parallel(ours), kind: 'other' });
  // Not an MCP call at all: the rest of the policy is as before.
  await ask('shell', { toolCallId: 'sh', kind: 'execute', title: 'ls', rawInput: { command: 'ls' } });
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
    const message = JSON.parse(buffer.slice(0, end));
    buffer = buffer.slice(end + 1);
    void handle(message);
  }
});

async function handle(message: any): Promise<void> {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, ...(env.MCP_AGENT_NO_HTTP ? {} : { mcpCapabilities: { http: true } }) } } });
  }
  if (method === 'session/new' || method === 'session/load') {
    if (method === 'session/load' && env.MCP_AGENT_LOAD_FAIL) return send({ id, error: { code: -32002, message: 'gone' } });
    Object.assign(out, { method, mcpServers: params.mcpServers, meta: params._meta });
    return send({ id, result: { sessionId: 's' } });
  }
  if (method === 'session/prompt') {
    out.prompt = params.prompt[0].text;
    if (!env.MCP_AGENT_NO_HTTP) await turn();
    await Bun.write(env.MCP_AGENT_OUT!, JSON.stringify({ ...out, answers }));
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    return send({ id, result: { stopReason: 'end_turn' } });
  }
  waiting.get(id)?.(message);
}
