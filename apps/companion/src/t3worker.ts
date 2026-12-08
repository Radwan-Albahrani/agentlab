// The T3 reader thread: the sensing pass's reads of T3's large database run here, so a slow disk never stalls the
// companion's event loop (Slack's socket, the chat apps' events, the queue's workers).
import { readBatch } from '@agentlab/t3/db/snapshot';

declare const self: Worker;

export interface Ask {
  id: number;
  path: string;
  chats: [string, string][];
  now: number;
}

self.onmessage = (event: MessageEvent<Ask>) => {
  const { id, path, chats, now } = event.data;
  try {
    self.postMessage({ id, ok: true, batch: readBatch(path, chats, now) });
  } catch (error) {
    self.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) });
  }
};
