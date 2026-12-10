// `agentctl setup`: guided setup; re-runnable, stops only where a person must act.
import { EMAIL, ID, RESERVED } from '@agentlab/core/names';
import { hubUrls } from '@agentlab/platform/cluster';
import { readSync } from 'node:fs';
import { hostname } from 'node:os';
import * as apply from '@/features/apply/command.ts';
import { cloudflare } from '@/features/network/index.ts';
import * as config from '@/utils/config.ts';
import type { Cluster } from '@/utils/config.ts';
import * as doctor from '@/features/doctor/command.ts';
import * as init from './utils/init.ts';
import * as install from './utils/install.ts';
import { secret } from '@/features/secrets/index.ts';
import { exists, Failed, isFile, Needs, OUT, Plan, readText, run, say, writeIfChanged } from '@/utils/util.ts';
import { wslhost } from '@/features/safeguards/index.ts';

type TextKey = 'admin' | 'domain' | 'hub_domain' | 'tinyauth_domain' | 'people' | 'agents' | 'allow_domains';
type ChoiceKey = 'reach' | 'network' | 'storage';

// `agentctl setup`'s command-line answers; null = not given.
export interface Flags {
  reach?: string | null;
  admin?: string | null;
  domain?: string | null;
  hub_domain?: string | null;
  tinyauth_domain?: string | null;
  people?: string | null;
  agents?: string | null;
  allow_domains?: string | null;
  storage?: string | null;
  android?: boolean | null;
  deploy?: string | null;
  isolation?: string | null;
  name?: string | null;
  network?: string | null;
  https?: boolean | null;
  yes?: boolean;
  config_only?: boolean;
}

export interface Facts {
  name: string;
  tailnet: string;
  kvm: boolean;
  wsl: boolean;
}

// What tomlText writes; keys appear as answers() works through the questions.
export interface Answers {
  reach: string; // a REACH key
  admin?: string | null;
  domain?: string | null;
  hub_domain?: string | null;
  network?: string; // a NETWORK key
  https?: boolean;
  zone?: string;
  tinyauth_domain?: string | null;
  allow_domains?: string[];
  agents: [email: string, id: string][];
  storage: string;
  android: boolean;
  deploy: string;
  isolation: string;
  name: string;
  tailscale: boolean;
}

export interface Steps {
  init: () => unknown;
  install: (cfg: Cluster) => unknown;
  cloudflare: (cfg: Cluster) => unknown;
  apply: (cfg: Cluster) => unknown;
}

export interface Where {
  hub: string;
}

export interface SetupResult {
  config: string;
  open?: Where;
}

export type Ask = (question: string) => string;

export const REACH: Record<string, string> = {
  me: 'just me, on my own network: plain ports over my tailnet or LAN, no sign-in page',
  tailnet: 'several people on one tailnet: HTTPS by tailscale serve, the tailnet is the sign-in',
  cloudflare: 'Cloudflare: a tunnel plus Cloudflare Access (Google, Microsoft or a code by email)',
  tinyauth: 'Google sign-in on the server itself (public ports)',
};
export const NETWORK: Record<string, string> = {
  private: 'only devices on your Cloudflare One (WARP) client, over the tunnel: no public address at all',
  public: 'a public address with a Cloudflare sign-in page in front',
};
export const FIRST_PORT = 7101;
export const PORT_STEP = 10;
export const HUB_PORT = 7190;
export const TOOLS = ['t3', 'accounts', 'browser', 'terminal', 'files'];

// A line typed at the terminal (echoed), without its newline.
export function readLine(question: string): string {
  process.stdout.write(question);
  const bytes: number[] = [];
  const one = Buffer.alloc(1);
  for (;;) {
    let n: number;
    try {
      n = readSync(0, one, 0, 1, null);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EAGAIN') continue;
      throw error;
    }
    if (n !== 1 && !bytes.length) throw new Failed('interrupted: no answer before the input ended');
    if (n !== 1 || one[0] === 10) break;
    bytes.push(one[0] ?? 0);
  }
  return Buffer.from(bytes).toString('utf8');
}

export function machineName(): string {
  return (hostname().split('.')[0] ?? '').toLowerCase();
}

export function tailnetName(): string {
  const cli = doctor.tailscaleCli();
  if (!cli) return '';
  const [rc, out] = run([cli, 'status', '--json'], { check: false });
  if (rc) return '';
  try {
    const got = JSON.parse(out) as { Self?: { DNSName?: unknown } | null };
    const name = got.Self?.DNSName;
    return typeof name === 'string' ? name.replace(/\.+$/, '') : '';
  } catch {
    return '';
  }
}

export function facts(): Facts {
  return { name: machineName(), tailnet: tailnetName(), kvm: exists('/dev/kvm'), wsl: wslhost.isWsl() };
}

function repr(s: string): string {
  return `'${s}'`;
}

// 'sara@example.com=2, omar@example.com' -> [['sara@example.com', 2], ['omar@example.com', 1]].
export function parsePeople(text: string): [string, number][] {
  const out: [string, number][] = [];
  for (const part of text.trim().split(/[,\s]+/)) {
    if (!part) continue;
    const at = part.indexOf('=');
    const [email, n] = at < 0 ? [part, ''] : [part.slice(0, at), part.slice(at + 1)];
    if (!EMAIL.test(email)) throw new Failed(`${repr(email)} is not an email address`);
    if (n && !/^\d+$/.test(n)) throw new Failed(`${repr(part)}: the number of agents must be a whole number`);
    out.push([email.toLowerCase(), Number(n || 1)]);
  }
  return out;
}

export function agentIds(people: [string, number][], given?: string[]): [string, string][] {
  const first = people[0];
  if (given?.length && first) return given.map((n): [string, string] => [first[0], n]);
  const out: [string, string][] = [];
  const used = new Set<string>();
  for (const [email, count] of people) {
    let base =
      (email.split('@')[0] ?? '')
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'agent';
    if (!/^[a-z]/.test(base)) base = `a-${base}`;
    for (let i = 0; i < count; i++) {
      let id = i === 0 ? base : `${base}-${i + 1}`;
      while (used.has(id) || RESERVED.has(id)) id += '-x';
      used.add(id);
      out.push([email, id]);
    }
  }
  return out;
}

function blank(v: unknown): boolean {
  return v === null || v === undefined || v === '' || (Array.isArray(v) && !v.length);
}

// Takes each answer from its flag, else asks at a terminal, else uses the default; collects what's missing.
export class Asker {
  readonly flags: Flags;
  readonly interactive: boolean;
  readonly ask: Ask;
  readonly missing: string[] = [];

  constructor(flags: Flags, interactive: boolean, ask: Ask = readLine) {
    this.flags = flags;
    this.interactive = interactive;
    this.ask = ask;
  }

  get(
    key: TextKey,
    question: string,
    def: string | null = null,
    flag: string | null = null,
    check?: (v: string) => unknown,
  ): string | null {
    let value: string | null | undefined = this.flags[key];
    if (blank(value) && this.interactive) {
      const shown = blank(def) ? '' : ` [${def}]`;
      for (;;) {
        value = this.ask(`${question}${shown}: `).trim() || def;
        try {
          if (check && !blank(value)) check(value ?? '');
          break;
        } catch (error) {
          if (!(error instanceof Failed)) throw error;
          process.stderr.write(`  ${error.message}\n`);
        }
      }
    }
    if (blank(value)) value = def;
    if (blank(value) || value === undefined || value === null) {
      this.missing.push(`--${(flag ?? key).replaceAll('_', '-')}`);
      return null;
    }
    if (check) check(value);
    return value;
  }

  choose(key: ChoiceKey, question: string, options: Record<string, string>, def: string): string {
    const keys = Object.keys(options);
    if (this.interactive && !this.flags[key]) {
      say(question);
      keys.forEach((k, i) => {
        say(`  ${i + 1}. ${options[k]}`);
      });
      for (;;) {
        const pick = this.ask(`Choose 1-${keys.length} [${keys.indexOf(def) + 1}]: `).trim();
        if (!pick) return def;
        if (/^\d+$/.test(pick) && Number(pick) >= 1 && Number(pick) <= keys.length)
          return keys[Number(pick) - 1] ?? def;
        if (pick in options) return pick;
      }
    }
    const value = this.flags[key] || def;
    if (!(value in options)) throw new Failed(`--${key.replaceAll('_', '-')} must be one of: ${keys.join(', ')}`);
    return value;
  }

  yes(question: string, def = true): boolean {
    if (!this.interactive) return def;
    const reply = this.ask(`${question} [${def ? 'Y/n' : 'y/N'}]: `)
      .trim()
      .toLowerCase();
    return reply ? reply.startsWith('y') : def;
  }
}

function checkEmail(v: string): void {
  if (!EMAIL.test(v)) throw new Failed(`${repr(v)} is not an email address`);
}

function checkNames(v: string): void {
  for (const n of split(v)) {
    if (!ID.test(n) || RESERVED.has(n)) throw new Failed(`${repr(n)}: use lowercase letters, digits and dashes`);
  }
}

export function split(v: string | string[] | null | undefined): string[] {
  if (Array.isArray(v)) return v;
  return String(v ?? '')
    .split(/[,\s]+/)
    .filter((x) => x && x !== '-');
}

export function answers(flags: Flags, asker: Asker, machine: Facts): Answers {
  const reach = asker.choose('reach', 'How will you reach your agents?', REACH, flags.reach || 'me');
  const admin = asker.get('admin', 'Your email (you are the admin)', null, null, checkEmail);
  const a: Partial<Answers> & { reach: string } = { reach, admin };
  if (reach === 'me') {
    const defHost = machine.tailnet ? (machine.tailnet.split('.')[0] ?? '') : machine.name;
    a.domain = asker.get('domain', 'The name you reach this machine by', defHost);
    const wanted = asker.get('agents', 'Your agents (names, comma separated)', 'main', null, checkNames);
    a.agents = agentIds([[admin || 'you@example.com', 1]], split(wanted));
  } else {
    if (reach === 'tailnet') {
      a.domain = asker.get('domain', "This machine's tailnet name", machine.tailnet || null);
      a.hub_domain = a.domain;
    } else {
      a.domain = asker.get('domain', 'The address for the agents, e.g. agents.example.com');
      const zone = (a.domain || 'example.com').split('.').slice(1).join('.') || 'example.com';
      a.hub_domain = asker.get('hub_domain', 'The address for the dashboard', `agents-hub.${zone}`);
      if (reach === 'cloudflare') {
        a.network = asker.choose('network', 'Who can reach the addresses?', NETWORK, 'private');
        a.https = a.network === 'private' && flags.https !== false;
        a.zone = zone;
      }
      if (reach === 'tinyauth') {
        a.tinyauth_domain = asker.get('tinyauth_domain', 'The address for the sign-in page', `agents-auth.${zone}`);
      }
      a.allow_domains = split(
        asker.get('allow_domains', 'Let everyone with an email at these domains sign in (optional)', '-'),
      );
    }
    const people = asker.get(
      'people',
      'Who gets agents? emails, "=N" for more than one (e.g. sara@example.com=2, omar@example.com)',
      admin || null,
      null,
      parsePeople,
    );
    a.agents = people ? agentIds(parsePeople(people)) : [];
  }
  const owners = new Set(a.agents.map(([email]) => email));
  a.storage = asker.choose(
    'storage',
    'Disk space:',
    {
      shared: 'one pool for everyone (simplest)',
      'per-person': "a capped disk per person (one can't fill it for all)",
    },
    owners.size > 1 ? 'per-person' : 'shared',
  );
  a.android = flags.android ?? (machine.kvm && asker.yes('Add the Android emulator (needs about 5 GB)?', machine.kvm));
  a.deploy = flags.deploy || 'compose';
  a.isolation = flags.isolation || (machine.wsl ? 'unconfined' : 'sysbox');
  a.name = flags.name || machine.name;
  a.tailscale = Boolean(machine.tailnet);
  return a as Answers;
}

const q = (v: unknown): string => JSON.stringify(v);

// cluster.toml for these answers: only what differs from the defaults.
export function tomlText(a: Answers): string {
  const lines = [
    '# Written by `agentctl setup`. Change anything, then run `agentctl apply`.',
    '',
    '[cluster]',
    `name = ${q(a.name)}`,
    `domain = ${q(a.domain ?? null)}`,
  ];
  if (a.hub_domain && a.reach !== 'me') lines.push(`hub_domain = ${q(a.hub_domain)}`);
  if (a.https) lines.push(`pair_domain = ${q(`{id}-t3.${a.zone ?? ''}`)}`);
  if (a.reach === 'me') {
    lines.push(`hub_domain = ${q(a.tailscale ? a.domain : 'agentlab-hub')}`);
    lines.push('publish_address = "0.0.0.0"          # the tools listen on these ports on your network');
  }
  if (a.deploy !== 'compose') lines.push(`deploy = ${q(a.deploy)}`);
  if (a.isolation !== 'sysbox') {
    lines.push(
      `isolation = ${q(a.isolation)}${a.isolation === 'unconfined' ? '   # Sysbox needs a regular Linux host' : ''}`,
    );
  }
  let mode =
    ({ me: a.tailscale ? 'tailscale' : 'none', tailnet: 'tailscale' } as Record<string, string>)[a.reach] ?? a.reach;
  if (mode === 'cloudflare') mode = 'cloudflare-access';
  lines.push('', '[auth]', `mode = ${q(mode)}`, `admins = [${q(a.admin ?? null)}]`);
  if (a.allow_domains?.length) lines.push(`allow_domains = ${pyList(a.allow_domains)}`);
  if (mode === 'tinyauth') lines.push('', '[auth.tinyauth]', `domain = ${q(a.tinyauth_domain ?? null)}`);
  if (mode === 'cloudflare-access') {
    const note = a.network === 'private' ? '   # only through the Cloudflare One client' : '';
    lines.push('', '[auth.cloudflare]', `network = ${q(a.network)}${note}`);
    if (a.https) lines.push("https = true                       # a Let's Encrypt certificate; nothing on devices");
  }
  if (a.storage !== 'shared') lines.push('', '[storage]', `mode = ${q(a.storage)}`);
  if (a.android) lines.push('', '[android]', 'enabled = true');
  if (a.reach === 'me') {
    lines.push(
      '',
      '[hub]',
      `publish = ${HUB_PORT}                       # the dashboard: http://${a.domain}:${HUB_PORT}`,
    );
  }
  a.agents.forEach(([email, id], n) => {
    lines.push('', '[[agents]]', `id = ${q(id)}`, `owner = ${q(email)}`);
    if (a.reach === 'me') {
      const base = FIRST_PORT + n * PORT_STEP;
      lines.push('[agents.publish]');
      TOOLS.forEach((tool, i) => lines.push(`${tool} = ${base + i}`));
    }
  });
  return `${lines.join('\n')}\n`;
}

// json.dumps of a list: ["a", "b"].
function pyList(items: string[]): string {
  return `[${items.map((x) => q(x)).join(', ')}]`;
}

export function summary(a: Answers): string[] {
  const people = [...new Set(a.agents.map(([e]) => e))].sort();
  return [
    `reach: ${REACH[a.reach]}`,
    `address: ${a.domain}${a.hub_domain && a.reach !== 'me' ? `, dashboard ${a.hub_domain}` : ''}`,
    `agents: ${a.agents.map(([, id]) => id).join(', ')} for ${people.join(', ')}`,
    `storage: ${a.storage}; Android: ${a.android ? 'yes' : 'no'}; isolation: ${a.isolation}`,
  ];
}

// True when cluster.toml was written; a different existing one is replaced only after a yes, keeping a backup.
export function writeConfig(path: string, text: string, asker: Asker, force: boolean | undefined): boolean {
  const old = readText(path);
  if (old === text) {
    say(`${path} already matches`);
    return false;
  }
  if (old !== undefined) {
    if (!(force || asker.yes(`Replace ${path}? (the current one is kept as ${path}.before-setup)`, false))) {
      throw new Needs(`${path} already exists and differs: re-run with --yes to replace it, or edit it directly`);
    }
    writeIfChanged(`${path}.before-setup`, old, 0o640);
  }
  writeIfChanged(path, text, 0o640);
  say(`wrote ${path}`);
  return true;
}

// Secrets this cluster can't run without that aren't saved yet: [name, why].
export function neededSecrets(cfg: Cluster): [string, string][] {
  const out: [string, string][] = [];
  if (cfg.auth.mode === 'cloudflare-access' || cfg.auth.ingress === 'cloudflared') {
    out.push([
      'cloudflare-api',
      'a Cloudflare API token (My Profile → API Tokens → Create Token → Custom) with ' +
        cloudflare
          .neededPermissions(cfg)
          .map((k) => cloudflare.PERMISSIONS[k])
          .join('; '),
    ]);
  }
  if (cfg.auth.mode === 'tinyauth') {
    const why = `a Google OAuth client (redirect https://${cfg.tinyauth.domain}/api/oauth/callback/google)`;
    out.push(['tinyauth-google-id', `the client id of ${why}`], ['tinyauth-google-secret', 'its client secret']);
  }
  const files = secret.known(cfg);
  return out.filter(([n]) => !isFile(files.get(n)?.[1] ?? ''));
}

export function gatherSecrets(cfg: Cluster, asker: Asker): void {
  for (const [name, why] of neededSecrets(cfg)) {
    if (!asker.interactive) {
      throw new Needs(`needed: ${why}. Save it with \`agentctl secret set ${name}\`, then run agentctl setup again`);
    }
    say(`agentlab needs ${why}.`);
    secret.setSecret(cfg, name);
  }
}

// Run a step; when it needs a person, say what and, at a terminal, wait and retry.
export async function untilDone<T>(step: () => T | Promise<T>, asker: Asker, attempts = 10): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await step();
    } catch (error) {
      if (!(error instanceof Needs) || !asker.interactive) throw error;
      say(`\n${error.message}`);
      asker.ask('Press Enter when that is done (Ctrl-C to stop; `agentctl setup` picks up from here later)');
    }
  }
  return step();
}

function hasAnswers(flags: Flags): boolean {
  return (['reach', 'admin', 'domain', 'people', 'agents'] as const).some((k) => !blank(flags[k]));
}

export function where(cfg: Cluster): Where {
  const { url: hub, full } = hubUrls(cfg);
  const also = full === hub ? '' : ` (or ${full})`;
  say(`\nDone. Open your dashboard at ${hub}${also} and sign in to Claude or Codex there.`);
  return { hub };
}

export interface SetupOptions {
  ask?: Ask;
  interactive?: boolean;
  steps?: Steps;
  facts?: () => Facts;
}

export async function setup(configPath: string, flags: Flags, opts: SetupOptions = {}): Promise<SetupResult> {
  const interactive = opts.interactive ?? (!OUT.json && Boolean(process.stdin.isTTY));
  const asker = new Asker(flags, interactive, opts.ask ?? readLine);
  const steps: Steps = opts.steps ?? {
    init: () => init.init(configPath),
    install: (cfg) => install.install(cfg, configPath),
    cloudflare: (cfg) => cloudflare.setup(cfg, new Plan(false), configPath),
    apply: (cfg) => apply.apply(cfg, configPath, false, null, false),
  };
  let keep = exists(configPath) && !hasAnswers(flags);
  if (keep && interactive) keep = asker.yes(`Keep the configuration in ${configPath}?`, true);
  if (keep) {
    say(`using ${configPath}`);
  } else {
    const a = answers(flags, asker, (opts.facts ?? facts)());
    if (asker.missing.length) {
      throw new Needs(`setup needs: ${asker.missing.join(', ')} (or run it at a terminal to be asked)`);
    }
    for (const line of summary(a)) say(`  ${line}`);
    const text = tomlText(a);
    config.resolve(config.parseToml(text));
    if (flags.config_only) {
      writeConfig(configPath, text, asker, flags.yes);
      return { config: configPath };
    }
    if (interactive && !asker.yes('Set it up like this?', true)) throw new Failed('stopped; nothing was changed');
    writeConfig(configPath, text, asker, flags.yes);
  }
  await steps.init();
  let cfg = config.load(configPath);
  gatherSecrets(cfg, asker);
  const loaded = cfg;
  await untilDone(() => steps.install(loaded), asker);
  if (cfg.auth.mode === 'cloudflare-access' || cfg.auth.ingress === 'cloudflared') {
    await untilDone(() => steps.cloudflare(loaded), asker);
    cfg = config.load(configPath); // reload: setup wrote the team and the Access audience
  }
  await steps.apply(cfg);
  return { config: configPath, open: where(cfg) };
}
