export const DAY = 86400; // seconds in a day

// An age in seconds as the janitor's reasons say it: whole days from a day on, else hours (at least one).
export const hours = (s: number): string =>
  s >= DAY ? `${Math.floor(s / DAY)} d` : `${Math.max(1, Math.round(s / 3600))} h`;
