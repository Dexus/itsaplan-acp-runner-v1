// Compiled, the adapter would look for Codex in the current folder's node_modules and
// start it with its own executable: itself, without end.
if (!process.env.CODEX_PATH) {
  console.error('codex-acp: set CODEX_PATH to the codex binary');
  process.exit(1);
}
await import('./node_modules/@agentclientprotocol/codex-acp/dist/index.js');
