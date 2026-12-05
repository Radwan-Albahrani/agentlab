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
import { resyncLine } from '../../lib/docket';
import { ago, plural } from '../../lib/format';
import { useFeedback } from '../../lib/feedback';
import { useWide } from '../../lib/useMedia';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, Pressable } from '../../ui/Button';
import { LinkList } from '../../ui/chrome';
import { Disclosure, Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { InlineForm, TextInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { Select } from '../../ui/Select';
import { Setting, Settings } from '../../ui/Settings';
import { Sortable, SortHandle } from '../../ui/Sortable';
import { Pill, Tag } from '../../ui/status';
import { Note } from '../../ui/text';
import { Archived } from './Archived';
import { Members } from './Members';
import { colorName, PALETTE, Palette, Personas, Swatch } from './Personas';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0 },
  // a pushed page: back to where it came from, then its name
  pageHead: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, marginInlineStart: `calc(-1 * ${space.xs})` },
  pageTitle: { margin: 0, fontSize: text.lg, fontWeight: 650, minWidth: 0 },
  section: { display: 'grid', gap: space.lg, minWidth: 0 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  number: { minWidth: 28, textAlign: 'center', fontSize: text.lg, fontWeight: 600, fontVariantNumeric: 'tabular-nums' },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  bad: { margin: 0, fontSize: text.sm, color: colors.bad },
  repo: { display: 'grid', justifyItems: 'end', gap: space.xs, minWidth: 0 },
  repoWarn: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: space.xs,
    margin: 0,
    fontSize: text.xs,
    color: colors.warn,
    textAlign: 'start',
    overflowWrap: 'anywhere',
  },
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

type Section = 'board' | 'agents' | 'linear';
/** A page under Board: its people, its archived issues, its details and what Customize opens. */
type Sub = 'members' | 'archived' | 'details' | 'projects' | 'statuses' | 'labels';
export type SettingsPage = Section | Sub;

const SECTIONS: { value: Section; label: string; icon: string; owner: boolean }[] = [
  { value: 'board', label: 'Board', icon: 'board', owner: false },
  { value: 'agents', label: 'Agents', icon: 'bot', owner: false },
  { value: 'linear', label: 'Linear', icon: 'link', owner: true },
];
const SUB_TITLE: Record<Sub, string> = {
  members: 'Members',
  archived: 'Archived issues',
  details: 'Key and details',
  projects: 'Projects',
  statuses: 'Statuses',
  labels: 'Labels',
};
const isSub = (p: SettingsPage): p is Sub => p in SUB_TITLE;

/** The board's settings in three sections, Board, Agents and Linear: on a phone a list that pushes each one as a page,
 * on a desktop a wide panel at the right with the three as segments. Board's Members and Customize push pages of
 * their own. Its owners change the board; everyone sets their own @handle and their agents' companions. `page` is
 * where it opens. */
export function SettingsSheet({
  d,
  open,
  page,
  onClose,
  act,
}: {
  d: DocketBoard;
  open: boolean;
  page?: SettingsPage;
  onClose: () => void;
  act: DocketAct;
}) {
  const wide = useWide();
  // each opening starts at its page
  const [round, setRound] = useState(0);
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setRound((n) => n + 1);
  }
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
      <Pages key={round} d={d} act={act} onClose={onClose} start={page ?? null} wide={wide} />
    </Sheet>
  );
}

function Pages({
  d,
  act,
  onClose,
  start,
  wide,
}: {
  d: DocketBoard;
  act: DocketAct;
  onClose: () => void;
  start: SettingsPage | null;
  wide: boolean;
}) {
  const owner = d.board.role === 'owner';
  const sections = SECTIONS.filter((s) => owner || !s.owner);
  // null: a phone's list of the sections (a desktop shows Board)
  const [at, setAt] = useState<SettingsPage | null>(start);
  const page: SettingsPage | null = at ?? (wide ? 'board' : null);
  const section: Section | null = page === null ? null : isSub(page) ? 'board' : page;
  const back =
    page && isSub(page) ? { label: 'Board', to: 'board' as const } : !wide && page ? { label: 'Settings', to: null } : null;
  return (
    <div {...stylex.props(styles.body)}>
      {back ? (
        <div {...stylex.props(styles.pageHead)}>
          <Button
            label={back.label}
            icon="back"
            variant="quiet"
            small
            onClick={() => {
              setAt(back.to);
            }}
          />
          <h3 {...stylex.props(styles.pageTitle)}>
            {page && isSub(page) ? SUB_TITLE[page] : sections.find((s) => s.value === page)?.label}
          </h3>
        </div>
      ) : (
        wide &&
        section && (
          <Segments
            label="Settings section"
            value={section}
            options={sections.map((s) => ({ value: s.value, label: s.label }))}
            onChange={setAt}
          />
        )
      )}
      {page === null && (
        <LinkList
          label="Settings"
          rows={sections.map((s) => ({
            to: '',
            id: s.value,
            onPress: () => {
              setAt(s.value);
            },
            title: s.label,
            detail: sectionDetail(d, s.value),
            icon: <Icon name={s.icon} />,
            tile: true,
          }))}
        />
      )}
      {page === 'board' && <BoardSection d={d} act={act} onPage={setAt} />}
      {page === 'agents' && <AgentsSection d={d} act={act} />}
      {page === 'linear' && <LinearSection d={d} act={act} />}
      {page === 'members' && <Members d={d} act={act} onClose={onClose} />}
      {page === 'archived' && <Archived d={d} act={act} />}
      {page === 'details' && <Details d={d} act={act} onClose={onClose} />}
      {page === 'projects' && <ProjectsEditor d={d} act={act} />}
      {page === 'statuses' && <StatusesEditor d={d} act={act} />}
      {page === 'labels' && <LabelsEditor d={d} act={act} />}
    </div>
  );
}

/** A section's row on the phone's list says where it stands. */
function sectionDetail(d: DocketBoard, s: Section): string {
  if (s === 'board') return d.board.kind === 'team' ? plural(d.members.length, 'member') : 'Private';
  if (s === 'agents') return d.board.pipeline.on ? PRESET_LABEL[presetOf(d.board.pipeline)] : 'Off';
  const l = d.board.linear;
  return l.state === 'ok'
    ? `Synced with ${l.team}`
    : l.state === 'error'
      ? 'Not syncing'
      : l.state === 'setup'
        ? 'Set up'
        : 'Off';
}

// --- presets: how much agents do on their own ------------------------------------------------------------------------

export type Preset = 'careful' | 'balanced' | 'handsoff';
type PresetValues = Pick<DocketPipeline, 'start' | 'plans' | 'merge' | 'autoPickup'>;

export const PRESETS: Record<Preset, PresetValues> = {
  careful: { start: 'ask', plans: 'always', merge: 'ask', autoPickup: false },
  balanced: { start: 'auto', plans: 'risky', merge: 'ask', autoPickup: false },
  handsoff: { start: 'auto', plans: 'never', merge: 'low_risk', autoPickup: true },
};
export const PRESET_LABEL: Record<Preset | 'custom', string> = {
  careful: 'Careful',
  balanced: 'Balanced',
  handsoff: 'Hands-off',
  custom: 'Custom',
};
const PRESET_ORDER: Preset[] = ['careful', 'balanced', 'handsoff'];

/** The preset these settings are, or 'custom' when they match none. */
export function presetOf(p: PresetValues): Preset | 'custom' {
  return (
    PRESET_ORDER.find(
      (k) =>
        PRESETS[k].start === p.start &&
        PRESETS[k].plans === p.plans &&
        PRESETS[k].merge === p.merge &&
        PRESETS[k].autoPickup === p.autoPickup,
    ) ?? 'custom'
  );
}

const START_WORDS = { auto: 'start on their own', ask: 'ask before they start' } as const;
const PLAN_WORDS = { always: 'ask about every plan', risky: 'ask about risky plans', never: 'plan on their own' } as const;
const MERGE_WORDS = { ask: 'merge after your OK', low_risk: 'merge low-risk PRs themselves', never: 'never merge' } as const;

/** What the settings mean, in one plain line. */
export function presetSummary(p: PresetValues): string {
  const pickup = p.autoPickup ? 'take Ready issues by themselves, ' : '';
  const line = `Agents ${pickup}${START_WORDS[p.start]}, ${PLAN_WORDS[p.plans]} and ${MERGE_WORDS[p.merge]}.`;
  return presetOf(p) === 'custom' ? `Custom: ${line.charAt(0).toLowerCase()}${line.slice(1)}` : line;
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

/** Board: its name, people and repository, the viewer's own @handle, and Customize's pages (details, projects,
 * statuses, labels). A non-owner sets their handle and sees the people. */
function BoardSection({ d, act, onPage }: { d: DocketBoard; act: DocketAct; onPage: (p: SettingsPage) => void }) {
  const owner = d.board.role === 'owner';
  const row = (page: Sub, icon: string, detail?: string) => ({
    to: '',
    id: page,
    onPress: () => {
      onPage(page);
    },
    title: SUB_TITLE[page],
    detail,
    icon: <Icon name={icon} />,
    tile: true,
  });
  return (
    <>
      <Settings>
        {owner && (
          <>
            <Setting label="Name">
              <TextField
                value={d.board.name}
                label="Board name"
                placeholder="Engineering"
                onSave={(name) => act('edit-board', { board: d.board.id, name })}
              />
            </Setting>
            <Setting label="Repository" help="Where agents work. A project can name another.">
              <RepoPicker d={d} act={act} />
            </Setting>
          </>
        )}
        <Setting label="Your @handle" help="How people @mention you.">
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
      </Settings>
      <LinkList
        label="People and archive"
        rows={[
          ...(d.board.kind === 'team' ? [row('members', 'agents', plural(d.members.length, 'member'))] : []),
          row('archived', 'trash'),
        ]}
      />

      {owner && (
        <Disclosure label="Customize">
          <LinkList
            label="Customize"
            rows={[
              row('details', 'sliders', d.board.key),
              row('projects', 'layers', plural(d.projects.length, 'project')),
              row('statuses', 'board', plural(d.statuses.length, 'status', 'statuses')),
              row('labels', 'tag', plural(d.labels.length, 'label')),
            ]}
          />
        </Disclosure>
      )}
    </>
  );
}

/** The repository agents work in: one in the owner's agents' workspaces (a run can only work in one there), stored by
 * its folder, or Automatic. A setting that names none of them (typed before, or its folder gone) shows as a warning. */
function RepoPicker({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const repo = d.board.pipeline.repo;
  const missing = repo !== '' && d.repoFolder === '';
  const folders = [...new Map(d.repos.map((r) => [r.folder, r])).values()];
  const set = (value: string) => act('set-pipeline', { board: d.board.id, pipeline: { repo: value } });
  const value = missing ? repo : d.repoFolder;
  return (
    <div {...stylex.props(styles.repo)}>
      <PickMenu
        label={missing ? repo : d.repoFolder || 'Automatic'}
        icon="github"
        value={value}
        options={[
          { value: '', label: 'Automatic: the agent picks', hint: AUTOMATIC },
          ...folders.map((r) => ({ value: r.folder, label: r.folder, ...(r.github ? { hint: r.github } : {}) })),
          ...(missing ? [{ value: repo, label: repo, hint: 'Not in the workspace' }] : []),
        ]}
        onChange={(next) => {
          if (next !== value) void set(next);
        }}
      />
      {missing && (
        <p {...stylex.props(styles.repoWarn)}>
          <Icon name="alert" size={14} />
          <span>
            {repo} is not in {d.repos.length ? 'your agent’s workspace' : 'a workspace your agents told Docket of'}: runs fail
            until it is cloned there. Pick one, or Automatic.
          </span>
        </p>
      )}
    </div>
  );
}
const AUTOMATIC = "From the issue's files and links, the board's earlier runs, or its name";

/** The board's key, description and estimates, and archiving it: its owners'. */
function Details({ d, act, onClose }: { d: DocketBoard; act: DocketAct; onClose: () => void }) {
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
      <Setting label="Key" help={`Issues are ${d.board.key}-1, ${d.board.key}-2… Old links keep working.`}>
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
      <Setting label="Description" help="Shown under its name.">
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
      <Setting label="Archive the board" help="Only an admin brings it back.">
        <Button label="Archive board" icon="trash" variant="danger" small onClick={archive} />
      </Setting>
    </Settings>
  );
}

const PRESET_OPTIONS = PRESET_ORDER.map((value) => ({ value, label: PRESET_LABEL[value] }));

/** Agents: on or off, one question with three answers, and Fine-tune with each setting and the viewer's companions.
 * A non-owner reads how the board is set and writes their companions. */
function AgentsSection({ d, act }: { d: DocketBoard; act: DocketAct }) {
  const p = d.board.pipeline;
  const owner = d.board.role === 'owner';
  const set = (pipeline: Partial<DocketPipeline>) => act('set-pipeline', { board: d.board.id, pipeline });
  const preset = presetOf(p);
  const agents = d.me.agents;
  const companions = <Personas agents={d.me.agents} handle={d.me.handle} />;
  if (!owner)
    return (
      <>
        <p {...stylex.props(styles.note)}>
          {p.on ? presetSummary(p) : 'Agents only answer @mentions here.'} Its owners set this.
        </p>
        <section {...stylex.props(styles.section)} aria-label="Your companions">
          <h4 {...stylex.props(styles.typeName)}>Your companions</h4>
          {companions}
        </section>
      </>
    );
  return (
    <>
      <Settings>
        <Setting label="Agents work here" help="Off: they only answer @mentions.">
          <Switch on={p.on} label="Agents work here" onToggle={() => set({ on: !p.on })} />
        </Setting>
        {p.on && (
          <Setting
            label="Pick up Ready issues automatically"
            help="Your agent starts anything in Ready that's unassigned or yours. No need to assign it."
          >
            <div {...stylex.props(styles.row)}>
              <Switch
                on={p.autoPickup}
                label="Pick up Ready issues automatically"
                onToggle={() => set({ autoPickup: !p.autoPickup })}
              />
              {p.autoPickup && agents.length > 1 && (
                <PickMenu
                  label={`Agent: ${p.agent || agents[0]}`}
                  icon="bot"
                  value={p.agent || (agents[0] ?? '')}
                  options={agents.map((a) => ({ value: a, label: a }))}
                  onChange={(agent) => {
                    void set({ agent });
                  }}
                />
              )}
            </div>
          </Setting>
        )}
        {p.on && (
          <Setting label="How much do agents do on their own?" help={presetSummary(p)}>
            <Segments
              label="How much do agents do on their own?"
              // Custom matches none of the three: no segment is on
              value={preset}
              options={PRESET_OPTIONS}
              onChange={(k: Preset | 'custom') => {
                if (k !== 'custom') void set(PRESETS[k]);
              }}
            />
          </Setting>
        )}
      </Settings>
      <Disclosure label="Fine-tune">
        <div {...stylex.props(styles.section)}>
          {p.on && <FineTune p={p} set={set} />}
          <section {...stylex.props(styles.section)} aria-label="Companions">
            <h4 {...stylex.props(styles.typeName)}>Companions</h4>
            {companions}
          </section>
        </div>
      </Disclosure>
    </>
  );
}

/** Each of the pipeline's settings on its own. */
function FineTune({ p, set }: { p: DocketPipeline; set: (pipeline: Partial<DocketPipeline>) => unknown }) {
  return (
    <Settings>
      <Setting label="Starting" help="Auto: starts what is in Ready. Ask: waits for you.">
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
      <Setting label="OK on plans" help="Risky: auth, migrations, infra, secrets, dependencies, deploys.">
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
        help="Ask: waits for your OK, 6 s to undo. Low risk: clean, green PRs merge alone. Never: people merge."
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
      <Setting label="Fix rounds" help="Review rounds before it asks you.">
        <Stepper label="Fix rounds" value={p.rounds} min={0} onChange={(rounds) => set({ rounds })} />
      </Setting>
      <Setting label="At once" help="Runs per agent on this board.">
        <Stepper label="Runs at once" value={p.wip} min={1} onChange={(wip) => set({ wip })} />
      </Setting>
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
      .toSorted((a, b) => a.position - b.position)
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
  const resyncing = resyncLine(l);
  const repaired =
    l.repair.state === 'done'
      ? `Re-synced ${ago(l.repair.at / 1000)}: ${plural(l.repair.changed, 'issue')} corrected.`
      : l.repair.state === 'error'
        ? l.repair.note || 'The re-sync stopped.'
        : '';
  return (
    <div {...stylex.props(styles.section)}>
      <p {...stylex.props(styles.note)}>
        {l.state === 'ok'
          ? `Synced with ${l.team}${l.me ? ` as ${l.me}` : ''}${l.at ? `, last ${ago(l.at / 1000)}` : ''}. The team's issues show here and changes go both ways.`
          : l.note || 'Optional: without Linear the board works on its own.'}
      </p>
      {resyncing && (
        <output {...stylex.props(styles.note)}>
          {resyncing} · {plural(l.repair.changed, 'issue')} corrected so far
        </output>
      )}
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
            {l.state === 'ok' && (
              <Setting
                label="Re-sync"
                help={`${repaired || 'Reads every linked issue from Linear again and corrects what differs.'} Runs by itself every 6 hours.`}
              >
                <Button
                  label={resyncing ? 'Re-syncing…' : 'Re-sync all issues'}
                  icon="refresh"
                  small
                  busy={!!resyncing}
                  onClick={() => act('linear-resync', { board: d.board.id })}
                />
              </Setting>
            )}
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
