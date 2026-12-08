// How T3 records a worktree's use, for the cleanup of the host agent's worktrees. Only Accounts is meant to read T3's
// database: this stays outside the features, as the host's T3 port, until Accounts' runtime facade takes it over.
export { worktreeUse } from '@agentlab/t3/db/worktrees';
