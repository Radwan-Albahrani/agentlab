// `status`, `show`, `stop`, `rotate` and `uninstall`: each reads what the background instance wrote, acts, and says
// what it did in one line.
import { existsSync, rmSync } from 'node:fs';
import { basename } from 'node:path';
import { log } from '@clack/prompts';
import { Effect } from 'effect';
import { forgetConfig, loadConfig, newToken, saveConfig } from '../../utils/config.ts';
import { configDir, logFile, system } from '../../utils/paths.ts';
import { connectorBox, done, failed } from '../../utils/say.ts';
import { selfCommand, Service } from '../service/index.ts';
import { startBackground } from '../setup/index.ts';
import { current, lastLines } from '../../utils/running.ts';

const NOT_SET_UP = 'Not set up yet: run agentlab-local to set it up.';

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
    log.info(NOT_SET_UP);
    return;
  }
  const r = current();
  if (!r) {
    log.info('Stopped. agentlab-local starts it.');
  } else {
    const check = r.check
      ? r.check.ok
        ? `last check ${since(r.check.at)} ago: works`
        : `last check ${since(r.check.at)} ago failed: ${r.check.why}`
      : 'not checked yet';
    const line = `Running for ${since(r.startedAt)} · process ${r.pid} · ${r.address || 'no address yet'} · ${check}`;
    if (r.phase === 'failed') log.warn(`${line}${r.error && r.error !== r.check?.why ? ` · ${r.error}` : ''}`);
    else log.success(line);
  }
  const lines = lastLines(8);
  if (lines.length) log.message(`Log: ${logFile()}\n${lines.join('\n')}`);
});

export const show = Effect.sync(() => {
  const c = loadConfig();
  if (!c) {
    log.info(NOT_SET_UP);
    return;
  }
  const address = current()?.address || c.address;
  if (!address) {
    log.info('It hasn’t been reachable yet: agentlab-local starts it and checks the address.');
    return;
  }
  connectorBox(c, address);
  if (!current()) log.warn('It isn’t running now: agentlab-local starts it.');
});

export const stop = Effect.gen(function* stopIt() {
  const was = yield* (yield* Service).stop();
  done(was ? 'Stopped, and it won’t start on its own again. agentlab-local starts it.' : 'Nothing was running.');
});

export const rotate = Effect.gen(function* rotateToken() {
  const c = loadConfig();
  if (!c) {
    log.info(NOT_SET_UP);
    return;
  }
  const running = Boolean(current());
  const next = { ...c, token: newToken() };
  saveConfig(next);
  if (!running) {
    done('New token saved; the old one no longer works. agentlab-local starts it with the new one.');
    return;
  }
  yield* (yield* Service).stop();
  if (yield* startBackground(next))
    done('New token in use; the old one no longer works. Paste the new one in the hub.');
});

// The binary itself, when it is one (not Bun running the source).
function binary(): string | undefined {
  const [command, script] = selfCommand();
  return script || !command || /^bun(\.exe)?$/.test(basename(command)) ? undefined : command;
}

export const uninstall = Effect.gen(function* removeAll() {
  yield* (yield* Service).stop();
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
  done(`Removed the background service, your setup in ${dir}${bin ? ` and ${bin}` : ''}.`);
});

export const notSetUp = () => {
  failed(NOT_SET_UP);
};
