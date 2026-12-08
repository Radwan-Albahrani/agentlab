import { Command, defaults, run } from '../../agent-tools/companion/command.ts';
import { accountsRecords } from '../../agent-tools/companion/records.ts';

process.exit(
  await run(new Command(defaults(accountsRecords())), process.argv.slice(2), (t) => process.stderr.write(t)),
);
