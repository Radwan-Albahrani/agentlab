// `status`, `show`, `stop`, `rotate` and `uninstall`: each reads what the background instance wrote, acts, and says
// what it did in one line.
import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { Effect } from 'effect';
import { forgetConfig, loadConfig, newToken, paired, saveConfig } from '@/core/config.ts';
import { configDir, logFile, system } from '@/core/utils/paths.ts';
import { failed, say } from '@/core/say.ts';
import { connectorAddress, forget, report } from '@/features/hub/index.ts';
import { selfCommand, Service } from '@/features/service/index.ts';
import { startBackground } from '@/features/setup/index.ts';
import { current, lastLines } from '@/core/running.ts';
import { errorText } from '@agentlab/platform/utils/text';

const NOT_SET_UP = 'Not set up yet: run the command from the hub’s “Connect your computer” sheet.';

export function since(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h} h ${m % 60} min` : `${Math.floor(h / 24)} days`;
}

export const status = Effect.sync(() => {
  const c = loadConfig();
  if (!c) {
    say(NOT_SET_UP);
    return;
  }
  const r = current();
  if (!paired(c)) say('Not paired with a hub yet: run the command from the hub’s sheet.');
  else if (!r) {
    say('Stopped. agentlab-local starts it.');
  } else {
    const check = r.check
      ? r.check.ok
        ? `last check ${since(r.check.at)} ago: works`
        : `last check ${since(r.check.at)} ago failed: ${r.check.why}`
      : 'not checked yet';
    const line = `Running for ${since(r.startedAt)} · process ${r.pid} · ${r.address || 'no address yet'} · ${check}`;
    say(r.phase === 'failed' ? `${line}${r.error && r.error !== r.check?.why ? ` · ${r.error}` : ''}` : line);
  }
  const lines = lastLines(8);
  if (lines.length) say(`Log: ${logFile()}\n${lines.join('\n')}`);
});

export const show = Effect.sync(() => {
  const c = loadConfig();
  if (!c) {
    say(NOT_SET_UP);
    return;
  }
  if (!paired(c)) {
    say('Not paired with a hub yet: run the command from the hub’s sheet.');
    return;
  }
  for (const line of ['Connector address', connectorAddress(c), '', 'Token', c.token]) say(line);
  if (!current()) say('\nIt isn’t running now: agentlab-local starts it.');
});

export const stop = Effect.gen(function* stopIt() {
  const was = yield* (yield* Service).stop();
  say(was ? 'Stopped, and it won’t start on its own again. agentlab-local starts it.' : 'Nothing was running.');
});

// A new token, told to the hub with the old one first so the relay never refuses the connector's computer.
export const rotate = Effect.gen(function* rotateToken() {
  const c = loadConfig();
  if (!c || !paired(c)) {
    say(NOT_SET_UP);
    return;
  }
  const tunnel = current()?.tunnel;
  if (!tunnel) {
    failed('It has to be running to change its token: agentlab-local starts it, then run this again.');
    return;
  }
  const next = { ...c, token: newToken() };
  yield* Effect.tryPromise({
    try: () => report(c, { url: tunnel, why: '', token: next.token }),
    catch: (e) => new Error(`the hub did not take the new token: ${errorText(e)}`),
  });
  saveConfig(next);
  yield* (yield* Service).stop();
  if (yield* startBackground(next))
    say('New token in use; the old one no longer works. Paste the new one into the agent’s connector.');
});

// The binary itself, when it is one (not Bun running the source).
function binary(): string | undefined {
  const [command, script] = selfCommand();
  return script || !command || /^bun(\.exe)?$/.test(basename(command)) ? undefined : command;
}

export const uninstall = Effect.gen(function* removeAll() {
  yield* (yield* Service).stop();
  const c = loadConfig();
  // the hub forgets it too; when it can't be told (offline), the sheet's Forget does it
  if (c && paired(c)) yield* Effect.promise(() => forget(c).catch(() => undefined));
  const dir = configDir();
  forgetConfig(dir);
  const bin = binary();
  if (bin && existsSync(bin)) {
    if (system() === 'windows') {
      // a running program's file can't be deleted on Windows: a detached shell does it once this one has exited
      Bun.spawn(['cmd.exe', '/d', '/c', `ping -n 3 127.0.0.1 >nul & del /f /q "${bin}"`], {
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      }).unref();
    } else {
      rmSync(bin, { force: true });
    }
  }
  say(`Removed the background service, your setup in ${dir}${bin ? ` and ${bin}` : ''}.`);
});

export const notSetUp = () => {
  failed(NOT_SET_UP);
};
