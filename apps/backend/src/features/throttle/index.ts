// The heavy-job throttle: agents' installs, builds and test runs wait for room before they start. The host's broker
// (service.ts) admits them and learns each one's peak memory (peaks.json); the agent's end (run.service.ts) is the
// command `agent-throttle-run` the shims send them to. Both ends speak the spool handshake of utils/spool.ts.
export { ThrottleService } from './service.ts';
export { ThrottleRunService, type Outcome } from './run.service.ts';
export { exitAs } from './utils/throttle-run.ts';
