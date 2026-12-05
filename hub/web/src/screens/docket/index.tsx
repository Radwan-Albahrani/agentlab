import * as stylex from '@stylexjs/stylex';
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useDeferredValue,
  useState,
  type ReactNode,
} from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { ApiError } from '../../api/client';
import {
  useDocketAct,
  useDocketBoard,
  useDocketBoards,
  useDocketInbox,
  useDocketSearch,
  usePrefetchBoard,
} from '../../api/docket';
import type { DocketActor, DocketBoard, DocketBoards, DocketBoardSummary, DocketCard } from '../../api/types';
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
  resyncLine,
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
import { agentRunning, handOff, handOffAll, todoSections } from '../../lib/todo';
import { useFeedback } from '../../lib/feedback';
import { plural } from '../../lib/format';
import { useEvent } from '../../lib/useEvent';
import { useWide } from '../../lib/useMedia';
import { useNow } from '../../lib/useNow';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { Button, Pressable } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { Segments, Switch } from '../../ui/controls';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { SearchInput } from '../../ui/inputs';
import { PickMenu } from '../../ui/Menu';
import { captureFlip, PulseDot } from '../../ui/motion';
import { Callout, Empty, EmptyCard, Loading, PageHead, Section } from '../../ui/page';
import { ToggleChip } from '../../ui/PickList';
import { Setting, Settings } from '../../ui/Settings';
import { Chip } from '../../ui/status';
import { revealRow } from '../../ui/VirtualRows';
import { DeskBoard, PhoneBoard, type BoardProps } from './BoardView';
import { BoardTitle, NewBoard, NoBoards, OtherBoards } from './Boards';
import { BulkBar, BulkPicker, MoveIssues, moveTargets, type PickKind } from './Bulk';
import { CommandBar, commands, scopeOf } from './CommandBar';
import type { IssuePreset } from './CreateIssue';
import { InboxSheet } from './Inbox';
import { ImportLinear } from './ImportLinear';
import { ListView } from './ListView';
import { TodoView } from './TodoView';
import { CARD_PROPS, keepBoard, lastBoard, useDisplay, usePref, type CardProp, type Display } from './prefs';
import { SettingsSheet, type SettingsPage } from './SettingsSheet';
import { Shortcuts } from './Shortcuts';
import { SaveView, ViewMenu, viewList } from './Views';

// the issue and create sheets (with the editor and Markdown) load beside the board, so its first paint doesn't wait
const IssuePanel = lazy(() => import('./IssuePanel').then((m) => ({ default: m.IssuePanel })));
const CreateIssue = lazy(() => import('./CreateIssue').then((m) => ({ default: m.CreateIssue })));

const styles = stylex.create({
  page: { display: 'grid', gap: space.xl, minWidth: 0 },
  // room under the last row for the floating bar of the selected issues
  selecting: { paddingBlockEnd: 72 },
  bar: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  filterBar: { display: 'grid', gap: space.sm, minWidth: 0 },
  // one row: the views, then round tools at its end
  phoneBar: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 },
  // the views give way (scrolling, or the name's ellipsis) before the circles do
  views: { display: 'flex', alignItems: 'center', gap: space.xxs, flexGrow: 1, minWidth: 0 },
  tools: { display: 'flex', alignItems: 'center', gap: space.xxs, flexShrink: 0 },
  head: { display: 'flex', alignItems: 'center', gap: space.md, flexGrow: 1, minWidth: 0 },
  grow: { flexGrow: 1 },
  // a phone's line under the large title: the board's kind, then its numbers
  subLine: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm },
  stats: {
    display: 'inline-flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.xs,
    fontSize: text.sm,
    color: colors.muted,
    fontVariantNumeric: 'tabular-nums',
  },
  stat: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    paddingInline: space.xs,
    marginInline: `calc(-1 * ${space.xs})`,
    borderRadius: radius.sm,
    color: { default: colors.info, ':hover': colors.fg },
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
  },
  statOn: { backgroundColor: colors.infoSoft },
  faint: { color: colors.faint },
  needs: { color: colors.warn, fontWeight: 600 },
  display: { display: 'grid', gap: space.huge, paddingBlockEnd: space.lg },
  props: { display: 'flex', flexWrap: 'wrap', gap: space.xs, margin: 0, padding: 0, borderWidth: 0, minWidth: 0 },
  legend: { padding: 0, marginBlockEnd: space.sm, fontSize: text.sm, fontWeight: 600, color: colors.muted },
});

/** Where the address points: a board (its key) and maybe an issue in it (/docket/ENG-12, or a push's ?issue=). */
function target(
  path: string,
  search: URLSearchParams,
  boards: { boards: { key: string }[] },
): { board: string; issue: string | null } {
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
  // the board the address (or the last visit) names is read alongside the list of boards, not after it
  usePrefetchBoard(target(path, search, { boards: [{ key: lastBoard() }] }).board);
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

// the views draw again only when what they show changes: opening an issue or a sheet leaves a long board be
const Todo = memo(TodoView);
const List = memo(ListView);
const Desk = memo(DeskBoard);
const Phone = memo(PhoneBoard);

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

// when an Undo runs out
const undoUntil = (ms: number) => Date.now() + ms;
// a dialog still fading out after a pick does not hold the keys back
const dialogOpen = () => !!document.querySelector('[role="dialog"][data-open]:not([data-ending-style])');

// Linear's keys for a property of the selected issues, or the focused one (M, v1's move, is S)
const KEY_PICKS: Partial<Record<string, PickKind>> = { s: 'status', m: 'status', p: 'priority', a: 'assignee', l: 'labels' };

function DocketView({ d, all, issue, inbox }: { d: DocketBoard; all: DocketBoards; issue: string | null; inbox: boolean }) {
  const wide = useWide();
  // the past week Done and To do show; cards and rows keep their own times (useNowFor), so a tick draws none of them
  const now = useNow(600_000);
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
  // the issues follow a change in the background: the switch or segment that made it moves first
  const shownView = useDeferredValue(view);
  const shownGroup = useDeferredValue(group);
  const shownSort = useDeferredValue(sort);
  const shownCanceled = useDeferredValue(canceled);
  const ordered = useMemo(() => orderStatuses(d.statuses), [d.statuses]);
  // Done shows as a column; Canceled only when asked for
  const statuses = useMemo(
    () => ordered.filter((s) => s.type !== 'canceled' || shownCanceled === 'show'),
    [ordered, shownCanceled],
  );
  const workingId = ordered.find((s) => s.role === 'working')?.id ?? '';
  const [column, setColumn] = useState<string>(() =>
    d.issues.some((c) => c.status === workingId)
      ? workingId
      : (ordered.find((s) => s.role === 'ready')?.id ?? ordered[0]?.id ?? ''),
  );
  // the view picked (Assigned to me, the person's first, All or a saved one) sets the filters; the filters change on
  // top of it
  const views = d.views;
  const [viewId, setViewId] = usePref(
    `saved-view.${key}`,
    useMemo(() => viewList(views).map((v) => v.id), [views]),
    MY_ISSUES,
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
  const [helping, setHelping] = useState(false);
  const [creating, setCreating] = useState<IssuePreset | null>(null);
  // the settings sheet, open at a page (Members from an invitation or Add people)
  const [settings, setSettings] = useState<SettingsPage | 'open' | null>(null);
  const [newBoard, setNewBoard] = useState<'team' | 'private' | null>(null);
  const [display, setDisplay] = useDisplay();
  // the sheets of the toolbar's Filter and Display (a phone's one sheet holds both); the sheet keeps whether it is
  // open, so opening it draws the sheet alone and not the whole board
  const [optionsSheet] = useState(() => new OptionsOpener());
  const setOptions = useCallback(
    (part: OptionsPart | null) => {
      optionsSheet.show(part);
    },
    [optionsSheet],
  );
  const failed = useMemo(() => new Set(d.jobs.filter((j) => j.job.state === 'failed').map((j) => j.issue)), [d.jobs]);
  // the agents stat narrows the board to the issues agents run right now
  const [runningOnly, setRunningOnly] = useState(false);
  const running = useMemo(() => {
    const byId = new Map(d.statuses.map((s) => [s.id, s]));
    const failedJob = { title: '', failedReason: null, state: 'failed' as const };
    return new Set(
      d.issues.filter((c) => agentRunning(c, byId.get(c.status), failed.has(c.id) ? failedJob : undefined)).map((c) => c.id),
    );
  }, [d.issues, d.statuses, failed]);
  const shownFilters = useDeferredValue(filters);
  const shownRunning = useDeferredValue(runningOnly);
  const shownDisplay = useDeferredValue(display);
  const shownStatuses = useMemo(() => new Set(statuses.map((s) => s.id)), [statuses]);
  // the words in descriptions and comments, asked of Docket once typing pauses; the found ones join the title matches
  const words = shownFilters.q.trim().toLowerCase();
  const asked = useDebounced(words, 250);
  const searched = useDocketSearch(d.board.id, asked).data?.ids;
  const found = useMemo(() => new Set(asked === words ? searched : []), [searched, asked, words]);
  const cards = useMemo(
    () =>
      d.issues.filter(
        (c) => shownStatuses.has(c.status) && matches(c, shownFilters, d.me, found) && (!shownRunning || running.has(c.id)),
      ),
    [d.issues, shownStatuses, shownFilters, d.me, shownRunning, running, found],
  );
  // canceled issues the display hides, for the board's foot
  const hiddenCanceled = useMemo(
    () => d.issues.filter((c) => !shownStatuses.has(c.status) && matches(c, shownFilters, d.me, found)).length,
    [d.issues, shownStatuses, shownFilters, d.me, found],
  );
  const filtered = filtersOn(shownFilters) > 0 || !!shownFilters.q.trim() || shownRunning;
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
      undoUntil(5000),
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
    if (shownView === 'todo') return todoSections(cards, d.statuses, d.me, failed, now).flatMap((s) => s.cards.map((c) => c.id));
    if (shownView === 'list')
      return groupCards(cards, shownGroup, shownSort, statuses, d.me).flatMap((g) => g.cards.map((c) => c.id));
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
  const picked = useMemo(() => selected.filter((id) => shownIds.has(id)), [selected, shownIds]);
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
  const bulk = (ids: string[], values: BulkValues, quiet = false) => {
    // a new status moves the cards: they slide there
    if (values.status) captureFlip();
    return act(
      'bulk',
      { issues: ids, values },
      { shown: (x) => ({ ...x, issues: bulkShown(x.issues, ids, values, Date.now()) }), quiet },
    );
  };
  // the card's agent mark: on to the viewer's agent, or off whichever agent has it
  const mine = myAgent(d);
  const assign = (card: DocketCard) =>
    bulk([card.id], { assignee: card.assignee?.kind === 'agent' ? null : { kind: 'agent', agent: mine } });
  // To do's hand-off: to the viewer's agent, out of Backlog into Ready so its run starts
  const handOffCard = (card: DocketCard) => {
    const values = handOff(card, d);
    return values && bulk([card.id], values);
  };
  // several at once to the viewer's agent, the ones in Backlog on into Ready
  const handOffMany = (ids: string[]) =>
    Promise.all(
      handOffAll(
        d.issues.filter((c) => ids.includes(c.id)),
        d,
      ).map((g) => bulk(g.ids, g.values)),
    );
  // I: assigned to the viewer, or off them when they all are already
  const assignMe = (ids: string[]) => {
    const me: DocketActor = { kind: 'person', email: d.me.email };
    const allMine = ids.every((id) => actorKey(d.issues.find((c) => c.id === id)?.assignee ?? null) === actorKey(me));
    return bulk(ids, { assignee: allMine ? null : me });
  };
  const [moving, setMoving] = useState<{ ids: string[]; to: DocketBoardSummary } | null>(null);
  // what Cmd+K acts on: the selection, else the issue under the cursor when it opened, else the open one
  const [cursorIssue, setCursorIssue] = useState<string | null>(null);
  const targets = commanding ? d.issues.filter((c) => targetsOf(picked, cursorIssue ?? open).includes(c.id)) : [];
  const command = (here: string | null) => {
    setCursorIssue(here);
    setCommanding(true);
  };
  const archive = async (ids: string[]) => {
    const what = ids.length === 1 ? 'this issue' : `these ${ids.length} issues`;
    const linear = d.board.linear.state !== 'off' ? '; Linear keeps its copy' : '';
    if (!(await confirm(`Archive ${what}? It leaves the board${linear}.`, { action: 'Archive', danger: true }))) return;
    if (!(await bulk(ids, { archive: true }, true))) return;
    setSelected([]);
    const n = ids.length === 1 ? '' : ` ${ids.length} issues`;
    undoable(
      `Archived${n}.`,
      Date.now() + 6000,
      async () => {
        for (const id of ids) await act('unarchive-issue', { issue: id }, { quiet: true, rethrow: true });
        return `Unarchived${n}.`;
      },
      'Undo for',
    );
  };

  const keys = {
    shownOrder,
    focused,
    picked,
    anchor,
    select,
    pick,
    assignMe,
    setSelected,
    setAnchor,
    setCreating,
    setHelping,
    command,
    canEdit,
  };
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
    // the issue under the pointer, which the property keys change when none is focused
    let hovered: string | null = null;
    const onHover = (e: MouseEvent) => {
      hovered = ((e.target as Element | null)?.closest('[data-card]') as HTMLElement | null)?.dataset.card ?? null;
    };
    const hoveredCard = () => (hovered && document.querySelector(`[data-card="${hovered}"]`) ? hovered : null);
    // Cmd+K is Docket's command bar here, before the hub's own search hears it; Cmd+A selects every issue shown
    const onCommand = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || dialogOpen()) return;
      const key = e.key.toLowerCase();
      if (key === 'k') {
        e.preventDefault();
        e.stopImmediatePropagation();
        latest.current.command(latest.current.focused() ?? hoveredCard());
      } else if (key === 'a' && !e.shiftKey && !typing(e.target) && latest.current.canEdit) {
        e.preventDefault();
        latest.current.setSelected(latest.current.shownOrder());
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen()) return;
      const k = latest.current;
      const here = k.focused() ?? hoveredCard();
      const key = e.key.toLowerCase();
      const targets = targetsOf(k.picked, here);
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
      } else if (e.key === '?') {
        e.preventDefault();
        k.setHelping(true);
      } else if (key === 'c' && !e.shiftKey && k.canEdit) {
        e.preventDefault();
        k.setCreating({});
      } else if (e.shiftKey && (key === 'p' || key === 'e')) {
        if (!targets.length) return;
        e.preventDefault();
        k.pick(key === 'p' ? 'project' : 'estimate', targets);
      } else if (key === 'i' && !e.shiftKey && targets.length && k.canEdit) {
        e.preventDefault();
        void k.assignMe(targets);
      } else if (key in KEY_PICKS && !e.shiftKey) {
        const kind = KEY_PICKS[key];
        if (kind && targets.length) {
          e.preventDefault();
          k.pick(kind, targets);
        }
      }
    };
    window.addEventListener('keydown', onCommand, true);
    window.addEventListener('keydown', onKey);
    window.addEventListener('mouseover', onHover);
    return () => {
      window.removeEventListener('keydown', onCommand, true);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mouseover', onHover);
    };
  }, [latest]);

  // the rows' handlers keep their identity across renders, so a poll or a fold redraws only the rows that changed
  const onSelect = useEvent(select);
  const onMove = useEvent(move);
  const onOpen = useEvent(setOpen);
  const onAssign = useEvent(assign);
  const onSwipe = useEvent((id: string) => {
    pick('status', [id]);
  });
  const onHandOff = useEvent(handOffCard);
  const onStatus = useEvent((c: DocketCard, s: string) => bulk([c.id], { status: s }));
  const onDisplay = useEvent(setDisplay);
  const onShowOptions = useEvent(() => {
    setOptions('display');
  });
  const props: BoardProps = {
    d,
    cards,
    statuses,
    now,
    filtered,
    selected: picked,
    onSelect: canEdit ? onSelect : undefined,
    onMove: canEdit ? onMove : undefined,
    onStatus: canEdit ? onStatus : undefined,
    onOpen,
    onAssign: canEdit && mine ? onAssign : undefined,
    onCreate: canEdit ? setCreating : undefined,
    onSwipe: canEdit ? onSwipe : undefined,
    display: shownDisplay,
    onDisplay,
    hidden: hiddenCanceled,
    onShowOptions,
  };
  const pickedCards = picking ? d.issues.filter((c) => picking.ids.includes(c.id)) : [];
  const openSettings = () => {
    setSettings('open');
  };
  const openInbox = () => {
    setInboxOpen(true);
  };
  const team = d.board.kind === 'team';
  const openMembers = team
    ? () => {
        setSettings('members');
      }
    : undefined;
  const inboxLabel = unread ? `Inbox, ${unread} new` : 'Inbox';
  // the board's own actions in the shell's ••• menu: settings, its people and the command bar live there, and the
  // inbox too, as an empty board has no row of tools
  useActions(
    useMemo(
      () => [
        {
          label: 'Board settings',
          icon: 'sliders',
          onSelect: () => {
            setSettings('open');
          },
        },
        ...(team
          ? [
              {
                label: 'Members',
                icon: 'user',
                onSelect: () => {
                  setSettings('members');
                },
              },
            ]
          : []),
        {
          label: inboxLabel,
          icon: 'bell',
          onSelect: () => {
            setInboxOpen(true);
          },
        },
        {
          label: 'Command bar',
          icon: 'search',
          onSelect: () => {
            setCommanding(true);
          },
        },
      ],
      [inboxLabel, team, setSettings, setInboxOpen, setCommanding],
    ),
  );
  const inboxButton = (
    <Button label={inboxLabel} icon="bell" iconOnly small variant={unread ? 'primary' : 'default'} onClick={openInbox} />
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
  const kindChip = <KindChip d={d} onMembers={openMembers} />;
  const stats = d.issues.length > 0 && (
    <BoardStats
      d={d}
      running={running.size}
      on={runningOnly}
      onRunning={() => {
        setRunningOnly((on) => !on);
      }}
    />
  );
  const viewChanged = !sameFilters(filters, filtersOfView(viewId));
  const nothingMine =
    viewId === MY_ISSUES && sameFilters(shownFilters, MINE) && !shownRunning && cards.length === 0 && shownView !== 'todo';
  return (
    <div {...stylex.props(styles.page, picked.length > 0 && styles.selecting)}>
      <PageHead
        compact={wide}
        title={
          <BoardTitle
            all={all}
            current={d}
            onNew={(kind) => {
              setNewBoard(kind);
            }}
          />
        }
        // a desktop's one row: the name, its kind and counts, then the inbox and New issue; a phone's large title
        // stands alone, as the hub's others do, its tools the row under it and the ••• menu
        sub={
          wide ? undefined : d.issues.length ? (
            <span {...stylex.props(styles.subLine)}>
              {kindChip}
              {stats}
            </span>
          ) : (
            <span {...stylex.props(styles.subLine)}>
              {kindChip}
              {d.board.description}
            </span>
          )
        }
        right={
          wide && (
            <span {...stylex.props(styles.head)}>
              {kindChip}
              {stats}
              <span {...stylex.props(styles.grow)} />
              {inboxButton}
              {newIssue}
            </span>
          )
        }
        beside={wide}
      />
      {!canEdit && (
        <Callout tone="info" icon="eye" title="You can read this board">
          You can comment and @mention here. An owner can make you a member.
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
          canEdit={canEdit}
          onCreate={() => {
            setCreating({});
          }}
          onMembers={canOwn ? openMembers : undefined}
        />
      ) : (
        <>
          <Toolbar
            f={filters}
            onChange={setFilters}
            filtersShown={filtersOn(filters) + (runningOnly ? 1 : 0)}
            views={
              <ViewMenu
                tabs={wide}
                saved={views}
                value={viewId}
                changed={viewChanged}
                onRemove={async (id) => {
                  if (await act('delete-view', { board: key, view: id })) pickView(MY_ISSUES);
                }}
                onPick={(id) => {
                  setRunningOnly(false);
                  pickView(id);
                }}
                onUpdate={() => {
                  const own = viewOf(viewId);
                  return own && saveView(own.name, own.shared, own.id);
                }}
              />
            }
            layout={
              <Segments
                label="Layout"
                value={view}
                options={[
                  { value: 'todo', label: 'To do', icon: 'check' },
                  { value: 'board', label: 'Board', icon: 'board' },
                  { value: 'list', label: 'List', icon: 'rows' },
                ]}
                onChange={setView}
              />
            }
            onOptions={setOptions}
            tools={
              <>
                {inboxButton}
                {newIssue}
              </>
            }
          />
          {nothingMine ? (
            <EmptyCard
              icon="user"
              title="Nothing assigned to you"
              text="Issues on you or your agents show here."
              action={
                <Button
                  label="Show all issues"
                  small
                  onClick={() => {
                    pickView(ALL_ISSUES);
                  }}
                />
              }
            />
          ) : shownView === 'todo' ? (
            <Todo {...props} act={act} onHandOff={canEdit && mine ? onHandOff : undefined} />
          ) : shownView === 'list' ? (
            <List {...props} group={shownGroup} sort={shownSort} />
          ) : wide ? (
            <Desk {...props} />
          ) : (
            <Phone {...props} column={column} onColumn={setColumn} />
          )}
          <ViewOptions
            d={d}
            opener={optionsSheet}
            f={filters}
            onChange={(f) => {
              setFilters(f);
            }}
            running={runningOnly}
            onRunning={setRunningOnly}
            onSave={
              filtered && viewChanged
                ? () => {
                    setOptions(null);
                    setSavingView(true);
                  }
                : undefined
            }
            layout={
              <Segments
                label="Layout"
                value={view}
                options={[
                  { value: 'todo', label: 'To do', icon: 'check' },
                  { value: 'board', label: 'Board', icon: 'board' },
                  { value: 'list', label: 'List', icon: 'rows' },
                ]}
                onChange={setView}
              />
            }
            view={view}
            group={group}
            sort={sort}
            onGroup={setGroup}
            onSort={setSort}
            canceled={canceled === 'show'}
            onCanceled={(show) => {
              setCanceled(show ? 'show' : 'hide');
            }}
            display={display}
            onDisplay={setDisplay}
          />
        </>
      )}
      {all.others.length > 0 && <OtherBoards others={all.others} />}
      <Suspense>
        <IssuePanel
          d={d}
          issue={open}
          side={wide}
          act={act}
          boards={all.boards}
          onMove={(id, to, before) => {
            captureFlip();
            return move(id, to, before);
          }}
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
      </Suspense>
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
        boards={all.boards}
        onHandOff={mine ? () => picking && handOffMany(picking.ids) : undefined}
        onMove={(to) => {
          if (picking) setMoving({ ids: picking.ids, to });
        }}
      />
      <MoveIssues
        d={d}
        cards={moving ? d.issues.filter((c) => moving.ids.includes(c.id)) : []}
        to={moving?.to ?? null}
        onDone={(moved) => {
          setMoving(null);
          if (moved) setSelected([]);
        }}
      />
      <BulkBar
        count={canEdit ? picked.length : 0}
        onPick={(kind) => {
          pick(kind, picked);
        }}
        onClear={() => {
          setSelected([]);
        }}
        onHandOff={mine ? () => handOffMany(picked) : undefined}
        onArchive={() => archive(picked)}
        canMove={moveTargets(all.boards, d.board.key).length > 0}
      />
      <CommandBar
        open={commanding}
        onOpenChange={(o) => {
          setCommanding(o);
          if (!o) setCursorIssue(null);
        }}
        scope={canEdit ? scopeOf(targets) : undefined}
        list={commands({
          d,
          all,
          canEdit,
          targets,
          views: viewList(views),
          layout: listOrBoard,
          onPick: (kind) => {
            pick(
              kind,
              targets.map((c) => c.id),
            );
          },
          onBulk: (values) =>
            bulk(
              targets.map((c) => c.id),
              values,
            ),
          onHandOff: mine ? () => handOffMany(targets.map((c) => c.id)) : undefined,
          onArchive: () => archive(targets.map((c) => c.id)),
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
            setSettings('members');
          },
          onInbox: () => {
            setInboxOpen(true);
          },
          onShortcuts: () => {
            setHelping(true);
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
        open={settings !== null}
        page={settings === 'open' || settings === null ? undefined : settings}
        onClose={() => {
          setSettings(null);
        }}
        act={act}
      />
      <Shortcuts
        open={helping}
        onClose={() => {
          setHelping(false);
        }}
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
          if (b === key) setSettings('members');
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

/** `value` once it has held still for `ms`. */
function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => {
      setSettled(value);
    }, ms);
    return () => {
      clearTimeout(t);
    };
  }, [value, ms]);
  return settled;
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
const PROP_LABEL: Record<CardProp, string> = {
  priority: 'Priority',
  estimate: 'Estimate',
  labels: 'Labels',
  pr: 'Pull request',
  comments: 'Comments',
  subs: 'Sub-issues',
  due: 'Due date',
  created: 'Created',
};

type OptionsPart = 'filter' | 'display';
/** Opens (a part) or closes the options sheet from outside it; the sheet attaches its own state. */
class OptionsOpener {
  private set: (part: OptionsPart | null) => void = () => undefined;
  attach(set: (part: OptionsPart | null) => void) {
    this.set = set;
  }
  show(part: OptionsPart | null) {
    this.set(part);
  }
}

/** The board's one row of tools: the views (a desktop's tabs, a phone's menu), then the layout, search, Filter and
 * Display, as Linear's; a phone's Filter holds Display too, and its row ends with the inbox and New issue. Search
 * opens a field under the row. */
function Toolbar({
  f,
  onChange,
  filtersShown,
  views,
  layout,
  onOptions,
  tools,
}: {
  f: Filters;
  onChange: (f: Filters) => void;
  filtersShown: number;
  views: ReactNode;
  layout: ReactNode; // To do, board or list
  onOptions: (part: OptionsPart) => void;
  tools: ReactNode; // a phone's inbox and new issue, at the row's end
}) {
  const wide = useWide();
  const [searching, setSearching] = useState(false);
  // "/" searches the board's issues, before the hub's own search hears it
  useEffect(() => {
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || dialogOpen()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setSearching(true);
      document.querySelector<HTMLInputElement>('[data-docket-search] input')?.focus();
    };
    window.addEventListener('keydown', onSlash, true);
    return () => {
      window.removeEventListener('keydown', onSlash, true);
    };
  }, []);
  const search = (
    <SearchInput
      value={f.q}
      onChange={(q) => {
        onChange({ ...f, q });
      }}
      label="Search issues"
    />
  );
  return (
    <div {...stylex.props(styles.filterBar)}>
      <div {...stylex.props(styles.phoneBar)}>
        <span {...stylex.props(styles.views)}>{views}</span>
        <span {...stylex.props(styles.tools)}>
          {wide && layout}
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
            label={filtersShown ? `Filter, ${filtersShown} on` : 'Filter'}
            icon="filter"
            iconOnly
            small
            variant={filtersShown ? 'primary' : 'default'}
            onClick={() => {
              onOptions('filter');
            }}
          />
          {wide ? (
            <Button
              label="Display"
              icon="sliders"
              iconOnly
              small
              onClick={() => {
                onOptions('display');
              }}
            />
          ) : (
            tools
          )}
        </span>
      </div>
      {(searching || !!f.q) && <AutoFocus>{search}</AutoFocus>}
    </div>
  );
}

/** Filter and Display in a sheet: who and what the board shows, then how (grouping and order for the list, canceled
 * issues, empty columns, Done's window and what the cards show). A phone's holds both, its layout first. */
function ViewOptions({
  d,
  opener,
  f,
  onChange,
  running,
  onRunning,
  onSave,
  layout,
  view,
  group,
  sort,
  onGroup,
  onSort,
  canceled,
  onCanceled,
  display,
  onDisplay,
}: {
  d: DocketBoard;
  opener: OptionsOpener;
  f: Filters;
  onChange: (f: Filters) => void;
  running: boolean; // only the issues agents run now
  onRunning: (on: boolean) => void;
  onSave?: () => void; // the filters differ from the view's: they can be kept as a view
  layout: ReactNode;
  view: (typeof VIEWS)[number];
  group: GroupBy;
  sort: SortBy;
  onGroup: (g: GroupBy) => void;
  onSort: (s: SortBy) => void;
  canceled: boolean;
  onCanceled: (show: boolean) => void;
  display: Display;
  onDisplay: (change: Partial<Display>) => void;
}) {
  const wide = useWide();
  const [asked, setAsked] = useState<OptionsPart | null>(null);
  useLayoutEffect(() => {
    opener.attach(setAsked);
  }, [opener]);
  const part = wide ? asked : asked && 'both';
  const onClose = () => {
    setAsked(null);
  };
  // the last part stays drawn while the sheet closes
  const [last, setLast] = useState(part);
  if (part && part !== last) setLast(part);
  const shown = part ?? last;
  const agentLabel = AGENT_OPTIONS.find((o) => o.value === f.agent)?.label ?? 'Anyone';
  const waitsLabel = WAITS_OPTIONS.find((o) => o.value === f.waits)?.label ?? 'Anyone';
  const who = d.assignable.find((a) => actorKey(a.assignee) === f.assignee);
  const assigneeLabel =
    f.assignee === 'none'
      ? 'No assignee'
      : f.assignee === 'mine'
        ? 'Mine'
        : who
          ? assigneeName(who.assignee, who.name, d.me)
          : 'Assignee';
  // a part under its own heading only when the sheet holds both: alone, the sheet's title names it
  const titled = (title: string, children: ReactNode, right?: ReactNode) =>
    shown === 'both' ? (
      <Section title={title} right={right}>
        {children}
      </Section>
    ) : (
      children
    );
  const clear = (filtersOn(f) > 0 || !!f.q || running) && (
    <Button
      label="Clear"
      variant="quiet"
      small
      onClick={() => {
        onChange(NO_FILTERS);
        onRunning(false);
      }}
    />
  );
  // alone in its sheet, Clear sits with Save as a view; under the Filter heading, beside it
  const saveRow = (!!onSave || (shown !== 'both' && clear)) && (
    <div {...stylex.props(styles.bar)}>
      {onSave && <Button label="Save as a view" icon="plus" small onClick={onSave} />}
      {shown !== 'both' && clear}
    </div>
  );
  const filters = titled(
    'Filter',
    <>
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
      </div>
      <Settings>
        <Setting label="Agents running now" help="Only the issues an agent is working on." flush="end">
          <Switch
            on={running}
            label="Agents running now"
            onToggle={() => {
              onRunning(!running);
            }}
          />
        </Setting>
      </Settings>
      {saveRow}
    </>,
    clear,
  );
  const board = view === 'board';
  const displayPart = titled(
    'Display',
    <>
      {shown === 'both' && layout}
      <Settings>
        {view === 'list' && (
          <>
            <Setting label="Grouping" flush="end">
              <PickMenu
                label={GROUP_LABEL[group]}
                icon="layers"
                value={group}
                options={GROUPS.map((g) => ({ value: g, label: GROUP_LABEL[g] }))}
                onChange={onGroup}
              />
            </Setting>
            <Setting label="Ordering" flush="end">
              <PickMenu
                label={SORT_LABEL[sort]}
                icon="sort"
                value={sort}
                options={SORTS.map((s) => ({ value: s, label: SORT_LABEL[s] }))}
                onChange={onSort}
              />
            </Setting>
          </>
        )}
        {board && (
          <>
            <Setting label="Empty columns" help="Off: they wait in Hidden columns." flush="end">
              <Switch
                on={display.empty}
                label="Show empty columns"
                onToggle={() => {
                  onDisplay({ empty: !display.empty });
                }}
              />
            </Setting>
            <Setting label="Done" flush="below">
              <Segments
                label="Done shows"
                value={display.done}
                options={[
                  { value: 'week', label: 'Past week' },
                  { value: 'all', label: 'All' },
                ]}
                onChange={(done) => {
                  onDisplay({ done });
                }}
              />
            </Setting>
          </>
        )}
        {d.statuses.some((s) => s.type === 'canceled') && (
          <Setting label="Canceled issues" help="Issues closed without being done." flush="end">
            <Switch
              on={canceled}
              label="Show canceled"
              onToggle={() => {
                onCanceled(!canceled);
              }}
            />
          </Setting>
        )}
      </Settings>
      {view !== 'todo' && (
        <fieldset aria-label="On cards" {...stylex.props(styles.props)}>
          <legend {...stylex.props(styles.legend)}>On cards</legend>
          {CARD_PROPS.map((p) => (
            <ToggleChip
              key={p}
              on={display.props.includes(p)}
              onToggle={(on) => {
                onDisplay({ props: on ? [...display.props, p] : display.props.filter((x) => x !== p) });
              }}
            >
              {PROP_LABEL[p]}
            </ToggleChip>
          ))}
        </fieldset>
      )}
    </>,
  );
  return (
    <Sheet
      open={part !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={shown === 'filter' ? 'Filter' : shown === 'display' ? 'Display' : 'Filter and display'}
      side={wide}
      snapPoints={wide ? [1] : [0.75, 1]}
    >
      <div {...stylex.props(styles.display)}>
        {shown !== 'display' && filters}
        {shown !== 'filter' && displayPart}
      </div>
    </Sheet>
  );
}

/** Puts the cursor in the field inside it as it appears (a search opened from its button). */
function AutoFocus({ children }: { children: ReactNode }) {
  const focus = useCallback((el: HTMLDivElement | null) => {
    el?.querySelector('input')?.focus();
  }, []);
  return (
    <div ref={focus} data-docket-search>
      {children}
    </div>
  );
}

/** Whose board it is, beside its name: only yours, or a team's (a tap opens its members). */
function KindChip({ d, onMembers }: { d: DocketBoard; onMembers?: () => void }) {
  if (d.board.kind === 'private')
    return (
      <Chip>
        <Icon name="lock" size={12} />
        Private
      </Chip>
    );
  return (
    <Chip onPress={onMembers}>
      <Icon name="agents" size={12} />
      Team · {plural(d.members.length, 'member')}
    </Chip>
  );
}

/** The board in numbers: open, in progress, the agents running now (a tap shows just those) and what needs you. */
function BoardStats({ d, running, on, onRunning }: { d: DocketBoard; running: number; on: boolean; onRunning: () => void }) {
  const type = new Map(d.statuses.map((s) => [s.id, s.type]));
  const open = d.issues.filter((c) => !c.closed).length;
  const started = d.issues.filter((c) => !c.closed && type.get(c.status) === 'started').length;
  const needs = d.issues.filter((c) => c.waitsOn === 'you').length;
  const resyncing = resyncLine(d.board.linear);
  return (
    <span {...stylex.props(styles.stats)}>
      {resyncing && (
        <>
          <output {...stylex.props(styles.faint)}>{resyncing}</output>
          <span aria-hidden>·</span>
        </>
      )}
      <span>{open} open</span>
      <span aria-hidden>·</span>
      <span>{started} in progress</span>
      <span aria-hidden>·</span>
      {running > 0 || on ? (
        <Pressable
          look={[styles.stat, on && styles.statOn]}
          onClick={onRunning}
          title={on ? 'Showing just these: tap for every issue' : 'Show just these'}
        >
          {running > 0 && <PulseDot tone="info" />}
          {running === 1 ? '1 agent running' : `${running} agents running`}
        </Pressable>
      ) : (
        <span {...stylex.props(styles.faint)}>no agent running</span>
      )}
      {needs > 0 && (
        <>
          <span aria-hidden>·</span>
          <span {...stylex.props(styles.needs)}>
            {needs} need{needs === 1 ? 's' : ''} you
          </span>
        </>
      )}
    </span>
  );
}

/** An empty board, as the hub says nothing is here: one line, New issue, and for a team's owner Add people. A viewer
 * is told whom to ask. */
function Welcome({ canEdit, onCreate, onMembers }: { canEdit: boolean; onCreate: () => void; onMembers?: () => void }) {
  return (
    <section aria-label="An empty board">
      <EmptyCard
        icon="board"
        title="No issues yet"
        text={canEdit ? 'Issues you, your people and your agents add show here.' : 'Issues show here once its members add them.'}
        action={
          (canEdit || onMembers) && (
            <>
              {canEdit && <Button label="New issue" icon="plus" variant="primary" small onClick={onCreate} />}
              {onMembers && <Button label="Add people" icon="agents" small onClick={onMembers} />}
            </>
          )
        }
      />
    </section>
  );
}
