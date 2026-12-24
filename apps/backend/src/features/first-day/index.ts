// The first day feature, the hub's side: the steps each person is through (hub.db) and Home's card. The agent's side of
// the repositories is features/repos.
import { Layer } from 'effect';
import { FirstDayController } from './controller.ts';
import { FirstDayRepository } from './repository.ts';
import { FirstDayService } from './service.ts';

// Over hub.db (it needs the database).
export const FirstDayLayer = FirstDayController.layer.pipe(
  Layer.provide(FirstDayService.layer),
  Layer.provide(FirstDayRepository.layer),
);

export { FirstDayController, FirstDayRepository, FirstDayService };
export { type Mark } from './repository.ts';
export { firstDaySteps } from './schema.ts';
export { type Reach } from './service.ts';
