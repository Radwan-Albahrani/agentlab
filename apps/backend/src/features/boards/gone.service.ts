// A port: what boards need of the features that keep things of a board outside its own tables (the runs people asked of
// companions on its issues, its files, its Linear key), told when it is deleted. Those features provide it.
import { Context, Layer, type Effect } from 'effect';

interface Api {
  // the mention runs on the board's issues, which no foreign key removes; made inside the deleting transaction
  readonly dropMentions: (board: string) => Effect.Effect<void>;
  // what the board keeps outside docket.db, once it is gone
  readonly forget: (board: string) => Effect.Effect<void>;
}

export class BoardsGoneService extends Context.Service<BoardsGoneService, Api>()('agentlab/boards/BoardsGoneService') {
  static readonly make = (api: Api): Api => api;

  static readonly layer = (api: Api): Layer.Layer<BoardsGoneService> => Layer.succeed(this, this.make(api));
}
