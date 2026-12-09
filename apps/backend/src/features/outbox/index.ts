// The outbox feature: everything that goes to the owner or out for an agent. What an agent may hand over (gate.ts: the
// item types and "to" words, which files may leave), its items checked and recorded and delivered as jobs
// (utils/outbox.ts, jobs.ts), the folders they are read from (OutboxRepository, OutboxService), and where a message to the
// owner goes (notices: the policy picks the app).
export * as gate from './utils/gate.ts';
export { useHost as useOutboxHost, type Host as OutboxHost } from './utils/host.ts';
export { DeliverData, OUTBOX_QUEUE, deliverId, deliverJob } from './jobs.ts';
export { OutboxRepository } from './repository.ts';
export { OutboxService } from './service.ts';
export * as notices from './utils/notices.ts';
export * as outbox from './utils/outbox.ts';
