// What the fake agent's T3 reports for its models: a Claude-like provider, with the owner's pins applied.
import type { Chosen, ModelSettings, ModelsView, Resolved, Tier } from '@agentlab/core/models';

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const scale = (def: string) => ({ option: 'effort', levels: LEVELS, default: def });
const MODELS = [
  { model: 'claude-fable-5-2', effort: scale('medium') },
  { model: 'claude-opus-5-5', effort: scale('medium') },
  { model: 'claude-sonnet-5-5', effort: scale('high') },
  { model: 'claude-haiku-5-5', effort: scale('medium') },
];
const AUTO: Record<Tier, string> = {
  quick: 'claude-haiku-5-5',
  standard: 'claude-sonnet-5-5',
  deep: 'claude-fable-5-2',
};
const INSTANCE = 'claudeAgent';

const chosen = (model: string | undefined, level: string | null): Chosen => ({
  model: model ?? '',
  effort: MODELS.find((m) => m.model === model)?.effort ?? null,
  level,
});

export function modelsView(settings: ModelSettings): ModelsView {
  const pins = settings.pins[INSTANCE] ?? {};
  const tier = (t: Tier): Chosen => {
    const pin = settings.enabled ? pins[t] : undefined;
    return chosen(pin?.model ?? (settings.enabled ? AUTO[t] : 'claude-opus-5-5'), pin?.effort ?? null);
  };
  const tiers: Resolved = {
    instance: INSTANCE,
    driver: INSTANCE,
    default: chosen('claude-opus-5-5', null),
    tiers: { quick: tier('quick'), standard: tier('standard'), deep: tier('deep') },
    auto: { quick: !pins.quick, standard: !pins.standard, deep: !pins.deep },
    models: MODELS,
  };
  return { tiers, settings };
}
