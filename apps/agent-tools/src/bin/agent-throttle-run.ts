import { exitAs, main } from '../features/throttle/index.ts';

exitAs(await main(process.argv.slice(2)));
