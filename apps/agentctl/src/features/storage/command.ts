// `agentctl storage set`: disk sizes for per-person storage; apply grows or shrinks the disks to match.
import { readFileSync } from 'node:fs';
import * as apply from '@/features/apply/command.ts';
import * as config from '@/core/config.ts';
import * as tomledit from '@/core/utils/tomledit.ts';
import { editKeeping, Needs, needRoot, say } from '@/core/util.ts';

export async function setSizes(
  configPath: string,
  personSize: string | null = null,
  hostReserve: string | null = null,
  dry = false,
): Promise<apply.Applied> {
  const text = readFileSync(configPath, 'utf8');
  if (personSize === null && hostReserve === null)
    throw new Needs('nothing to change: give --person-size and/or --host-reserve');
  let next = text;
  if (personSize !== null) next = tomledit.setKey(next, 'storage', 'person_size', personSize.toLowerCase());
  if (hostReserve !== null) next = tomledit.setKey(next, 'storage', 'host_reserve', hostReserve.toLowerCase());
  const cfg = config.loads(next);
  if (cfg.storage.mode !== 'per-person')
    throw new Needs('disk sizes apply to per-person storage ([storage] mode = "per-person")');
  say(`person_size ${cfg.storage.person_size}, host_reserve ${cfg.storage.host_reserve}`);
  if (dry) return apply.apply(cfg, configPath, true);
  needRoot('agentctl storage set');
  editKeeping(configPath, next);
  return apply.apply(cfg, configPath);
}
