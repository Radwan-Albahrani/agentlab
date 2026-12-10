import { accountsWatch, Command } from '@/features/watches/index.ts';

process.exit(
  await new Command(accountsWatch()).run(
    process.argv.slice(2),
    (t) => process.stdout.write(t),
    (t) => process.stderr.write(t),
  ),
);
