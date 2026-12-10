// `agentlab-local --hub … --agent … --code …`, the command the hub's sheet shows: pairs this computer with the hub,
// fetches cloudflared, starts the background service, and waits until the connector address answers through the hub.
// It asks nothing: what to share has plain defaults, which flags change. With a saved setup and no code it starts what
// is saved (or says it already runs).
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { Effect } from 'effect';
import { connectorName } from '@agentlab/core/local-rules';
import { DEFAULT_PORT, loadConfig, newToken, paired, saveConfig, type Config } from '@/utils/config.ts';
import { current, type Running } from '@/utils/running.ts';
import { failed, say } from '@/utils/say.ts';
import { HubRefused, pair, relayOrigin } from '@/features/hub/index.ts';
import { freePort } from '@/features/server/index.ts';
import { Service } from '@/features/service/index.ts';
import { ensureCloudflared } from '@/features/tunnel/index.ts';
import { errorText } from '@agentlab/platform/utils/text';

// what the command line says (everything is optional: a saved setup answers the rest)
export interface Connect {
  hub: string;
  agent: string;
  code: string;
  name: string;
  folders: string[];
  terminal: boolean;
}

const expand = (p: string, home: string) => resolve(p.trim().replace(/^~(?=$|[/\\])/, home));

function folderReady(folder: string): void {
  if (!existsSync(folder)) mkdirSync(folder, { recursive: true });
  else if (!statSync(folder).isDirectory()) throw new Error(`${folder} is a file, not a folder`);
}

// What to share: the flags over what was saved over the defaults (files only, in one folder of its own).
export function shared(was: Config | undefined, a: Connect, home = homedir()): Pick<Config, 'level' | 'folders'> {
  const level = a.terminal ? 'terminal' : (was?.level ?? 'files');
  if (level === 'terminal') return { level, folders: [] };
  const named = [...new Set(a.folders.map((f) => expand(f, home)))];
  // with nothing said or saved: a folder of its own for the agent, made here
  const folders = named.length ? named : was?.folders.length ? was.folders : [join(home, 'agentlab')];
  for (const f of folders) folderReady(f);
  return { level, folders };
}

const same = (a: Config, b: Config) => JSON.stringify(a) === JSON.stringify(b);

// Starts the background instance and waits for its first check; what it found decides what is said.
export const startBackground = (c: Config) =>
  Effect.gen(function* startIt() {
    const service = yield* Service;
    const since = Date.now();
    say('Starting it in the background…');
    const started = yield* service.start();
    const r: Running | undefined = yield* service.settled(since);
    if (r?.phase !== 'up' || !r.address) {
      const why = r?.error || 'It did not say it was up within 5 minutes.';
      failed(`${why} ${current() ? 'It keeps trying; ' : ''}agentlab-local status shows how it goes.`);
      return false;
    }
    say('Reached it through the hub: it answers with the token and refuses without it.');
    if (c.hub && r.address) say(`Connector address: ${r.address}`);
    if (started.note) say(started.note);
    say(
      started.kind === 'detached'
        ? 'It keeps running in the background. agentlab-local stop ends it.'
        : 'It keeps running in the background and starts again after a restart. agentlab-local stop ends it.',
    );
    return true;
  });

export const connect = (a: Connect) =>
  Effect.gen(function* connectIt() {
    const saved = loadConfig();
    let c: Config;
    if (a.code) {
      const hub = relayOrigin(a.hub);
      if (!hub)
        return yield* Effect.fail(
          new Error('--hub needs the hub’s address (https://…): copy the command from the hub'),
        );
      if (!a.agent) return yield* Effect.fail(new Error('--agent is missing: copy the command from the hub'));
      const base: Config = saved ?? {
        version: 2,
        name: a.name || connectorName(hostname()),
        level: 'files',
        folders: [],
        port: freePort(DEFAULT_PORT),
        token: newToken(),
        hub: '',
        id: '',
      };
      const wants = { ...base, ...shared(saved, a), ...(a.name ? { name: a.name } : {}) };
      say('Pairing with the hub…');
      // an install from before the relay keeps its token, so the connector the agent has keeps working
      const got = yield* Effect.tryPromise({
        try: () =>
          pair(hub, { code: a.code, agent: a.agent, name: wants.name, ...(saved ? { token: saved.token } : {}) }),
        catch: (e) => (e instanceof HubRefused ? e : new Error(errorText(e))),
      });
      c = { ...wants, hub, id: got.id, token: got.token };
    } else {
      if (!saved)
        return yield* Effect.fail(
          new Error('Not set up yet: run the command from the hub’s “Connect your computer” sheet.'),
        );
      if (!paired(saved)) {
        return yield* Effect.fail(
          new Error('Not paired with a hub yet: run the command from the hub’s “Connect your computer” sheet.'),
        );
      }
      c = { ...saved, ...shared(saved, a), ...(a.name ? { name: a.name } : {}) };
    }
    const running = current();
    // nothing changed and it runs: nothing to do
    if (!a.code && saved && same(c, saved) && running?.phase === 'up' && running.address) {
      say(`Already running. Connector address: ${running.address}`);
      say('Done.');
      return;
    }
    saveConfig(c);
    if (running) yield* (yield* Service).stop();
    yield* Effect.tryPromise({
      try: () => ensureCloudflared(say),
      catch: (e) => new Error(errorText(e)),
    });
    if (yield* startBackground(c)) say('Done.');
  });
