// @agentlab/t3: the one way agentlab's services control T3 (start, message, nudge, stop, read a chat's turn, release
// its worktrees; pairing and sign-in in ./auth, the host's own calls in ./host), as Effects with typed failures and one
// evlog wide event per operation.
export { asHostAgent, inAgent, inContainer, type Cli } from './cli.ts';
export * from './client.ts';
export * from './ended.ts';
export * from './errors.ts';
export { type Model } from './models.ts';
export { chooseTiers, resetTiers } from './tiers.ts';
export { serverStarted } from './runtime.ts';
