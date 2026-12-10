// The alerts feature: the host's checks (memory, autoheal, services, the watchdog, storage) that raise notices, each
// incident's machine, and the hub's push of them to the admins' iPhones.
export { AlertsApplier } from './applier.service.ts';
export { AlertsService } from './service.ts';
export { HOST_AGENT } from './utils/alerts.ts';
export { BACKLOG_S, POLL as ALERTS_POLL } from './utils/notify.ts';
