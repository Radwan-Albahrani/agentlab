// The deploys feature: the changes an admin asks of the machine (add, resize or remove an agent, disk sizes, the short
// address, deploy a stack). The hub's side validates them and queues each as a host job; the host's side runs the
// job's agentctl command in a transient systemd unit with a memory cap and keeps its log.
export { DeploysApplier } from './applier.service.ts';
export { DEPLOYS_ROUTES } from './controller.ts';
export { DeploysService } from './service.ts';
export { accessSetup } from './utils/page.ts';
export { command } from './utils/manage.ts';
export {
  agentctlEnv,
  agentctlRun,
  AGENTCTL_LIMITS,
  DETAIL_LINES,
  jsonReply,
  logPath,
  logTail,
  LOST_AFTER_S,
  summary,
  unitName,
  UnitRun,
  writeLog,
  type Ended,
} from './utils/units.ts';
