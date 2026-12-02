import * as stylex from '@stylexjs/stylex';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { ApiError } from '../../api/client';
import { useDocket, useDocketAct, useDocketCounts } from '../../api/docket';
import type { Docket as DocketData, DocketCard, DocketColumnId } from '../../api/types';
import { useTitle } from '../../app/pageTitle';
import { Screen } from '../../app/Screen';
import {
  COLUMN_IDS,
  filtersOn,
  groupCards,
  labelsOf,
  matches,
  moveCard,
  NO_FILTERS,
  placeOf,
  PRIORITIES,
  PRIORITY_LABEL,
  stepFocus,
  type Filters,
  type GroupBy,
  type SortBy,
} from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { clock, plural } from '../../lib/format';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Segments } from '../../ui/controls';
import { Dialog } from '../../ui/Dialog';
import { SearchInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { Callout, Empty, PageHead } from '../../ui/page';
import { DeskBoard, PhoneBoard, type BoardProps } from './BoardView';
import { CardSheet } from './CardSheet';
import { ListView } from './ListView';
import { usePref } from './prefs';
import { QuickAdd } from './QuickAdd';
import { SettingsSheet } from './SettingsSheet';

const styles = stylex.create({
  page: { display: 'grid', gap: space.xl, minWidth: 0 },
  bar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  welcome: {
    display: 'grid',
    gap: space.lg,
    padding: space.xxl,
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    maxWidth: 640,
  },
  welcomeTitle: { margin: 0, fontSize: text.lg, fontWeight: 650 },
  welcomeText: { margin: 0, color: colors.muted, fontSize: text.body, lineHeight: 1.5 },
  moves: { display: 'grid', gap: space.sm },
});

export function Docket() {
  const { name = '' } = useParams();
  const query = useDocket(name);
  if (query.error instanceof ApiError && query.error.status === 403) return <NotYours agent={name} />;
  return (
    <Screen title="Docket" query={query}>
      {(d) => <DocketView agent={name} d={d} />}
    </Screen>
  );
}

/** Someone else's agent (an admin looking): how much is on its Docket, never what. */
function NotYours({ agent }: { agent: string }) {
  useTitle('Docket');
  const n = useDocketCounts(agent, true).data;
  return (
    <>
      <PageHead title="Docket" />
      <Card>
        <Empty
          title={`${agent}'s Docket is for its owner`}
          text={
            n
              ? `${n.ready} ready · ${n.working} working · ${n.review} in review · ${n.waits_on_you} waiting on its owner`
              : undefined
          }
          icon="key"
        />
      </Card>
    </>
  );
}

const VIEWS = ['board', 'list'] as const;
const GROUPS = ['column', 'status', 'priority'] as const;
const SORTS = ['manual', 'priority', 'updated', 'age'] as const;
const SORT_LABEL: Record<SortBy, string> = {
  manual: 'Board order',
  priority: 'Priority',
  updated: 'Last changed',
  age: 'Longest in column',
};
const GROUP_LABEL: Record<GroupBy, string> = { column: 'Column', status: 'Status', priority: 'Priority' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

function DocketView({ agent, d }: { agent: string; d: DocketData }) {
  const wide = useWide();
  const now = useNow(30_000);
  const act = useDocketAct(agent);
  const { undoable } = useFeedback();
  // a phone reads the list better (every column in one scroll); a desktop has room for the board
  const [view, setView] = usePref('view', VIEWS, wide ? 'board' : 'list');
  const [group, setGroup] = usePref('group', GROUPS, 'column');
  const [sort, setSort] = usePref('sort', SORTS, 'manual');
  const [column, setColumn] = useState<DocketColumnId>(() => (d.cards.some((c) => c.column === 'working') ? 'working' : 'ready'));
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  // an open card is in the address (/agents/<id>/docket/<card>), so a link from Linear or Needs you opens it
  // a card's own address (/agents/<id>/docket/<card>) opens it; opening one here only writes the address, as the
  // shell draws a new page for a new route and the board would lose its scroll
  const [open, setShown] = useState<string | null>(useParams()['*'] || null);
  const setOpen = (id: string | null) => {
    setShown(id);
    window.history.replaceState(window.history.state, '', `/agents/${agent}/docket${id ? `/${encodeURIComponent(id)}` : ''}`);
  };
  const [moving, setMoving] = useState<string | null>(null);
  const [settings, setSettings] = useState(false);
  const names = useMemo(
    () => Object.fromEntries(d.columns.map((c) => [c.id, c.label])) as Record<DocketColumnId, string>,
    [d.columns],
  );
  const cards = d.cards.filter((c) => matches(c, filters));
  const filtered = filtersOn(filters) > 0 || !!filters.q.trim();

  const move = async (id: string, to: DocketColumnId, before: string | null) => {
    const from = placeOf(d.cards, id);
    const card = d.cards.find((c) => c.id === id);
    if (!from || !card) return;
    const reply = await act(
      { op: 'move', card: id, column: to, before },
      { shown: (x) => ({ ...x, cards: moveCard(x.cards, id, to, before, Date.now() / 1000) }), quiet: true },
    );
    if (!reply) return;
    undoable(
      reply.message,
      Date.now() + 5000,
      async () => {
        const back = await act(
          { op: 'move', card: id, column: from.column, before: from.before },
          {
            shown: (x) => ({ ...x, cards: moveCard(x.cards, id, from.column, from.before, Date.now() / 1000) }),
            quiet: true,
            rethrow: true,
          },
        );
        return back ? `Put back in ${names[from.column]}.` : 'Put back.';
      },
      'Undo for',
    );
  };
  const assign = (card: DocketCard) =>
    act(
      { op: 'assign', card: card.id, on: !card.agent },
      { shown: (x) => ({ ...x, cards: x.cards.map((c) => (c.id === card.id ? { ...c, agent: !card.agent } : c)) }) },
    );
  const add: BoardProps['onAdd'] = async (c) => !!(await act({ op: 'create', ...c }));

  // the order the cards show in, for j and k
  const shownOrder = (): string[] => {
    if (view === 'list') return groupCards(cards, group, sort, names).flatMap((g) => g.cards.map((c) => c.id));
    if (!wide)
      return cards
        .filter((c) => c.column === column)
        .sort((a, b) => a.position - b.position)
        .map((c) => c.id);
    return COLUMN_IDS.flatMap((col) =>
      cards
        .filter((c) => c.column === col)
        .sort((a, b) => a.position - b.position)
        .map((c) => c.id),
    );
  };
  const focused = () => (document.activeElement?.closest('[data-card]') as HTMLElement | null)?.dataset.card ?? null;
  const keys = { shownOrder, focused, assign, cards: d.cards, setMoving };
  const latest = useLatest(keys);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || document.querySelector('[role="dialog"]')) return;
      const k = latest.current;
      const here = k.focused();
      if (e.key === 'j' || e.key === 'k') {
        const next = stepFocus(k.shownOrder(), here, e.key === 'j' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        (document.querySelector(`[data-open="${next}"]`)?.closest('button') as HTMLButtonElement | null)?.focus();
        document.querySelector(`[data-card="${next}"]`)?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'm' && here) {
        e.preventDefault();
        k.setMoving(here);
      } else if (e.key === 'a' && here) {
        const card = k.cards.find((c) => c.id === here);
        if (card) void k.assign(card);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [latest]);

  const props: BoardProps = { d, cards, now, names, filtered, onMove: move, onAdd: add, onOpen: setOpen, onAssign: assign };
  const waiting = d.cards.filter((c) => c.waits_on === 'you').length;
  const working = d.cards.filter((c) => c.column === 'working').length;
  const sub = [
    plural(d.cards.filter((c) => c.column !== 'done').length, 'open card'),
    working ? `${working} working` : '',
    waiting ? `${waiting} need${waiting === 1 ? 's' : ''} you` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const movingCard = d.cards.find((c) => c.id === moving);
  return (
    <div {...stylex.props(styles.page)}>
      <PageHead
        title="Docket"
        sub={d.cards.length ? sub : `${agent}'s board of work`}
        right={
          d.cards.length === 0 && (
            <Button
              label="Docket settings"
              icon="sliders"
              iconOnly
              onClick={() => {
                setSettings(true);
              }}
            />
          )
        }
      />
      {d.paused_until && (
        <Callout tone="info" icon="clock" title={`Pickup waits until ${clock(d.paused_until)}`}>
          The agent hit a usage limit; cards already running go on.
        </Callout>
      )}
      {d.linear.state === 'error' && (
        <Callout
          tone="bad"
          icon="alert"
          title="Linear is not syncing"
          action={
            <Button
              label="Settings"
              small
              onClick={() => {
                setSettings(true);
              }}
            />
          }
        >
          {d.linear.note}
        </Callout>
      )}
      {d.cards.length === 0 ? (
        <Welcome
          agent={agent}
          d={d}
          onAdd={add}
          onSettings={() => {
            setSettings(true);
          }}
        />
      ) : (
        <>
          <FilterBar
            d={d}
            f={filters}
            onChange={setFilters}
            view={view}
            group={group}
            sort={sort}
            onGroup={setGroup}
            onSort={setSort}
            lead={
              <>
                <Segments
                  label="View"
                  value={view}
                  options={[
                    { value: 'board', label: 'Board', icon: 'board' },
                    { value: 'list', label: 'List', icon: 'rows' },
                  ]}
                  onChange={setView}
                />
                <Button
                  label="Docket settings"
                  icon="sliders"
                  iconOnly
                  onClick={() => {
                    setSettings(true);
                  }}
                />
              </>
            }
          />
          {view === 'list' ? (
            <ListView {...props} group={group} sort={sort} />
          ) : wide ? (
            <DeskBoard {...props} />
          ) : (
            <PhoneBoard {...props} column={column} onColumn={setColumn} />
          )}
        </>
      )}
      <CardSheet
        agent={agent}
        d={d}
        id={open}
        side={wide}
        names={names}
        act={act}
        onMove={move}
        onAssign={assign}
        onClose={() => {
          setOpen(null);
        }}
      />
      <Dialog
        open={!!movingCard}
        onClose={() => {
          setMoving(null);
        }}
        title="Move to…"
        text={movingCard?.title}
      >
        <div {...stylex.props(styles.moves)}>
          {COLUMN_IDS.map((c) => (
            <Button
              key={c}
              label={names[c]}
              disabled={movingCard?.column === c}
              onClick={() => {
                if (movingCard) void move(movingCard.id, c, null);
                setMoving(null);
              }}
            />
          ))}
        </div>
      </Dialog>
      <SettingsSheet
        d={d}
        open={settings}
        onClose={() => {
          setSettings(false);
        }}
        act={act}
      />
    </div>
  );
}

/** The latest value in a ref, for a listener added once. */
function useLatest<T>(value: T) {
  const [ref] = useState(() => ({ current: value }));
  useEffect(() => {
    ref.current = value;
  });
  return ref;
}

const AGENT_OPTIONS = [
  { value: '', label: 'Anyone' },
  { value: 'yes', label: 'Assigned to the agent' },
  { value: 'no', label: 'Not assigned' },
] as const;
const WAITS_OPTIONS = [
  { value: '', label: 'Anyone' },
  { value: 'you', label: 'Needs you' },
  { value: 'someone', label: 'Waiting on someone' },
  { value: 'stuck', label: 'Stuck' },
] as const;

function FilterBar({
  d,
  f,
  onChange,
  view,
  group,
  sort,
  onGroup,
  onSort,
  lead,
}: {
  d: DocketData;
  f: Filters;
  onChange: (f: Filters) => void;
  view: 'board' | 'list';
  group: GroupBy;
  sort: SortBy;
  onGroup: (g: GroupBy) => void;
  onSort: (s: SortBy) => void;
  lead: ReactNode; // the view switch and settings, beside the search
}) {
  const labels = labelsOf(d.cards);
  const agentLabel = AGENT_OPTIONS.find((o) => o.value === f.agent)?.label ?? 'Anyone';
  const waitsLabel = WAITS_OPTIONS.find((o) => o.value === f.waits)?.label ?? 'Anyone';
  return (
    <div {...stylex.props(styles.bar)}>
      <SearchInput
        value={f.q}
        onChange={(q) => {
          onChange({ ...f, q });
        }}
        label="Search cards"
      />
      {lead}
      <PickMenu
        label={f.agent ? agentLabel : 'Agent'}
        icon="bot"
        value={f.agent}
        options={AGENT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={(agent) => {
          onChange({ ...f, agent });
        }}
      />
      {labels.length > 0 && (
        <PickMenu
          label={f.label || 'Label'}
          icon="filter"
          value={f.label}
          options={[{ value: '', label: 'Any label' }, ...labels.map((l) => ({ value: l, label: l }))]}
          onChange={(label) => {
            onChange({ ...f, label });
          }}
        />
      )}
      <PickMenu
        label={f.priority === null ? 'Priority' : PRIORITY_LABEL[f.priority]}
        icon="sort"
        value={f.priority === null ? 'any' : String(f.priority)}
        options={[
          { value: 'any', label: 'Any priority' },
          ...PRIORITIES.map((p) => ({ value: String(p), label: PRIORITY_LABEL[p] })),
        ]}
        onChange={(v) => {
          onChange({ ...f, priority: v === 'any' ? null : (PRIORITIES.find((p) => String(p) === v) ?? null) });
        }}
      />
      <PickMenu
        label={f.waits ? waitsLabel : 'Waits on'}
        icon="alert"
        value={f.waits}
        options={WAITS_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={(waits) => {
          onChange({ ...f, waits });
        }}
      />
      {view === 'list' && (
        <>
          <PickMenu
            label={`By ${GROUP_LABEL[group].toLowerCase()}`}
            icon="layers"
            value={group}
            options={GROUPS.map((g) => ({ value: g, label: `Group by ${GROUP_LABEL[g].toLowerCase()}` }))}
            onChange={onGroup}
          />
          <PickMenu
            label={SORT_LABEL[sort]}
            icon="sort"
            value={sort}
            options={SORTS.map((s) => ({ value: s, label: SORT_LABEL[s] }))}
            onChange={onSort}
          />
        </>
      )}
      {(filtersOn(f) > 0 || f.q) && (
        <Button
          label="Clear"
          variant="quiet"
          small
          onClick={() => {
            onChange(NO_FILTERS);
          }}
        />
      )}
    </div>
  );
}

/** An empty Docket: what it is, how the first card gets here, and that Linear is optional. */
function Welcome({
  agent,
  d,
  onAdd,
  onSettings,
}: {
  agent: string;
  d: DocketData;
  onAdd: BoardProps['onAdd'];
  onSettings: () => void;
}) {
  return (
    <section {...stylex.props(styles.welcome)} aria-label="Start your Docket">
      <h2 {...stylex.props(styles.welcomeTitle)}>Work for {agent}, one card at a time</h2>
      <p {...stylex.props(styles.welcomeText)}>
        Write what needs doing as a card. Put it in Ready and assign it to the agent: it plans, asks for your OK when the plan is
        risky, opens a pull request, has it reviewed and waits for your OK to merge.
      </p>
      <QuickAdd column="ready" label="Ready" team={d.settings.linear_team} onAdd={onAdd} />
      <p {...stylex.props(styles.welcomeText)}>
        Linear is optional: add your key in settings and issues assigned to you there show up here.
      </p>
      <div>
        <Button label="Connect Linear" icon="sliders" small onClick={onSettings} />
      </div>
    </section>
  );
}
