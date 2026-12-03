// companion: create, change and look after the owner's companions. Each is one record on this agent (kept by the
// Accounts app, edited the same from the hub); one with chat apps also has a bot in its own container, whose code is
// /workspace/companions/<name>. The agent has no network path to the host, so every change to a bot is a request file
// the host's watcher acts on (@agentlab/requests).
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { CHAT_APPS, COMPANION_NAME, companionEntries, SECRETS, type ChatApp, type SecretsMap } from '@agentlab/cluster';
import type { Companion, Companions, CompanionInput } from '@agentlab/contracts/accounts';
import { READ_TOOLS, TOOLS } from '@agentlab/docket';
import { newRequestId, Result, RESULTS_DIR, writeRequest, type Request } from '@agentlab/requests';
import type { z } from 'zod';
import { appsOf, LIVE, names } from './live.ts';

export const USAGE = `companion: create, change and look after your companions. Each is one record on this agent (its name,
@handle, role and prompt, model, Docket tools and connectors), kept by the Accounts app and edited the same from the
hub. A companion with no apps is T3 chats here, asked by @mention on Docket; one with apps also has a bot in its own
container (its code is /workspace/companions/<name>, a git repo you may change).
  companion list                                  your companions and how each is doing
  companion show <name>                           its record
  companion tools                                 the Docket tools and connectors a companion can be given
  companion create <name> [--display-name X] [--app slack|telegram|whatsapp]... [record flags]
                                                  a new companion. No --app: no bot, only T3 chats here. With --app,
                                                  its bot too: prints its checkout and how to set it up (Slack: the
                                                  app link; Telegram: the @BotFather steps; WhatsApp: link the phone
                                                  on the hub); --app again for each app, the first is its home app
  companion edit <name> [--display-name X] [record flags]
                                                  change its record
      record flags: --role "one line"  --prompt "text" | @file  --model default|fast
                    --tools read|all|none|<tool,tool,...>  --connectors <name,name,...> | none
  companion status <name>                         its bot's heartbeat and last error
  companion logs <name> [-f]                      its bot's log (-f follows it)
  companion test <name>                           run the checkout's tests here (bun test; before every restart)
  companion restart|stop|start <name>             restart also picks up code and dependency changes
  companion connect <name> <slack|telegram|whatsapp>
                                                  one more app (a companion with none gets its bot): reachable there
                                                  too, and it answers each message in the app it came from; prints
                                                  that app's setup
  companion disconnect <name> <slack|telegram|whatsapp>
                                                  take an app off it (not its last one)
  companion manifest <name> [--display-name X]    a Slack companion's app: the one-click link and the YAML to paste
  companion remove <name>                         remove it: its record, and its bot from the cluster (its checkout
                                                  stays)
  companion secret <name> <key>                   set a secret; the value is read from stdin, never the command line
  companion settings <name> <json | @file>        merge into its bot's settings
The agent has no network path to the host, so every change to a bot goes through files the host's watcher acts on:
~/.agentlab/requests/<id>.json, answered in ~/.agentlab/results/<id>.json.
`;

export const CODE = '/workspace/companions';
export const STATE = '/workspace/.companion';
export const SLACK_NEW_APP = 'https://api.slack.com/apps?new_app=1&manifest_yaml=';
const BOT_ACTIONS = ['restart', 'stop', 'start'] as const;
const RECORD_FLAGS: Record<string, RecordKey> = {
  '--role': 'role',
  '--prompt': 'prompt',
  '--model': 'model',
  '--tools': 'tools',
  '--connectors': 'connectors',
};
type RecordKey = 'role' | 'prompt' | 'model' | 'tools' | 'connectors';

const TELEGRAM_SETUP = (
  displayName: string,
): string => `Telegram bot: the person does this in Telegram (their phone or desktop app):
  1. Open @BotFather, send /newbot, pick a name ("${displayName}") and a username ending in "bot".
     BotFather answers with the bot token (123456:ABC...): telegram-bot-token.txt.
  2. In @BotFather: /mybots -> the bot -> Bot Settings -> turn on topics for private chats (threaded mode),
     so each task gets its own topic in the chat with the bot.
  3. They open the bot and press Start (/start): before the companion runs, its getUpdates shows their numeric
     user id (from.id), so you don't ask for it: telegram-owner.txt (the companion skill has the exact steps).
  4. Once it runs, they message it again, and add it to any group it should post in (privacy mode can
     stay on: it sees messages that mention it or reply to it).`;

const WHATSAPP_SETUP = (
  name: string,
  displayName: string,
): string => `WhatsApp: nothing to create and no secret to set (agentctl makes its bridge and the bridge's keys).
  It becomes a linked device of the person's own WhatsApp number, so it acts as them: it answers only them, in their
  "Message yourself" chat or in a chat where they start a message with /${name}, and never writes to anyone else.
  The person links their phone on the hub: ${displayName}'s page -> Channels -> WhatsApp -> Show a QR code (scan it
  in WhatsApp -> Settings -> Linked devices) or Link with a code (on the phone itself).`;

// A command that cannot go on: its message goes to stderr, its code is the exit code.
export class Exit extends Error {
  readonly code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

function fail(message: string): never {
  throw new Exit(`companion: ${message}`);
}

type Listed = z.infer<typeof Companions>;
type Rec = Listed['companions'][number];

// The Accounts app's companion records (@agentlab/contracts/accounts); every failure is an Exit with its reason.
export interface Records {
  list(): Promise<Listed>;
  save(values: z.input<typeof CompanionInput>): Promise<Companion>;
  remove(id: string): Promise<void>;
}

export interface Deps {
  home: string; // its .agentlab/requests and .agentlab/results
  live: string; // the watcher's list of this agent's bots
  code: string; // the companions' checkouts
  state: string; // their status files and logs
  records: Records;
  secrets: SecretsMap;
  waitS: number;
  createWaitS: number;
  readStdin: () => Promise<string>;
  stdinIsTTY: boolean;
  out: (text: string) => void;
  err: (text: string) => void;
  spawn: (cmd: string[], cwd?: string) => Promise<number>; // inherits stdio -> exit code
  now: () => number; // epoch seconds
}

export function defaults(records: Records): Deps {
  return {
    home: homedir(),
    live: LIVE,
    code: CODE,
    state: STATE,
    records,
    secrets: SECRETS,
    waitS: 60,
    createWaitS: 300,
    readStdin: () => new Response(Bun.stdin.stream()).text(),
    stdinIsTTY: process.stdin.isTTY,
    out: (t) => process.stdout.write(t),
    err: (t) => process.stderr.write(t),
    spawn: (cmd, cwd) => Bun.spawn(cmd, { ...(cwd ? { cwd } : {}), stdio: ['inherit', 'inherit', 'inherit'] }).exited,
    now: () => Date.now() / 1000,
  };
}

const title = (name: string): string =>
  name
    .replaceAll('-', ' ')
    .split(' ')
    .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : w))
    .join(' ');

export class Command {
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  private say(line = ''): void {
    this.d.out(`${line}\n`);
  }

  private names(): string[] {
    return names(this.d.live);
  }

  private appsOf(name: string): ChatApp[] {
    return appsOf(name, this.d.live);
  }

  // The secret files the owner of a companion on these apps sets: each app's own, app by app, then (shared) the ones
  // every companion has.
  secretsOf(apps: readonly ChatApp[], shared = true): string[] {
    const own = companionEntries(this.d.secrets).filter(([, e]) => e.group);
    const perApp = apps.flatMap((app) => own.filter(([, e]) => e.companion_apps?.includes(app)).map(([f]) => f));
    return [...perApp, ...(shared ? own.filter(([, e]) => !e.companion_apps).map(([f]) => f) : [])];
  }

  // A secret agentctl writes itself: nothing for the person to set.
  private generated(key: string): boolean {
    return this.d.secrets[`companions/{companion}/${key}`]?.generated === true;
  }

  private setupSteps(name: string, displayName: string, app: ChatApp): string {
    if (app === 'telegram') return `\n${TELEGRAM_SETUP(displayName)}`;
    if (app === 'whatsapp') return `\n${WHATSAPP_SETUP(name, displayName)}`;
    const link = this.slackLink(name, displayName);
    return link ? `\nSlack app: the person opens this link, picks their workspace and creates the app:\n${link}` : '';
  }

  // A companion with a bot (what the bot commands act on).
  private async known(name: string): Promise<string> {
    if (this.names().includes(name)) return name;
    if (await this.record(name, true)) {
      fail(
        `${name} has no apps, so no bot: it runs as T3 chats here, asked by @mention on Docket ` +
          `(\`companion connect ${name} <app>\` gives it one)`,
      );
    }
    const listed = this.names().join(', ') || 'none';
    fail(`no companion "${name}" here (yours: ${listed}; \`companion create\` makes one)`);
  }

  // A companion's record by handle or bot name (undefined if it has none).
  private async record(name: string, quiet = false): Promise<Rec | undefined> {
    let every: Rec[];
    try {
      every = (await this.d.records.list()).companions;
    } catch (error) {
      if (quiet) return undefined;
      throw error;
    }
    return every.find((p) => p.handle === name || p.container === name);
  }

  // Adds or changes a record -> it as kept, with its apps.
  private async save(values: z.input<typeof CompanionInput>): Promise<Rec> {
    const saved = await this.d.records.save(values);
    const again = (await this.d.records.list()).companions.find((p) => p.id === saved.id);
    return again ?? { ...saved, apps: [] };
  }

  // The record fields the flags set.
  private recordValues(opts: Options): z.input<typeof CompanionInput> {
    const out: z.input<typeof CompanionInput> = {};
    if (opts.displayName) out.name = opts.displayName;
    if (opts.role !== undefined) out.role = opts.role;
    if (opts.model !== undefined) out.model = opts.model;
    if (opts.prompt !== undefined) {
      const spec = opts.prompt;
      out.prompt = spec.startsWith('@') ? readFileSync(spec.slice(1), 'utf8') : spec;
    }
    if (opts.tools !== undefined) {
      const spec = opts.tools;
      if (spec === 'all') out.tools = [...TOOLS];
      else if (spec === 'read') out.tools = [...READ_TOOLS];
      else if (spec === 'none') out.tools = [];
      else {
        const tools = spec
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const unknown = tools.filter((t) => !(TOOLS as readonly string[]).includes(t)).toSorted();
        if (unknown.length) fail(`no tool ${unknown.join(', ')} (\`companion tools\` lists them)`);
        out.tools = tools;
      }
    }
    if (opts.connectors !== undefined) {
      out.connectors =
        opts.connectors === 'none'
          ? []
          : opts.connectors
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean);
    }
    return out;
  }

  describe(p: Rec): string {
    const apps = p.apps.length ? p.apps.join(', ') : 'none: T3 chats here, asked by @mention on Docket';
    return (
      `@${p.handle} (${p.name}${p.role ? `, ${p.role}` : ''}) · model ${p.model}\n` +
      `  tools: ${p.tools.join(', ') || 'none'}\n` +
      `  connectors: ${p.connectors.join(', ') || 'none'}\n` +
      `  apps: ${apps}`
    );
  }

  private readStatus(name: string): Record<string, unknown> | undefined {
    try {
      const status: unknown = JSON.parse(readFileSync(join(this.d.state, name, 'status.json'), 'utf8'));
      return typeof status === 'object' && status !== null ? (status as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  // '42 s ago' for an epoch or ISO (UTC) time; '' if unreadable.
  ago(stamp: unknown): string {
    let at = typeof stamp === 'number' ? stamp : Number(stamp);
    if (typeof stamp !== 'number' && (typeof stamp !== 'string' || !stamp.trim() || Number.isNaN(at))) {
      const ms = Date.parse(`${String(stamp).slice(0, 19)}Z`);
      if (Number.isNaN(ms)) return '';
      at = ms / 1000;
    }
    const s = Math.floor(this.d.now() - at);
    if (s < 120) return `${s} s ago`;
    return s < 7200 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
  }

  oneLine(name: string): string {
    const st = this.readStatus(name);
    if (!st) return `${name}: no status yet (not started, or it never got far enough to write one)`;
    const beat = st['heartbeat'] || st['at']; // an empty or zero heartbeat falls back to the write time
    const state = typeof st['state'] === 'string' && st['state'] ? st['state'] : beat ? 'running' : 'unknown';
    const error = typeof st['error'] === 'string' && st['error'] ? ` · last error: ${st['error']}` : '';
    const ago = beat ? this.ago(beat) : '';
    return `${name}: ${state}${ago ? ` · heartbeat ${ago}` : ''}${error}`;
  }

  async list(): Promise<void> {
    let every: Rec[] = [];
    try {
      every = (await this.d.records.list()).companions;
    } catch (error) {
      this.say(`(their records are not readable right now: ${error instanceof Error ? error.message : String(error)})`);
    }
    const bots = this.names();
    if (!bots.length && !every.length) {
      this.say('No companions belong to this agent yet (`companion create <name>` makes one).');
    }
    for (const name of bots) {
      const p = every.find((r) => r.container === name);
      this.say(`${this.oneLine(name)} · ${p ? `@${p.handle} on Docket` : 'no record yet (`companion edit` makes it)'}`);
    }
    for (const p of every) {
      if (!bots.includes(p.container)) {
        this.say(`@${p.handle} (${p.name}): no apps, T3 chats here · tools: ${p.tools.join(', ') || 'none'}`);
      }
    }
  }

  async show(name: string): Promise<void> {
    const p = await this.record(name);
    if (!p) fail(`${name} has no record (\`companion edit ${name}\` makes one for a bot)`);
    this.say(this.describe(p));
    if (p.prompt) {
      const lines = p.prompt.replace(/\r?\n$/, '').split(/\r?\n/); // no empty line after the last newline
      this.say(`  prompt:\n${lines.map((line) => `    ${line}`).join('\n')}`);
    }
  }

  async tools(): Promise<void> {
    const got = await this.d.records.list();
    this.say('Docket tools (enforced by the Docket service):');
    for (const t of TOOLS) {
      this.say(`  ${t.padEnd(17)} ${(READ_TOOLS as readonly string[]).includes(t) ? 'reads ' : 'writes'}`);
    }
    this.say(`The agent's own chats: ${got.own.join(', ') || 'none'}`);
    const named = got.connectors.map((c) => c.name).join(', ') || 'none set up';
    this.say(`The agent's connectors a companion may be told to use (said in its prompt): ${named}`);
  }

  // Changes a record; a bot without one gets it (its handle is its name).
  async edit(name: string, opts: Options): Promise<void> {
    const p = await this.record(name);
    if (!p && !this.names().includes(name)) fail(`no companion "${name}" here (\`companion create\` makes one)`);
    const base = p ? { id: p.id } : { name: title(name), handle: name, container: name };
    this.say(this.describe(await this.save({ ...base, ...this.recordValues(opts) })));
  }

  status(name: string): void {
    this.say(this.oneLine(name));
    const st = this.readStatus(name);
    if (st) this.say(JSON.stringify(st, null, 2));
  }

  async logs(name: string, follow: boolean): Promise<number> {
    const log = join(this.d.state, name, 'logs', 'companion.log');
    if (!existsSync(log) && !follow) fail(`no log yet at ${log}`);
    return this.d.spawn(['tail', '-n', '200', ...(follow ? ['-F'] : []), log]);
  }

  // Hands one request to the host watcher and waits for its result; exits when none comes or it is not ok.
  async request(request: Request, waitS = this.d.waitS): Promise<Result> {
    const path = writeRequest(this.d.home, request);
    const result = join(this.d.home, RESULTS_DIR, `${request.id}.json`);
    this.d.err(`asked the host to ${request.action} ${request.companion}; waiting up to ${waitS} s...\n`);
    const deadline = Date.now() + waitS * 1000;
    while (Date.now() < deadline) {
      let out: Result | undefined;
      try {
        out = Result.parse(JSON.parse(readFileSync(result, 'utf8')));
      } catch {
        await Bun.sleep(250);
        continue;
      }
      this.say(JSON.stringify(out, null, 2));
      if (!out.ok) throw new Exit(`companion: ${out.message || `the host could not ${request.action} it`}`);
      return out;
    }
    if (request.action === 'secret') {
      rmSync(path, { force: true }); // don't leave the value on disk
      fail(`no answer from the host after ${waitS} s; the secret was not set`);
    }
    fail(`no answer from the host after ${waitS} s (the request stays queued: ${path})`);
  }

  private base(name: string): { id: string; companion: string; at: number } {
    return { id: newRequestId(), companion: name, at: Date.now() };
  }

  async action(action: (typeof BOT_ACTIONS)[number], name: string): Promise<void> {
    await this.request({ ...this.base(name), action });
    if (action !== 'stop') this.say(`check it came up: companion status ${name}; companion logs ${name}`);
  }

  // The checkout's Slack app manifest, renamed to the display name, comments dropped ('' if none).
  slackManifest(name: string, displayName: string): string {
    let manifest: string;
    try {
      manifest = readFileSync(join(this.d.code, name, 'slack-manifest.yml'), 'utf8');
    } catch {
      return '';
    }
    manifest = manifest
      .replace(/\r?\n$/, '') // its lines, without an empty one after the last newline
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    const quoted = JSON.stringify(displayName); // a JSON string is a valid YAML scalar
    // the first of each: display_information.name, bot_user.display_name
    for (const key of ['name', 'display_name']) {
      manifest = manifest.replace(new RegExp(`^(\\s*${key}:).*$`, 'm'), (_m, head: string) => `${head} ${quoted}`);
    }
    return `${manifest}\n`;
  }

  slackLink(name: string, displayName: string): string {
    const manifest = this.slackManifest(name, displayName);
    return manifest ? SLACK_NEW_APP + encodeURIComponent(manifest) : '';
  }

  // The Slack app's one-click link, and the same manifest as YAML for "Create New App -> From a manifest" when a chat
  // mangles the long link.
  manifest(name: string, displayName: string): void {
    if (!this.appsOf(name).includes('slack')) {
      fail(`${name} is not on Slack (\`companion connect ${name} slack\` adds it); only Slack has a manifest`);
    }
    const shown = displayName || title(name);
    const manifest = this.slackManifest(name, shown);
    if (!manifest) fail(`${this.d.code}/${name}/slack-manifest.yml is missing`);
    this.say('One click (opens Slack with everything filled in):');
    this.say(this.slackLink(name, shown));
    this.say('\nOr: https://api.slack.com/apps → Create New App → From a manifest → the workspace → YAML → paste:\n');
    this.d.out(manifest);
  }

  private printBot(name: string, displayName: string, apps: readonly ChatApp[]): void {
    this.say(`\ncheckout: ${this.d.code}/${name} (a git repo; read its README, "Changing your companion")`);
    for (const app of apps) this.say(this.setupSteps(name, displayName, app));
    this.say(
      `\nNext: set its secrets with \`companion secret ${name} <key>\` (see the companion skill), then restart it.`,
    );
  }

  // A new companion: its record, and with apps its bot (asked of the host first: a name taken on the cluster leaves
  // no record behind).
  async create(name: string, opts: Options): Promise<void> {
    if (!COMPANION_NAME.test(name)) {
      fail('a name is 2-30 lowercase letters, digits and dashes, not starting or ending with a dash');
    }
    if (this.names().includes(name) || (await this.record(name))) fail(`"${name}" already exists here`);
    const apps = opts.apps;
    if (apps.some((a) => !(CHAT_APPS as readonly string[]).includes(a)) || new Set(apps).size !== apps.length) {
      fail(`each --app is one of ${CHAT_APPS.join(', ')}, each once`);
    }
    const displayName = opts.displayName || title(name);
    // reads only, unless told
    const values = { tools: [...READ_TOOLS], ...this.recordValues(opts), name: displayName, handle: name };
    if (!apps.length) {
      this.say(this.describe(await this.save(values)));
      this.say(`\nMention it on an issue as @${name}: it answers in the thread, from a T3 chat here.`);
      return;
    }
    const chatApps = apps as ChatApp[];
    await this.request({ ...this.base(name), action: 'create', displayName, apps: chatApps }, this.d.createWaitS);
    await this.save({ ...values, container: name });
    this.printBot(name, displayName, chatApps);
  }

  // A companion with no apps gets its bot, on `app`: the same record, now with a container.
  async firstApp(name: string, app: string): Promise<void> {
    const p = await this.record(name);
    if (!p) fail(`no companion "${name}" here (\`companion create\` makes one)`);
    if (!(CHAT_APPS as readonly string[]).includes(app)) fail(`app must be one of ${CHAT_APPS.join(', ')}`);
    if (!COMPANION_NAME.test(p.handle)) {
      fail(`a bot needs a name of lowercase letters, digits and dashes: @${p.handle} is not one`);
    }
    const chatApp = app as ChatApp;
    await this.request(
      { ...this.base(p.handle), action: 'create', displayName: p.name, apps: [chatApp] },
      this.d.createWaitS,
    );
    await this.save({ id: p.id, container: p.handle });
    this.printBot(p.handle, p.name, [chatApp]);
  }

  async connect(name: string, app: string, displayName: string): Promise<void> {
    if (!(CHAT_APPS as readonly string[]).includes(app)) fail(`app must be one of ${CHAT_APPS.join(', ')}`);
    const chatApp = app as ChatApp;
    if (this.appsOf(name).includes(chatApp)) fail(`${name} is already on ${app}`);
    await this.request({ ...this.base(name), action: 'connect', app: chatApp }, this.d.createWaitS);
    this.say(this.setupSteps(name, displayName || title(name), chatApp));
    const keys = this.secretsOf([chatApp], false)
      .filter((k) => !this.generated(k))
      .join(', ');
    if (keys)
      this.say(`\nNext: set ${keys} with \`companion secret ${name} <key>\`, then \`companion restart ${name}\`.`);
    this.say('It answers each message in the app it came from, never on the others.');
  }

  async disconnect(name: string, app: string): Promise<void> {
    const have = this.appsOf(name);
    if (!(have as string[]).includes(app)) fail(`${name} is not on ${app} (it runs ${have.join(', ')})`);
    if (have.length === 1) fail(`${app} is the only app of ${name}; \`companion remove ${name}\` removes it`);
    await this.request({ ...this.base(name), action: 'disconnect', app: app as ChatApp }, this.d.createWaitS);
  }

  async remove(name: string): Promise<void> {
    const p = await this.record(name);
    const hasBot = this.names().includes(name);
    if (!hasBot && !p) fail(`no companion "${name}" here`);
    if (hasBot) {
      await this.request({ ...this.base(name), action: 'remove' });
      this.say(`its bot is removed; its code stays in ${this.d.code}/${name}`);
    }
    if (p) {
      await this.d.records.remove(p.id);
      this.say(`@${p.handle} is removed: Docket no longer asks it, and its chats lose their tools`);
    }
  }

  async secret(name: string, key: string): Promise<void> {
    const apps = this.appsOf(name);
    const known = this.secretsOf(apps);
    if (!known.includes(key))
      fail(`"${key}" is not a secret of ${name} on ${apps.join('+')} (known: ${known.join(', ')})`);
    if (this.d.stdinIsTTY) this.d.err(`paste the value for ${key}, then press Ctrl-D:\n`);
    const read = await this.d.readStdin();
    const value = key.endsWith('.pem') ? read : read.trim();
    if (!value.trim()) fail('empty value; nothing was set');
    await this.request({ ...this.base(name), action: 'secret', key, value });
  }

  async settings(name: string, spec: string): Promise<void> {
    let settings: unknown;
    try {
      settings = JSON.parse(spec.startsWith('@') ? readFileSync(spec.slice(1), 'utf8') : spec);
    } catch (error) {
      fail(
        `settings must be a JSON object or @file with one (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      fail('settings must be a JSON object');
    }
    await this.request({ ...this.base(name), action: 'settings', settings: settings as Record<string, unknown> });
  }

  // The checkout's tests, with its own lockfile's dependencies (the TypeScript companion: bun install, bun test).
  async test(name: string): Promise<number> {
    const src = join(this.d.code, name);
    if (!existsSync(src)) fail(`no checkout at ${src}`);
    const bun = process.execPath;
    if (existsSync(join(src, 'package.json'))) {
      const installed = await this.d.spawn([bun, 'install', '--frozen-lockfile'], src);
      if (installed !== 0) fail('installing the test dependencies failed');
    }
    return this.d.spawn([bun, 'test'], src);
  }

  async main(argv: readonly string[]): Promise<number> {
    const [command = 'list', name = '', ...rest] = argv;
    switch (command) {
      case 'list':
        if (argv.length > 1) break;
        await this.list();
        return 0;
      case 'show':
        if (argv.length !== 2) break;
        await this.show(name);
        return 0;
      case 'tools':
        if (argv.length !== 1) break;
        await this.tools();
        return 0;
      case 'edit':
        if (!name) break;
        await this.edit(name, options(rest, ['--display-name', ...Object.keys(RECORD_FLAGS)]));
        return 0;
      case 'status':
        if (argv.length !== 2) break;
        this.status(await this.known(name));
        return 0;
      case 'logs':
        if (!name || rest.some((r) => r !== '-f')) break;
        return this.logs(await this.known(name), rest.includes('-f'));
      case 'test':
        if (argv.length !== 2) break;
        return this.test(await this.known(name));
      case 'restart':
      case 'stop':
      case 'start':
        if (argv.length !== 2) break;
        await this.action(command, await this.known(name));
        return 0;
      case 'create':
        if (!name) break;
        await this.create(name, options(rest));
        return 0;
      case 'remove':
        if (argv.length !== 2) break;
        await this.remove(name);
        return 0;
      case 'connect': {
        const [app, ...more] = rest;
        if (!name || !app) break;
        if (!this.names().includes(name)) await this.firstApp(name, app);
        else await this.connect(await this.known(name), app, options(more, ['--display-name', '--app']).displayName);
        return 0;
      }
      case 'disconnect':
        if (argv.length !== 3) break;
        await this.disconnect(await this.known(name), rest[0] ?? '');
        return 0;
      case 'manifest':
        if (!name) break;
        this.manifest(await this.known(name), options(rest, ['--display-name', '--app']).displayName);
        return 0;
      case 'secret':
        if (argv.length !== 3) break;
        await this.secret(await this.known(name), rest[0] ?? '');
        return 0;
      case 'settings':
        if (argv.length !== 3) break;
        await this.settings(await this.known(name), rest[0] ?? '');
        return 0;
      default:
        break;
    }
    this.d.err(USAGE);
    return 2;
  }
}

export interface Options {
  displayName: string;
  apps: string[];
  role?: string;
  prompt?: string;
  model?: string;
  tools?: string;
  connectors?: string;
}

// The flags of `rest`; --app may repeat. An unknown flag or one without its value prints the usage.
export function options(
  rest: readonly string[],
  flags: readonly string[] = ['--display-name', '--app', ...Object.keys(RECORD_FLAGS)],
): Options {
  const out: Options = { displayName: '', apps: [] };
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i] ?? '';
    const value = rest[i + 1];
    if (!flags.includes(flag) || value === undefined) throw new Exit(USAGE);
    if (flag === '--app') out.apps.push(value);
    else if (flag === '--display-name') out.displayName = value;
    else {
      const key = RECORD_FLAGS[flag];
      if (key) out[key] = value;
    }
  }
  return out;
}

// What a run of the command exits with: an Exit's code (its message on stderr), 0, or the usage's 2.
export async function run(command: Command, argv: readonly string[], err: (text: string) => void): Promise<number> {
  try {
    return await command.main(argv);
  } catch (error) {
    if (error instanceof Exit) {
      err(`${error.message.trimEnd()}\n`);
      return error.code;
    }
    throw error;
  }
}
