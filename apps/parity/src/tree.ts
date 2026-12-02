// A folder of written files (agentctl's rendered stacks, a migrated home) as one value: each file's mode and its
// content parsed by kind, so two builds' outputs compare by meaning (YAML key order and quoting don't count).
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

export interface FileEntry {
  mode: string; // '0600'
  content?: unknown;
  link?: string; // a symlink's target (not followed)
  dir?: true; // a folder, keyed with a trailing slash
  owner?: string; // 'uid:gid', with SnapshotOptions.owners (a migration keeps a secret's owner)
}

export interface SnapshotOptions {
  owners?: boolean; // record each entry's uid:gid too
  include?: (rel: string) => boolean; // a folder is asked with a trailing slash; its files are asked either way
  parse?: (rel: string, text: string) => unknown; // instead of the parse by extension (return undefined to use it)
}

// KEY=VALUE lines (an env file): comments and blank lines left out, quotes kept as written.
export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) out[t] = '';
    else out[t.slice(0, eq).replace(/^export\s+/, '')] = t.slice(eq + 1);
  }
  return out;
}

// A systemd unit: each section's keys with their values in order (a key may repeat: ExecStartPre=, Environment=).
export function parseUnit(text: string): Record<string, Record<string, string[]>> {
  const out: Record<string, Record<string, string[]>> = {};
  let section: Record<string, string[]> | undefined;
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || t.startsWith(';')) continue;
    const head = /^\[(.+)\]$/.exec(t);
    if (head?.[1] !== undefined) {
      section = out[head[1]] ??= {};
      continue;
    }
    const eq = t.indexOf('=');
    if (!section || eq < 0) continue;
    const key = t.slice(0, eq).trim();
    (section[key] ??= []).push(t.slice(eq + 1).trim());
  }
  return out;
}

const UNIT = /\.(service|timer|socket|mount|path|target)$/;

function looksBinary(bytes: Buffer): boolean {
  return bytes.subarray(0, 8000).includes(0);
}

// Structured text by its parser; a file its parser refuses is kept as lines, marked, so the diff shows it.
function structured(kind: string, text: string, parse: (text: string) => unknown): unknown {
  try {
    return parse(text);
  } catch {
    return { [`invalid ${kind}`]: text.split('\n') };
  }
}

export function parseByKind(rel: string, bytes: Buffer): unknown {
  if (looksBinary(bytes)) return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length };
  const text = bytes.toString('utf8');
  if (rel.endsWith('.json')) return structured('json', text, (t) => JSON.parse(t) as unknown);
  if (/\.ya?ml$/.test(rel)) return structured('yaml', text, (t) => Bun.YAML.parse(t));
  if (rel.endsWith('.toml')) return structured('toml', text, (t) => Bun.TOML.parse(t));
  if (rel.endsWith('.env')) return parseEnv(text);
  if (UNIT.test(rel)) return parseUnit(text);
  return text.split('\n');
}

export function snapshot(dir: string, opts: SnapshotOptions = {}): Record<string, FileEntry> {
  const out: Record<string, FileEntry> = {};
  const walk = (abs: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const path = join(abs, name);
      const rel = relative(dir, path).split(sep).join('/');
      const st = lstatSync(path);
      const mode = (st.mode & 0o7777).toString(8).padStart(4, '0');
      const owner = opts.owners ? { owner: `${st.uid}:${st.gid}` } : {};
      if (opts.include && !opts.include(rel) && !st.isDirectory()) continue;
      if (st.isDirectory()) {
        if (!opts.include || opts.include(`${rel}/`)) out[`${rel}/`] = { mode, ...owner, dir: true };
        walk(path);
        continue;
      }
      if (st.isSymbolicLink()) {
        out[rel] = { mode, ...owner, link: readlinkSync(path) };
        continue;
      }
      const bytes = readFileSync(path);
      const custom = opts.parse?.(rel, bytes.toString('utf8'));
      out[rel] = { mode, ...owner, content: custom === undefined ? parseByKind(rel, bytes) : custom };
    }
  };
  walk(dir);
  return out;
}
