// The stacks feature: the stacks and containers the hub shows. The host's side watches them (containers.json, written
// once by the watcher and read through containersOf) and joins the networks a recreation lost; the hub's side lists the
// rendered compose files and shows each stack's containers and compose file (their grouping by agent is
// src/core/utils/stacks.ts, which the other screens read the same way).
export { StacksApplier } from './applier.service.ts';
export { STACKS_ROUTES } from './controller.ts';
export { StacksRepository } from './repository.ts';
export { StacksService, type StacksApi } from './service.ts';
export { agentContainer } from './utils/container.ts';
export { containersOf } from './utils/containers.ts';
export { applyFix, labels, snapshot, stacks } from './utils/inventory.ts';
export { knownContainer } from './utils/known.ts';
export type { Stack } from './utils/rendered.ts';
