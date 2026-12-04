import * as stylex from '@stylexjs/stylex';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '../../api/client';
import { useDocketAct, useDocketBoard, useDocketBoards, useDocketInbox } from '../../api/docket';
import type { DocketBoard, DocketBoards, DocketCard } from '../../api/types';
import { useActions } from '../../app/pageTitle';
import { Screen } from '../../app/Screen';
import {
  ALL_ISSUES,
  actorKey,
  assigneeName,
  bulkShown,
  columnCards,
  filtersOn,
  findCard,
  groupCards,
  IDENTIFIER,
  isClosedType,
  matches,
  MINE,
  moveCard,
  myAgent,
  MY_ISSUES,
  NO_FILTERS,
  orderStatuses,
  placeOf,
  PRIORITIES,
  PRIORITY_LABEL,
  roleAtLeast,
  sameFilters,
  savedFilters,
  selectRange,
  stepFocus,
  targetsOf,
  toggleIn,
  viewFilters,
  type BulkValues,
  type Filters,
  type GroupBy,
  type SortBy,
} from '../../lib/docket';
import { handOff, todoSections } from '../../lib/todo';
import { useFeedback } from '../../lib/feedback';
import { plural } from '../../lib/format';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { SearchInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { LinkList } from '../../ui/chrome';
import { Callout, Empty, EmptyCard, Loading, PageHead, Section } from '../../ui/page';
import { revealRow } from '../../ui/VirtualRows';
import { DeskBoard, PhoneBoard, type BoardProps } from './BoardView';
import { BoardTitle, NewBoard, NoBoards, OtherBoards } from './Boards';
import { BulkBar, BulkPicker, type PickKind } from './Bulk';
import { CommandBar, commands } from './CommandBar';
import { CreateIssue, type IssuePreset } from './CreateIssue';
import { InboxSheet } from './Inbox';
import { ImportLinear } from './ImportLinear';
import { IssuePanel } from './IssuePanel';
import { ListView } from './ListView';
import { TodoView } from './TodoView';
import { MembersSheet } from './Members';
import { keepBoard, lastBoard, usePref } from './prefs';
import { SettingsSheet } from './SettingsSheet';
import { SaveView, ViewMenu, viewList } from './Views';

const styles = stylex.create({
  page: { display: 'grid', gap: space.xl, minWidth: 0 },
  // room under the last row for the floating bar of the selected issues
  selecting: { paddingBlockEnd: 72 },
  bar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  filterBar: { display: 'grid', gap: space.sm, minWidth: 0 },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontSize: text.sm, color: colors.muted },
  // a phone's one row: the view, then round tools at its end
  phoneBar: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 },
  // the view's name gives way (to an ellipsis) before the circles do
  views: { display: 'flex', alignItems: 'center', gap: space.xxs, flexGrow: 1, minWidth: 0 },
  tools: { display: 'flex', alignItems: 'center', gap: space.xxs, flexShrink: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.xs },
  display: { display: 'grid', gap: space.huge, paddingBlockEnd: space.lg },
});

/** Where the address points: a board (its key) and maybe an issue in it (/docket/ENG-12, or a push's ?issue=). */
function target(path: string, search: URLSearchParams, boards: DocketBoards): { board: string; issue: string | null } {
  const ref = path.split('/')[0] ?? '';
  const issue = IDENTIFIER.test(ref) ? ref.toUpperCase() : (search.get('issue')?.toUpperCase() ?? null);
  if (issue) return { board: issue.split('-')[0] ?? '', issue };
  if (ref) return { board: ref.toUpperCase(), issue: null };
  const last = lastBoard();
  const known = boards.boards.find((b) => b.key === last) ?? boards.boards[0];
  return { board: known?.key ?? '', issue: null };
}

export function Docket() {
  const path = useParams()['*'] ?? '';
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const boards = useDocketBoards();
  // the bar names the board, as its large title does
  const shown = boards.data?.boards.find((b) => b.key === target(path, search, boards.data).board);
  return (
    <>
      <Screen title={shown?.name ?? 'Docket'} query={boards}>
        {(all) => {
          const { board, issue } = target(path, search, all);
          if (!board) return <NoBoards all={all} />;
          return <BoardPage key={board} boardKey={board} issue={issue} all={all} inbox={search.get('inbox') === '1'} />;
        }}
      </Screen>
      {/* here, not on a board's page: the page under it turns into the new board while the import runs */}
      {search.get('import') === 'linear' && (
        <ImportLinear
          onClose={(board) => {
            if (board) void navigate(`/docket/${board}`);
            else
              setSearch(
                (s) => {
                  s.delete('import');
                  return s;
                },
                { replace: true },
              );
          }}
        />
      )}
    </>
  );
}

function BoardPage({
  boardKey,
  issue,
  all,
  inbox,
}: {
  boardKey: string;
  issue: string | null;
  all: DocketBoards;
  inbox: boolean;
}) {
  const query = useDocketBoard(boardKey);
  useEffect(() => {
    if (query.data) keepBoard(query.data.board.key);
  }, [query.data]);
  if (query.data) return <DocketView d={query.data} all={all} issue={issue} inbox={inbox} />;
  if (query.error)
    return (
      <>
        <PageHead title={<BoardTitle all={all} current={null} />} />
        <Card>
          <Empty
            title={
              query.error instanceof ApiError && query.error.status === 404
                ? `No board ${boardKey} for you`
                : 'Could not load this'
            }
            text={
              query.error instanceof ApiError && query.error.status === 404
                ? 'It does not exist, or it is not shared with you: its owners add people.'
                : query.error.message
            }
            icon={query.error instanceof ApiError && query.error.status === 404 ? 'key' : 'alert'}
          />
        </Card>
      </>
    );
  return <Loading />;
}

const VIEWS = ['todo', 'board', 'list'] as const;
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

function DocketView({ d, all, issue, inbox }: { d: DocketBoard; all: DocketBoards; issue: string | null; inbox: boolean }) {
  const wide = useWide();
  const now = useNow(30_000);
  const navigate = useNavigate();
  const key = d.board.key;
  const act = useDocketAct(key);
  const { undoable, confirm } = useFeedback();
  const canEdit = roleAtLeast(d.board.role, 'member');
  const canOwn = d.board.role === 'owner';
  const unread = useDocketInbox().data?.unread ?? 0;
  // a phone opens on the person's To do (what needs them, what their agent works on); a desktop has room for the board
  const [view, setView] = usePref('view', VIEWS, wide ? 'board' : 'todo');
  // a saved view and the command bar know a board and a list; To do is a list of the person's own
  const listOrBoard = view === 'board' ? 'board' : 'list';
  const [group, setGroup] = usePref('group', GROUPS, 'status');
  const [sort, setSort] = usePref('sort', SORTS, 'manual');
  const [canceled, setCanceled] = usePref('canceled', ['hide', 'show'] as const, 'hide');
  const ordered = useMemo(() => orderStatuses(d.statuses), [d.statuses]);
  // Done shows as a column; Canceled only when asked for
  const statuses = useMemo(() => ordered.filter((s) => s.type !== 'canceled' || canceled === 'show'), [ordered, canceled]);
  const workingId = ordered.find((s) => s.role === 'working')?.id ?? '';
  const [column, setColumn] = useState<string>(() =>
    d.issues.some((c) => c.status === workingId)
      ? workingId
      : (ordered.find((s) => s.role === 'ready')?.id ?? ordered[0]?.id ?? ''),
  );
  // the view picked (All issues, My issues or a saved one) sets the filters; the filters change on top of it
  const views = d.views;
  const [viewId, setViewId] = usePref(
    `saved-view.${key}`,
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
  const saveView = async (name: string, shared: boolean, id?: string) => {
    const reply = await act('save-view', {
      board: key,
      view: { ...(id ? { id } : {}), name, shared, filters: savedFilters(filters), group, sort, layout: listOrBoard },
    });
    if (!reply) return;
    setSavingView(false);
    // a new view is the one with this name the board has once it reads again
    if (id) setViewId(id);
  };
  // an open issue is in the address (/docket/ENG-12), so a link from a push or Needs you opens it; opening one here
  // only writes the address, as the shell draws a new page for a new route and the board would lose its scroll
  const [open, setShown] = useState<string | null>(issue);
  const setOpen = useCallback(
    (id: string | null) => {
      const ref = id === null ? null : (findCard(d.issues, id)?.identifier ?? id);
      setShown(ref);
      window.history.replaceState(window.history.state, '', `/docket/${encodeURIComponent(ref ?? key)}`);
    },
    [key, d.issues],
  );
  const [inboxOpen, setInboxOpen] = useState(inbox);
  const [creating, setCreating] = useState<IssuePreset | null>(null);
  const [settings, setSettings] = useState(false);
  const [members, setMembers] = useState(false);
  const [newBoard, setNewBoard] = useState<'team' | 'private' | null>(null);
  const shownStatuses = useMemo(() => new Set(statuses.map((s) => s.id)), [statuses]);
  const cards = useMemo(
    () => d.issues.filter((c) => shownStatuses.has(c.status) && matches(c, filters, d.me)),
    [d.issues, shownStatuses, filters, d.me],
  );
  const filtered = filtersOn(filters) > 0 || !!filters.q.trim();
  const failed = useMemo(() => new Set(d.jobs.filter((j) => j.job.state === 'failed').map((j) => j.issue)), [d.jobs]);
  const statusName = (id: string) => d.statuses.find((s) => s.id === id)?.name ?? id;

  const move = async (id: string, to: string, before: string | null) => {
    const from = placeOf(d.issues, id);
    if (!from) return;
    const reply = await act(
      'move-issue',
      { issue: id, status: to, ...(before ? { before } : {}) },
      { shown: (x) => ({ ...x, issues: moveCard(x.issues, id, to, before, Date.now()) }), quiet: true },
    );
    if (!reply) return;
    undoable(
      `Moved to ${statusName(to)}.`,
      Date.now() + 5000,
      async () => {
        const back = await act(
          'move-issue',
          { issue: id, status: from.status, ...(from.before ? { before: from.before } : {}) },
          {
            shown: (x) => ({ ...x, issues: moveCard(x.issues, id, from.status, from.before, Date.now()) }),
            quiet: true,
            rethrow: true,
          },
        );
        return back ? `Put back in ${statusName(from.status)}.` : 'Put back.';
      },
      'Undo for',
    );
  };
  // a new issue opens once made (unless more follow), and can be taken back for a few seconds
  const created = (card: DocketCard, more: boolean) => {
    if (card.board !== d.board.id) {
      void navigate(`/docket/${card.identifier}`);
      return;
    }
    if (!more) setOpen(card.id);
    undoable(
      `Created ${card.identifier}.`,
      Date.now() + 6000,
      async () => {
        await act('archive-issue', { issue: card.id }, { quiet: true, rethrow: true });
        if (window.location.pathname.endsWith(`/${encodeURIComponent(card.identifier)}`)) setOpen(null);
        return `Took ${card.identifier} back.`;
      },
      'Undo for',
    );
  };

  // the order the cards show in, for j and k
  const shownOrder = (): string[] => {
    if (view === 'todo') return todoSections(cards, d.statuses, d.me, failed, now).flatMap((s) => s.cards.map((c) => c.id));
    if (view === 'list') return groupCards(cards, group, sort, statuses, d.me).flatMap((g) => g.cards.map((c) => c.id));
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
    if (!ids.length || !canEdit) return;
    // a picker opened while the last one still fades out would lose its focus to it and close: it waits that out
    const fading = document.querySelector('[role="dialog"][data-ending-style]');
    if (!fading) setPicking({ kind, ids });
    else
      setTimeout(() => {
        setPicking({ kind, ids });
      }, 300);
  };
  const bulk = (ids: string[], values: BulkValues) =>
    act('bulk', { issues: ids, values }, { shown: (x) => ({ ...x, issues: bulkShown(x.issues, ids, values, Date.now()) }) });
  // the card's agent mark: on to the viewer's agent, or off whichever agent has it
  const mine = myAgent(d);
  const assign = (card: DocketCard) =>
    bulk([card.id], { assignee: card.assignee?.kind === 'agent' ? null : { kind: 'agent', agent: mine } });
  // To do's hand-off: to the viewer's agent, out of Backlog into Ready so its run starts
  const handOffCard = (card: DocketCard) => {
    const values = handOff(card, d);
    return values && bulk([card.id], values);
  };
  const archive = async (ids: string[]) => {
    const what = ids.length === 1 ? 'this issue' : `these ${ids.length} issues`;
    const linear = d.board.linear.state !== 'off' ? '; Linear keeps its copy' : '';
    if (!(await confirm(`Archive ${what}? It leaves the board${linear}.`, { action: 'Archive', danger: true }))) return;
    if (await bulk(ids, { archive: true })) setSelected([]);
  };

  const keys = { shownOrder, focused, picked, anchor, select, pick, setSelected, setAnchor, setCreating, setCommanding, canEdit };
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
        if (e.shiftKey && k.canEdit) {
          if (here && !k.picked.includes(here)) k.select(here, false);
          k.setSelected((s) => (s.includes(next) ? s : [...s, next]));
          k.setAnchor(next);
        }
        focusCard(next);
      } else if (key === 'x' && here && k.canEdit) {
        e.preventDefault();
        k.select(here, e.shiftKey);
      } else if (e.key === 'Escape' && k.picked.length) {
        k.setSelected([]);
      } else if (key === 'c' && !e.shiftKey && k.canEdit) {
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
    onSelect: canEdit ? select : undefined,
    onMove: canEdit ? move : undefined,
    onOpen: setOpen,
    onAssign: canEdit && mine ? assign : undefined,
    onCreate: canEdit ? setCreating : undefined,
    onSwipe: canEdit
      ? (id) => {
          pick('status', [id]);
        }
      : undefined,
  };
  const closed = new Set(d.statuses.filter((s) => isClosedType(s.type)).map((s) => s.id));
  const waiting = d.issues.filter((c) => c.waitsOn === 'you').length;
  const working = d.issues.filter((c) => c.status === workingId).length;
  const sub = [
    plural(d.issues.filter((c) => !closed.has(c.status)).length, 'open issue'),
    working ? `${working} working` : '',
    waiting ? `${waiting} need${waiting === 1 ? 's' : ''} you` : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const pickedCards = picking ? d.issues.filter((c) => picking.ids.includes(c.id)) : [];
  const openSettings = () => {
    setSettings(true);
  };
  const openInbox = () => {
    setInboxOpen(true);
  };
  const team = d.board.kind === 'team';
  const openMembers = team
    ? () => {
        setMembers(true);
      }
    : undefined;
  const inboxLabel = unread ? `Inbox, ${unread} new` : 'Inbox';
  // the board's own actions in the shell's ••• menu too: an empty board has no row of tools
  useActions(
    useMemo(
      () => [
        {
          label: inboxLabel,
          icon: 'bell',
          onSelect: () => {
            setInboxOpen(true);
          },
        },
        ...(team
          ? [
              {
                label: 'Members',
                icon: 'user',
                onSelect: () => {
                  setMembers(true);
                },
              },
            ]
          : []),
        {
          label: 'Board settings',
          icon: 'sliders',
          onSelect: () => {
            setSettings(true);
          },
        },
      ],
      [inboxLabel, team],
    ),
  );
  const settingsButton = <Button label="Board settings" icon="sliders" iconOnly small onClick={openSettings} />;
  const inboxButton = (
    <Button label={inboxLabel} icon="bell" iconOnly small variant={unread ? 'primary' : 'default'} onClick={openInbox} />
  );
  const membersButton = openMembers && (
    <Button label={`Members, ${d.members.length}`} icon="user" iconOnly small onClick={openMembers} />
  );
  const newIssue = canEdit && d.issues.length > 0 && (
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
  );
  return (
    <div {...stylex.props(styles.page, picked.length > 0 && styles.selecting)}>
      <PageHead
        title={
          <BoardTitle
            all={all}
            current={d}
            onNew={(kind) => {
              setNewBoard(kind);
            }}
          />
        }
        sub={
          d.issues.length
            ? sub
            : d.board.kind === 'private'
              ? 'Your private board: only you see it'
              : d.board.description || undefined
        }
        // a phone's large title stands alone, as the hub's others do: its tools are the row under it and the ••• menu
        right={
          wide && (
            <span {...stylex.props(styles.head)}>
              {inboxButton}
              {membersButton}
              {newIssue}
            </span>
          )
        }
      />
      {!canEdit && (
        <Callout tone="info" icon="eye" title="You can read this board">
          You are a viewer here: you can comment and @mention, not change issues. Its owners can make you a member.
        </Callout>
      )}
      {d.board.linear.state === 'error' && (
        <Callout
          tone="bad"
          icon="alert"
          title="Linear is not syncing"
          action={canOwn ? <Button label="Settings" small onClick={openSettings} /> : undefined}
        >
          {d.board.linear.note}
        </Callout>
      )}
      {d.issues.length === 0 ? (
        <Welcome
          d={d}
          canEdit={canEdit}
          onCreate={() => {
            setCreating({});
          }}
          onMembers={openMembers}
          onSettings={openSettings}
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
                short={!wide}
                saved={views}
                value={viewId}
                changed={!sameFilters(filters, filtersOfView(viewId))}
                onRemove={async (id) => {
                  if (await act('delete-view', { board: key, view: id })) pickView(ALL_ISSUES);
                }}
                onPick={pickView}
                onUpdate={() => {
                  const own = viewOf(viewId);
                  return own && saveView(own.name, own.shared, own.id);
                }}
              />
            }
            layout={
              <Segments
                label="View"
                value={view}
                options={[
                  { value: 'todo', label: 'To do', icon: 'check' },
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
                small
                hint="Command bar (⌘K)"
                onClick={() => {
                  setCommanding(true);
                }}
              />
            }
            settings={settingsButton}
            tools={
              <>
                {inboxButton}
                {newIssue}
              </>
            }
            onMembers={openMembers}
            onSettings={openSettings}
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
          {view === 'todo' ? (
            <TodoView {...props} onHandOff={canEdit && mine ? handOffCard : undefined} />
          ) : view === 'list' ? (
            <ListView {...props} group={group} sort={sort} />
          ) : wide ? (
            <DeskBoard {...props} />
          ) : (
            <PhoneBoard {...props} column={column} onColumn={setColumn} />
          )}
        </>
      )}
      {all.others.length > 0 && <OtherBoards others={all.others} />}
      <IssuePanel
        d={d}
        issue={open}
        side={wide}
        act={act}
        onMove={move}
        onOpen={setOpen}
        onCreate={setCreating}
        onClose={() => {
          setOpen(null);
        }}
      />
      <CreateIssue
        d={d}
        all={all}
        open={creating !== null}
        preset={creating ?? {}}
        onClose={() => {
          setCreating(null);
        }}
        onCreated={created}
        onNewBoard={(kind) => {
          setCreating(null);
          setNewBoard(kind);
        }}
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
          all,
          canEdit,
          targets: d.issues.filter((c) => targetsOf(picked, focused()).includes(c.id)),
          views: viewList(views),
          layout: listOrBoard,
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
          onSettings: openSettings,
          onMembers: () => {
            setMembers(true);
          },
          onInbox: () => {
            setInboxOpen(true);
          },
          onBoard: (b) => {
            void navigate(`/docket/${b}`);
          },
          onSelectAll: () => {
            setSelected(shownOrder());
          },
        })}
      />
      <SaveView
        open={savingView}
        canShare={d.board.kind === 'team' && canEdit}
        onClose={() => {
          setSavingView(false);
        }}
        onSave={(name, shared) => saveView(name, shared)}
      />
      <SettingsSheet
        d={d}
        open={settings}
        onClose={() => {
          setSettings(false);
        }}
        act={act}
      />
      <MembersSheet
        d={d}
        open={members}
        onClose={() => {
          setMembers(false);
        }}
        act={act}
      />
      <InboxSheet
        open={inboxOpen}
        onClose={() => {
          setInboxOpen(false);
        }}
        onIssue={(ref) => {
          setInboxOpen(false);
          if (ref.split('-')[0] === key) setOpen(ref);
          else void navigate(`/docket/${ref}`);
        }}
        onBoard={(b) => {
          setInboxOpen(false);
          if (b === key) setMembers(true);
          else void navigate(`/docket/${b}`);
        }}
      />
      <NewBoard
        kind={newBoard}
        onClose={() => {
          setNewBoard(null);
        }}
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
  { value: 'yes', label: 'Assigned to an agent' },
  { value: 'no', label: 'Not to an agent' },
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
  tools,
  onMembers,
  onSettings,
  tail,
  onSave,
}: {
  d: DocketBoard;
  f: Filters;
  onChange: (f: Filters) => void;
  onSave?: () => void; // the filters differ from the view's: they can be kept as a view
  view: (typeof VIEWS)[number];
  group: GroupBy;
  sort: SortBy;
  onGroup: (g: GroupBy) => void;
  onSort: (s: SortBy) => void;
  views: ReactNode; // the saved views' menu
  layout: ReactNode; // board or list
  command: ReactNode;
  settings: ReactNode; // a desktop's board settings button
  tools: ReactNode; // a phone's inbox and new issue, at the row's end
  onMembers?: () => void; // a team board's people, from a phone's display sheet
  onSettings: () => void;
  tail: ReactNode; // what the view shows (canceled issues)
}) {
  const [searching, setSearching] = useState(false);
  const [displaying, setDisplaying] = useState(false);
  const agentLabel = AGENT_OPTIONS.find((o) => o.value === f.agent)?.label ?? 'Anyone';
  const waitsLabel = WAITS_OPTIONS.find((o) => o.value === f.waits)?.label ?? 'Anyone';
  const who = d.assignable.find((a) => actorKey(a.assignee) === f.assignee);
  const wide = useWide();
  const on = filtersOn(f);
  const assigneeLabel =
    f.assignee === 'none'
      ? 'No assignee'
      : f.assignee === 'mine'
        ? 'Mine'
        : who
          ? assigneeName(who.assignee, who.name, d.me)
          : 'Assignee';
  const filters = (
    <div {...stylex.props(styles.bar)}>
      <PickMenu
        label={assigneeLabel}
        icon="user"
        value={f.assignee}
        options={[
          { value: '', label: 'Anyone' },
          { value: 'mine', label: 'Me and my agents' },
          ...d.assignable.map((a) => ({ value: actorKey(a.assignee), label: assigneeName(a.assignee, a.name, d.me) })),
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
  // from the display sheet, which steps aside for the sheet it opens
  const fromSheet = (open: () => void) => () => {
    setDisplaying(false);
    open();
  };
  // a phone's one row, as Linear's: the view, then search, display, the inbox and a new issue; the issues start right
  // under it
  return (
    <div {...stylex.props(styles.filterBar)}>
      <div {...stylex.props(styles.phoneBar)}>
        <span {...stylex.props(styles.views)}>{views}</span>
        <span {...stylex.props(styles.tools)}>
          <Button
            label="Search issues"
            icon="search"
            iconOnly
            small
            variant={searching || f.q ? 'primary' : 'default'}
            onClick={() => {
              setSearching((s) => !s || !!f.q);
            }}
          />
          <Button
            label={on ? `Display, ${on} filter${on === 1 ? '' : 's'} on` : 'Display'}
            icon="filter"
            iconOnly
            small
            variant={on ? 'primary' : 'default'}
            onClick={() => {
              setDisplaying(true);
            }}
          />
          {tools}
        </span>
      </div>
      {(searching || !!f.q) && <AutoFocus>{search}</AutoFocus>}
      <Sheet open={displaying} onOpenChange={setDisplaying} label="Display" snapPoints={[0.75, 1]}>
        <div {...stylex.props(styles.display)}>
          {layout}
          <Section title="Filters">{filters}</Section>
          <LinkList
            label="Board"
            rows={[
              ...(onMembers
                ? [
                    {
                      to: '',
                      id: 'members',
                      onPress: fromSheet(onMembers),
                      title: 'Members',
                      icon: <Icon name="user" />,
                      tile: true,
                    },
                  ]
                : []),
              {
                to: '',
                id: 'settings',
                onPress: fromSheet(onSettings),
                title: 'Board settings',
                icon: <Icon name="sliders" />,
                tile: true,
              },
            ]}
          />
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

/** An empty board, as the hub says nothing is here: one line, New issue, and the board's people or Linear as the quiet
 * other ways in. A viewer is told whom to ask. */
function Welcome({
  d,
  canEdit,
  onCreate,
  onMembers,
  onSettings,
}: {
  d: DocketBoard;
  canEdit: boolean;
  onCreate: () => void;
  onMembers?: () => void;
  onSettings: () => void;
}) {
  const owner = d.board.role === 'owner';
  return (
    <section aria-label="An empty board">
      <EmptyCard
        icon="board"
        title="No issues yet"
        text={canEdit ? 'Issues you, your people and your agents add show here.' : 'Issues show here once its members add them.'}
        action={
          (canEdit || owner) && (
            <>
              {canEdit && <Button label="New issue" icon="plus" variant="primary" small onClick={onCreate} />}
              {owner && onMembers && <Button label="Add people" icon="agents" small onClick={onMembers} />}
              {owner && (
                <Button
                  label={d.board.linear.state !== 'off' ? 'Linear settings' : 'Connect Linear'}
                  variant="quiet"
                  small
                  onClick={onSettings}
                />
              )}
            </>
          )
        }
      />
    </section>
  );
}
