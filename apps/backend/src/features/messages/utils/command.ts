// What `message <args>` asks a companion and prints. The files it reads and writes come in as `MessageFiles`.
import { setTimeout as sleep } from 'node:timers/promises';
import { basename, extname, join } from 'node:path';
import {
  APPS_FILE,
  AppsFile,
  chatFolder,
  MESSAGES_DIR,
  MessageResult,
  type MessageRequest,
} from '@agentlab/core/chat-message';

export const USAGE = `usage:
  message <person> "<text>" --asked "<the owner's exact words>" [--app whatsapp|slack|telegram|discord]
          [--file <path>]... [--as <companion>]
  message status           what became of this chat's messages
  message stop [<person>]  stop updating that person (or anyone) without asking

The first message to a person waits for your owner's yes; don't wait for it, carry on.`;

export interface MessageFiles {
  // a file's text, undefined when it can't be read
  readonly read: (path: string) => string | undefined;
  // whole or not at all
  readonly write: (path: string, text: string) => void;
  readonly list: (folder: string) => string[];
  readonly exists: (path: string) => boolean;
  readonly isFile: (path: string) => boolean;
  readonly copy: (from: string, to: string) => void;
  readonly makeFolder: (path: string) => void;
  readonly remove: (path: string) => void;
}

export interface MessageDeps {
  root: string; // /workspace/.companion
  thread: string; // the T3 chat it runs in
  out: (text: string) => void;
  err: (text: string) => void;
  waitMs?: number;
  pollMs?: number;
}

type Deps = MessageDeps & { files: MessageFiles };

const fail = (message: string): never => {
  throw new Error(message);
};

function json(d: Deps, path: string): unknown {
  const text = d.files.read(path);
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

interface Companion {
  name: string;
  apps: string[];
}

const DOWN = new Set(['stopped', 'failed', 'not configured']);

const HOW = 'the `companion` skill sets one up';

// The companions that run here and have a chat app.
function companions(d: Deps): Companion[] {
  if (!d.files.exists(d.root)) return [];
  return d.files
    .list(d.root)
    .toSorted()
    .flatMap((name) => {
      const apps = AppsFile.safeParse(json(d, join(d.root, name, MESSAGES_DIR, APPS_FILE))).data?.apps ?? [];
      const status = json(d, join(d.root, name, 'status.json')) as { state?: string } | undefined;
      return apps.length && !DOWN.has(status?.state ?? '') ? [{ name, apps }] : [];
    });
}

// The one to ask: the one named, else the only one with the app, else the only one.
function choose(all: Companion[], app: string, as: string): Companion {
  if (!all.length) fail(`no companion with a chat app runs here, so nobody can be messaged: ${HOW}`);
  if (as) return all.find((c) => c.name === as) ?? fail(`no companion "${as}" runs here (${names(all)})`);
  const able = app ? all.filter((c) => c.apps.includes(app)) : all;
  if (!able.length)
    fail(`no companion is on ${app} (${all.map((c) => `${c.name}: ${c.apps.join(', ')}`).join('; ')}): ${HOW}`);
  const [one, ...more] = able;
  if (!one || more.length) return fail(`say which companion sends it with --as: ${names(able)}`);
  return one;
}

const names = (all: readonly Companion[]): string => all.map((c) => c.name).join(', ');

interface Parsed {
  words: string[];
  app: string;
  asked: string;
  as: string;
  files: string[];
}

function parse(args: readonly string[]): Parsed {
  const out: Parsed = { words: [], app: '', asked: '', as: '', files: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? '';
    if (a === '--app' || a === '--asked' || a === '--as' || a === '--file') {
      const value = args[++i] ?? fail(`${a} needs a value`);
      if (a === '--file') out.files.push(value);
      else if (a === '--app') out.app = value.toLowerCase();
      else if (a === '--asked') out.asked = value;
      else out.as = value;
    } else if (a.startsWith('--')) fail(`unknown option ${a}\n${USAGE}`);
    else out.words.push(a);
  }
  return out;
}

// Copies of the files in the chat's outbox folder, under names no earlier message of it used.
function place(d: Deps, box: string, files: readonly string[]): string[] {
  return files.map((path) => {
    if (!d.files.isFile(path)) fail(`no file ${path}`);
    const ext = extname(path);
    const stem = basename(path, ext);
    let name = `${stem}${ext}`;
    for (let n = 2; d.files.exists(join(box, name)); n++) name = `${stem}-${n}${ext}`;
    d.files.copy(path, join(box, name));
    return name;
  });
}

// Hands the companion one request and waits for its answer; a request it never took is taken back, so nothing goes later.
async function ask(d: Deps, name: string, request: MessageRequest): Promise<MessageResult> {
  const folder = join(d.root, name, MESSAGES_DIR);
  const id = crypto.randomUUID();
  const path = join(folder, `${id}.request.json`);
  d.files.makeFolder(folder);
  d.files.write(path, JSON.stringify(request));
  const answer = join(folder, `${id}.result.json`);
  const deadline = Date.now() + (d.waitMs ?? 30_000);
  while (Date.now() < deadline) {
    const got = MessageResult.safeParse(json(d, answer)).data;
    if (got) {
      d.files.remove(answer);
      return got;
    }
    await sleep(d.pollMs ?? 250);
  }
  if (d.files.exists(path)) {
    d.files.remove(path);
    return fail(`${name} didn't answer, so nothing was sent (\`companion status ${name}\`)`);
  }
  return fail(`${name} took it but hasn't answered yet: \`message status\` says what became of it`);
}

interface Receipt {
  id: string;
  to: unknown;
  state: string;
  meaning: string;
  note: string;
  text: string;
}

function receipts(d: Deps, name: string): Receipt[] {
  const got = json(d, join(d.root, name, 'outbox', chatFolder(d.thread), 'receipts.json'));
  return Array.isArray(got) ? (got as Receipt[]) : [];
}

const PENDING = new Set(['received', 'approved']); // still on its way through the outbox

async function outcome(d: Deps, name: string, item: string, to: string): Promise<number> {
  const deadline = Date.now() + (d.waitMs ?? 30_000);
  let row = receipts(d, name).find((r) => r.id === item);
  while (row && PENDING.has(row.state) && Date.now() < deadline) {
    await sleep(d.pollMs ?? 250);
    row = receipts(d, name).find((r) => r.id === item);
  }
  if (!row || PENDING.has(row.state)) {
    d.out(`Taken, still on its way to ${to} (\`message status\`).\n`);
    return 0;
  }
  if (row.state === 'sent') {
    d.out(`Sent to ${to}.\n`);
    return 0;
  }
  if (row.state === 'awaiting_owner') {
    d.out(
      `Waiting for your owner's yes: the card is in their private chat and in Needs you. Don't wait for it, carry on;` +
        ` \`message status\` says what became of it.\n`,
    );
    return 0;
  }
  return fail(`not sent: ${row.note || row.meaning}`);
}

function status(d: Deps): number {
  const rows = companions(d).flatMap((c) => receipts(d, c.name));
  if (!rows.length) d.out('This chat has sent no messages.\n');
  for (const r of rows) {
    const why = r.note && r.state !== 'sent' ? `: ${r.note}` : '';
    d.out(`to ${String(r.to)}: ${r.meaning}${why} · "${r.text}"\n`);
  }
  return 0;
}

async function stop(d: Deps, p: Parsed): Promise<number> {
  const all = companions(d).filter((c) => d.files.exists(join(d.root, c.name, 'outbox', chatFolder(d.thread))));
  const stopped: string[] = [];
  for (const c of all) {
    const got = await ask(d, c.name, { type: 'stop', thread: d.thread, to: p.words.slice(1).join(' ') });
    if ('stopped' in got) stopped.push(...got.stopped);
  }
  d.out(
    stopped.length
      ? `This chat asks again before it messages ${stopped.join(', ')}.\n`
      : 'This chat had no standing yes to end.\n',
  );
  return 0;
}

async function send(d: Deps, p: Parsed): Promise<number> {
  const [to = '', text = '', ...extra] = p.words;
  if (!to || (!text && !p.files.length) || extra.length) fail(`name one person and give the text in quotes\n${USAGE}`);
  const companion = choose(companions(d), p.app, p.as);
  const box = join(d.root, companion.name, 'outbox', chatFolder(d.thread));
  d.files.makeFolder(box);
  const files = place(d, box, p.files);
  const got = await ask(d, companion.name, {
    type: 'send',
    thread: d.thread,
    to,
    text,
    app: p.app,
    files,
    asked: p.asked,
  });
  if ('refused' in got) return fail(`not sent: ${got.refused}`);
  return outcome(d, companion.name, 'item' in got ? got.item : '', to);
}

// The command's exit code, what went wrong said on `err`.
export async function message(args: readonly string[], d: Deps): Promise<number> {
  try {
    if (!args.length || args.includes('--help') || args.includes('-h')) {
      d.out(`${USAGE}\n`);
      return args.length ? 0 : 2;
    }
    if (!/^[\w-]+$/.test(d.thread)) fail('run this from a T3 chat');
    const p = parse(args);
    if (p.words[0] === 'status' && p.words.length === 1) return status(d);
    if (p.words[0] === 'stop') return await stop(d, p);
    return await send(d, p);
  } catch (error) {
    d.err(`message: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
