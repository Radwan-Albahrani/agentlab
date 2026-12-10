// The agent's toolbox: its tools kept current, T3 moved onto new versions only while no chat runs, the browser MCP
// server started on first use, Docker on demand, cloned worktrees and the throttle's shim links. One service
// (service.ts); each program is a command of its own that dispatches to it.
export { ToolboxService } from './service.ts';
export { exec, SUPERVISOR, type Exec } from './utils/exec.ts';
