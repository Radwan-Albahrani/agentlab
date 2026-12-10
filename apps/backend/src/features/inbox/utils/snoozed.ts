// {row key: until} in seconds, for the rows the person put off (the page counts in seconds, the table in ms).
export function snoozedSeconds(snoozed: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(snoozed).map(([key, ms]) => [key, Math.trunc(ms / 1000)]));
}
