import { ChannelCommand, run } from '../companion/channel.ts';
import { defaults } from '../companion/command.ts';
import { accountsRecords } from '../companion/records.ts';

process.exit(
  await run(new ChannelCommand(defaults(accountsRecords())), process.argv.slice(2), (t) => process.stderr.write(t)),
);
