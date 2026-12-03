import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import type { DocketAct } from '../../api/docket';
import type {
  DocketBoard,
  DocketEstimates,
  DocketLabel,
  DocketPipeline,
  DocketProject,
  DocketRole,
  DocketStatus,
  DocketStatusType,
} from '../../api/types';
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
import { Note } from '../../ui/text';
import { colorName, PALETTE, Palette, Personas, Swatch } from './Personas';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0 },
  section: { display: 'grid', gap: space.lg, minWidth: 0 },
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

type Section = 'general' | 'pipeline' | 'projects' | 'statuses' | 'labels' | 'linear' | 'companions';
const SECTIONS: { value: Section; label: string; owner: boolean }[] = [
  { value: 'general', label: 'General', owner: false },
  { value: 'pipeline', label: 'Pipeline', owner: true },
  { value: 'projects', label: 'Projects', owner: true },
  { value: 'statuses', label: 'Statuses', owner: true },
  { value: 'labels', label: 'Labels', owner: true },
  { value: 'linear', label: 'Linear', owner: true },
  { value: 'companions', label: 'Companions', owner: false },
];

/** The board's settings, by section: on a phone a full-height sheet, on a desktop a wide panel at the right. Its
 * owners change the board; everyone sets their own @handle and their agents' companions. */
export function SettingsSheet({ d, open, onClose, act }: { d: DocketBoard; open: boolean; onClose: () => void; act: DocketAct }) {
  const wide = useWide();
  const owner = d.board.role === 'owner';
  const sections = SECTIONS.filter((s) => owner || !s.owner);
  const [section, setSection] = useState<Section>('general');
  const current = sections.find((s) => s.value === section) ?? sections[0];
  const shown = current?.value ?? 'general';
  const body = (
    <div {...stylex.props(styles.body)}>
      {/* a phone has no room for seven segments: a menu names the section */}
      {wide || sections.length <= 3 ? (
        <Segments label="Settings section" value={shown} options={sections} onChange={setSection} />
      ) : (
        <div>
          <PickMenu label={current?.label ?? 'General'} icon="sliders" value={shown} options={sections} onChange={setSection} />
        </div>
      )}
      {shown === 'general' && <General d={d} act={act} onClose={onClose} />}
      {shown === 'pipeline' && <PipelineSection d={d} act={act} />}
      {shown === 'projects' && <ProjectsEditor d={d} act={act} />}
      {shown === 'statuses' && <StatusesEditor d={d} act={act} />}
      {shown === 'labels' && <LabelsEditor d={d} act={act} />}
      {shown === 'linear' && <LinearSection d={d} act={act} />}
      {shown === 'companions' && <Personas agents={d.me.agents} handle={d.me.handle} />}
    </div>
  );
  // a panel at the right on a desktop, as the issue is: a long section scrolls under its glass, not out of it
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={`${d.board.name} settings`}
      side={wide ? 'wide' : undefined}
    >
      {body}
    </Sheet>
  );
}

const ESTIMATES: { value: DocketEstimates; label: string; help: string }[] = [
  { value: 'off', label: 'Off', help: 'No estimates' },
  { value: 'linear', label: 'Linear', help: '1, 2, 3, 4, 5' },
  { value: 'fibonacci', label: 'Fibonacci', help: '1, 2, 3, 5, 8' },
  { value: 'exponential', label: 'Exponential', help: '1, 2, 4, 8, 16' },
  { value: 'tshirt', label: 'T-shirt', help: 'XS, S, M, L, XL' },
];

export const BOARD_KEY = /^[A-Z][A-Z0-9]{0,9}$/;
const HANDLE = /^[a-z][a-z0-9_-]{1,29}$/;

/** The board's name, key, description and estimates (its owners'), archiving it, and the viewer's own @handle. */
function General({ d, act, onClose }: { d: DocketBoard; act: DocketAct; onClose: () => void }) {
  const owner = d.board.role === 'owner';
  const navigate = useNavigate();
  const { confirm } = useFeedback();
  const edit = (values: Record<string, unknown>) => act('edit-board', { board: d.board.id, ...values });
  const archive = async () => {
    const ok = await confirm(
      `Archive ${d.board.name}? It leaves everyone's boards, its issues with it. Nothing in Linear changes.`,
      { action: 'Archive', danger: true },
    );
    if (ok && (await act('archive-board', { board: d.board.id }))) {
      onClose();
      void navigate('/docket');
    }
  };
  return (
    <Settings>
      {owner && (
        <>
          <Setting label="Name">
            <TextField value={d.board.name} label="Board name" placeholder="Engineering" onSave={(name) => edit({ name })} />
          </Setting>
          <Setting
            label="Key"
            help={`Issues here are numbered ${d.board.key}-1, ${d.board.key}-2… Changing it renumbers none of them: old links keep working.`}
          >
            <TextField
              value={d.board.key}
              label="Board key"
              placeholder="ENG"
              clean={(v) => v.toUpperCase()}
              check={(v) => (BOARD_KEY.test(v) ? '' : 'A capital letter, then up to 9 capitals or digits.')}
              onSave={async (key) => {
                // the board's address is its key
                if (await edit({ key })) void navigate(`/docket/${key}`, { replace: true });
              }}
            />
          </Setting>
          <Setting label="Description" help="What the board is for, under its name.">
            <TextField
              value={d.board.description}
              label="Description"
              placeholder="What it is for"
              onSave={(description) => edit({ description })}
            />
          </Setting>
          <Setting label="Estimates" help="The scale on issues.">
            <Select label="Estimates" value={d.board.estimates} options={ESTIMATES} onChange={(v) => edit({ estimates: v })} />
          </Setting>
        </>
      )}
      <Setting label="Your @handle" help="How teammates @mention you on every board. Empty: from your address.">
        <TextField
          value={d.me.handle}
          label="Your handle"
          placeholder="you"
          clean={(v) => v.replace(/^@/, '').toLowerCase()}
          check={(v) =>
            v === '' || HANDLE.test(v) ? '' : 'A handle is 2 to 30 letters, digits, - or _, starting with a letter.'
          }
          onSave={(handle) => act('set-handle', { handle })}
        />
      </Setting>
      {owner && (
        <Setting label="Archive the board" help="It leaves everyone's boards. Only an admin brings it back.">
          <Button label="Archive board" icon="trash" variant="danger" small onClick={archive} />
        </Setting>
      )}
    </Settings>
  );
}

/** How agents work the board: on or off, when they start, the OKs they ask for, and the repository. */
function PipelineSection({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const p = d.board.pipeline;
  const set = (pipeline: Partial<DocketPipeline>) => act('set-pipeline', { board: d.board.id, pipeline });
  return (
    <Settings>
      <Setting
        label="Agents work here"
        help="On: an issue assigned to an agent is planned, worked in its own worktree, opened as a draft PR, reviewed and merged after its owner's OK. Off: agents only answer @mentions."
      >
        <Switch on={p.on} label="Agents work here" onToggle={() => set({ on: !p.on })} />
      </Setting>
      {p.on && (
        <>
          <Setting
            label="Starting"
            help="Auto: an agent starts what is assigned to it in Ready. Ask: each start waits for its owner."
          >
            <Segments
              label="Starting"
              value={p.start}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: 'ask', label: 'Ask' },
              ]}
              onChange={(start) => set({ start })}
            />
          </Setting>
          <Setting label="OK on plans" help="Risky: plans that touch auth, migrations, infra, secrets, dependencies or deploys.">
            <Segments
              label="OK on plans"
              value={p.plans}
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
            help="Ask: every merge waits for the agent owner's OK, with 6 s to undo; it merges as them. Low risk: a clean, green, low-risk PR merges alone. Never: people merge."
          >
            <Segments
              label="Merging"
              value={p.merge}
              options={[
                { value: 'ask', label: 'Ask' },
                { value: 'low_risk', label: 'Low risk' },
                { value: 'never', label: 'Never' },
              ]}
              onChange={(merge) => set({ merge })}
            />
          </Setting>
          <Setting label="Fix rounds" help="Review rounds before it stops and asks its owner.">
            <Stepper label="Fix rounds" value={p.rounds} min={0} onChange={(rounds) => set({ rounds })} />
          </Setting>
          <Setting label="At once" help="Runs each agent has going on this board at the same time.">
            <Stepper label="Runs at once" value={p.wip} min={1} onChange={(wip) => set({ wip })} />
          </Setting>
          <Setting label="Repository" help="Where agents work by default, as owner/name; an issue's project can name another.">
            <TextField value={p.repo} label="Repository" placeholder="acme/app" onSave={(repo) => set({ repo })} />
          </Setting>
        </>
      )}
    </Settings>
  );
}

let made = 0;

/** The board's projects: a name and the repository its issues are worked in. */
function ProjectsEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const [draft, setDraft] = useState<(DocketProject & { key: string })[] | null>(null);
  const [error, setError] = useState('');
  const rows = draft ?? d.projects.map((p) => ({ ...p, key: p.id }));
  const problem = draft?.some((p) => !p.name.trim()) ? 'Every project needs a name.' : '';
  const edit = (next: typeof rows) => {
    setDraft(next);
    setError('');
  };
  const save = async () => {
    try {
      const projects = rows.map((p) => ({ ...(p.id ? { id: p.id } : {}), name: p.name.trim(), repo: p.repo.trim() }));
      if (await act('set-projects', { board: d.board.id, projects }, { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        A project names the repository its issues are worked in. Without one an issue uses the board's repository.
      </p>
      {rows.length === 0 && <Note>No projects yet.</Note>}
      {rows.map((p) => (
        <div key={p.key} {...stylex.props(styles.line)}>
          <div {...stylex.props(styles.name)}>
            <TextInput
              value={p.name}
              label={`Name of ${p.name || 'the new project'}`}
              placeholder="Web app"
              onChange={(name) => {
                edit(rows.map((x) => (x.key === p.key ? { ...x, name } : x)));
              }}
            />
          </div>
          <div {...stylex.props(styles.name)}>
            <TextInput
              value={p.repo}
              label={`Repository of ${p.name || 'the new project'}`}
              placeholder="acme/web"
              onChange={(repo) => {
                edit(rows.map((x) => (x.key === p.key ? { ...x, repo } : x)));
              }}
            />
          </div>
          <Button
            label={`Remove ${p.name || 'the new project'}`}
            icon="trash"
            iconOnly
            variant="quiet"
            onClick={() => {
              edit(rows.filter((x) => x.key !== p.key));
            }}
          />
        </div>
      ))}
      <div {...stylex.props(styles.row)}>
        <Button
          label="Add a project"
          icon="plus"
          onClick={() => {
            made += 1;
            edit([...rows, { id: '', name: '', repo: '', key: `new-${made}` }]);
          }}
        />
      </div>
      {(draft !== null || !!error) && (
        <SaveBar
          what="projects"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
      )}
    </div>
  );
}

/** The unsaved changes of an editor: what is wrong with them, Discard and Save. */
function SaveBar({
  what,
  problem,
  disabled,
  onDiscard,
  onSave,
}: {
  what: string;
  problem: string;
  disabled: boolean;
  onDiscard: () => void;
  onSave: () => unknown;
}) {
  return (
    <section {...stylex.props(styles.bar)} aria-label={`Unsaved ${what}`}>
      <div {...stylex.props(styles.grow)}>
        {problem ? (
          <p {...stylex.props(styles.bad)} role="alert">
            {problem}
          </p>
        ) : (
          <p {...stylex.props(styles.note)}>Unsaved changes.</p>
        )}
      </div>
      <Button label="Discard" variant="quiet" onClick={onDiscard} />
      <Button label={`Save ${what}`} variant="primary" disabled={disabled} onClick={onSave} />
    </section>
  );
}

export interface StatusRow {
  key: string; // the row's own key (a new status has no id until Docket gives it one)
  id: string;
  name: string;
  type: DocketStatusType;
  color: string;
  role: DocketRole | null;
  linear: string;
}

export const TYPES: DocketStatusType[] = ['backlog', 'unstarted', 'started', 'completed', 'canceled'];
const TYPE_NAME: Record<DocketStatusType, string> = {
  backlog: 'Backlog',
  unstarted: 'Unstarted',
  started: 'Started',
  completed: 'Completed',
  canceled: 'Canceled',
};
export const ROLE_TYPE: Record<DocketRole, DocketStatusType> = {
  backlog: 'backlog',
  ready: 'unstarted',
  working: 'started',
  review: 'started',
  done: 'completed',
  canceled: 'canceled',
};
const ROLES = Object.keys(ROLE_TYPE) as DocketRole[];
export const ROLE_TAG: Record<DocketRole, string> = {
  backlog: 'Backlog',
  ready: 'Agents start here',
  working: 'Agents work here',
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
    [...statuses]
      .sort((a, b) => a.position - b.position)
      .map((s) => ({ key: s.id, id: s.id, name: s.name, type: s.type, color: s.color, role: s.role, linear: s.linear })),
  );

/** What Docket would refuse in these statuses ('' : nothing), by its own rules. */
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
export function moveRole(rows: StatusRow[], role: DocketRole, toKey: string): StatusRow[] {
  const to = rows.find((r) => r.key === toKey);
  if (!to || to.type !== ROLE_TYPE[role] || (to.role && to.role !== role)) return rows;
  return rows.map((r) => (r.key === toKey ? { ...r, role } : r.role === role ? { ...r, role: null } : r));
}

/** Removes a status; one with a role stays. */
export const removeStatus = (rows: StatusRow[], key: string) =>
  rows.some((r) => r.key === key && r.role) ? rows : rows.filter((r) => r.key !== key);

/** Where a removed status's issues go, as Docket moves them: the first status of its type, else the backlog's. */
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
  return byType([...rows, { key, id: '', name, type, color, role: null, linear: '' }]);
}

/** A type's statuses in a new order; the other types stay. */
export const reorder = (rows: StatusRow[], type: DocketStatusType, order: string[]) =>
  TYPES.flatMap((t) => (t === type ? order.flatMap((k) => rows.filter((r) => r.key === k)) : rows.filter((r) => r.type === t)));

/** What set-statuses gets: the whole list in its order (a new status has no id: Docket makes one). */
export const statusesBody = (board: string, rows: StatusRow[]) => ({
  board,
  statuses: byType(rows).map(({ id, name, type, color, role, linear }) => ({
    ...(id ? { id } : {}),
    name: name.trim(),
    type,
    color,
    role,
    linear,
  })),
});

/** The board's workflow, like Linear's: statuses by type, each with a colour, a name and maybe a role; saved whole. */
export function StatusesEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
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
      if (await act('set-statuses', statusesBody(d.board.id, rows), { rethrow: true })) setDraft(null);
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
      "Use Linear's workflow? The board's statuses become your team's states. The agents' roles stay on statuses of their type, and issues in a removed status move to one of the same type.",
      { action: 'Use it' },
    );
    if (ok && (await act('linear-states', { board: d.board.id }))) setDraft(null);
  };
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        Statuses are grouped by type, like Linear's. The tagged ones are where agents start, work, have PRs reviewed and put
        finished work: move a tag to another status of its type.
      </p>
      {d.board.linear.state === 'ok' && (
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
        <SaveBar
          what="statuses"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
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

/** The board's labels and their colours; renaming or removing one changes the list, not the issues that carry it. */
function LabelsEditor({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const saved = d.labels.map((l) => ({ ...l, key: l.name }));
  const [draft, setDraft] = useState<LabelRow[] | null>(null);
  const [error, setError] = useState('');
  const rows = draft ?? saved;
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
  const save = async () => {
    try {
      const labels = rows.map((l) => ({ name: l.name.trim(), color: l.color }));
      if (await act('set-labels', { board: d.board.id, labels }, { rethrow: true })) setDraft(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        The board's labels and their colours. Renaming or removing one here changes the list, not the issues that carry it.
      </p>
      {rows.length === 0 && <Note>No labels yet.</Note>}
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
            made += 1;
            edit([...rows, { name: '', color: PALETTE[3]?.color ?? '', key: `new-${made}` }]);
          }}
        />
      </div>
      {(draft !== null || !!error) && (
        <SaveBar
          what="labels"
          problem={error || problem}
          onDiscard={() => {
            setDraft(null);
            setError('');
          }}
          onSave={save}
          disabled={!draft || !!problem}
        />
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

/** Linear, optional per board: a key (kept by Docket, never shown again), then the team, the label and comments.
 * Without a key the board works fully on its own. */
function LinearSection({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const l = d.board.linear;
  // a key Docket took shows as the teams it sees (or a sync on)
  const keySaved = l.state !== 'off' || l.teams.length > 0;
  const set = (values: { on?: boolean; team?: string; label?: string; comments?: boolean }) =>
    act('linear-settings', {
      board: d.board.id,
      on: l.state !== 'off',
      team: l.team,
      label: l.label,
      comments: l.comments,
      ...values,
    });
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        {l.state === 'ok'
          ? `Synced with ${l.team}${l.at ? `, last ${ago(l.at / 1000)}` : ''}. The team's issues show here and changes go both ways.`
          : l.note || 'Optional: without Linear the board works on its own.'}
      </p>
      <Settings>
        <Setting
          label="API key"
          help="A personal key: changes in Linear show as its owner. Docket keeps it and never shows it again."
        >
          <LinearKey saved={keySaved} board={d.board.id} act={act} />
        </Setting>
        {keySaved && (
          <>
            <Setting label="Team">
              <PickMenu
                label={l.team || 'Pick a team'}
                icon="agents"
                value={l.team}
                options={l.teams.map((t) => ({ value: t.key, label: `${t.name} (${t.key})` }))}
                onChange={(team) => {
                  void set({ team, on: true });
                }}
              />
            </Setting>
            <Setting label="Sync" help="On: issues and comments go both ways. Off: the board keeps what it has.">
              <Switch on={l.state !== 'off'} label="Sync with Linear" onToggle={() => set({ on: l.state === 'off' })} />
            </Setting>
            <Setting label="Label" help="Only the team's issues with this label come in. Empty: all of them.">
              <TextField value={l.label} label="Label" placeholder="docket" onSave={(label) => set({ label })} />
            </Setting>
            <Setting label="Status comments" help="Short comments on the issue when it starts, opens a PR and merges.">
              <Switch on={l.comments} label="Status comments" onToggle={() => set({ comments: !l.comments })} />
            </Setting>
          </>
        )}
      </Settings>
    </div>
  );
}

function Stepper({
  label,
  value,
  min,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  onChange: (n: number) => unknown;
}) {
  return (
    <div {...stylex.props(styles.row)}>
      <Button
        label={`Fewer ${label.toLowerCase()}`}
        icon="minus"
        iconOnly
        disabled={value <= min}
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

/** A short text setting saved by its button; `clean` shapes what is typed, `check` says what Docket would refuse. */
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
function LinearKey({ saved, board, act }: { saved: boolean; board: string; act: DocketAct }) {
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
        <Button label="Remove" small variant="danger" onClick={() => act('linear-key', { board, key: '' })} />
      </div>
    );
  return (
    <InlineForm
      onSubmit={async () => {
        if (key.trim() && (await act('linear-key', { board, key: key.trim() }))) {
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
