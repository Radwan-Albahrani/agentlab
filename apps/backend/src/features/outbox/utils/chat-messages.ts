// The messages a T3 chat asks to send (the `message` command, @agentlab/core/chat-message). The chat is taken on as a
// task with no turn (machine.fromT3), so the message is an item of the one outbox like any other: resolved, previewed
// for the owner, sent and recorded the same way. Nothing else is ever posted about that chat.
import { join } from 'node:path';
import { APPS_FILE, chatFolder, MESSAGES_DIR, MessageRequest, type MessageResult } from '@agentlab/core/chat-message';
import { handleOf } from '@agentlab/core/docket-rules';
import { writeFileAtomic } from '@agentlab/platform/files';
import { errorText } from '@agentlab/platform/utils/text';
import { stamp } from '@agentlab/platform/utils/time';
import { useService } from '@/core/companion-runtime.ts';
import { fileText, folderNames, makeFolder, pathExists, removeTree } from '@/core/files.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { ledger, machine, newTask, store, TasksService, type Task } from '@/features/tasks/index.ts';
import * as gate from './gate.ts';
import { config, grants, log, owner } from './host.ts';
import { outboxFolder, take } from './outbox.ts';

const folder = (): string => join(config.FILES, MESSAGES_DIR);
const THE_OWNER = new Set(['owner', 'me', 'private', 'dm', ...gate.THREAD_WORDS]);
const keyFor = (thread: string): string => chatFolder(thread);

let announced = '';

// Says which chat apps this companion has, so the command knows whom to ask.
function announce(): void {
  const apps = JSON.stringify({ apps: chat.apps() });
  if (apps === announced && pathExists(join(folder(), APPS_FILE))) return;
  makeFolder(folder());
  writeFileAtomic(join(folder(), APPS_FILE), apps);
  announced = apps;
}

export async function tick(): Promise<void> {
  announce();
  for (const name of folderNames(folder()).filter((n) => n.endsWith('.request.json'))) {
    const path = join(folder(), name);
    let request: MessageRequest;
    try {
      request = MessageRequest.parse(JSON.parse(fileText(path)));
    } catch (error) {
      log.warn('a message request could not be read:', errorText(error));
      removeTree(path);
      continue;
    }
    // with T3 away it stays for the next pass, until the command takes it back
    const state = (await t3.states([request.thread]))[request.thread];
    const seen = state && !state.closed ? await t3.snapshot(request.thread, '9999') : null;
    if (!pathExists(path)) continue; // taken back while T3 was asked
    removeTree(path);
    let result: MessageResult;
    try {
      result = await answer(request, seen);
    } catch (error) {
      log.warn('a message request failed:', error);
      result = { refused: errorText(error).slice(0, 300) };
    }
    writeFileAtomic(join(folder(), name.replace('.request.json', '.result.json')), JSON.stringify(result));
  }
}

async function answer(request: MessageRequest, seen: t3.Snapshot | null): Promise<MessageResult> {
  const had = store.taskOf(keyFor(request.thread));
  if (request.type === 'stop') return { stopped: had ? stop(had, request.to) : [] };
  if (!seen) return { refused: 'that is not an open T3 chat of this agent' };
  const own = useService(TasksService, (r) => r.chats).some(
    (c) => c.thread === request.thread && c.id !== keyFor(request.thread),
  );
  if (own) return { refused: 'this chat has its own outbox: hand the message over in its send.json' };
  if (!chat.apps().length) return { refused: `${config.NAME} has no chat app attached` };
  const to = request.to.trim();
  if (THE_OWNER.has(handleOf(to)) || handleOf(to) === handleOf(chat.name(owner()))) {
    return { refused: 'that is your owner: answer in this chat, or use `notify`' };
  }
  const task = had ?? adopt(request.thread, seen.title ?? '');
  if (seen.title) task.title = seen.title;
  task.ended = stamp(); // followed for a few days more, so a reply finds it
  const words =
    request.asked && (gate.quotes(seen.typed ?? '', request.asked) || grants.agreed(task, request.asked))
      ? request.asked
      : '';
  const raw = {
    type: 'message',
    to,
    text: request.text,
    files: request.files,
    ...(request.app && !to.startsWith('#') ? { on: request.app } : {}),
  };
  const before = ledger.items(task).length;
  await take(task, join(outboxFolder(), task.outbox), raw, null, (it) => {
    grants.note(task, it, words);
  });
  store.save();
  const it = ledger.items(task)[before];
  return it ? { item: it.id } : { refused: 'it could not be recorded' };
}

// The T3 chat as a task: the owner's, with no turn and no thread of its own in any chat app.
function adopt(thread: string, title: string): Task {
  return newTask(
    conversations.ownerAim().channel,
    '',
    thread,
    title || 'A T3 chat',
    chatFolder(thread),
    '',
    null,
    { project: '', by: 'default', why: 'a T3 chat that sends messages' },
    {
      key: keyFor(thread),
      party: machine.partyOf(null),
      audit: { by: owner(), via: machine.CHAT_VIA, approved_by: null, for: null, at: Date.now() },
    },
  );
}

// Ends the chat's standing yes for the person named (every one when none is named) -> their names.
function stop(task: Task, who: string): string[] {
  const wanted = who.trim().toLowerCase();
  const ended = grants
    .granted(task)
    .filter((u) => !wanted || chat.name(u).toLowerCase().includes(wanted))
    .filter((u) => grants.end(task, u))
    .map((u) => chat.name(u));
  store.save();
  return ended;
}
