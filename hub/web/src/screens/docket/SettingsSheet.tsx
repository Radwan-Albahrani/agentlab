import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import type { Docket, DocketLabel, DocketRole, DocketSettings, DocketStatus, DocketStatusType } from '../../api/types';
import { ago } from '../../lib/format';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, Pressable } from '../../ui/Button';
import { Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { InlineForm, TextInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { Select } from '../../ui/Select';
import { Setting, Settings } from '../../ui/Settings';
import { Sortable, SortHandle } from '../../ui/Sortable';
import { Pill, Tag } from '../../ui/status';
import { Table, Td, Th, Tr } from '../../ui/Table';
import { Note } from '../../ui/text';
import { colorName, PALETTE, Palette, Personas, Swatch, type Act } from './Personas';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0 },
  section: { display: 'grid', gap: space.lg, minWidth: 0 },
  group: { margin: 0, paddingBlockStart: space.lg, fontSize: text.sm, fontWeight: 600, color: colors.faint },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  number: { minWidth: 28, textAlign: 'center', fontSize: text.lg, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  bad: { margin: 0, fontSize: text.sm, color: colors.bad },
  typeHead: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: space.sm,
    paddingBlockStart: space.md,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  typeName: { margin: 0, fontSize: text.sm, fontWeight: 600, color: colors.muted },
  line: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: space.xs,
    rowGap: space.xxs,
    paddingInlineEnd: space.xxs,
    minWidth: 0,
  },
  name: { flexGrow: '1', flexShrink: '1', flexBasis: '140px', minWidth: 0, maxWidth: 380, display: 'flex' },
  // the role tag sits under the name on a phone, beside it on a desktop
  role: { display: 'flex', alignItems: 'center', marginInlineStart: 'auto' },
  swatchButton: {
    appearance: 'none',
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: { default: 34, [media.coarse]: 44 },
    height: { default: 34, [media.coarse]: 44 },
    padding: 0,
    borderWidth: 0,
    borderRadius: radius.pill,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  palette: { paddingInlineStart: { default: 30, [media.coarse]: 42 }, paddingBlockEnd: space.sm },
  bar: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    padding: space.lg,
    borderRadius: radius.xl,
    backgroundColor: colors.sunk,
  },
  grow: { flexGrow: '1', flexShrink: '1', flexBasis: '200px', minWidth: 0 },
});

type Section = 'general' | 'statuses' | 'labels' | 'linear' | 'companions';

/** Docket's settings in five sections: on a phone a full-height sheet, on a desktop a wide panel at the right. */
export function SettingsSheet({ d, open, onClose, act }: { d: Docket; open: boolean; onClose: () => void; act: Act }) {
  const wide = useWide();
  const [section, setSection] = useState<Section>('general');
  const body = (
    <div {...stylex.props(styles.body)}>
      <Segments
        label="Settings section"
        value={section}
        options={[
          { value: 'general', label: 'General' },
          { value: 'statuses', label: 'Statuses' },
          { value: 'labels', label: 'Labels' },
          { value: 'linear', label: 'Linear' },
          { value: 'companions', label: 'Companions' },
        ]}
        onChange={setSection}
      />
      {section === 'general' && <General d={d} act={act} />}
      {section === 'statuses' && <StatusesEditor d={d} act={act} />}
      {section === 'labels' && <LabelsEditor d={d} act={act} />}
      {section === 'linear' && <LinearSection d={d} act={act} />}
      {section === 'companions' && <Personas d={d} act={act} />}
    </div>
  );
  // a panel at the right on a desktop, as the issue is: a long section scrolls under its glass, not out of it
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label="Docket settings"
      side={wide ? 'wide' : undefined}
    >
      {body}
    </Sheet>
  );
}

const ESTIMATES: { value: DocketSettings['estimates']; label: string; help: string }[] = [
  { value: 'off', label: 'Off', help: 'No estimates' },
  { value: 'linear', label: 'Linear', help: '1, 2, 3, 4, 5' },
  { value: 'fibonacci', label: 'Fibonacci', help: '1, 2, 3, 5, 8' },
  { value: 'exponential', label: 'Exponential', help: '1, 2, 4, 8, 16' },
  { value: 'tshirt', label: 'T-shirt', help: 'XS, S, M, L, XL' },
];

const PREFIX = /^[A-Z][A-Z0-9]{0,4}$/;
const HANDLE = /^[a-z][a-z0-9_-]{1,29}$/;

/** How the agent works the board, and the board's own words: each change is saved as it is made. */
function General({ d, act }: { d: Docket; act: Act }) {
  const s = d.settings;
  const set = (values: Partial<DocketSettings>) => act({ op: 'settings', values });
  return (
    <Settings>
      <Setting
        label="Pickup"
        help="Auto: it takes issues from where it picks up on its own. Ask: it asks you before each start. Off: only Start now."
      >
        <Segments
          label="Pickup"
          value={s.pickup}
          options={[
            { value: 'auto', label: 'Auto' },
            { value: 'ask', label: 'Ask' },
            { value: 'off', label: 'Off' },
          ]}
          onChange={(pickup) => set({ pickup })}
        />
      </Setting>
      <Setting label="Pick up everything" help="Off: it takes only issues assigned to it. On: any issue ready to start.">
        <Switch on={s.pickup_all} label="Pick up everything" onToggle={() => set({ pickup_all: !s.pickup_all })} />
      </Setting>
      <Setting label="At once" help="How many issues it works on at the same time (the work-in-progress limit).">
        <Stepper label="Issues at once" value={s.wip} onChange={(wip) => set({ wip })} />
      </Setting>
      <Setting label="Your OK on plans" help="Risky: plans that touch auth, migrations, infra, secrets, dependencies or deploys.">
        <Segments
          label="Your OK on plans"
          value={s.plans}
          options={[
            { value: 'always', label: 'Always' },
            { value: 'risky', label: 'Risky' },
            { value: 'never', label: 'Never' },
          ]}
          onChange={(plans) => set({ plans })}
        />
      </Setting>
      <Setting
        label="Merging"
        help="Ask: every merge waits for your OK. Low risk: a clean, green, low-risk PR merges alone. Never: you merge."
      >
        <Segments
          label="Merging"
          value={s.merge}
          options={[
            { value: 'ask', label: 'Ask' },
            { value: 'low_risk', label: 'Low risk' },
            { value: 'never', label: 'Never' },
          ]}
          onChange={(merge) => set({ merge })}
        />
      </Setting>
      <Setting label="Fix rounds" help="Review rounds before it stops and asks you.">
        <Stepper label="Fix rounds" value={s.rounds} onChange={(rounds) => set({ rounds })} />
      </Setting>
      <Setting
        label="Identifier prefix"
        help={`Issues made here are numbered ${s.prefix}-1, ${s.prefix}-2… Issues from Linear keep Linear's. Empty: from the agent's name.`}
      >
        <TextField
          value={s.prefix}
          label="Identifier prefix"
          placeholder="ADM"
          clean={(v) => v.toUpperCase()}
          check={(v) => (v === '' || PREFIX.test(v) ? '' : 'A capital letter, then up to 4 capitals or digits.')}
          onSave={(prefix) => set({ prefix })}
        />
      </Setting>
      <Setting
        label="Estimates"
        help={d.linear.estimates ? `The scale on issues. Your Linear team uses ${d.linear.estimates}.` : 'The scale on issues.'}
      >
        <Select
          label="Estimates"
          value={s.estimates}
          options={ESTIMATES}
          onChange={(v) => set({ estimates: v as DocketSettings['estimates'] })}
        />
      </Setting>
      <Setting label="Your @handle" help="How you are @mentioned in comments. Empty: from your address.">
        <TextField
          value={s.owner_handle}
          label="Your handle"
          placeholder="you"
          clean={(v) => v.replace(/^@/, '').toLowerCase()}
          check={(v) =>
            v === '' || HANDLE.test(v) ? '' : 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.'
          }
          onSave={(owner_handle) => set({ owner_handle })}
        />
      </Setting>
    </Settings>
  );
}

export interface StatusRow {
  key: string; // the row's own key (a new status has no id until the agent gives it one)
  id: string;
  name: string;
  type: DocketStatusType;
  color: string;
  role: DocketRole;
  linear: string;
}
type Role = Exclude<DocketRole, ''>;

export const TYPES: DocketStatusType[] = ['backlog', 'unstarted', 'started', 'completed', 'canceled'];
const TYPE_NAME: Record<DocketStatusType, string> = {
  backlog: 'Backlog',
  unstarted: 'Unstarted',
  started: 'Started',
  completed: 'Completed',
  canceled: 'Canceled',
};
export const ROLE_TYPE: Record<Role, DocketStatusType> = {
  backlog: 'backlog',
  ready: 'unstarted',
  working: 'started',
  review: 'started',
  done: 'completed',
  canceled: 'canceled',
};
const ROLES = Object.keys(ROLE_TYPE) as Role[];
export const ROLE_TAG: Record<Role, string> = {
  backlog: 'Backlog',
  ready: 'Agent picks up here',
  working: 'Agent works here',
  review: 'PR review',
  done: 'Done',
  canceled: 'Canceled',
};
const NEW_COLOR: Record<DocketStatusType, string> = {
  backlog: 'Light grey',
  unstarted: 'White',
  started: 'Yellow',
  completed: 'Indigo',
  canceled: 'Grey',
};

const HEX = /^#[0-9a-fA-F]{6}$/;
const byType = (rows: StatusRow[]) => TYPES.flatMap((t) => rows.filter((r) => r.type === t));

export const rowsOf = (statuses: DocketStatus[]): StatusRow[] =>
  byType(
    statuses.map((s) => ({ key: s.id, id: s.id, name: s.name, type: s.type, color: s.color, role: s.role, linear: s.linear })),
  );

/** What the agent would refuse in these statuses ('' : nothing), by its own rules. */
export function statusProblem(rows: StatusRow[]): string {
  for (const r of rows) {
    if (!r.name.trim()) return 'Every status needs a name.';
    if (!HEX.test(r.color)) return `${r.name}: pick a colour.`;
    if (r.role && ROLE_TYPE[r.role] !== r.type)
      return `${r.name}: a ${TYPE_NAME[r.type].toLowerCase()} status can't be "${ROLE_TAG[r.role]}".`;
  }
  const names = rows.map((r) => r.name.trim().toLowerCase());
  const twice = rows.find((r, i) => names.indexOf(r.name.trim().toLowerCase()) !== i);
  if (twice) return `Two statuses are called ${twice.name.trim()}.`;
  const missing = ROLES.find((role) => rows.filter((r) => r.role === role).length !== 1);
  return missing ? `One ${TYPE_NAME[ROLE_TYPE[missing]].toLowerCase()} status must be "${ROLE_TAG[missing]}".` : '';
}

/** The statuses a row's role can move to: those of the role's type without a role of their own. */
export const roleTargets = (rows: StatusRow[], key: string) => {
  const role = rows.find((r) => r.key === key)?.role;
  return role ? rows.filter((r) => r.type === ROLE_TYPE[role] && (r.key === key || !r.role)) : [];
};

/** Moves a role onto another status; refused (the rows unchanged) off its type or onto a status with a role. */
export function moveRole(rows: StatusRow[], role: Role, toKey: string): StatusRow[] {
  const to = rows.find((r) => r.key === toKey);
  if (!to || to.type !== ROLE_TYPE[role] || (to.role && to.role !== role)) return rows;
  return rows.map((r) => (r.key === toKey ? { ...r, role } : r.role === role ? { ...r, role: '' } : r));
}

/** Removes a status; one with a role stays. */
export const removeStatus = (rows: StatusRow[], key: string) =>
  rows.some((r) => r.key === key && r.role) ? rows : rows.filter((r) => r.key !== key);

/** Where a removed status's issues go, as the agent moves them: the first status of its type, else the backlog's. */
export function movesTo(rows: StatusRow[], key: string): StatusRow | undefined {
  const gone = rows.find((r) => r.key === key);
  const rest = rows.filter((r) => r.key !== key);
  return rest.find((r) => r.type === gone?.type) ?? rest.find((r) => r.role === 'backlog');
}

export function addStatus(rows: StatusRow[], type: DocketStatusType, key: string): StatusRow[] {
  const taken = new Set(rows.map((r) => r.name.trim().toLowerCase()));
  let name = 'New status';
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `New status ${n}`;
  const color = PALETTE.find((p) => p.name === NEW_COLOR[type])?.color ?? '';
  return byType([...rows, { key, id: '', name, type, color, role: '', linear: '' }]);
}

/** A type's statuses in a new order; the other types stay. */
export const reorder = (rows: StatusRow[], type: DocketStatusType, order: string[]) =>
  TYPES.flatMap((t) => (t === type ? order.flatMap((k) => rows.filter((r) => r.key === k)) : rows.filter((r) => r.type === t)));

/** What op `statuses` gets: the whole list in its order (a new status's id is made by the agent from its name). */
export const statusesBody = (rows: StatusRow[]) => ({
  op: 'statuses',
  statuses: byType(rows).map(({ id, name, type, color, role, linear }) => ({ id, name: name.trim(), type, color, role, linear })),
});

let made = 0;

/** The board's workflow, like Linear's: statuses by type, each with a colour, a name and maybe a role; saved whole. */
export function StatusesEditor({ d, act }: { d: Docket; act: Act }) {
  const { confirm } = useFeedback();
  const [draft, setDraft] = useState<StatusRow[] | null>(null);
  const [error, setError] = useState('');
  const rows = draft ?? rowsOf(d.statuses);
  const problem = draft ? statusProblem(draft) : '';
  const count = (id: string) => d.statuses.find((s) => s.id === id)?.count ?? 0;
  const edit = (next: StatusRow[]) => {
    setDraft(next);
    setError('');
  };
  const save = async () => {
    try {
      if (await act(statusesBody(rows), { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async (r: StatusRow) => {
    const to = movesTo(rows, r.key)?.name ?? 'another status';
    const n = r.id ? count(r.id) : 0;
    const where = n ? `Its ${n} issue${n === 1 ? '' : 's'} move to ${to} when you save.` : `Issues in it would move to ${to}.`;
    if (await confirm(`Delete ${r.name || 'this status'}? ${where}`, { action: 'Delete', danger: true }))
      edit(removeStatus(rows, r.key));
  };
  const useLinear = async () => {
    const ok = await confirm(
      "Use Linear's workflow? Docket's statuses become your team's states. The agent's roles stay on statuses of their type, and issues in a removed status move to one of the same type.",
      { action: 'Use it' },
    );
    if (ok && (await act({ op: 'import_states' }))) setDraft(null);
  };
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        Statuses are grouped by type, like Linear's. The tagged ones are where the agent picks up, works, has PRs reviewed and
        puts finished work: move a tag to another status of its type.
      </p>
      {d.linear.state === 'ok' && d.linear.states.length > 0 && (
        <div {...stylex.props(styles.row)}>
          <Button label="Use Linear's workflow" icon="layers" onClick={useLinear} />
        </div>
      )}
      {TYPES.map((type) => {
        const group = rows.filter((r) => r.type === type);
        return (
          <div key={type} {...stylex.props(styles.section)}>
            <div {...stylex.props(styles.typeHead)}>
              <h3 {...stylex.props(styles.typeName)}>{TYPE_NAME[type]}</h3>
              <Button
                label={`Add a ${TYPE_NAME[type].toLowerCase()} status`}
                icon="plus"
                iconOnly
                variant="quiet"
                onClick={() => {
                  made += 1;
                  edit(addStatus(rows, type, `new-${made}`));
                }}
              />
            </div>
            <Sortable
              label={`${TYPE_NAME[type]} statuses`}
              order={group.map((r) => r.key)}
              names={(k) => rows.find((r) => r.key === k)?.name ?? k}
              onReorder={(order) => {
                edit(reorder(rows, type, order));
              }}
            >
              {(key) => {
                const r = rows.find((x) => x.key === key);
                return (
                  r && (
                    <StatusLine
                      r={r}
                      was={d.statuses.find((s) => s.id === r.id)?.name ?? (r.name.trim() || 'new status')}
                      targets={roleTargets(rows, key)}
                      onChange={(values) => {
                        edit(rows.map((x) => (x.key === key ? { ...x, ...values } : x)));
                      }}
                      onRole={(to) => {
                        if (r.role) edit(moveRole(rows, r.role, to));
                      }}
                      onDelete={() => remove(r)}
                    />
                  )
                );
              }}
            </Sortable>
          </div>
        );
      })}
      {(draft !== null || !!error) && (
        <section {...stylex.props(styles.bar)} aria-label="Unsaved statuses">
          <div {...stylex.props(styles.grow)}>
            {error || problem ? (
              <p {...stylex.props(styles.bad)} role="alert">
                {error || problem}
              </p>
            ) : (
              <p {...stylex.props(styles.note)}>Unsaved changes.</p>
            )}
          </div>
          <Button
            label="Discard"
            variant="quiet"
            onClick={() => {
              setDraft(null);
              setError('');
            }}
          />
          <Button label="Save statuses" variant="primary" disabled={!draft || !!problem} onClick={save} />
        </section>
      )}
    </div>
  );
}

function StatusLine({
  r,
  was,
  targets,
  onChange,
  onRole,
  onDelete,
}: {
  r: StatusRow;
  was: string; // its saved name, so its controls keep their names while it is renamed
  targets: StatusRow[];
  onChange: (values: Partial<StatusRow>) => void;
  onRole: (toKey: string) => void;
  onDelete: () => unknown;
}) {
  const [picking, setPicking] = useState(false);
  return (
    <>
      <div {...stylex.props(styles.line)}>
        <SortHandle item={r.key} label={`Move ${was}`} />
        <Pressable
          look={styles.swatchButton}
          label={`Colour of ${was}: ${colorName(r.color)}`}
          onClick={() => {
            setPicking(!picking);
          }}
        >
          <Swatch color={r.color} />
        </Pressable>
        <div {...stylex.props(styles.name)}>
          <TextInput
            value={r.name}
            label={`Name of ${was}`}
            onChange={(name) => {
              onChange({ name });
            }}
          />
        </div>
        {r.role && (
          <span {...stylex.props(styles.role)}>
            {targets.length > 1 ? (
              <PickMenu
                label={ROLE_TAG[r.role]}
                icon="agents"
                value={r.key}
                options={targets.map((t) => ({ value: t.key, label: t.name.trim() || 'Unnamed status' }))}
                onChange={onRole}
              />
            ) : (
              <Tag>{ROLE_TAG[r.role]}</Tag>
            )}
          </span>
        )}
        <Button
          label={`Delete ${was}`}
          icon="trash"
          iconOnly
          variant="quiet"
          disabled={!!r.role}
          hint={r.role ? `${was} is "${ROLE_TAG[r.role]}": move that tag to another status first` : undefined}
          onClick={onDelete}
        />
      </div>
      {picking && (
        <div {...stylex.props(styles.palette)}>
          <Palette
            value={r.color}
            label={`Colour of ${was}`}
            onChange={(color) => {
              onChange({ color });
              setPicking(false);
            }}
          />
        </div>
      )}
    </>
  );
}

interface LabelRow extends DocketLabel {
  key: string;
}

/** The owner's labels and their colours (settings `labels`), and the board's other labels to give a colour. */
function LabelsEditor({ d, act }: { d: Docket; act: Act }) {
  const saved = d.settings.labels.map((l) => ({ ...l, key: l.name }));
  const [draft, setDraft] = useState<LabelRow[] | null>(null);
  const [error, setError] = useState('');
  const rows = draft ?? saved;
  const mine = new Set(rows.map((l) => l.name.trim().toLowerCase()));
  const others = d.labels.filter((l) => !mine.has(l.name.toLowerCase()));
  const names = rows.map((l) => l.name.trim().toLowerCase());
  const problem = !draft
    ? ''
    : names.some((n) => !n)
      ? 'Every label needs a name.'
      : names.some((n, i) => names.indexOf(n) !== i)
        ? 'Two labels have the same name.'
        : '';
  const edit = (next: LabelRow[]) => {
    setDraft(next);
    setError('');
  };
  const add = (label: DocketLabel) => {
    made += 1;
    edit([...rows, { ...label, key: `new-${made}` }]);
  };
  const save = async () => {
    try {
      const labels = rows.map((l) => ({ name: l.name.trim(), color: l.color }));
      if (await act({ op: 'settings', values: { labels } }, { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        Your labels and their colours. Renaming or removing one here changes its colour entry, not the issues that carry it.
      </p>
      {rows.length === 0 && <Note>No labels of your own yet.</Note>}
      {rows.map((l) => (
        <LabelLine
          key={l.key}
          l={l}
          onChange={(values) => {
            edit(rows.map((x) => (x.key === l.key ? { ...x, ...values } : x)));
          }}
          onDelete={() => {
            edit(rows.filter((x) => x.key !== l.key));
          }}
        />
      ))}
      <div {...stylex.props(styles.row)}>
        <Button
          label="Add a label"
          icon="plus"
          onClick={() => {
            add({ name: '', color: PALETTE[3]?.color ?? '' });
          }}
        />
      </div>
      {(draft !== null || !!error) && (
        <section {...stylex.props(styles.bar)} aria-label="Unsaved labels">
          <div {...stylex.props(styles.grow)}>
            {error || problem ? (
              <p {...stylex.props(styles.bad)} role="alert">
                {error || problem}
              </p>
            ) : (
              <p {...stylex.props(styles.note)}>Unsaved changes.</p>
            )}
          </div>
          <Button
            label="Discard"
            variant="quiet"
            onClick={() => {
              setDraft(null);
              setError('');
            }}
          />
          <Button label="Save labels" variant="primary" disabled={!draft || !!problem} onClick={save} />
        </section>
      )}
      {others.length > 0 && (
        <>
          <h3 {...stylex.props(styles.group)}>Also on the board</h3>
          <p {...stylex.props(styles.note)}>From Linear or on issues. Add one to give it your own colour.</p>
          <div {...stylex.props(styles.row)}>
            {others.map((l) => (
              <Button
                key={l.name}
                label={l.name}
                icon="plus"
                small
                onClick={() => {
                  add(l);
                }}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function LabelLine({
  l,
  onChange,
  onDelete,
}: {
  l: LabelRow;
  onChange: (values: Partial<DocketLabel>) => void;
  onDelete: () => void;
}) {
  const [picking, setPicking] = useState(false);
  const was = l.key.startsWith('new-') ? 'new label' : l.key;
  return (
    <div>
      <div {...stylex.props(styles.line)}>
        <Pressable
          look={styles.swatchButton}
          label={`Colour of ${was}: ${colorName(l.color)}`}
          onClick={() => {
            setPicking(!picking);
          }}
        >
          <Swatch color={l.color} />
        </Pressable>
        <div {...stylex.props(styles.name)}>
          <TextInput
            value={l.name}
            label={`Name of ${was}`}
            placeholder="Label"
            onChange={(name) => {
              onChange({ name });
            }}
          />
        </div>
        <Button label={`Remove ${was}`} icon="trash" iconOnly variant="quiet" onClick={onDelete} />
      </div>
      {picking && (
        <div {...stylex.props(styles.palette)}>
          <Palette
            value={l.color}
            label={`Colour of ${was}`}
            onChange={(color) => {
              onChange({ color });
              setPicking(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

type LinearState = Docket['linear']['states'][number];

/** The Linear state a status maps onto, as the agent picks it: its own, else the first of its type (a review status
 * prefers a state named review, the working one avoids it). */
export function linearStateFor(s: StatusRow, states: LinearState[]): LinearState | undefined {
  const own = states.find((x) => x.id === s.linear);
  if (own) return own;
  const kind = s.type === 'backlog' && !states.some((x) => x.type === 'backlog') ? 'triage' : s.type;
  const same = states.filter((x) => x.type === kind);
  const named = (x: LinearState) => x.name.toLowerCase().includes('review');
  if (s.role === 'review') return same.find(named) ?? same[0];
  if (s.role === 'working') return same.find((x) => !named(x)) ?? same[0];
  return same[0];
}

function LinearSection({ d, act }: { d: Docket; act: Act }) {
  const s = d.settings;
  const set = (values: Partial<DocketSettings>) => act({ op: 'settings', values });
  const states = [...d.linear.states].sort((a, b) => a.position - b.position);
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        {d.linear.state === 'ok'
          ? `Synced with ${d.linear.team}${d.linear.at ? `, last ${ago(d.linear.at)}` : ''}. Your issues in the team show here; the label assigns them to the agent.`
          : d.linear.note || 'Optional: without Linear the board works on its own.'}
      </p>
      <Settings>
        <Setting label="API key" help="Your personal key: changes show as you. It is kept in the agent and never shown again.">
          <LinearKey saved={d.linear.key} act={act} />
        </Setting>
        <Setting label="Team">
          {d.linear.teams.length > 0 ? (
            <PickMenu
              label={s.linear_team || 'Pick a team'}
              icon="agents"
              value={s.linear_team}
              options={d.linear.teams.map((t) => ({ value: t.key, label: `${t.name} (${t.key})` }))}
              onChange={(linear_team) => {
                void set({ linear_team });
              }}
            />
          ) : (
            <TextField value={s.linear_team} label="Team key" placeholder="ENG" onSave={(linear_team) => set({ linear_team })} />
          )}
        </Setting>
        <Setting label="Label" help="Issues with this label are assigned to the agent.">
          <TextField
            value={s.linear_label}
            label="Label"
            placeholder={d.agent}
            onSave={(linear_label) => set({ linear_label })}
          />
        </Setting>
        <Setting label="Status comments" help="Short comments on the issue when it starts, opens a PR and merges.">
          <Switch on={s.linear_comments} label="Status comments" onToggle={() => set({ linear_comments: !s.linear_comments })} />
        </Setting>
      </Settings>
      {states.length > 0 && (
        <>
          <h3 {...stylex.props(styles.group)}>How statuses map to Linear</h3>
          <p {...stylex.props(styles.note)}>
            Each status follows its own Linear state, else the first of its type. Docket never changes Linear's workflow.
          </p>
          <Table
            head={
              <>
                <Th>Docket status</Th>
                <Th>Linear state</Th>
              </>
            }
          >
            {rowsOf(d.statuses).map((st) => {
              const to = linearStateFor(st, states);
              return (
                <Tr key={st.key}>
                  <Td>
                    <Named color={st.color}>{st.name}</Named>
                  </Td>
                  <Td muted={!to}>{to ? <Named color={to.color}>{to.name}</Named> : `No ${st.type} state in the team`}</Td>
                </Tr>
              );
            })}
          </Table>
        </>
      )}
    </div>
  );
}

const Named = ({ color, children }: { color: string; children: ReactNode }) => (
  <span {...stylex.props(styles.row)}>
    {HEX.test(color) && <Swatch color={color} small />}
    {children}
  </span>
);

function Stepper({ label, value, onChange }: { label: string; value: number; onChange: (n: number) => unknown }) {
  return (
    <div {...stylex.props(styles.row)}>
      <Button
        label={`Fewer ${label.toLowerCase()}`}
        icon="minus"
        iconOnly
        disabled={value <= 1}
        onClick={() => onChange(value - 1)}
      />
      <output {...stylex.props(styles.number)} aria-label={label}>
        {value}
      </output>
      <Button
        label={`More ${label.toLowerCase()}`}
        icon="plus"
        iconOnly
        disabled={value >= 10}
        onClick={() => onChange(value + 1)}
      />
    </div>
  );
}

/** A short text setting saved by its button; `clean` shapes what is typed, `check` says what the agent would refuse. */
function TextField({
  value,
  label,
  placeholder,
  onSave,
  clean = (v) => v,
  check = () => '',
}: {
  value: string;
  label: string;
  placeholder: string;
  onSave: (v: string) => unknown;
  clean?: (v: string) => string;
  check?: (v: string) => string;
}) {
  const [v, setV] = useState(value);
  const typed = clean(v.trim());
  const problem = check(typed);
  return (
    <div {...stylex.props(styles.section)}>
      <InlineForm
        onSubmit={() => {
          if (!problem) return onSave(typed);
        }}
      >
        <TextInput
          value={v}
          onChange={(next) => {
            setV(clean(next));
          }}
          label={label}
          placeholder={placeholder}
          width="short"
        />
        <Button type="submit" label="Save" small disabled={typed === value || !!problem} />
      </InlineForm>
      {problem && <output {...stylex.props(styles.bad)}>{problem}</output>}
    </div>
  );
}

/** The key as a secret field: it says whether one is saved, never what it is. */
function LinearKey({ saved, act }: { saved: boolean; act: Act }) {
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState('');
  if (saved && !replacing)
    return (
      <div {...stylex.props(styles.row)}>
        <Pill tone="ok">Saved</Pill>
        <Button
          label="Replace"
          small
          onClick={() => {
            setReplacing(true);
          }}
        />
        <Button label="Remove" small variant="danger" onClick={() => act({ op: 'linear_key', key: '' })} />
      </div>
    );
  return (
    <InlineForm
      onSubmit={async () => {
        if (key.trim() && (await act({ op: 'linear_key', key: key.trim() }))) {
          setKey('');
          setReplacing(false);
        }
      }}
    >
      <TextInput value={key} onChange={setKey} type="password" label="Linear API key" placeholder="lin_api_…" width="short" />
      <Button type="submit" label="Save" small variant="primary" disabled={!key.trim()} />
    </InlineForm>
  );
}
