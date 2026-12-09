// The people feature: the cluster's people, with their handles and names in Docket and as the owners of hub.db's rows.
export { PeopleController } from './controller.ts';
export { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
export { RowOwnersRepository, type RowOwnersStore } from './owners.repository.ts';
export { PeopleRepository, type PersonRow } from './repository.ts';
export { imports, rowOwners } from './schema.ts';
export { People, type PeopleApi } from './service.ts';
export { peopleOf } from './utils/cluster.ts';
export { ensurePerson } from './utils/owners.ts';
export { people } from './docket.schema.ts';
