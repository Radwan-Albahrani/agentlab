// Per-start configuration the entrypoint delegates:
//   agent-config codex <config.toml> <command>   register the browser tool in Codex's config, replacing older forms
//   agent-config notes <agent id>                environment notes for the agents (CLAUDE.md / AGENTS.md are theirs)
//   agent-config rtk                             rtk's config (Pro hint and telemetry off); drops the old Codex hook
//   agent-config skills                          install our skills for Claude Code and Codex (only our own folders)
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { ModelsView, TIERS, type Resolved, type Tier } from '@agentlab/core/models';
import { dirname, join } from 'node:path';
import { names } from '../../../../agent-tools/companion/live.ts';
import { errorText } from '@agentlab/platform/utils/text';

export const INSTRUCTIONS = '/etc/agent/agent-instructions.md';
export const SETTINGS = join('.config', 'agent', 'settings.json'); // in the home; the Accounts app writes it
export const MODEL_TIERS = join('.config', 'agent', 'model-tiers.json'); // the tiers Accounts resolved (its models feature)
export const SKILLS = '/etc/agent/skills';
const BUILTIN_BEGIN = '# BEGIN agent-builtin (written by the container entrypoint on every start)';
const ALREADY_TOLD = ['agent-environment', 'Your environment (agent:', 'Your environment (agent profile'];
// our span of CLAUDE.md / AGENTS.md; every byte outside it belongs to the agent
const BLOCK = /<!-- BEGIN agent-environment\b[^\n]*?-->(\r?\n)([\s\S]*?)<!-- END agent-environment -->/;
export const BLOCK_BEGIN = '<!-- BEGIN agent-environment (managed by agentlab; edits here are overwritten) -->';
export const BLOCK_END = '<!-- END agent-environment -->';
const MANAGED = '.agentlab-managed'; // marks a skill folder as ours to replace
const USAGE = `usage:
  agent-config codex <config.toml> <command>   register the browser tool in Codex's config
  agent-config notes <agent id>                environment notes for the agents
  agent-config rtk                             rtk's config (Pro hint and telemetry off); drops the old Codex hook
  agent-config skills                          install our skills for Claude Code and Codex
`;

function read(path: string): string {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}

// Codex's config with exactly one browser-tool entry; `codex mcp` rewrites can drop our markers, so every form goes.
export function codexWithBrowser(config: string, command: string): string {
  let text = config.replace(/\n?# BEGIN agent-builtin[\s\S]*?# END agent-builtin\n?/g, '\n');
  text = text.replace(/^\[mcp_servers\.playwright(\.[^\]]+)?\]\n(?:(?![[#])[^\n]*\n?)*/gm, '');
  text = text.replace(/^# (BEGIN|END) agent-builtin.*\n?/gm, '');
  text = text.replace(/\n{3,}/g, '\n\n').trimEnd();
  if (!/^cli_auth_credentials_store/m.test(text)) text = `cli_auth_credentials_store = "file"\n${text}`; // no keyring
  const block =
    `${BUILTIN_BEGIN}\n[mcp_servers.playwright]\ncommand = "${command}"\nargs = []\n` +
    'env = { DISPLAY = ":99" }\nstartup_timeout_sec = 60\n# END agent-builtin\n';
  return `${text}\n\n${block}`;
}

// Never writes a config Codex can't read: an unparsable result throws first.
export function writeCodex(path: string, command: string): void {
  const updated = codexWithBrowser(read(path), command);
  Bun.TOML.parse(updated);
  writeFileSync(path, updated); // in place, like Codex itself: the file keeps its mode and any link
}

// Keeps or drops each optional <!-- name --> ... <!-- /name --> section.
export function sections(text: string, keep: Record<string, boolean>): string {
  let out = text;
  for (const [name, on] of Object.entries(keep)) {
    if (!on) out = out.replace(new RegExp(`<!-- ${name} -->[\\s\\S]*?<!-- /${name} -->\\n?`, 'g'), '');
    out = out.replace(new RegExp(`<!-- /?${name} -->\\n?`, 'g'), '');
  }
  return out.trim();
}

// `text` with its managed block's content replaced by `body` (line endings kept); null when it has none.
export function refreshBlock(text: string, body: string): string | null {
  const m = BLOCK.exec(text);
  if (!m) return null;
  const nl = m[1] ?? '\n';
  const inner = body.replaceAll('\r\n', '\n').replaceAll('\n', nl);
  return text.slice(0, m.index) + BLOCK_BEGIN + nl + inner + nl + BLOCK_END + text.slice(m.index + m[0].length);
}

// The file with its line endings kept; null when missing or not UTF-8.
function raw(path: string): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path)); // a BOM is kept
  } catch {
    return null;
  }
}

function setting(home: string, key: string): unknown {
  try {
    const settings: unknown = JSON.parse(read(join(home, SETTINGS)) || '{}');
    return typeof settings === 'object' && settings !== null && key in settings
      ? (settings as Record<string, unknown>)[key]
      : undefined;
  } catch {
    return undefined;
  }
}

// Whether the owner turned code mode on (the Sign-ins page).
export function codeMode(home: string): boolean {
  return setting(home, 'code_mode') === true;
}

// Whether the code index is on: unless the owner turned it off (the Sign-ins page).
export function codeIndex(home: string): boolean {
  return setting(home, 'code_index') !== false;
}

// Whether token efficiency mode is on (rtk compresses shell output): unless the owner turned it off (the hub's toggle).
// image/rtk-shims/rtk-shim reads the same key from the same file.
export function tokenEfficiency(home: string): boolean {
  return setting(home, 'token_efficiency') !== false;
}

// Codex's hooks.json without the rtk hook older images registered (the wrappers in image/rtk-shims replaced it); the
// owner's other hooks stay. Throws on a file that isn't JSON, which is then left as it is.
export function codexWithoutRtkHook(current: string): string {
  if (!current.trim()) return current;
  const doc = JSON.parse(current) as { hooks?: { PreToolUse?: unknown } };
  const before = doc.hooks?.PreToolUse;
  if (!doc.hooks || !Array.isArray(before)) return current;
  const kept = before.filter((entry) => !JSON.stringify(entry).includes('rtk-hook codex'));
  if (kept.length === before.length) return current;
  const { PreToolUse: _dropped, ...others } = doc.hooks;
  const hooks = kept.length ? { ...others, PreToolUse: kept } : others;
  return `${JSON.stringify({ ...doc, hooks }, null, 2)}\n`;
}

// rtk's config with its Pro hint and telemetry off, other settings kept (a key already there is replaced in place,
// a missing section is added).
export function rtkConfig(current: string): string {
  let text = current;
  for (const [section, key, value] of [
    ['display', 'pro_hint', 'false'],
    ['telemetry', 'enabled', 'false'],
  ] as const) {
    const header = new RegExp(`^\\[${section}\\][^\\n]*\\n`, 'm');
    const body = new RegExp(`(^\\[${section}\\][^\\n]*\\n(?:(?!\\[)[^\\n]*\\n)*?)${key}[ \\t]*=[^\\n]*`, 'm');
    if (body.test(text)) text = text.replace(body, `$1${key} = ${value}`);
    else if (header.test(text)) text = text.replace(header, (h) => `${h}${key} = ${value}\n`);
    else text = `${text.trimEnd()}${text.trim() ? '\n\n' : ''}[${section}]\n${key} = ${value}\n`;
  }
  return text;
}

// rtk's setup for this agent: its config, and the old Codex hook gone. The wrappers need nothing per agent.
export function writeRtk(home: string): void {
  const hooks = join(home, '.codex', 'hooks.json');
  const config = join(home, '.config', 'rtk', 'config.toml');
  const unhooked = codexWithoutRtkHook(read(hooks));
  const configured = rtkConfig(read(config));
  Bun.TOML.parse(configured);
  for (const [path, body] of [
    [hooks, unhooked],
    [config, configured],
  ] as const) {
    if (body === read(path)) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
}

// The models Accounts last resolved and the owner's settings for them; undefined until it wrote them.
export function modelView(home: string): ModelsView | undefined {
  try {
    const parsed = ModelsView.safeParse(JSON.parse(read(join(home, MODEL_TIERS))));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const TIER_USE: Record<Tier, string> = {
  quick: 'triage: sorting, classifying, short checks',
  standard: 'helpers and most tasks',
  deep: 'only where your owner asks or a ladder escalates',
};

// The tiers as the agent reads them: each one's model and its effort levels on its own provider.
export function modelNotes(view: ModelsView | undefined): string {
  const tiers: Resolved | null = view?.tiers ?? null;
  if (!tiers) {
    return 'Your tiers are not resolved yet (T3 has reported no models): ask T3 (`orchestrator_capabilities`) which models your provider offers; the strongest is the deep tier, the weakest the quick tier and the one between them the standard tier.';
  }
  const uses = view?.settings.uses;
  const lines = TIERS.map((tier) => {
    const c = tiers.tiers[tier];
    const effort = c.effort
      ? `; effort is the option \`${c.effort.option}\`: lowest \`${c.effort.levels[0]}\`, default \`${c.level ?? c.effort.default}\`, highest \`${c.effort.levels.at(-1)}\``
      : '';
    return `- **${tier}** (${TIER_USE[tier]}): model \`${c.model}\`${effort}`;
  });
  const head = `Your provider is \`${tiers.instance}\` (${tiers.driver}). Its tiers right now, from what T3 reports (they change when T3's models do):`;
  const tail = uses ? `\nHelpers run on the **${uses.helpers}** tier and triage on the **${uses.triage}** tier.` : '';
  return `${head}\n${lines.join('\n')}${tail}`;
}

export interface NotesOptions {
  android?: boolean;
  companions?: readonly string[];
  instructions?: string;
}

// Writes environment.md and refreshes (or appends once) our block in CLAUDE.md (an @import) and AGENTS.md (the text).
export function writeNotes(agent: string, home: string, opts: NotesOptions = {}): void {
  const companions = opts.companions ?? [];
  const models = modelView(home);
  const efficient = tokenEfficiency(home);
  let text = read(opts.instructions ?? INSTRUCTIONS)
    .replaceAll('{{AGENT_ID}}', agent)
    .replaceAll('{{COMPANIONS}}', companions.join(', '))
    .replaceAll('{{MODELS}}', modelNotes(models));
  text = sections(text, {
    'token-efficiency': efficient,
    'no-token-efficiency': !efficient,
    android: opts.android ?? false,
    companions: companions.length > 0,
    'code-mode': codeMode(home),
    'code-index': codeIndex(home),
  });
  const own = read(join(home, '.config', 'agent', 'notes.md')).trim(); // the owner's: their tools, their rules
  if (own) text += `\n\n## From your owner\n\n${own}`;
  const notes = join(home, '.config', 'agent', 'environment.md');
  mkdirSync(dirname(notes), { recursive: true });
  writeFileSync(notes, `${text}\n`);
  for (const [path, body] of [
    [join(home, '.claude', 'CLAUDE.md'), `@${notes}`],
    [join(home, '.codex', 'AGENTS.md'), text],
  ] as const) {
    mkdirSync(dirname(path), { recursive: true });
    const current = raw(path);
    if (current === null && existsSync(path)) continue; // not UTF-8: not ours to touch
    const refreshed = refreshBlock(current ?? '', body);
    if (refreshed !== null) {
      if (refreshed !== current) writeFileSync(path, refreshed);
      continue;
    }
    if (current && (current.includes(notes) || ALREADY_TOLD.some((marker) => current.includes(marker)))) continue;
    writeFileSync(path, `${current?.trim() ? '\n\n' : ''}${BLOCK_BEGIN}\n${body}\n${BLOCK_END}\n`, { flag: 'a' });
  }
}

export function skillRoots(home: string, env: Record<string, string | undefined> = process.env): string[] {
  const codexHome = env['CODEX_HOME'] || join(home, '.codex');
  return [join(home, '.claude', 'skills'), join(codexHome, 'skills')];
}

// Copies each skill into every root, replacing only our own folders -> the paths it skipped.
export function installSkills(
  src: string,
  home: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const skipped: string[] = [];
  const skills = existsSync(src) && statSync(src).isDirectory() ? readdirSync(src).toSorted() : [];
  for (const name of skills) {
    for (const root of skillRoots(home, env)) {
      const dest = join(root, name);
      if (existsSync(dest) && !existsSync(join(dest, MANAGED))) {
        skipped.push(dest);
        continue;
      }
      rmSync(dest, { recursive: true, force: true });
      cpSync(join(src, name), dest, { recursive: true });
      writeFileSync(join(dest, MANAGED), 'Installed by agentlab on every start; edits here are overwritten.\n');
    }
  }
  return skipped;
}

function androidAvailable(): boolean {
  try {
    return Bun.spawnSync(['android-emulator', 'available'], { stdout: 'ignore', stderr: 'ignore' }).exitCode === 0;
  } catch {
    return false; // no launcher at all
  }
}

export function main(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  if (command === 'codex' && rest.length === 2) {
    writeCodex(rest[0] ?? '', rest[1] ?? '');
    return 0;
  }
  if (command === 'notes' && rest.length === 1) {
    writeNotes(rest[0] ?? '', homedir(), { android: androidAvailable(), companions: names() });
    return 0;
  }
  if (command === 'rtk' && rest.length === 0) {
    try {
      writeRtk(homedir());
    } catch (error) {
      process.stderr.write(`rtk setup left as it was: ${errorText(error)}\n`);
    }
    return 0;
  }
  if (command === 'skills' && rest.length === 0) {
    for (const path of installSkills(SKILLS, homedir())) {
      process.stderr.write(`skill not installed: ${path} exists and is not ours\n`);
    }
    return 0;
  }
  process.stderr.write(USAGE);
  return 2;
}
