// The inbox feature: what needs the person (Home's Needs you), the rows they put off for later (the hub's side), and the
// notices Docket keeps for them (Docket's side, in docket.db).
import { Layer } from 'effect';
import { InboxController } from './controller.ts';
import { InboxDocketController } from './docket.controller.ts';
import { InboxInternalController } from './internal.controller.ts';
import { InboxNoticesController } from './notices.controller.ts';
import { InboxNoticesService } from './notices.service.ts';
import { InboxService } from './service.ts';

// The hub's side: the snoozes over hub.db (it needs the database and the hub's base).
export const InboxLayer = Layer.mergeAll(InboxService.layer, InboxController.layer);

// Docket's side: the notices over docket.db (it needs the database).
export const InboxNoticesLayer = Layer.mergeAll(InboxNoticesService.layer, InboxNoticesController.layer);

// The hub's side over Docket: its API forwarded, and the listener for its notices (they need the display's viewer).
export const InboxDocketLayer = Layer.mergeAll(InboxDocketController.layer, InboxInternalController.layer);

export {
  InboxDocketClient,
  type DocketApi,
  type DocketListeners,
  type DocketNeeds,
  type Forwarded,
} from './docket.client.ts';
export { InboxDocketController, type DocketForwardOptions } from './docket.controller.ts';
export { InboxInternalController } from './internal.controller.ts';
export { snoozedSeconds } from './utils/snoozed.ts';
export { notifyDocket } from './utils/docket.ts';
export { NoticeNotFound, WhichRow } from './errors.ts';
export { InboxController } from './controller.ts';
export { InboxNoticesController } from './notices.controller.ts';
export { InboxNoticesRepository, type NoticeRow } from './notices.repository.ts';
export { InboxNoticesService, type NewNoticeInput } from './notices.service.ts';
export { InboxRepository } from './repository.ts';
export { InboxRunsService } from './runs.service.ts';
export { snoozes } from './schema.ts';
export { InboxService, MAX_DAYS } from './service.ts';
export type { InboxApi } from './utils/api.ts';
export {
  count,
  needs,
  retryWords,
  secretNeeds,
  T3_WAIT_WARN_H,
  waiting,
  watchAsks,
  type Asking,
  type FailedJobs,
  type NeedItem,
  type NeedSources,
  type ShownDecision,
  type Tone,
} from './utils/needs.ts';
export { actorOf, excerptOf, noticeView, type NoticeKind } from './utils/notices.ts';
export { notices } from './docket.schema.ts';
