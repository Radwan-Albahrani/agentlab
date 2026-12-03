import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useParams } from 'react-router';
import { ApiError } from '../../api/client';
import { useDocket, useDocketAct, useDocketCounts } from '../../api/docket';
import type { Docket as DocketData, DocketCard } from '../../api/types';
import { useTitle } from '../../app/pageTitle';
import { Screen } from '../../app/Screen';
import {
  ALL_ISSUES,
  assigneeName,
  bulkShown,
  MINE,
  MY_ISSUES,
  sameFilters,
  savedFilters,
  selectRange,
  targetsOf,
  toggleIn,
  viewFilters,
  type BulkValues,
  columnCards,
  filtersOn,
  findCard,
  groupCards,
  isClosedType,
  matches,
  moveCard,
  NO_FILTERS,
  orderStatuses,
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
import { colors, font, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { SearchInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { Callout, Empty, PageHead } from '../../ui/page';
import { DeskBoard, PhoneBoard, type BoardProps } from './BoardView';
import { CreateIssue, type IssuePreset } from './CreateIssue';
import { IssuePanel } from './IssuePanel';
import { ListView } from './ListView';
import { usePref } from './prefs';
import { SettingsSheet } from './SettingsSheet';
import { ViewMenu, SaveView, viewList } from './Views';
import { BulkBar, BulkPicker, type PickKind } from './Bulk';
import { CommandBar, commands } from './CommandBar';
import { revealRow } from '../../ui/VirtualRows';

const styles = stylex.create({
  page: { display: 'grid', gap: space.xl, minWidth: 0 },
  // room under the last row for the floating bar of the selected issues
  selecting: { paddingBlockEnd: 72 },
  bar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  filterBar: { display: 'grid', gap: space.sm, minWidth: 0 },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontSize: text.sm, color: colors.muted },
  // a phone's one row: the view, then round tools at its end
  phoneBar: { display: 'flex', alignItems: 'center', gap: space.xs, minWidth: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
  display: { display: 'grid', gap: space.xl, paddingBlockEnd: space.lg },
  displayRow: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm },
  // an empty board, calm as Linear's: a mark, one line, the one thing to do
  welcome: {
    display: 'grid',
    justifyItems: 'center',
    gap: space.lg,
    paddingBlock: 'min(14vh,96px)',
    paddingInline: space.xxl,
    textAlign: 'center',
  },
  welcomeIcon: {
    display: 'grid',
    placeItems: 'center',
    width: 56,
    height: 56,
    borderRadius: '50%',
    backgroundColor: colors.idleSoft,
    color: colors.muted,
  },
  welcomeTitle: { margin: 0, fontFamily: font.display, fontSize: text.lg, fontWeight: 600 },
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
const GROUPS = ['status', 'priority', 'assignee', 'label'] as const;
const SORTS = ['manual', 'priority', 'updated', 'created', 'due'] as const;
const SORT_LABEL: Record<SortBy, string> = {
  manual: 'Board order',
  priority: 'Priority',
  updated: 'Last changed',
  created: 'Newest',
  due: 'Due date',
};
const GROUP_LABEL: Record<GroupBy, string> = { status: 'Status', priority: 'Priority', assignee: 'Assignee', label: 'Label' };

const typing = (el: EventTarget | null) =>
  el instanceof HTMLElement && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));

// a dialog still fading out after a pick does not hold the keys back
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

// Linear's keys for a property of the selected issues, or the focused one (M, v1's move, is S)
const KEY_PICKS: Partial<Record<string, PickKind>> = { s: 'status', m: 'status', p: 'priority', a: 'assignee', l: 'labels' };

function DocketView({ agent, d }: { agent: string; d: DocketData }) {
  const wide = useWide();
  const now = useNow(30_000);
  const act = useDocketAct(agent);
  const { undoable, confirm } = useFeedback();
  // a phone reads the list better (every status in one scroll); a desktop has room for the board
  const [view, setView] = usePref('view', VIEWS, wide ? 'board' : 'list');
  const [group, setGroup] = usePref('group', GROUPS, 'status');
  const [sort, setSort] = usePref('sort', SORTS, 'manual');
  const [canceled, setCanceled] = usePref('canceled', ['hide', 'show'] as const, 'hide');
  const ordered = useMemo(() => orderStatuses(d.statuses), [d.statuses]);
  // Done shows as a column; Canceled only when asked for
  const statuses = useMemo(() => ordered.filter((s) => s.type !== 'canceled' || canceled === 'show'), [ordered, canceled]);
  const workingId = ordered.find((s) => s.role === 'working')?.id ?? '';
  const [column, setColumn] = useState<string>(() =>
    d.cards.some((c) => c.status === workingId)
      ? workingId
      : (ordered.find((s) => s.role === 'ready')?.id ?? ordered[0]?.id ?? ''),
  );
  // the view picked (All issues, My issues or a saved one) sets the filters; the filters change on top of it
  const views = d.settings.views;
  const [viewId, setViewId] = usePref(
    'saved-view',
    useMemo(() => viewList(views).map((v) => v.id), [views]),
    ALL_ISSUES,
  );
  const viewOf = (id: string) => views.find((v) => v.id === id);
  const filtersOfView = (id: string) =>
    id === MY_ISSUES ? MINE : id === ALL_ISSUES ? NO_FILTERS : viewFilters(viewOf(id)?.filters);
  const [filters, setFilters] = useState<Filters>(() => filtersOfView(viewId));
  const pickView = (id: string) => {
    setViewId(id);
    setFilters(filtersOfView(id));
    const v = viewOf(id);
    if (v?.layout) setView(v.layout);
    const g = GROUPS.find((x) => x === v?.group);
    if (g) setGroup(g);
    const s = SORTS.find((x) => x === v?.sort);
    if (s) setSort(s);
  };
  const [savingView, setSavingView] = useState(false);
  // a new view's id is made here, so the page can switch to it once the agent kept it
  const saveView = async (name: string, id = crypto.randomUUID().slice(0, 10)) => {
    const reply = await act({ op: 'view', view: { id, name, filters: savedFilters(filters), group, sort, layout: view } });
    if (!reply) return;
    setSavingView(false);
    setViewId(id);
  };
  // an open issue is in the address (/agents/<id>/docket/<ENG-12>), so a link from Linear or Needs you opens it; opening
  // one here only writes the address, as the shell draws a new page for a new route and the board would lose its scroll
  const [open, setShown] = useState<string | null>(useParams()['*'] || null);
  const setOpen = useCallback(
    (id: string | null) => {
      const ref = id === null ? null : (findCard(d.cards, id)?.identifier ?? id);
      setShown(ref);
      window.history.replaceState(window.history.state, '', `/agents/${agent}/docket${ref ? `/${encodeURIComponent(ref)}` : ''}`);
    },
    [agent, d.cards],
  );
  const [creating, setCreating] = useState<IssuePreset | null>(null);
  const [settings, setSettings] = useState(false);
  const shownStatuses = useMemo(() => new Set(statuses.map((s) => s.id)), [statuses]);
  const cards = useMemo(
    () => d.cards.filter((c) => shownStatuses.has(c.status) && matches(c, filters)),
    [d.cards, shownStatuses, filters],
  );
  const filtered = filtersOn(filters) > 0 || !!filters.q.trim();
  const statusName = (id: string) => d.statuses.find((s) => s.id === id)?.name ?? id;

  const move = async (id: string, to: string, before: string | null) => {
    const from = placeOf(d.cards, id);
    if (!from) return;
    const reply = await act(
      { op: 'move', card: id, status: to, before },
      { shown: (x) => ({ ...x, cards: moveCard(x.cards, id, to, before, Date.now() / 1000) }), quiet: true },
    );
    if (!reply) return;
    undoable(
      reply.message,
      Date.now() + 5000,
      async () => {
        const back = await act(
          { op: 'move', card: id, status: from.status, before: from.before },
          {
            shown: (x) => ({ ...x, cards: moveCard(x.cards, id, from.status, from.before, Date.now() / 1000) }),
            quiet: true,
            rethrow: true,
          },
        );
        return back ? `Put back in ${statusName(from.status)}.` : 'Put back.';
      },
      'Undo for',
    );
  };
  const assign = (card: DocketCard, on = !card.agent, persona = '') =>
    act(
      { op: 'assign', card: card.id, on, persona },
      {
        shown: (x) => ({
          ...x,
          cards: x.cards.map((c) => (c.id === card.id ? { ...c, agent: on, persona: on ? persona : '' } : c)),
        }),
      },
    );
  // a new issue opens once made (unless more follow), and can be taken back for a few seconds
  const created = (card: DocketCard, message: string, more: boolean) => {
    if (!more) setOpen(card.id);
    undoable(
      message || `Created ${card.identifier}.`,
      Date.now() + 6000,
      async () => {
        await act({ op: 'archive', card: card.id }, { quiet: true, rethrow: true });
        if (window.location.pathname.endsWith(`/${encodeURIComponent(card.identifier)}`)) setOpen(null);
        return `Took ${card.identifier} back.`;
      },
      'Undo for',
    );
  };

  // the order the cards show in, for j and k
  const shownOrder = (): string[] => {
    if (view === 'list') return groupCards(cards, group, sort, statuses).flatMap((g) => g.cards.map((c) => c.id));
    if (!wide) return columnCards(cards, column).map((c) => c.id);
    return statuses.flatMap((s) => columnCards(cards, s.id).map((c) => c.id));
  };
  const focused = () => (document.activeElement?.closest('[data-card]') as HTMLElement | null)?.dataset.card ?? null;

  // what is selected (X, Shift, the row's box) and what a picker or the bar changes
  const [selected, setSelected] = useState<string[]>([]);
  const [anchor, setAnchor] = useState<string | null>(null);
  const [picking, setPicking] = useState<{ kind: PickKind; ids: string[] } | null>(null);
  const [commanding, setCommanding] = useState(false);
  // a selected issue that left the board (archived, filtered out) is no longer selected
  const shownIds = useMemo(() => new Set(cards.map((c) => c.id)), [cards]);
  const picked = selected.filter((id) => shownIds.has(id));
  const select = (id: string, shift: boolean) => {
    setSelected(shift ? selectRange(shownOrder(), picked, anchor, id) : toggleIn(picked, id));
    setAnchor(id);
  };
  const pick = (kind: PickKind, ids = targetsOf(picked, focused())) => {
    if (!ids.length) return;
    // a picker opened while the last one still fades out would lose its focus to it and close: it waits that out
    const fading = document.querySelector('[role="dialog"][data-ending-style]');
    if (!fading) setPicking({ kind, ids });
    else
      setTimeout(() => {
        setPicking({ kind, ids });
      }, 300);
  };
  const bulk = (ids: string[], values: BulkValues) =>
    act(
      { op: 'bulk', cards: ids, values },
      { shown: (x) => ({ ...x, cards: bulkShown(x.cards, ids, values, Date.now() / 1000) }) },
    );
  const archive = async (ids: string[]) => {
    const what = ids.length === 1 ? 'this issue' : `these ${ids.length} issues`;
    if (!(await confirm(`Archive ${what}? It leaves the board; Linear keeps its copy.`, { action: 'Archive', danger: true })))
      return;
    if (await bulk(ids, { archive: true })) setSelected([]);
  };

  const keys = { shownOrder, focused, picked, anchor, select, pick, setSelected, setAnchor, setCreating, setCommanding };
  const latest = useLatest(keys);
  useEffect(() => {
    const focusCard = (id: string) => {
      const go = () => {
        (document.querySelector(`[data-open="${id}"]`)?.closest('button') as HTMLButtonElement | null)?.focus();
        document.querySelector(`[data-card="${id}"]`)?.scrollIntoView({ block: 'nearest' });
      };
      // a long list draws the row once it has scrolled there
      if (document.querySelector(`[data-open="${id}"]`) || !revealRow(id)) go();
      else
        requestAnimationFrame(() => {
          requestAnimationFrame(go);
        });
    };
    // Cmd+K is Docket's command bar here, before the hub's own search hears it
    const onCommand = (e: KeyboardEvent) => {
      if (e.key.toLowerCase() !== 'k' || !(e.metaKey || e.ctrlKey) || dialogOpen()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      latest.current.setCommanding(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen()) return;
      const k = latest.current;
      const here = k.focused();
      const key = e.key.toLowerCase();
      if (key === 'j' || key === 'k') {
        const next = stepFocus(k.shownOrder(), here, key === 'j' ? 1 : -1);
        if (!next) return;
        e.preventDefault();
        // Shift+J/K takes the cards passed over into the selection
        if (e.shiftKey) {
          if (here && !k.picked.includes(here)) k.select(here, false);
          k.setSelected((s) => (s.includes(next) ? s : [...s, next]));
          k.setAnchor(next);
        }
        focusCard(next);
      } else if (key === 'x' && here) {
        e.preventDefault();
        k.select(here, e.shiftKey);
      } else if (e.key === 'Escape' && k.picked.length) {
        k.setSelected([]);
      } else if (key === 'c' && !e.shiftKey) {
        e.preventDefault();
        k.setCreating({});
      } else if (key in KEY_PICKS) {
        const kind = KEY_PICKS[key];
        if (kind && (k.picked.length || here)) {
          e.preventDefault();
          k.pick(kind);
        }
      }
    };
    window.addEventListener('keydown', onCommand, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onCommand, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [latest]);

  const props: BoardProps = {
    d,
    cards,
    statuses,
    now,
    filtered,
    selected: picked,
    onSelect: select,
    onMove: move,
    onOpen: setOpen,
    onAssign: assign,
    onCreate: setCreating,
    onSwipe: (id) => {
      pick('status', [id]);
    },
  };
  const closed = new Set(d.statuses.filter((s) => isClosedType(s.type)).map((s) => s.id));
  const waiting = d.cards.filter((c) => c.waits_on === 'you').length;
  const working = d.cards.filter((c) => c.status === workingId).length;
  const sub = [
    plural(d.cards.filter((c) => !closed.has(c.status)).length, 'open issue'),
    working ? `${working} working` : '',
    waiting ? `${waiting} need${waiting === 1 ? 's' : ''} you` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const pickedCards = picking ? d.cards.filter((c) => picking.ids.includes(c.id)) : [];
  const settingsButton = (
    <Button
      label="Docket settings"
      icon="sliders"
      iconOnly
      onClick={() => {
        setSettings(true);
      }}
    />
  );
  return (
    <div {...stylex.props(styles.page, picked.length > 0 && styles.selecting)}>
      <PageHead
        title="Docket"
        sub={d.cards.length ? sub : `${agent}'s board of work`}
        beside={!wide}
        right={
          d.cards.length === 0 ? (
            settingsButton
          ) : (
            <Button
              label="New issue"
              icon="plus"
              variant="primary"
              small
              iconOnly={!wide}
              onClick={() => {
                setCreating({});
              }}
            />
          )
        }
      />
      {d.paused_until && (
        <Callout tone="info" icon="clock" title={`Pickup waits until ${clock(d.paused_until)}`}>
          The agent hit a usage limit; issues already running go on.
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
          d={d}
          onCreate={() => {
            setCreating({});
          }}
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
            onSave={
              filtered && !sameFilters(filters, filtersOfView(viewId))
                ? () => {
                    setSavingView(true);
                  }
                : undefined
            }
            views={
              <ViewMenu
                saved={views}
                value={viewId}
                changed={!sameFilters(filters, filtersOfView(viewId))}
                act={act}
                onPick={pickView}
                onUpdate={() => {
                  const own = viewOf(viewId);
                  return own && saveView(own.name, own.id);
                }}
              />
            }
            layout={
              <Segments
                label="View"
                value={view}
                options={[
                  { value: 'board', label: 'Board', icon: 'board' },
                  { value: 'list', label: 'List', icon: 'rows' },
                ]}
                onChange={setView}
              />
            }
            command={
              <Button
                label="Command bar"
                icon="search"
                iconOnly
                hint="Command bar (⌘K)"
                onClick={() => {
                  setCommanding(true);
                }}
              />
            }
            settings={settingsButton}
            tail={
              d.statuses.some((s) => s.type === 'canceled') && (
                <span {...stylex.props(styles.option)}>
                  <Switch
                    on={canceled === 'show'}
                    label="Show canceled"
                    onToggle={() => {
                      setCanceled(canceled === 'show' ? 'hide' : 'show');
                    }}
                  />
                  Canceled
                </span>
              )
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
      <IssuePanel
        agent={agent}
        d={d}
        issue={open}
        side={wide}
        act={act}
        onMove={move}
        onAssign={assign}
        onOpen={setOpen}
        onCreate={setCreating}
        onClose={() => {
          setOpen(null);
        }}
      />
      <CreateIssue
        d={d}
        open={creating !== null}
        preset={creating ?? {}}
        act={act}
        onClose={() => {
          setCreating(null);
        }}
        onCreated={created}
      />
      <BulkPicker
        d={d}
        kind={picking?.kind ?? null}
        cards={pickedCards}
        onChange={(values) => picking && bulk(picking.ids, values)}
        onClose={(kind) => {
          setPicking((p) => (p?.kind === kind ? null : p));
        }}
        onOpen={(kind) => {
          if (picking) setPicking({ kind, ids: picking.ids });
        }}
        onArchive={() => picking && archive(picking.ids)}
      />
      <BulkBar
        count={picked.length}
        onPick={(kind) => {
          pick(kind, picked);
        }}
        onClear={() => {
          setSelected([]);
        }}
      />
      <CommandBar
        open={commanding}
        onOpenChange={setCommanding}
        list={commands({
          d,
          targets: d.cards.filter((c) => targetsOf(picked, focused()).includes(c.id)),
          views: viewList(views),
          layout: view,
          onPick: (kind) => {
            pick(kind);
          },
          onCreate: () => {
            setCreating({});
          },
          onOpen: setOpen,
          onLayout: setView,
          onView: pickView,
          onSaveView: () => {
            setSavingView(true);
          },
          onSettings: () => {
            setSettings(true);
          },
          onSelectAll: () => {
            setSelected(shownOrder());
          },
        })}
      />
      <SaveView
        open={savingView}
        onClose={() => {
          setSavingView(false);
        }}
        onSave={(name) => saveView(name)}
      />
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
  views,
  layout,
  command,
  settings,
  tail,
  onSave,
}: {
  d: DocketData;
  f: Filters;
  onChange: (f: Filters) => void;
  onSave?: () => void; // the filters differ from the view's: they can be kept as a view
  view: 'board' | 'list';
  group: GroupBy;
  sort: SortBy;
  onGroup: (g: GroupBy) => void;
  onSort: (s: SortBy) => void;
  views: ReactNode; // the saved views' menu
  layout: ReactNode; // board or list
  command: ReactNode;
  settings: ReactNode;
  tail: ReactNode; // what the view shows (canceled issues)
}) {
  const [searching, setSearching] = useState(false);
  const [displaying, setDisplaying] = useState(false);
  const agentLabel = AGENT_OPTIONS.find((o) => o.value === f.agent)?.label ?? 'Anyone';
  const waitsLabel = WAITS_OPTIONS.find((o) => o.value === f.waits)?.label ?? 'Anyone';
  const person = d.people.find((p) => p.id === f.assignee);
  const wide = useWide();
  const on = filtersOn(f);
  const filters = (
    <div {...stylex.props(styles.bar)}>
      <PickMenu
        label={f.assignee ? (f.assignee === 'none' ? 'No assignee' : person ? assigneeName(person) : 'Assignee') : 'Assignee'}
        icon="user"
        value={f.assignee}
        options={[
          { value: '', label: 'Anyone' },
          ...d.people.map((p) => ({ value: p.id, label: p.me ? `Me (${p.name})` : p.name })),
          { value: 'none', label: 'No assignee' },
        ]}
        onChange={(assignee) => {
          onChange({ ...f, assignee });
        }}
      />
      <PickMenu
        label={f.agent ? agentLabel : 'Agent'}
        icon="bot"
        value={f.agent}
        options={AGENT_OPTIONS.map((o) => ({ value: o.value, label: o.label }))}
        onChange={(agent) => {
          onChange({ ...f, agent });
        }}
      />
      {d.labels.length > 0 && (
        <PickMenu
          label={f.label || 'Label'}
          icon="tag"
          value={f.label}
          options={[{ value: '', label: 'Any label' }, ...d.labels.map((l) => ({ value: l.name, label: l.name }))]}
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
      {tail}
      {onSave && <Button label="Save as a view" icon="plus" variant="quiet" small onClick={onSave} />}
      {(on > 0 || f.q) && (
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
  const search = (
    <SearchInput
      value={f.q}
      onChange={(q) => {
        onChange({ ...f, q });
      }}
      label="Search issues"
    />
  );
  if (wide)
    return (
      <div {...stylex.props(styles.filterBar)}>
        <div {...stylex.props(styles.bar)}>
          {search}
          {views}
          {layout}
          {command}
          {settings}
        </div>
        {filters}
      </div>
    );
  // a phone's one row, as Linear's: the view, then search and display; the issues start right under it
  return (
    <div {...stylex.props(styles.filterBar)}>
      <div {...stylex.props(styles.phoneBar)}>
        {views}
        <span {...stylex.props(styles.grow)} />
        <Button
          label="Search issues"
          icon="search"
          iconOnly
          variant={searching || f.q ? 'primary' : 'default'}
          onClick={() => {
            setSearching((s) => !s || !!f.q);
          }}
        />
        <Button
          label={on ? `Display, ${on} filter${on === 1 ? '' : 's'} on` : 'Display'}
          icon="filter"
          iconOnly
          variant={on ? 'primary' : 'default'}
          onClick={() => {
            setDisplaying(true);
          }}
        />
      </div>
      {(searching || !!f.q) && <AutoFocus>{search}</AutoFocus>}
      <Sheet open={displaying} onOpenChange={setDisplaying} label="Display" snapPoints={[0.75, 1]}>
        <div {...stylex.props(styles.display)}>
          {/* the board's settings live here too: a 320 px row holds the view and two circles, no more */}
          <div {...stylex.props(styles.displayRow)}>
            {layout}
            <span {...stylex.props(styles.grow)} />
            {settings}
          </div>
          {filters}
        </div>
      </Sheet>
    </div>
  );
}

/** Puts the cursor in the field inside it as it appears (a search opened from its button). */
function AutoFocus({ children }: { children: ReactNode }) {
  const focus = useCallback((el: HTMLDivElement | null) => {
    el?.querySelector('input')?.focus();
  }, []);
  return <div ref={focus}>{children}</div>;
}

/** An empty Docket, calm as Linear's: one line, New issue, and Linear as the quiet other way in. */
function Welcome({ d, onCreate, onSettings }: { d: DocketData; onCreate: () => void; onSettings: () => void }) {
  const linked = d.linear.state !== 'off';
  return (
    <section {...stylex.props(styles.welcome)} aria-label="Start your Docket">
      <span {...stylex.props(styles.welcomeIcon)}>
        <Icon name="board" size={26} />
      </span>
      <h2 {...stylex.props(styles.welcomeTitle)}>No issues yet</h2>
      <Button label="New issue" icon="plus" variant="primary" onClick={onCreate} />
      <Button label={linked ? 'Linear settings' : 'Connect Linear'} variant="quiet" small onClick={onSettings} />
    </section>
  );
}
