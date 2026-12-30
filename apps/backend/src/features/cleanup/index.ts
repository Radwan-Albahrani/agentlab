// The cleanup: what finished or abandoned work leaves behind, removed when it is marked or provably throwaway. The
// host's runner (service.ts) tidies every agent, the host's leftovers and the disks and keeps its history in
// cleanup.json; the agent's runner (orphans.service.ts) stops idle orphan processes inside one agent.
import { Layer } from 'effect';
import { StacksInventoryService } from '@/features/stacks/index.ts';
import { StorageDisksService } from '@/features/storage/index.ts';
import { CleanupCachesService } from './caches.service.ts';
import { CleanupChatsService } from './chats.service.ts';
import { CleanupCopiesService } from './copies.service.ts';
import { CleanupDedupeService } from './dedupe.service.ts';
import { CleanupHostagentService } from './hostagent.service.ts';
import { CleanupHubController } from './hub.controller.ts';
import { CleanupLeftoversService } from './leftovers.service.ts';
import { CleanupLogService } from './log.service.ts';
import { CleanupProcsService } from './procs.service.ts';
import { CleanupScanService } from './scan.service.ts';
import { CleanupScratchService } from './scratch.service.ts';
import { CleanupService } from './service.ts';
import { CleanupSessionsService } from './sessions.service.ts';
import { CleanupTidyService } from './tidy.service.ts';
import { CleanupWalkService } from './walk.service.ts';

const parts = Layer.mergeAll(
  CleanupTidyService.layer,
  CleanupHostagentService.layer,
  CleanupLeftoversService.layer,
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      Layer.mergeAll(CleanupScratchService.layer, CleanupCopiesService.layer).pipe(
        Layer.provideMerge(CleanupProcsService.layer),
      ),
      CleanupSessionsService.layer.pipe(Layer.provideMerge(CleanupScanService.layer)),
      CleanupCachesService.layer,
      CleanupChatsService.layer,
      CleanupDedupeService.layer,
      CleanupLogService.layer,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(CleanupWalkService.layer, StacksInventoryService.layer, StorageDisksService.layer)),
);

// The host's side, over the Host (HostContext): the cleanup, made of the parts above.
export const CleanupLayer = CleanupService.layer.pipe(Layer.provide(parts));

export { CleanupAgentJobs } from './agent.jobs.ts';
export { CleanupController } from './controller.ts';
export { CleanupService, type CleanupDone } from './service.ts';
export { CleanupOrphansService } from './orphans.service.ts';
export { CleanupRetentionController } from './retention.controller.ts';
export { cleanup } from './hub.page.ts';
export { CHECK_EVERY_MS, FOLLOW_EVERY_MS, JANITOR_EVERY_MS } from './utils/agent-jobs.ts';
export { CleanupHubController } from './hub.controller.ts';

// The hub's side: the Cleanup page's routes.
export const CleanupHubLayer = CleanupHubController.layer;
