// What the hub shows of vacation mode: the switch on a companion's page (an admin sees only that it is on) and the list of
// what came in while it was on and what became of each message, folded from the companion's events.
import {
  VACATION_EVENTS,
  TEAM_EVENTS,
  VACATION_EVENT_KINDS,
  VACATION_HOURS_FROM,
  VACATION_HOURS_TO,
  VACATION_MATTERS,
  VACATION_NOTE,
  VACATION_ON,
  VACATION_PER_DAY,
  VACATION_PLACES,
  VACATION_REPEAT_DAYS,
  VACATION_TEAM,
  VACATION_TOKEN_NOTE,
  VACATION_TZ,
  VACATION_UNTIL,
  VACATION_WEEKENDS,
  vacationActive,
  scheduleOf,
  vacationOf,
} from '@agentlab/core/vacation-rules';
import { now } from '@/core/utils/clock.ts';
import { text } from '@/core/utils/shapes.ts';
import type { EventRow } from './companion-db.ts';
import type { AppLink, Setting } from './view.ts';

type Json = Record<string, unknown>;

const STATUSES = ['working', 'sent', 'holding', 'failed', 'left'] as const;
type Status = (typeof STATUSES)[number];

// The switch as the page shows it, or undefined for a companion that has none (no Slack workspace). Slack's errands
// feature is there exactly when its channel reads as the owner (the user token), which vacation mode needs.
export function vacationInfo(settings: readonly Setting[], apps: readonly AppLink[], mine: boolean): Json | undefined {
  const value = (key: string): unknown => settings.find(([f]) => f.key === key)?.[1];
  if (!settings.some(([f]) => f.key === VACATION_ON)) return undefined;
  const v = vacationOf(value(VACATION_ON), value(VACATION_UNTIL), value(VACATION_NOTE), value(VACATION_PLACES));
  const brief = { on: vacationActive(v, now()), until: v.until };
  if (!mine) return brief;
  const can = apps.some((a) => a.id === 'slack' && a.features.some((f) => f.key === 'errands'));
  const pairs = (Array.isArray(value('github_people')) ? value('github_people') : []) as {
    github: string;
    slack: string;
  }[];
  const picked = value(VACATION_TEAM);
  const team = (Array.isArray(picked) ? (picked as string[]) : []).map((id) => {
    const github = pairs.filter((p) => p.slack === id).map((p) => p.github);
    return { id, github, missing: github.length ? [] : ['github'] };
  });
  const matters = value(VACATION_MATTERS);
  return {
    ...brief,
    note: v.note,
    places: v.places,
    can,
    why: can ? '' : `Vacation mode needs your Slack user token. ${VACATION_TOKEN_NOTE}`,
    team,
    matters: typeof matters === 'string' ? matters : '',
    schedule: {
      ...scheduleOf({
        perDay: value(VACATION_PER_DAY),
        from: value(VACATION_HOURS_FROM),
        to: value(VACATION_HOURS_TO),
        tz: value(VACATION_TZ),
        weekends: value(VACATION_WEEKENDS),
        repeatDays: value(VACATION_REPEAT_DAYS),
      }),
      tz: typeof value(VACATION_TZ) === 'string' ? value(VACATION_TZ) : '', // '': the companion's own
    },
  };
}

// What the team watch did, newest first: reminders sent, reminders its rules held back, people who asked for quiet and the
// runs' accounts of the team's progress.
export function teamRows(events: readonly EventRow[]): Json[] {
  const rows: Json[] = [];
  for (const [i, e] of events.entries()) {
    const detail = parsed(e.detail);
    const base = { id: `${e.at}:${i}`, at: e.at, who: text(e.to ?? ''), task: e.task ?? '' };
    const keys = Array.isArray(detail['keys']) ? (detail['keys'] as unknown[]).map(text) : [];
    if (e.kind === TEAM_EVENTS.nudged) {
      rows.push({
        ...base,
        kind: 'nudged',
        text: text(detail['text']),
        why: '',
        keys,
        matters: text(detail['matters']),
        urgent: text(detail['urgent']),
      });
    } else if (e.kind === TEAM_EVENTS.held) {
      rows.push({
        ...base,
        kind: 'held',
        text: text(detail['text']),
        why: text(detail['why'] ?? e.detail),
        keys: [],
        matters: '',
        urgent: '',
      });
    } else if (e.kind === TEAM_EVENTS.snoozed) {
      rows.push({ ...base, kind: 'snoozed', text: '', why: '', keys: [], matters: '', urgent: '' });
    } else if (e.kind === TEAM_EVENTS.report) {
      const lines = Array.isArray(detail['lines']) ? (detail['lines'] as unknown[]).map(text) : [];
      rows.push({ ...base, kind: 'report', text: lines.join('\n'), why: '', keys: [], matters: '', urgent: '' });
    }
  }
  return rows.sort((a, b) => Number(b['at']) - Number(a['at']));
}

// What the next daily digest will say of the team, from the last day's events: the progress lines and the counts.
export function digestPreview(rows: readonly Json[], at: number): { lines: string[]; nudged: number; held: number } {
  const day = rows.filter((r) => at - Number(r['at']) < 24 * 3_600_000);
  const lines = day
    .filter((r) => r['kind'] === 'report')
    .flatMap((r) => text(r['text']).split('\n'))
    .filter(Boolean);
  return {
    lines,
    nudged: day.filter((r) => r['kind'] === 'nudged').length,
    held: day.filter((r) => r['kind'] === 'held').length,
  };
}

interface Came {
  who?: string;
  where?: string;
  asked?: string;
  link?: string;
  why?: string;
}

function parsed(detail: string | null): Json {
  try {
    const value: unknown = JSON.parse(detail ?? '');
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
  } catch {
    return {};
  }
}

const STATUS_OF: Record<string, Status> = {
  [VACATION_EVENTS.seen]: 'working',
  [VACATION_EVENTS.sent]: 'sent',
  [VACATION_EVENTS.holding]: 'holding',
  [VACATION_EVENTS.failed]: 'failed',
  [VACATION_EVENTS.skipped]: 'left',
};

// One row per message: the events of one case (its task) are one row whose status is the newest event's; a message left
// alone before it had a case is a row of its own. Newest first.
export function vacationRows(events: readonly EventRow[]): Json[] {
  const mine = events.filter((e) => VACATION_EVENT_KINDS.includes(e.kind ?? '') && e.kind !== VACATION_EVENTS.digest);
  const groups = new Map<string, EventRow[]>();
  for (const [i, e] of mine.entries()) {
    const k = e.task ? `task:${e.task}` : `event:${e.at}:${i}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const rows: Json[] = [];
  for (const [id, list] of groups) {
    const newest = list[0];
    if (!newest) continue;
    const first = list.findLast((e) => e.kind === VACATION_EVENTS.seen || e.kind === VACATION_EVENTS.skipped) ?? newest;
    const came = parsed(first.detail) as Came;
    const status = STATUS_OF[newest.kind ?? ''] ?? 'working';
    const holding = list.find((e) => e.kind === VACATION_EVENTS.holding);
    const sent = list.find((e) => e.kind === VACATION_EVENTS.sent);
    const draft = holding ? parsed(holding.detail) : {};
    const lately = parsed(newest.detail) as Came;
    rows.push({
      id,
      at: newest.at,
      who: text(came.who ?? first.to ?? ''),
      where: text(came.where ?? ''),
      asked: text(came.asked ?? ''),
      link: text(came.link ?? ''),
      status,
      said: status === 'sent' ? text(sent?.detail ?? '') : status === 'holding' ? text(draft['text']) : '',
      note: status === 'holding' ? text(draft['why']) : text(lately.why ?? (status === 'failed' ? newest.detail : '')),
      task: newest.task ?? '',
    });
  }
  return rows.sort((a, b) => Number(b['at']) - Number(a['at']));
}

export function vacationCounts(rows: readonly Json[]): Record<Status, number> {
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<Status, number>;
  for (const r of rows) counts[r['status'] as Status] += 1;
  return counts;
}
