// Compiled, the adapter has no CLI of its own and would look for one in node_modules.
if (!process.env.CLAUDE_CODE_EXECUTABLE) {
  console.error('claude-agent-acp: set CLAUDE_CODE_EXECUTABLE to the claude binary');
  process.exit(1);
}
await import('./node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js');
