// The people feature: the cluster's people, with their handles and names in Docket and as the owners of hub.db's rows.
import { Layer } from 'effect';
import { PeopleController } from './controller.ts';
import { PeopleService } from './service.ts';

// Docket's side: the people, their handles and their route. It needs the Docket service and the database.
export const PeopleLayer = Layer.mergeAll(PeopleService.layer, PeopleController.layer);

export { PeopleController } from './controller.ts';
export { BadHandle, HandleTaken, NotInCluster, type HandleRefused } from './errors.ts';
export { PeopleOwnersRepository } from './owners.repository.ts';
export { PeopleRepository, type PersonRow } from './repository.ts';
export { imports, rowOwners } from './schema.ts';
export { PeopleService } from './service.ts';
export { peopleOf } from './utils/cluster.ts';
export { people } from './docket.schema.ts';
