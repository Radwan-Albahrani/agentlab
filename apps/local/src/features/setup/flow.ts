// The questions, each with a plain default: what to share, how the agent reaches it, and what each way needs.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { cancel, confirm, isCancel, log, note, password, select, spinner, text } from '@clack/prompts';
import {
  connectorName,
  CONNECTOR_NAME,
  LEVELS,
  LOCAL_LEVELS,
  LOCAL_WAYS,
  TERMINAL_WARNING,
  WAYS,
  type LocalLevel,
  type LocalWay,
} from '@agentlab/core/local-rules';
import { DEFAULT_PORT, newToken, type Config } from '../../utils/config.ts';
import { system } from '../../utils/paths.ts';
import { follow, openBrowser, stopChild } from '../../utils/proc.ts';
import { freePort } from '../server/index.ts';
import { INSTALLS, openTailscale, programOf, TAILSCALE_LOGIN, tailscaleState } from '../tunnel/index.ts';

export class Cancelled extends Error {}

function answer<T>(value: T): Exclude<T, symbol> {
  if (isCancel(value)) {
    cancel('Nothing changed.');
    throw new Cancelled('cancelled');
  }
  return value as Exclude<T, symbol>;
}

const home = homedir();
const tilde = (p: string) => (p.startsWith(home) ? `~${p.slice(home.length)}` : p);
const expand = (p: string) => resolve(p.trim().replace(/^~(?=$|[/\\])/, home));

async function chooseFolders(was: string[]): Promise<string[]> {
  const suggested = was.length ? was.map(tilde).join(', ') : tilde(join(home, 'projects'));
  const raw = answer(
    await text({
      message: 'Which folders may the agent read and change? Separate several with commas.',
      initialValue: suggested,
      validate: (v) => (v?.trim() ? undefined : 'Name at least one folder'),
    }),
  );
  const folders = [...new Set(raw.split(',').map(expand).filter(Boolean))];
  for (const f of folders) {
    if (existsSync(f)) {
      if (!statSync(f).isDirectory()) throw new Error(`${tilde(f)} is a file, not a folder`);
      continue;
    }
    const make = answer(await confirm({ message: `${tilde(f)} doesn't exist yet. Create it?`, initialValue: true }));
    if (!make) throw new Error(`${tilde(f)} doesn't exist`);
    mkdirSync(f, { recursive: true });
  }
  return folders;
}

async function chooseLevel(was?: LocalLevel): Promise<LocalLevel> {
  const level = answer(
    await select<LocalLevel>({
      message: 'What may the agent use on this computer?',
      initialValue: was ?? 'files',
      options: LOCAL_LEVELS.map((l) => ({
        value: l,
        label: l === 'files' ? `${LEVELS[l].title} (recommended)` : LEVELS[l].title,
        hint: LEVELS[l].detail,
      })),
    }),
  );
  if (level === 'files') return level;
  log.warn(`${TERMINAL_WARNING.title}. ${TERMINAL_WARNING.detail}. ${TERMINAL_WARNING.more}`);
  const sure = answer(await confirm({ message: 'Share files and the terminal anyway?', initialValue: false }));
  if (!sure) return 'files';
  log.info('Desktop Commander’s usage stats will be turned off in its config.');
  return level;
}

// The way's program, installed now if it wasn't: says how, opens its download page, and looks again.
async function needProgram(way: Exclude<LocalWay, 'network'>): Promise<string> {
  for (;;) {
    const program = programOf(way);
    if (program) return program;
    const i = INSTALLS[way];
    log.warn(`${WAYS[way].title} isn't installed on this computer. Install it with:\n  ${i.how[system()]}`);
    if (!(await openBrowser(i.page))) log.info(`Or download it from ${i.page}`);
    const again = answer(await confirm({ message: 'Installed it? Look again', initialValue: true }));
    if (!again) throw new Cancelled('cancelled');
  }
}

async function signInTailscale(program: string): Promise<void> {
  if ((await tailscaleState(program)).running) return;
  const wait = spinner();
  wait.start('Signing in to Tailscale: approve it in your browser');
  let shown = false;
  const child = follow(program, ['login'], (line) => {
    const url = TAILSCALE_LOGIN.exec(line)?.[0];
    if (!url || shown) return;
    shown = true;
    void openBrowser(url).then((opened) => {
      wait.message(opened ? 'Approve the sign-in in your browser' : `Open ${url} to sign in`);
    });
  });
  try {
    for (let i = 0; i < 300; i += 1) {
      if ((await tailscaleState(program)).running) {
        wait.stop('Signed in to Tailscale');
        return;
      }
      if (child.exitCode !== null && child.exitCode !== 0) break;
      await Bun.sleep(1000);
    }
    wait.error('Tailscale isn’t signed in');
    const how = system() === 'linux' ? 'sudo tailscale up' : 'the Tailscale app (its menu → Log in), or tailscale up';
    throw new Error(`Sign in with ${how}, then run agentlab-local again.`);
  } finally {
    await stopChild(child);
  }
}

// Funnel needs the tailnet's OK once: a short run of it shows the approval link, opened in the browser.
async function approveFunnel(program: string, port: number): Promise<void> {
  const wait = spinner();
  wait.start('Turning on Tailscale Funnel');
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('ok') });
  try {
    const opened = await openTailscale(
      program,
      port,
      (url) => {
        void openBrowser(url).then((ok) => {
          wait.message(ok ? 'Allow Funnel in your browser' : `Open ${url} to allow Funnel`);
        });
      },
      undefined,
      600_000,
    );
    await opened.stop();
    wait.stop(`Funnel works: ${opened.address.replace(/\/mcp$/, '')}`);
  } catch (e) {
    wait.error('Funnel didn’t start');
    throw e;
  } finally {
    await server.stop(true);
  }
}

async function chooseWay(was: Config | undefined, port: number): Promise<Pick<Config, 'way' | 'ngrok' | 'cloudflare'>> {
  const way = answer(
    await select<LocalWay>({
      message: 'How will the agent reach this computer?',
      initialValue: was?.way ?? 'tailscale',
      options: LOCAL_WAYS.map((w) => ({ value: w, label: WAYS[w].title, hint: WAYS[w].detail })),
    }),
  );
  if (way === 'network') {
    log.info(
      'It listens on your network over plain http, which only reaches a private address and isn’t encrypted there. The agent’s server must be on the same LAN or VPN.',
    );
    return { way };
  }
  const program = await needProgram(way);
  if (way === 'tailscale') {
    await signInTailscale(program);
    await approveFunnel(program, port);
    return { way };
  }
  if (way === 'ngrok') {
    note('dashboard.ngrok.com → Your Authtoken. Its free dev domain stays the same, so the address does too.', 'ngrok');
    const authtoken = answer(
      await password({
        message: 'Your ngrok authtoken',
        validate: (v) => (v?.trim() ? undefined : 'Paste the authtoken'),
      }),
    ).trim();
    return { way, ngrok: { authtoken } };
  }
  note(
    `In Cloudflare’s dashboard: Zero Trust → Networks → Tunnels → Create a tunnel (cloudflared). Give it a public hostname on your domain with the service http://localhost:${port}. Quick tunnels (trycloudflare.com) don’t work: they drop streaming and change address.`,
    'Cloudflare Tunnel',
  );
  const pasted = answer(
    await password({
      message: 'The tunnel’s token (or the whole command it shows)',
      validate: (v) => (v?.trim() ? undefined : 'Paste the token'),
    }),
  );
  const token = /--token\s+(\S+)/.exec(pasted)?.[1] ?? /eyJ\S+/.exec(pasted)?.[0] ?? pasted.trim();
  const hostname = answer(
    await text({
      message: 'The public hostname you gave it',
      placeholder: 'mcp.example.com',
      initialValue: was?.cloudflare?.hostname ?? '',
      validate: (v) =>
        /^(https?:\/\/)?[a-z0-9.-]+\.[a-z]{2,}\/?$/i.test(v?.trim() ?? '')
          ? undefined
          : 'A hostname, like mcp.example.com',
    }),
  )
    .trim()
    .replace(/^https?:\/\//, '')
    .replace(/\/$/, '');
  return { way, cloudflare: { token, hostname } };
}

function hubLink(was: string): string {
  const given = process.env['AGENTLAB_HUB']?.trim() ?? '';
  return /^https?:\/\/\S+$/i.test(given) ? given : was;
}

export async function askSetup(was: Config | undefined): Promise<Config> {
  const level = await chooseLevel(was?.level);
  const folders = level === 'files' ? await chooseFolders(was?.folders ?? []) : [];
  const port = was?.port ?? freePort(DEFAULT_PORT);
  const reach = await chooseWay(was, port);
  const name = answer(
    await text({
      message: 'Its name in the hub',
      initialValue: was?.name ?? connectorName(hostname()),
      validate: (v) =>
        CONNECTOR_NAME.test(v ?? '') ? undefined : '2-31 lowercase letters, digits or dashes, starting with a letter',
    }),
  );
  return {
    version: 1,
    name,
    level,
    folders,
    port,
    token: was?.token ?? newToken(),
    hub: hubLink(was?.hub ?? ''),
    address: '',
    ...reach,
  };
}
