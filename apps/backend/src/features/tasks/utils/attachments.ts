// The files on a ledger message, each in its own explicit state (fsm ATTACHMENT).
// Outgoing: check() runs the agent's files through the gate once: ready or held. Whoever sends the message marks its
// ready files sent or failed before moving it to sent, and ledger.move withholds them when the message never goes.
// Incoming: fetched() downloads the files on a message in a colleague's thread: ready, or held when the app wouldn't
// give them; the case's copy of the message then carries them to the owner: sent or failed.
import { basename } from 'node:path';
import { plural } from '@agentlab/core/text-rules';
import { pyStr as str } from '@agentlab/platform/utils/json';
import { chat } from '@/features/channels/index.ts';
import { gate, log } from './host.ts';
import { ATTACHMENT } from '@/features/tasks/machine.ts';
import type { Attachment, Item, Json } from './shapes.ts';

// Files someone sent (a message's files), downloaded into <folder>: ready to pass on, or held with why.
export async function fetched(files: readonly (Json | string)[], folder: string): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const f of files) {
    const raw = typeof f === 'string' ? f : str(f['name'] ?? f['id'] ?? 'file');
    const [path, why] = typeof f === 'string' ? ['', 'only its name came'] : await chat.fetchFile(f, folder);
    out.push({ name: basename(raw), path, state: ATTACHMENT.first(path ? 'ready' : 'held'), note: why });
  }
  return out;
}

// Gate the item's files into its attachments; the paths of the ready ones.
export function check(it: Item, box: string): string[] {
  it.attachments = (it.files ?? []).map((name) => {
    const [path, why] = gate.one(box, name);
    return { name: basename(String(name)), path, state: ATTACHMENT.first(path ? 'ready' : 'held'), note: why };
  });
  return ready(it);
}

function all(it: Item): Attachment[] {
  return it.attachments ?? [];
}

// Paths of the files still waiting to go with the message.
export function ready(it: Item): string[] {
  return all(it)
    .filter((a) => ATTACHMENT.is(a.state, 'ready'))
    .map((a) => a.path);
}

// Every ready file of the message to `state`.
export function settle(it: Item, state: 'sent' | 'failed' | 'withheld', note = ''): void {
  for (const a of all(it)) {
    if (ATTACHMENT.is(a.state, 'ready')) {
      a.state = ATTACHMENT.to(a.state, state);
      a.note = note;
    }
  }
}

// Upload the message's ready files to each [channel, thread] its message went to: sent, or failed with the reason.
export async function upload(
  it: Item,
  places: readonly (readonly [string, string | null])[],
  comment: string | null = null,
): Promise<void> {
  try {
    for (const [channel, thread] of places) await chat.upload(channel, thread, ready(it), comment);
  } catch (error) {
    log.warn('upload failed:', error);
    settle(
      it,
      'failed',
      `${chat.APP()} didn't take it: ${String(error instanceof Error ? error.message : error).slice(0, 150)}`,
    );
    return;
  }
  settle(it, 'sent');
}

// 'run.sh (file type not allowed), x.pdf (missing)': the files the gate kept back, for people.
export function held(it: Item): string {
  return all(it)
    .filter((a) => ATTACHMENT.is(a.state, 'held'))
    .map((a) => `${a.name} (${a.note})`)
    .join(', ');
}

// 'a.xlsx sent · run.sh held (file type not allowed)': every file of the message and its state, for people.
export function summary(it: Item): string {
  return all(it)
    .map((a) => `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`)
    .join(' · ');
}

// '2 files: a.xlsx, b.zip'.
export function described(paths: readonly string[]): string {
  const names = paths.map((p) => basename(p));
  return `${plural(names.length, 'file')}: ${names.join(', ')}`;
}
