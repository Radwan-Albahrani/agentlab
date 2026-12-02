import { exitAs, main } from '../throttle-run.ts';

exitAs(await main(process.argv.slice(2)));
