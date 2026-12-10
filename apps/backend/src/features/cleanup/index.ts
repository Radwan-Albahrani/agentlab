// The cleanup: what finished or abandoned work leaves behind, removed when it is marked or provably throwaway. The
// host's runner (service.ts) tidies every agent, the host's leftovers and the disks and keeps its history in
// cleanup.json; the agent's runner (orphans.service.ts) stops idle orphan processes inside one agent.
export { CleanupService, type CleanupDone } from './service.ts';
export { cleanupLog } from './utils/log.ts';
export { OrphansService } from './orphans.service.ts';
export { cleanup } from './hub.page.ts';
