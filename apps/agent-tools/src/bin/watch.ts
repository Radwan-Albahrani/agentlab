import { accountsWatch, main } from '../watch.ts';

process.exit(
  await main(
    process.argv.slice(2),
    accountsWatch(),
    (t) => process.stdout.write(t),
    (t) => process.stderr.write(t),
  ),
);
