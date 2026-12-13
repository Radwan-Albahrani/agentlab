import { useState } from 'react';
import type { Companion, TeamDigest, TeamRow } from '@agentlab/core/hub-companions';
import {
  VACATION_HOURS_FROM,
  VACATION_HOURS_TO,
  VACATION_MATTERS,
  VACATION_MATTERS_MAX,
  VACATION_PER_DAY,
  VACATION_REPEAT_DAYS,
  VACATION_TEAM,
  VACATION_TZ,
  VACATION_WEEKENDS,
} from '@agentlab/core/vacation-rules';
import {
  BodyField,
  EmptyState,
  FormSheet,
  GlyphTile,
  Group,
  Icon,
  Inline,
  PersonMark,
  page,
  PickerSheet,
  press,
  Row,
  RowMenu,
  Stack,
  Status,
  SwitchRow,
  Text,
  type Tone,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { dayLabel, timeOfDay } from '@/shared/utils/format';
import { chatApp } from '@/shared/utils/companion';

// Vacation mode's team on a companion's page: who it keeps moving, what matters to the person, how often it may nudge, and
// what it did (reminders sent and held, the team's progress, the digest the person gets).

const url = (d: Companion) => `/api/companions/${d.name}/settings`;

/** The hours of a day as a choice's items ("09:00"), `from` to `to` included. */
const hours = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    value: String(from + i),
    label: `${String(from + i).padStart(2, '0')}:00`,
  }));

const browserZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** A text saved in a sheet that sits above the keyboard: the instructions for what matters. */
export function TextSheet({
  d,
  field,
  title,
  label,
  placeholder,
  value,
  onClose,
}: {
  d: Companion;
  field: string;
  title: string;
  label: string;
  placeholder: string;
  value: string;
  onClose: () => void;
}) {
  const act = useAct();
  const [open, setOpen] = useState(true);
  const [text, setText] = useState(value);
  const [busy, setBusy] = useState(false);
  const shut = (o: boolean) => {
    setOpen(o);
    if (!o) onClose();
  };
  return (
    <FormSheet
      open={open}
      onOpenChange={shut}
      title={title}
      submit="Save"
      busy={busy}
      canSubmit={text.trim() !== value}
      onSubmit={() => {
        setBusy(true);
        void act(url(d), { key: field, value: text.trim() })
          .then((ok) => {
            if (ok) shut(false);
          })
          .finally(() => {
            setBusy(false);
          });
      }}
    >
      <BodyField
        aria-label={label}
        placeholder={placeholder}
        maxLength={field === VACATION_MATTERS ? VACATION_MATTERS_MAX : undefined}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
        }}
      />
    </FormSheet>
  );
}

/** One choice of the schedule: its row shows the value, and a sheet lists the others. */
function Choose({
  d,
  field,
  title,
  items,
  value,
  shown,
}: {
  d: Companion;
  field: string;
  title: string;
  items: { value: string; label: string }[];
  value: string;
  shown?: string;
}) {
  const act = useAct();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row
        title={title}
        value={shown ?? items.find((i) => i.value === value)?.label ?? value}
        chevron
        render={press(() => {
          setOpen(true);
        })}
      />
      <PickerSheet
        open={open}
        onOpenChange={setOpen}
        title={title}
        items={items}
        value={value}
        onPick={(v) => {
          void act(url(d), { key: field, value: v });
          setOpen(false);
        }}
        placeholder={`Search ${title.toLowerCase()}`}
      />
    </>
  );
}

/** The people the companion keeps moving: each with what is missing for it to see their work, and Add from the People list. */
function Team({ d }: { d: Companion }) {
  const act = useAct();
  const [adding, setAdding] = useState(false);
  const field = d.settings?.find((f) => f.key === VACATION_TEAM);
  const team = d.vacation?.team ?? [];
  const options = (field?.options ?? []).filter((o) => chatApp(field?.app_of?.[o.value] || d.app).workspace);
  const byId = Object.fromEntries(options.map((o) => [o.value, o]));
  const ids = team.map((m) => m.id);
  const set = (next: string[]) => void act(url(d), { key: VACATION_TEAM, value: next });
  return (
    <Group
      header="Your team"
      footer={`${d.display} watches their Linear issues and GitHub pull requests while you are away, and reminds them of what matters. Link a person's GitHub name under Reviews so it can see their pull requests.`}
    >
      {team.map((m) => {
        const label = byId[m.id]?.label ?? m.id;
        return (
          <Row
            key={m.id}
            icon={<PersonMark name={label} src={byId[m.id]?.avatar} />}
            title={label}
            detail={
              <Inline gap="sm">
                {m.missing.includes('github') ? (
                  <Status tone="warn">No GitHub link</Status>
                ) : (
                  <Status tone="ok">{`GitHub: ${m.github.join(', ')}`}</Status>
                )}
              </Inline>
            }
            trailing={
              <RowMenu
                label={`${label} options`}
                actions={[
                  {
                    label: 'Remove',
                    icon: 'close',
                    danger: true,
                    onSelect: () => {
                      set(ids.filter((p) => p !== m.id));
                    },
                  },
                ]}
              />
            }
          />
        );
      })}
      <Row
        icon={<GlyphTile icon="plus" />}
        title={team.length ? 'Add a teammate' : 'Pick your team'}
        variant="action"
        disabled={!options.length}
        render={press(() => {
          setAdding(true);
        })}
      />
      <PickerSheet
        open={adding}
        onOpenChange={setAdding}
        title="Your team"
        values={ids}
        items={options.map((o) => ({ value: o.value, label: o.label, avatar: o.avatar ?? '', person: true }))}
        onPick={(id) => {
          set(ids.includes(id) ? ids.filter((p) => p !== id) : [...ids, id]);
        }}
        placeholder="Search people"
        empty="Nobody matches"
      />
    </Group>
  );
}

/** What matters while away, and when and how often the team is nudged. */
export function TeamSettings({ d }: { d: Companion }) {
  const act = useAct();
  const v = d.vacation;
  const [writing, setWriting] = useState(false);
  const s = v?.schedule;
  if (!v || !s) return null;
  return (
    <>
      <Team d={d} />
      <Group
        header="What matters"
        footer={`${d.display} reminds the team only of what this covers, and of anything clearly urgent (CI broken on main, a blocker). Nothing else gets a nudge.`}
      >
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Instructions"
          detail={v.matters ? undefined : 'None: only urgent things'}
          value={v.matters || undefined}
          chevron
          wrap
          render={press(() => {
            setWriting(true);
          })}
        />
      </Group>
      {writing && (
        <TextSheet
          d={d}
          field={VACATION_MATTERS}
          title="What matters"
          label="What matters while you are away"
          placeholder={`The release on the 20th must not slip. Payments work comes first. Don't nag about docs. (${d.display} uses this to decide what is worth a reminder.)`}
          value={v.matters ?? ''}
          onClose={() => {
            setWriting(false);
          }}
        />
      )}
      <Group
        header="Not annoying"
        footer="Reminders a day is per person, and weekends are skipped unless you switch them on. Each reminder says how to pause them: a teammate replies snooze and they stop for 3 days. The same reminder is never sent twice inside the days you set."
      >
        <Choose
          d={d}
          field={VACATION_PER_DAY}
          title="Reminders a day"
          items={[1, 2, 3].map((n) => ({ value: String(n), label: String(n) }))}
          value={String(s.perDay)}
        />
        <Choose
          d={d}
          field={VACATION_HOURS_FROM}
          title="Working day starts"
          items={hours(0, 23)}
          value={String(s.from)}
        />
        <Choose d={d} field={VACATION_HOURS_TO} title="Working day ends" items={hours(1, 24)} value={String(s.to)} />
        <Choose
          d={d}
          field={VACATION_TZ}
          title="Timezone"
          items={Intl.supportedValuesOf('timeZone').map((z) => ({ value: z, label: z.replaceAll('_', ' ') }))}
          value={s.tz || browserZone()}
          shown={(s.tz || browserZone()).replaceAll('_', ' ')}
        />
        <SwitchRow
          title="Weekends"
          checked={s.weekends}
          onCheckedChange={(on) => void act(url(d), { key: VACATION_WEEKENDS, value: on })}
        />
        <Choose
          d={d}
          field={VACATION_REPEAT_DAYS}
          title="Don't repeat for"
          items={[1, 2, 3, 5, 7].map((n) => ({ value: String(n), label: n === 1 ? '1 day' : `${n} days` }))}
          value={String(s.repeatDays)}
        />
      </Group>
    </>
  );
}

const KIND: Record<TeamRow['kind'], { word: string; tone: Tone; icon: string }> = {
  nudged: { word: 'Reminded', tone: 'ok', icon: 'send' },
  held: { word: 'Held back', tone: 'idle', icon: 'eye' },
  snoozed: { word: 'Asked for quiet', tone: 'info', icon: 'clock' },
  report: { word: 'Progress', tone: 'info', icon: 'branch' },
};

/** What the team watch did, newest first, by day, and the digest the next summary will carry. */
export function TeamActivity({ d, rows, digest }: { d: Companion; rows: TeamRow[]; digest: TeamDigest }) {
  const empty = !rows.length;
  const days: [string, TeamRow[]][] = [];
  for (const r of rows) {
    const label = dayLabel(r.at);
    const last = days.at(-1);
    if (last?.[0] === label) last[1].push(r);
    else days.push([label, [r]]);
  }
  return (
    <>
      <Group
        header="Daily digest"
        footer={`${d.display} sends this to you once a day, with the answers it gave. This is what it holds for the last day.`}
      >
        {digest.lines.length || digest.nudged || digest.held ? (
          <Row
            icon={<GlyphTile icon="calendar" />}
            title={`${digest.nudged} reminder${digest.nudged === 1 ? '' : 's'} sent`}
            detail={
              <Stack gap="tight">
                {digest.held > 0 && (
                  <Text variant="footnote" tone="muted">
                    {`${digest.held} held back by your rules`}
                  </Text>
                )}
                {digest.lines.map((l) => (
                  <Text key={l} variant="footnote" tone="muted">
                    {l}
                  </Text>
                ))}
              </Stack>
            }
            wrap
          />
        ) : (
          <Row
            icon={<GlyphTile icon="calendar" />}
            title="Nothing yet"
            detail="No reminders or team progress in the last day"
            wrap
          />
        )}
      </Group>
      {empty ? (
        <EmptyState icon={<Icon name="people" />} title="The team is quiet">
          {`When ${d.display} looks at your team's work, what it reminded people of shows up here.`}
        </EmptyState>
      ) : (
        days.map(([label, list]) => (
          <Group key={label} header={`Team · ${label}`}>
            {list.map((r) => {
              const k = KIND[r.kind];
              return (
                <Row
                  key={r.id}
                  icon={<GlyphTile icon={k.icon} tone={k.tone === 'idle' ? undefined : k.tone} />}
                  title={r.who || 'Team'}
                  detail={
                    <Stack gap="tight">
                      <Inline gap="sm">
                        <Status tone={k.tone}>{k.word}</Status>
                        <Text variant="footnote" tone="muted">
                          {timeOfDay(r.at)}
                        </Text>
                        {r.urgent && <Status tone="bad">Urgent</Status>}
                      </Inline>
                      {r.text && (
                        <Text variant="footnote" tone="muted">
                          {r.text}
                        </Text>
                      )}
                      {r.matters && (
                        <Text variant="footnote" tone="muted">
                          {`Because: ${r.matters}`}
                        </Text>
                      )}
                      {r.why && (
                        <Text variant="footnote" tone="muted">
                          {r.why}
                        </Text>
                      )}
                    </Stack>
                  }
                  wrap
                  render={r.task ? page(`/companions/${d.name}/cases/${encodeURIComponent(r.task)}`) : undefined}
                />
              );
            })}
          </Group>
        ))
      )}
    </>
  );
}
