import type { Chosen, ModelSettings, Resolved, Tier, Use } from '@agentlab/core/models';

export const TIER_WORDS: Record<Tier, { title: string; detail: string }> = {
  quick: { title: 'Quick', detail: 'Sorting, classifying, short checks' },
  standard: { title: 'Standard', detail: 'Helpers and most tasks' },
  deep: { title: 'Deep', detail: 'Hard problems, when you ask for it' },
};

export const USE_WORDS: Record<Use, { title: string; detail: string }> = {
  helpers: { title: 'Helpers', detail: 'Subagents and child chats' },
  triage: { title: 'Triage', detail: 'Quick questions and sorting' },
  leafy: { title: 'Companion tasks', detail: 'What your companions start' },
  docket: { title: 'Docket runs', detail: 'Issues the agent works on' },
  reviews: { title: 'Reviews', detail: 'Pull request reviews' },
};

const capitalize = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/** The level a tier runs at: the pinned one, else the model's own default; '' for a model without efforts. */
const levelOf = (c: Chosen) => (c.effort ? (c.level ?? c.effort.default) : '');

/** "claude-sonnet-5-5 · high": what a tier runs; the level never wraps off its dot. */
export const runLine = (c: Chosen) => (levelOf(c) ? `${c.model} ·\u00A0${levelOf(c)}` : c.model);

/** The efforts a model offers, as menu options; '' is the model's own default. */
export function effortOptions(models: Resolved['models'], model: string) {
  const scale = models.find((m) => m.model === model)?.effort;
  return [
    { value: '', label: scale ? `Default (${scale.default})` : 'Default' },
    ...(scale?.levels ?? []).map((l) => ({ value: l, label: capitalize(l) })),
  ];
}

/** The settings with `tier` of `instance` pinned to a model and effort, or back to auto when `pin` is null. */
export function pinned(
  settings: ModelSettings,
  instance: string,
  tier: Tier,
  pin: { model: string; effort: string } | null,
): ModelSettings {
  const { [tier]: _gone, ...others } = settings.pins[instance] ?? {};
  const mine = pin
    ? { ...others, [tier]: { model: pin.model, ...(pin.effort ? { effort: pin.effort } : {}) } }
    : others;
  const { [instance]: _old, ...rest } = settings.pins;
  return { ...settings, pins: Object.keys(mine).length ? { ...rest, [instance]: mine } : rest };
}
