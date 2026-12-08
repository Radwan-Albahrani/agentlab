import { CHANNELS, main, relay } from '../../agent-tools/docket-mcp.ts';

await main(undefined, undefined, undefined, (line, thread) => relay(line, thread, CHANNELS));
