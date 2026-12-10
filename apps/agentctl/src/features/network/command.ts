// `agentctl address`: the machine's short tailnet name, which links use in place of its full MagicDNS name.
import { hubUrls } from '@agentlab/platform/cluster';
import { LABEL } from '@agentlab/core/names';
import { readFileSync } from 'node:fs';
import * as apply from '@/features/apply/command.ts';
import * as config from '@/core/config.ts';
import type { Cluster } from '@/core/config.ts';
import { hostagent } from '@/features/host-agent/index.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { editKeeping, Needs, needRoot, say } from '@/core/util.ts';

export interface Addresses {
  short_host: string; // '' when there is none
  set: boolean; // [cluster] short_host names it; otherwise it was found
  full: string;
  hub: string;
  hub_full: string;
  host_agent: string;
}

export function show(cfg: Cluster): Addresses {
  const hub = hubUrls(cfg);
  const out: Addresses = {
    short_host: cfg.short_host,
    set: cfg.short_host_set,
    full: cfg.domain,
    hub: hub.url,
    hub_full: hub.full,
    host_agent: cfg.host_agent.enabled ? hostagent.shortUrl(cfg) : '',
  };
  const how = cfg.short_host_set ? 'set in cluster.toml' : 'found on this machine';
  say(cfg.short_host ? `short name ${cfg.short_host} (${how}) for ${cfg.domain}` : `no short name for ${cfg.domain}`);
  say(`hub ${hub.url}${hub.full === hub.url ? '' : `  (full name ${hub.full})`}`);
  if (out.host_agent) say(`host agent ${out.host_agent}`);
  return out;
}

// name: a short name, or "auto" to find it again.
export async function set(configPath: string, name: string, dry = false): Promise<apply.Applied> {
  const value = name.trim().toLowerCase();
  if (value !== 'auto' && !LABEL.test(value)) throw new Needs('give one name with no dots, e.g. box, or auto');
  const next = tomledit.setKey(
    readFileSync(configPath, 'utf8'),
    'cluster',
    'short_host',
    value === 'auto' ? '' : value,
  );
  const cfg = config.loads(next);
  say(cfg.short_host ? `short name ${cfg.short_host}` : `no short name found for ${cfg.domain}: links use it in full`);
  if (dry) return apply.apply(cfg, configPath, true);
  needRoot('agentctl address set');
  editKeeping(configPath, next);
  return apply.apply(cfg, configPath);
}
