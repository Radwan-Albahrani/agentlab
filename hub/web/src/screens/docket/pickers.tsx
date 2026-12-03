import * as stylex from '@stylexjs/stylex';
import { useMemo, useState } from 'react';
import type { Docket, DocketCard, DocketPriority, DocketStatus } from '../../api/types';
import {
  addDays,
  assigneeName,
  dueState,
  isClosedType,
  nextWeek,
  orderStatuses,
  PRIORITIES,
  PRIORITY_LABEL,
  statusMark,
  ymd,
} from '../../lib/docket';
import { dayMonth } from '../../lib/format';
import { useNow } from '../../lib/useNow';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Icon } from '../../ui/Icon';
import { TextInput } from '../../ui/inputs';
import { LabelDot, PriorityIcon, StatusIcon } from '../../ui/marks';
import { PickList, type PickOption } from '../../ui/PickList';
import { Avatar, Badge } from '../../ui/status';

// Docket's property pickers, each controlled (`value` and `onChange`). `look` is the trigger: a chip (a row of
// properties), a row (the issue's rail), bare (a mark on a card) or 'none', opened only through `open` and
// `onOpenChange` (a keyboard shortcut or a menu): then it shows as a dialog, or a sheet on a phone.

const styles = stylex.create({
  faint: { color: colors.faint },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
  dots: { display: 'inline-flex', alignItems: 'center', gap: 2 },
  quick: { display: 'flex', flexWrap: 'wrap', gap: space.xs, paddingInline: space.xs, paddingBlockEnd: space.xs },
  mono: { fontSize: text.xs, color: colors.faint },
});

export type PickLook = 'chip' | 'row' | 'bare' | 'none';
interface Opening {
  look?: PickLook;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}
const openProps = ({ look = 'chip', open, onOpenChange }: Opening) => ({
  look: look === 'none' ? undefined : look,
  open,
  onOpenChange,
});

/** A status's icon in its colour and shape. */
export function StatusMark({
  status,
  size,
  decorative,
}: {
  status: DocketStatus | undefined;
  size?: number;
  decorative?: boolean;
}) {
  if (!status) return null;
  const m = statusMark(status);
  return (
    <StatusIcon shape={m.shape} fill={m.fill} color={status.color} label={status.name} size={size} decorative={decorative} />
  );
}

/** A person (round), the agent (its square) or a companion (a square in its colour). */
export function Face({
  d,
  kind,
  id,
  name,
  size = 18,
}: {
  d: Docket;
  kind: 'person' | 'agent' | 'persona';
  id: string;
  name: string;
  size?: number;
}) {
  if (kind === 'person') return <Avatar name={name} size={size} />;
  const color = kind === 'persona' ? d.personas.find((p) => p.id === id)?.color : undefined;
  return <Badge name={kind === 'agent' ? d.agent : name} size={size <= 16 ? 'xxs' : 'xs'} color={color} />;
}

export function StatusPicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Docket; value: string; onChange: (status: string) => unknown }) {
  const statuses = useMemo(() => orderStatuses(d.statuses), [d.statuses]);
  const current = statuses.find((s) => s.id === value);
  return (
    <PickList
      {...openProps(o)}
      label="Status"
      faceLabel={`Status: ${current?.name ?? 'none'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            <StatusMark status={current} decorative />
            {o.look !== 'bare' && <span {...stylex.props(styles.name)}>{current?.name ?? 'Status'}</span>}
          </>
        )
      }
      options={statuses.map((s, i) => ({
        value: s.id,
        label: s.name,
        icon: <StatusMark status={s} decorative />,
        hint: String(i + 1),
      }))}
      selected={[value]}
      onPick={onChange}
      placeholder="Change status…"
    />
  );
}

export const priorityOptions = (): PickOption[] =>
  PRIORITIES.map((p, i) => ({
    value: String(p),
    label: PRIORITY_LABEL[p],
    icon: <PriorityIcon priority={p} label={PRIORITY_LABEL[p]} decorative />,
    hint: String(i),
  }));

export function PriorityPicker({
  value,
  onChange,
  mixed,
  ...o
}: Opening & { value: DocketPriority; onChange: (priority: DocketPriority) => unknown; mixed?: boolean }) {
  return (
    <PickList
      {...openProps(o)}
      label="Priority"
      faceLabel={`Priority: ${PRIORITY_LABEL[value]}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            <PriorityIcon priority={value} label={PRIORITY_LABEL[value]} decorative />
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, value === 0 && o.look === 'chip' && styles.faint)}>
                {value === 0 && o.look === 'chip' ? 'Priority' : PRIORITY_LABEL[value]}
              </span>
            )}
          </>
        )
      }
      options={priorityOptions()}
      selected={mixed ? [] : [String(value)]}
      onPick={(v) => onChange(Number(v) as DocketPriority)}
      placeholder="Set priority…"
    />
  );
}

export interface Assignment {
  assignee: { id: string; name: string } | null;
  agent: boolean;
  persona: string;
}
/** What a pick in the assignee picker changes: a person is the assignee; the agent (or a companion's role) works it. */
export type AssigneePick =
  { kind: 'person'; person: { id: string; name: string } | null } | { kind: 'agent'; on: boolean; persona: string };

/** The people (the owner first, as "Me"), the agent, then each companion's role it can take ("as QA"). */
export function AssigneePicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Docket; value: Assignment; onChange: (pick: AssigneePick) => unknown }) {
  const persona = d.personas.find((p) => p.id === value.persona);
  // grouped as Linear's: people, then the owner's agent, then the companions' roles it can take
  const owner = d.people.find((p) => p.me)?.name;
  const agents = owner ? `${owner}'s agent` : 'Your agent';
  const options: PickOption[] = [
    { value: 'none', label: 'No assignee', icon: <Icon name="user" size={15} />, group: 'People' },
    ...d.people.map((p) => ({
      value: `person:${p.id}`,
      label: p.me ? `Me (${p.name})` : p.name,
      icon: <Avatar name={p.name} size={18} />,
      hint: p.handle ? `@${p.handle}` : undefined,
      keywords: [p.handle, ...(p.me ? ['me'] : [])],
      group: 'People',
    })),
    {
      value: 'agent:',
      label: `The agent (${d.agent})`,
      icon: <Badge name={d.agent} size="xxs" />,
      keywords: ['agent', d.agent],
      group: agents,
    },
    ...d.personas.map((p) => ({
      value: `agent:${p.id}`,
      label: `The agent as ${p.name}`,
      icon: <Badge name={p.name} size="xxs" color={p.color} />,
      hint: `@${p.handle}`,
      keywords: [p.handle, p.role],
      group: 'Companions',
    })),
    ...(value.agent ? [{ value: 'unagent', label: 'Take off the agent', icon: <Icon name="x" size={15} />, group: agents }] : []),
  ];
  const selected = [value.assignee ? `person:${value.assignee.id}` : 'none', ...(value.agent ? [`agent:${value.persona}`] : [])];
  const who = value.assignee ? assigneeName(value.assignee) : '';
  const agentName = value.agent ? (persona ? `Agent as ${persona.name}` : 'Agent') : '';
  return (
    <PickList
      {...openProps(o)}
      label="Assignee"
      faceLabel={`Assignee: ${[who, agentName].filter(Boolean).join(', ') || 'no one'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            {value.assignee && (
              <Avatar
                name={d.people.find((p) => p.id === value.assignee?.id)?.name ?? (value.assignee.name || 'You')}
                size={18}
                ring
              />
            )}
            {value.agent && <Badge name={persona?.name ?? d.agent} size="xxs" color={persona?.color} />}
            {!value.assignee && !value.agent && <Icon name="user" size={15} />}
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, !who && !agentName && styles.faint)}>
                {[who, agentName].filter(Boolean).join(' · ') || 'Assignee'}
              </span>
            )}
          </>
        )
      }
      options={options}
      selected={selected}
      onPick={(v) => {
        if (v === 'none') return onChange({ kind: 'person', person: null });
        if (v === 'unagent') return onChange({ kind: 'agent', on: false, persona: '' });
        if (v.startsWith('agent:')) return onChange({ kind: 'agent', on: true, persona: v.slice(6) });
        const p = d.people.find((x) => `person:${x.id}` === v);
        return p && onChange({ kind: 'person', person: { id: p.id, name: p.name } });
      }}
      placeholder="Assign to…"
    />
  );
}

export interface BoardOption {
  id: string;
  name: string;
  color?: string;
}

/** Which board a new issue goes on, as Linear's team pill: today the agent's board; team and private boards join it. */
export function BoardPicker({
  boards,
  value,
  onChange,
}: {
  boards: BoardOption[];
  value: string;
  onChange: (board: string) => unknown;
}) {
  const current = boards.find((b) => b.id === value) ?? boards[0];
  return (
    <PickList
      label="Board"
      faceLabel={`Board: ${current?.name ?? 'none'}`}
      face={
        <>
          <Badge name={current?.name ?? '?'} size="xxs" color={current?.color} />
          <span {...stylex.props(styles.name)}>{current?.name}</span>
        </>
      }
      options={boards.map((b) => ({ value: b.id, label: b.name, icon: <Badge name={b.name} size="xxs" color={b.color} /> }))}
      selected={current ? [current.id] : []}
      onPick={onChange}
      placeholder="Move to board…"
    />
  );
}

/** Labels, several at once; typing a new name offers to create it. */
export function LabelPicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Docket; value: string[]; onChange: (labels: string[]) => unknown }) {
  const color = (name: string) => d.labels.find((l) => l.name.toLowerCase() === name.toLowerCase())?.color ?? '';
  const known = d.labels.map((l) => l.name);
  const all = [...known, ...value.filter((v) => !known.some((k) => k.toLowerCase() === v.toLowerCase()))];
  const has = (name: string) => value.some((v) => v.toLowerCase() === name.toLowerCase());
  const toggle = (name: string) =>
    onChange(has(name) ? value.filter((v) => v.toLowerCase() !== name.toLowerCase()) : [...value, name]);
  return (
    <PickList
      {...openProps(o)}
      label="Labels"
      faceLabel={`Labels: ${value.join(', ') || 'none'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            {value.length ? (
              <span {...stylex.props(styles.dots)}>
                {value.slice(0, 4).map((l) => (
                  <LabelDot key={l} color={color(l) || 'currentColor'} />
                ))}
              </span>
            ) : (
              <Icon name="tag" size={15} />
            )}
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, !value.length && styles.faint)}>
                {value.length === 0 ? 'Labels' : value.length === 1 ? value[0] : `${value.length} labels`}
              </span>
            )}
          </>
        )
      }
      multi
      options={all.map((name) => ({ value: name, label: name, icon: <LabelDot color={color(name) || 'currentColor'} /> }))}
      selected={all.filter(has)}
      onPick={toggle}
      onCreate={(name) => onChange([...value, name])}
      placeholder="Add labels…"
    />
  );
}

const TSHIRT: Record<number, string> = { 1: 'XS', 2: 'S', 3: 'M', 5: 'L', 8: 'XL' };
/** An estimate as the board's scale says it: "3 points", or a T-shirt size. */
export const estimateLabel = (d: Docket, n: number) =>
  d.settings.estimates === 'tshirt' ? (TSHIRT[n] ?? String(n)) : `${n} point${n === 1 ? '' : 's'}`;

/** The board's estimate scale; nothing when estimates are off. */
export function EstimatePicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Docket; value: number | null; onChange: (estimate: number | null) => unknown }) {
  if (!d.estimates.length) return null;
  return (
    <PickList
      {...openProps(o)}
      label="Estimate"
      faceLabel={`Estimate: ${value === null ? 'none' : estimateLabel(d, value)}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            <Icon name="triangle" size={14} />
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, value === null && styles.faint)}>
                {value === null ? 'Estimate' : estimateLabel(d, value)}
              </span>
            )}
          </>
        )
      }
      options={[
        { value: 'none', label: 'No estimate' },
        ...d.estimates.map((n) => ({ value: String(n), label: estimateLabel(d, n) })),
      ]}
      selected={[value === null ? 'none' : String(value)]}
      onPick={(v) => onChange(v === 'none' ? null : Number(v))}
      placeholder="Set estimate…"
    />
  );
}

/** A due date: a day typed or picked, or Today, Tomorrow, Next week; red once it has passed. */
export function DuePicker({ value, onChange, ...o }: Opening & { value: string; onChange: (due: string) => unknown }) {
  const today = ymd(new Date(useNow(60_000) * 1000));
  const state = dueState(value, today);
  const [typed, setTyped] = useState(value);
  const quick: PickOption[] = [
    { value: today, label: 'Today', hint: dayMonth(today) },
    { value: addDays(today, 1), label: 'Tomorrow', hint: dayMonth(addDays(today, 1)) },
    { value: nextWeek(today), label: 'Next week', hint: dayMonth(nextWeek(today)) },
    ...(value ? [{ value: '', label: 'Clear the due date', icon: <Icon name="x" size={15} /> }] : []),
  ];
  return (
    <PickList
      {...openProps(o)}
      label="Due date"
      faceLabel={`Due date: ${value ? dayMonth(value) : 'none'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            <Icon name="calendar" size={15} />
            {o.look !== 'bare' && (
              <span
                {...stylex.props(
                  styles.name,
                  !value && styles.faint,
                  state === 'overdue' && styles.bad,
                  state === 'soon' && styles.warn,
                )}
              >
                {value ? dayMonth(value) : 'Due date'}
              </span>
            )}
          </>
        )
      }
      top={
        <div {...stylex.props(styles.quick)}>
          <TextInput type="date" label="Pick a day" value={typed} onChange={setTyped} onEnter={() => onChange(typed)} />
        </div>
      }
      options={quick}
      selected={[value]}
      onPick={onChange}
      onOpenChange={(open) => {
        if (open) setTyped(value);
        // a day typed in the field counts once the picker closes
        else if (typed !== value && /^\d{4}-\d{2}-\d{2}$/.test(typed)) void onChange(typed);
        o.onOpenChange?.(open);
      }}
      placeholder="Due…"
    />
  );
}

/** One issue, found by its identifier or its title: a parent, or the other side of a relation. */
export function IssuePicker({
  d,
  label,
  value,
  onChange,
  exclude = [],
  none,
  ...o
}: Opening & {
  d: Docket;
  label: string;
  value: string;
  onChange: (id: string) => unknown;
  exclude?: string[];
  none?: string; // an option for no issue ("No parent")
}) {
  const current = d.cards.find((c) => c.id === value);
  const status = (c: DocketCard) => d.statuses.find((s) => s.id === c.status);
  const options: PickOption[] = [
    ...(none && value ? [{ value: '', label: none, icon: <Icon name="x" size={15} /> }] : []),
    ...d.cards
      .filter((c) => !exclude.includes(c.id))
      .sort(
        (a, b) =>
          Number(isClosedType(status(a)?.type ?? 'backlog')) - Number(isClosedType(status(b)?.type ?? 'backlog')) ||
          b.updated - a.updated,
      )
      .map((c) => ({
        value: c.id,
        label: c.title,
        icon: <StatusMark status={status(c)} decorative />,
        hint: c.identifier,
        keywords: [c.identifier],
      })),
  ];
  return (
    <PickList
      {...openProps(o)}
      label={label}
      faceLabel={`${label}: ${current ? `${current.identifier} ${current.title}` : 'none'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            {current ? <StatusMark status={status(current)} decorative /> : <Icon name="layers" size={15} />}
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, !current && styles.faint)}>
                {current ? (
                  <>
                    <span {...stylex.props(styles.mono)}>{current.identifier}</span> {current.title}
                  </>
                ) : (
                  label
                )}
              </span>
            )}
          </>
        )
      }
      options={options}
      selected={value ? [value] : []}
      onPick={onChange}
      placeholder="Search issues…"
    />
  );
}
