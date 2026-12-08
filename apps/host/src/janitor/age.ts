// An age in seconds as the janitor's reasons say it: whole days from a day on, else hours (at least one).
export const hours = (s: number): string =>
  s >= 86400 ? `${Math.floor(s / 86400)} d` : `${Math.max(1, Math.round(s / 3600))} h`;
