import { Effect } from 'effect';
import { ToolboxService } from '@/features/toolbox/index.ts';

const toolbox = Effect.flatMap(Effect.service(ToolboxService), (t) => t.browser);
await Effect.runPromise(toolbox.pipe(Effect.provide(ToolboxService.layer)));
process.exit(0);
