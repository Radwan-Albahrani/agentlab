// The model tiers of a provider instance, derived from what T3 reports and nothing else: the instance and driver from
// T3's settings, the driver's current models in T3's model manifest (strongest first), and each model's options (its
// effort levels and default) from T3's live listing, or the manifest's profiles when T3 is not answering. A new model
// in the manifest moves the tiers with no code change; the owner's pins are the one thing that holds them.
import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEFAULT_SETTINGS,
  type Chosen,
  type EffortScale,
  type ModelSettings,
  type Pin,
  type Resolved,
  type Tier,
} from '@agentlab/core/models';
import { asRecord, asScalarString as str, isRecord } from '@agentlab/platform/utils/json';
import { Effect } from 'effect';
import * as cli from './cli.ts';
import { manifest, settings, type Json } from './runtime.ts';

export interface OptionFacts {
  id: string;
  values: unknown[];
  default?: unknown;
}

export interface ModelFacts {
  id: string;
  options: OptionFacts[];
  hidden?: ReadonlySet<string>; // effort levels that are aliases or prompt words, never a level to pick
}

export interface InstanceFacts {
  instance: string;
  driver: string;
  models: ModelFacts[]; // the ones the provider offers
  order: string[]; // the driver's current models, strongest first (the manifest's)
  textGeneration?: string; // T3's text generation model when it runs on this instance
  defaultModel?: string; // T3's default model on this instance
  enabled?: boolean; // Token efficiency mode (on unless said otherwise)
  pins?: Partial<Record<Tier, Pin>>; // what the owner pinned
}

// A model that is a small or fast variant of another: never the standard tier, which does the real work.
const SMALL = /(^|[-_. ])(mini|nano|lite|fast|flash|spark)([-_. ]|$)/i;

// The option that sets reasoning effort: the select whose id says so.
function effortOption(m: ModelFacts): OptionFacts | undefined {
  return m.options.find(
    (o) => /effort|reasoning/i.test(o.id) && o.values.length > 0 && o.values.every((v) => typeof v === 'string'),
  );
}

export function scaleOf(m: ModelFacts | undefined): EffortScale | null {
  const option = m && effortOption(m);
  if (!m || !option) return null;
  const levels = option.values.map(str).filter((v) => !m.hidden?.has(v));
  const first = levels[0];
  if (first === undefined) return null;
  const given = str(option.default);
  return {
    option: option.id,
    levels,
    default: levels.includes(given) ? given : (levels[Math.floor((levels.length - 1) / 2)] ?? first),
  };
}

const chosen = (id: string, models: ModelFacts[], level: string | null = null): Chosen => ({
  model: id,
  effort: scaleOf(models.find((m) => m.id === id)),
  level,
});

// The tiers, once: deep is the strongest current model; quick is T3's text generation model (the owner's pick for small
// jobs) or else the weakest; standard is the middle of what lies between them, leaning cheaper, never a small or fast
// variant, and deep when nothing does. A tier the owner pinned runs what they pinned; with Token efficiency mode off
// every tier is T3's default model.
export function chooseTiers(f: InstanceFacts): Resolved | undefined {
  const byId = new Map(f.models.map((m) => [m.id, m]));
  const ranked = [
    ...f.order.flatMap((id) => byId.get(id) ?? []),
    ...f.models.filter((m) => !f.order.includes(m.id)),
  ].map((m) => m.id);
  const deep = ranked[0];
  if (deep === undefined) return undefined;
  const text =
    f.textGeneration && ranked.includes(f.textGeneration) && f.textGeneration !== deep ? f.textGeneration : undefined;
  const quick = text ?? ranked.at(-1) ?? deep;
  const between = ranked.filter((id) => id !== deep && id !== quick && !SMALL.test(id));
  const derived: Record<Tier, string> = { quick, standard: between[Math.floor(between.length / 2)] ?? deep, deep };
  const off = f.enabled === false;
  const pinned = (tier: Tier): Pin | undefined => (off ? undefined : f.pins?.[tier]);
  const of = (tier: Tier): Chosen => {
    const pin = pinned(tier);
    if (pin) return chosen(pin.model, f.models, pin.effort ?? null);
    return chosen(off ? (f.defaultModel ?? derived[tier]) : derived[tier], f.models);
  };
  return {
    instance: f.instance,
    driver: f.driver,
    default: f.defaultModel ? chosen(f.defaultModel, f.models) : null,
    tiers: { quick: of('quick'), standard: of('standard'), deep: of('deep') },
    auto: { quick: !pinned('quick'), standard: !pinned('standard'), deep: !pinned('deep') },
    models: ranked.map((id) => ({ model: id, effort: scaleOf(byId.get(id)) })),
  };
}

// --- what T3 reports ---------------------------------------------------------------------------------------------

interface Instance {
  id: string;
  driver: string;
  models: ModelFacts[];
}

function optionsOf(v: unknown): OptionFacts[] {
  return (Array.isArray(v) ? v : []).filter(isRecord).map((o) => ({
    id: str(o['id']),
    values: Array.isArray(o['values']) ? (o['values'] as unknown[]) : [],
    ...(o['default'] === undefined ? {} : { default: o['default'] }),
  }));
}

// T3's live listing (`orchestrator_capabilities`): its provider instances, each with the models it offers and their options.
export function instancesOf(listing: unknown): Instance[] {
  const providers =
    isRecord(listing) && Array.isArray(listing['providers']) ? listing['providers'].filter(isRecord) : [];
  return providers.map((p) => ({
    id: str(p['providerInstanceId']),
    driver: str(p['driverKind']) || str(p['providerInstanceId']),
    models: (Array.isArray(p['models']) ? p['models'].filter(isRecord) : []).map((m) => ({
      id: str(m['id']),
      options: optionsOf(m['options']),
    })),
  }));
}

// The manifest's own record of a model: its options from its profile, and the effort levels that are only aliases.
function profileOf(man: Json, driver: string, model: string): { options: OptionFacts[]; hidden: Set<string> } {
  const providers = asRecord(asRecord(man['manifest'])['providers']);
  const provider = asRecord(providers[driver]);
  const entry = (Array.isArray(provider['models']) ? provider['models'].filter(isRecord) : []).find(
    (m) => m['slug'] === model,
  );
  const profile = asRecord(asRecord(provider['profiles'])[str(entry?.['profile'])]);
  const descriptors = asRecord(profile['capabilities'])['optionDescriptors'];
  const hidden = new Set<string>();
  const options = (Array.isArray(descriptors) ? descriptors.filter(isRecord) : []).map((d) => {
    const levels = (Array.isArray(d['options']) ? d['options'].filter(isRecord) : []).map((o) => ({
      id: str(o['id']),
      isDefault: o['isDefault'] === true,
    }));
    for (const word of Array.isArray(d['promptInjectedValues']) ? d['promptInjectedValues'] : []) hidden.add(str(word));
    return {
      id: str(d['id']),
      values: levels.map((l) => l.id),
      ...(levels.some((l) => l.isDefault) ? { default: levels.find((l) => l.isDefault)?.id } : {}),
    };
  });
  for (const adapter of Object.values(asRecord(profile['adapter']))) {
    for (const alias of Object.keys(asRecord(asRecord(adapter)['effortMap']))) hidden.add(alias);
  }
  return { options, hidden };
}

const currentOf = (man: Json, driver: string): string[] => {
  const list = asRecord(asRecord(man['manifest'])['currentModels'])[driver];
  return Array.isArray(list) ? list.map(str).filter(Boolean) : [];
};

// What T3 reports of the instance a chat starts on, put together: live models with the manifest's order and aliases.
export function factsOf(
  userdata: string,
  listing: unknown,
  owner: ModelSettings,
  instance?: string,
): InstanceFacts | undefined {
  const s = settings(userdata);
  const man = manifest(userdata);
  const def = asRecord(s['defaultModelSelection']);
  const text = asRecord(s['textGenerationModelSelection']);
  const configured = asRecord(s['providerInstances']);
  const live = instancesOf(listing).filter((i) => i.id);
  const wanted = instance || str(def['instanceId']) || live.find((i) => i.models.length)?.id || '';
  if (!wanted) return undefined;
  const driver = live.find((i) => i.id === wanted)?.driver || str(asRecord(configured[wanted])['driver']) || wanted;
  const order = currentOf(man, driver);
  const given = live.find((i) => i.id === wanted)?.models ?? [];
  // T3 not answering: the manifest's current models and their profiles stand in
  const models = (given.length ? given : order.map((id) => ({ id, options: [] as OptionFacts[] }))).map((m) => {
    const profile = profileOf(man, driver, m.id);
    return { id: m.id, options: m.options.length ? m.options : profile.options, hidden: profile.hidden };
  });
  return {
    instance: wanted,
    driver,
    models,
    order,
    ...(str(text['instanceId']) === wanted && str(text['model']) ? { textGeneration: str(text['model']) } : {}),
    ...(str(def['model']) ? { defaultModel: str(def['model']) } : {}),
    enabled: owner.enabled,
    ...(owner.pins[wanted] ? { pins: owner.pins[wanted] } : {}),
  };
}

// --- one answer for everyone, refreshed when T3's settings or manifest change ---------------------------------------

export const MAX_AGE_MS = 10 * 60_000; // a live listing is asked again after this, whatever changed

interface Kept {
  key: string;
  at: number;
  value: Resolved | undefined;
}

const kept = new Map<string, Kept>();
const keptAll = new Map<string, { key: string; at: number; value: Resolved[] }>();

// Tests put it back between files.
export function resetTiers(): void {
  kept.clear();
  keptAll.clear();
}

const stamp = (path: string): number => {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
};

// What the answer depends on: T3's settings and manifest files, and the owner's settings.
export function tiersKey(userdata: string, owner: ModelSettings): string {
  return [
    stamp(join(userdata, 'settings.json')),
    stamp(join(userdata, 'model-manifest.json')),
    JSON.stringify(owner),
  ].join(':');
}

// The tiers of the instance a chat starts on (undefined when T3 reports no model there), cached by `tiersKey`.
export function tiers(
  c: Pick<cli.Reach, 'home' | 'workspace' | 'mcp' | 'exec'> & { userdata: string; modelSettings?: () => ModelSettings },
  now = Date.now(),
): Effect.Effect<Resolved | undefined> {
  const owner = c.modelSettings?.() ?? DEFAULT_SETTINGS;
  const key = tiersKey(c.userdata, owner);
  const have = kept.get(c.userdata);
  if (have?.key === key && now - have.at < MAX_AGE_MS) return Effect.succeed(have.value);
  return Effect.gen(function* tiers() {
    // T3 not answering: the manifest alone
    const listing = yield* cli
      .withTools(c, 'models', 'models', (t3) => t3.call('orchestrator_capabilities', {}))
      .pipe(Effect.orElseSucceed(() => undefined));
    const facts = factsOf(c.userdata, listing, owner);
    const value = facts && chooseTiers(facts);
    kept.set(c.userdata, { key, at: now, value });
    return value;
  });
}

// Every provider instance T3 lists with models, each with its tiers: Token efficiency mode counts as on (a tier is
// what the work needs, whatever the owner's switch), the owner's pins still hold. For work that runs on each provider
// (the usage window pings). T3 not answering: none.
export function providerTiers(
  c: Pick<cli.Reach, 'home' | 'workspace' | 'mcp' | 'exec'> & { userdata: string; modelSettings?: () => ModelSettings },
  now = Date.now(),
): Effect.Effect<Resolved[]> {
  const owner = { ...(c.modelSettings?.() ?? DEFAULT_SETTINGS), enabled: true };
  const key = `all:${tiersKey(c.userdata, owner)}`;
  const have = keptAll.get(c.userdata);
  if (have?.key === key && now - have.at < MAX_AGE_MS) return Effect.succeed(have.value);
  return Effect.gen(function* providerTiers() {
    const listing = yield* cli
      .withTools(c, 'models', 'models', (t3) => t3.call('orchestrator_capabilities', {}))
      .pipe(Effect.orElseSucceed(() => undefined));
    const value = instancesOf(listing)
      .filter((i) => i.id && i.models.length)
      .flatMap((i) => {
        const facts = factsOf(c.userdata, listing, owner, i.id);
        return (facts && chooseTiers(facts)) ?? [];
      });
    keptAll.set(c.userdata, { key, at: now, value });
    return value;
  });
}
