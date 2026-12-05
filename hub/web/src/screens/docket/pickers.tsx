import * as stylex from '@stylexjs/stylex';
import { useMemo, useState, type ReactNode } from 'react';
import type { DocketActor, DocketBoard, DocketBoardSummary, DocketCard, DocketPriority, DocketStatus } from '../../api/types';
import {
  actorKey,
  addDays,
  assigneeName,
  dueState,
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
import { digitHint, PickList, type PickOption } from '../../ui/PickList';
import { Avatar, Badge } from '../../ui/status';

// Docket's property pickers, each controlled (`value` and `onChange`). `look` is the trigger: a chip (a row of
// properties), a row (the issue's rail), bare (a mark on a card) or 'none', opened only through `open` and
// `onOpenChange` (a keyboard shortcut or a menu): then it shows as a dialog, or a sheet on a phone. `readOnly` shows
// the value alone, for a board's viewer.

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
  readOnly?: boolean;
}
const openProps = ({ look = 'chip', open, onOpenChange, readOnly }: Opening) => ({
  look: look === 'none' ? undefined : look,
  open,
  onOpenChange,
  readOnly,
});
// an unset property: its name on a chip, what a tap does in the issue's rail ("Set priority")
const unset = (look: PickLook | undefined, chip: string, row: string) => (look === 'row' ? row : chip);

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

/** A person (round), or an agent or its companion's role (a square). */
export function Face({ kind, name, size = 18 }: { kind: 'person' | 'agent' | 'companion'; name: string; size?: number }) {
  if (kind === 'person') return <Avatar name={name} size={size} />;
  return <Badge name={name} size={size <= 16 ? 'xxs' : 'xs'} />;
}

const actorFace = (a: DocketActor, name: string, size?: number) => (
  <Face kind={a.kind === 'person' ? 'person' : a.companion ? 'companion' : 'agent'} name={name} size={size} />
);

export function StatusPicker({
  d,
  value,
  onChange,
  mark,
  ...o
}: Opening & {
  d: Pick<DocketBoard, 'statuses'>;
  value: string;
  onChange: (status: string) => unknown;
  mark?: ReactNode; // a bare face's own mark (the agent's ring while it works)
}) {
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
            {mark ?? <StatusMark status={current} decorative />}
            {o.look !== 'bare' && <span {...stylex.props(styles.name)}>{current?.name ?? 'Status'}</span>}
          </>
        )
      }
      options={statuses.map((s, i) => ({
        value: s.id,
        label: s.name,
        icon: <StatusMark status={s} decorative />,
        hint: digitHint(i),
      }))}
      selected={[value]}
      onPick={onChange}
      placeholder="Change status…"
      keyHint="S"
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
              <span {...stylex.props(styles.name, value === 0 && styles.faint)}>
                {value === 0 ? unset(o.look, 'Priority', 'Set priority') : PRIORITY_LABEL[value]}
              </span>
            )}
          </>
        )
      }
      options={priorityOptions()}
      selected={mixed ? [] : [String(value)]}
      onPick={(v) => onChange(Number(v) as DocketPriority)}
      placeholder="Change priority…"
      keyHint="P"
    />
  );
}

const HAND_TO = '\u0000hand';

/** Whom an issue can be for, grouped as Linear's: the viewer and their agents first (and each agent's companions'
 * roles), then each other member with theirs. */
export function AssigneePicker({
  d,
  value,
  onChange,
  handTo,
  outside,
  ...o
}: Opening & {
  d: Pick<DocketBoard, 'assignable' | 'me' | 'members'>;
  value: DocketActor | null;
  onChange: (assignee: DocketActor | null) => unknown;
  handTo?: { label: string; onPick: () => unknown }; // "Hand to Scout": to the viewer's agent and on into Ready
  outside?: string; // the name of an assignee from Linear who is not on Docket
}) {
  const owners = new Map(d.members.map((m) => [m.email, m.name]));
  const groupOf = (owner: string) => (owner === d.me.email ? 'You and your agents' : (owners.get(owner) ?? owner));
  const mineFirst = [...d.assignable].toSorted((a, b) => Number(b.owner === d.me.email) - Number(a.owner === d.me.email));
  const labelOf = (a: DocketBoard['assignable'][number]) =>
    a.assignee.kind === 'person' && a.assignee.email === d.me.email ? `Me (${a.name})` : a.name;
  const options: PickOption[] = [
    ...(handTo ? [{ value: HAND_TO, label: handTo.label, icon: <Icon name="bot" size={15} /> }] : []),
    { value: '', label: 'No assignee', icon: <Icon name="user" size={15} /> },
    ...mineFirst.map((a) => ({
      value: actorKey(a.assignee),
      label: labelOf(a),
      icon: actorFace(a.assignee, a.name),
      hint: a.handle ? `@${a.handle}` : undefined,
      keywords: [a.handle, ...(a.owner === d.me.email ? ['me'] : [])],
      group: groupOf(a.owner),
    })),
  ];
  const current = value ? d.assignable.find((a) => actorKey(a.assignee) === actorKey(value)) : undefined;
  // a kind Docket's people and agents don't have: someone in Linear only
  const known = value?.kind === 'person' || value?.kind === 'agent';
  const who = value && known ? assigneeName(value, current?.name ?? '', d.me) : outside || '';
  return (
    <PickList
      {...openProps(o)}
      label="Assignee"
      faceLabel={`Assignee: ${who || 'no one'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            {value && known ? (
              actorFace(value, current?.name ?? who)
            ) : who ? (
              <Avatar name={who} size={18} />
            ) : (
              <Icon name="user" size={15} />
            )}
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, !who && styles.faint)}>{who || unset(o.look, 'Assignee', 'Assign')}</span>
            )}
          </>
        )
      }
      options={options}
      selected={[actorKey(value)]}
      onPick={(v) =>
        v === HAND_TO
          ? handTo?.onPick()
          : onChange(v ? (d.assignable.find((a) => actorKey(a.assignee) === v)?.assignee ?? null) : null)
      }
      placeholder="Assign to…"
      keyHint="A"
    />
  );
}

/** Which board a new issue goes on, as Linear's team pill: the team boards the viewer can add to, then their private
 * ones, and a new board. */
export function BoardPicker({
  boards,
  value,
  onChange,
  onNew,
}: {
  boards: DocketBoardSummary[];
  value: string; // its key
  onChange: (board: string) => unknown;
  onNew?: () => void;
}) {
  const current = boards.find((b) => b.key === value);
  const usable = boards.filter((b) => b.role !== 'viewer');
  return (
    <PickList
      label="Board"
      faceLabel={`Board: ${current?.name ?? 'none'}`}
      face={
        <>
          {current?.kind === 'private' ? <Icon name="lock" size={14} /> : <Badge name={current?.key ?? '?'} size="xxs" />}
          <span {...stylex.props(styles.name)}>{current ? current.name : 'Board'}</span>
        </>
      }
      options={[
        ...usable.map((b) => ({
          value: b.key,
          label: b.name,
          icon: b.kind === 'private' ? <Icon name="lock" size={14} /> : <Badge name={b.key} size="xxs" />,
          hint: b.key,
          group: b.kind === 'private' ? 'Private' : 'Team',
        })),
        ...(onNew ? [{ value: '+new', label: 'New board…', icon: <Icon name="plus" size={14} /> }] : []),
      ]}
      selected={current ? [current.key] : []}
      onPick={(v) => (v === '+new' ? onNew?.() : onChange(v))}
      placeholder="Pick a board…"
    />
  );
}

/** Labels, several at once; typing a new name offers to create it. */
export function LabelPicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Pick<DocketBoard, 'labels'>; value: string[]; onChange: (labels: string[]) => unknown }) {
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
      placeholder="Change labels…"
      keyHint="L"
    />
  );
}

const TSHIRT: Record<number, string> = { 1: 'XS', 2: 'S', 3: 'M', 5: 'L', 8: 'XL' };
/** An estimate as the board's scale says it: "3 points", or a T-shirt size. */
export const estimateLabel = (d: Pick<DocketBoard, 'board'>, n: number) =>
  d.board.estimates === 'tshirt' ? (TSHIRT[n] ?? String(n)) : `${n} point${n === 1 ? '' : 's'}`;

/** The board's estimate scale; nothing when estimates are off. */
export function EstimatePicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Pick<DocketBoard, 'board' | 'scale'>; value: number | null; onChange: (estimate: number | null) => unknown }) {
  if (!d.scale.length) return null;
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
                {value === null ? unset(o.look, 'Estimate', 'Set estimate') : estimateLabel(d, value)}
              </span>
            )}
          </>
        )
      }
      options={[
        { value: 'none', label: 'No estimate' },
        ...d.scale.map((n) => ({ value: String(n), label: estimateLabel(d, n) })),
      ]}
      selected={[value === null ? 'none' : String(value)]}
      onPick={(v) => onChange(v === 'none' ? null : Number(v))}
      placeholder="Set estimate…"
    />
  );
}

/** One of the board's projects, or none. */
export function ProjectPicker({
  d,
  value,
  onChange,
  ...o
}: Opening & { d: Pick<DocketBoard, 'projects'>; value: string; onChange: (project: string) => unknown }) {
  const name = d.projects.find((p) => p.id === value)?.name ?? '';
  return (
    <PickList
      {...openProps(o)}
      label="Project"
      faceLabel={`Project: ${name || 'none'}`}
      face={
        o.look === 'none' ? undefined : (
          <>
            <Icon name="files" size={14} />
            {o.look !== 'bare' && (
              <span {...stylex.props(styles.name, !name && styles.faint)}>
                {name || unset(o.look, 'Project', 'Add to project')}
              </span>
            )}
          </>
        )
      }
      options={[{ value: 'none', label: 'No project' }, ...d.projects.map((p) => ({ value: p.id, label: p.name }))]}
      selected={[value || 'none']}
      onPick={(v) => onChange(v === 'none' ? '' : v)}
      placeholder="Set project…"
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
                {value ? dayMonth(value) : unset(o.look, 'Due date', 'Set due date')}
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

/** One issue of the board, found by its identifier or its title: a parent, or the other side of a relation. */
export function IssuePicker({
  d,
  label,
  value,
  onChange,
  exclude = [],
  none,
  ...o
}: Opening & {
  d: Pick<DocketBoard, 'issues' | 'statuses'>;
  label: string;
  value: string;
  onChange: (id: string) => unknown;
  exclude?: string[];
  none?: string; // an option for no issue ("No parent")
}) {
  const current = d.issues.find((c) => c.id === value);
  const status = (c: DocketCard) => d.statuses.find((s) => s.id === c.status);
  const options: PickOption[] = [
    ...(none && value ? [{ value: '', label: none, icon: <Icon name="x" size={15} /> }] : []),
    ...d.issues
      .filter((c) => !exclude.includes(c.id))
      .toSorted((a, b) => Number(a.closed) - Number(b.closed) || b.updated - a.updated)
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
                  unset(o.look, label, `Set ${label.toLowerCase()}`)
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
