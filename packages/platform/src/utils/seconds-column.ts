// An integer ms column the code reads and writes in seconds (what the watches' machines count in): the table keeps
// whole ms, named *_ms, and nothing converts by hand.
import { customType } from 'drizzle-orm/sqlite-core';

export const secondsMs = customType<{ data: number; driverData: number }>({
  dataType: () => 'integer',
  toDriver: (seconds) => Math.round(seconds * 1000),
  fromDriver: (ms) => Number(ms) / 1000, // a connection with safe integers hands back a bigint
});
