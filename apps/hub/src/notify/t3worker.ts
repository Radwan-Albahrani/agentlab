// The hub's T3 reader thread: how busy an agent is, read from T3's large database here so a slow read never stalls a
// request.
import { readT3 } from '@agentlab/t3/db';
import { readLive } from './t3.ts';

declare const self: Worker;

export interface LiveAsk {
  id: number;
  path: string;
}

self.onmessage = (event: MessageEvent<LiveAsk>) => {
  const { id, path } = event.data;
  try {
    self.postMessage({ id, ok: true, live: readT3(path, (db) => readLive(db)) });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
