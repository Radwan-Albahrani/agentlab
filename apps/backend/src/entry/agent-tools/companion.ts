import { accountsRecords, Command, defaults, run } from '../../features/companions/index.ts';

process.exit(
  await run(new Command(defaults(accountsRecords())), process.argv.slice(2), (t) => process.stderr.write(t)),
);
