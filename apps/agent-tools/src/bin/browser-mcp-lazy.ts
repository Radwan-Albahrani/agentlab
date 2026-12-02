import { defaults, LazyServer } from '../browser-mcp-lazy.ts';

await new LazyServer(defaults()).serve();
process.exit(0);
