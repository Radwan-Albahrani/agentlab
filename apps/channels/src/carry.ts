// A channel's rows carried over from the companion that ran its app before (agentctl's cutover): read once, before the
// channel's transport first starts, then the file is removed. A file that doesn't parse is left for a person to see.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { Carry, CARRY_DIR, type Channel } from '@agentlab/contracts/channels';
import type { Logger } from '@agentlab/log';
import { carryIn, type Db } from './db/index.ts';

export function carryFile(data: string, channel: string): string {
  return join(data, CARRY_DIR, `${channel}.json`);
}

export function carried(db: Db, data: string, log: Logger): (channel: Channel) => void {
  return (channel) => {
    const path = carryFile(data, channel.id);
    if (!existsSync(path)) return;
    const parsed = Carry.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success || parsed.data.channel !== channel.id) {
      log.error(`${channel.id}: ${path} is not this channel's carried rows; left as it is`);
      return;
    }
    carryIn(db, channel.id, parsed.data.store);
    rmSync(path);
    log.info(`${channel.id}: took over ${Object.keys(parsed.data.store).length} rows from its companion`);
  };
}
