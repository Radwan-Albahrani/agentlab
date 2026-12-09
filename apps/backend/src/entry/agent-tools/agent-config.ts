import { main } from '../../features/agent-settings/index.ts';
import { names } from '../../features/companions/index.ts';

process.exit(main(process.argv.slice(2), names));
