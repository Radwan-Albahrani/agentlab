import { exitAs, main } from '../../features/throttle/agent-tools/index.ts';

exitAs(await main(process.argv.slice(2)));
