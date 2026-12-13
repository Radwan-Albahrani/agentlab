import { useState } from 'react';
import type { Companion, TeamDigest, TeamRow } from '@agentlab/core/hub-companions';
import { VACATION_MATTERS, VACATION_MATTERS_MAX, VACATION_TEAM } from '@agentlab/core/vacation-rules';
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
  Text,
  type Tone,
} from '@agentlab/ui';
import { useAct } from '@/shared/hooks/act';
import { dayLabel, timeOfDay } from '@/shared/utils/format';
import { chatApp } from '@/shared/utils/companion';

// Vacation mode's team on a companion's page: who it keeps moving, the goals it judges their work against, and what it did
// (reminders sent and held, the team's progress, the digest the person gets). How often and when it nudges is built in.

const url = (d: Companion) => `/api/companions/${d.name}/settings`;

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
      footer={`${d.display} watches their Linear and GitHub work while you are away and leaves alone whoever is moving. Link a person's GitHub name under Reviews so it can see their pull requests.`}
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

/** The team and the goals its work is judged against; how often and when it nudges is built in, not set here. */
export function TeamSettings({ d }: { d: Companion }) {
  const v = d.vacation;
  const [writing, setWriting] = useState(false);
  if (!v) return null;
  return (
    <>
      <Team d={d} />
      <Group
        header="Goals and criteria"
        footer={`${d.display} leaves alone whoever is clearly moving toward these. It reminds someone only when their work has stalled against them, or of a broken main or a blocker: at most one message a person a day, in their working hours, never the same reminder twice, and a teammate can reply snooze to pause them for 3 days.`}
      >
        <Row
          icon={<GlyphTile icon="edit" />}
          title="Goals"
          detail={v.matters || 'None: only urgent things'}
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
          title="Goals and criteria"
          label="Goals and criteria while you are away"
          placeholder={`The release on the 20th must not slip. Payments work comes first. Reviews should not wait more than two days. (${d.display} judges the team's work against this.)`}
          value={v.matters ?? ''}
          onClose={() => {
            setWriting(false);
          }}
        />
      )}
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
                        <Status tone={r.urgent ? 'bad' : k.tone}>
                          {r.urgent ? `Urgent ${k.word.toLowerCase()}` : k.word}
                        </Status>
                        <Text variant="footnote" tone="muted">
                          {timeOfDay(r.at)}
                        </Text>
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
