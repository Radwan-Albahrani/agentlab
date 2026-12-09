// The docket-mcp feature: Docket's MCP server for the agent's chats (the Docket service's side), the loopback relay and
// registration of it in the agent's Claude Code and Codex (the Accounts app's side). The stdio relay Claude Code and Codex
// start is src/utils/stdio-relay.ts, shared with the channels tools.
export { RelayController, type ChannelsRelay, type Owners } from './controller.ts';
export { DEFS } from './mcp.ts';
export { DocketMcpService, type DocketMcpApi } from './service.ts';
export { INSTRUCTIONS } from './utils/instructions.ts';
export { ensureKey, register } from './utils/register.ts';
export { catalogue } from './utils/tool.ts';
