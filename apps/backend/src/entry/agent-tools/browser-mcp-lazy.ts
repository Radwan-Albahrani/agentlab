import { defaults, LazyServer } from '../../features/toolbox/index.ts';

await new LazyServer(defaults()).serve();
process.exit(0);
