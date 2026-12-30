// An event on an app with no event message of its own: one message with its words and an .ics file.
import type { EventSpec } from '@agentlab/core/channels';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fs from '../files/fs.ts';
import { edge } from '../io/edge.ts';
import type { Transport } from './contract.ts';
import { icsFile } from './events.ts';

export async function postEventFile(
  t: Transport,
  conversation: string,
  thread: string | null,
  words: string,
  event: EventSpec,
): Promise<string | null> {
  const folder = join(tmpdir(), `event-${randomUUID()}`);
  const path = join(folder, 'event.ics');
  edge.sync(fs.mkdir(folder, { mode: 0o700 }));
  try {
    edge.sync(fs.writeFile(path, icsFile(event, randomUUID()), 'utf8'));
    return await t.upload(conversation, thread, [path], words, true);
  } finally {
    edge.sync(fs.rm(folder, { recursive: true, force: true }));
  }
}
