// The people feature: the cluster's people with their handles and names.
export { PeopleController } from './controller.ts';
export { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
export { PeopleRepository, type PersonRow } from './repository.ts';
export { People, type PeopleApi } from './service.ts';
