import { Command, defaults, run } from '../companion/command.ts';
import { accountsRecords } from '../companion/records.ts';

process.exit(
  await run(new Command(defaults(accountsRecords())), process.argv.slice(2), (t) => process.stderr.write(t)),
);
