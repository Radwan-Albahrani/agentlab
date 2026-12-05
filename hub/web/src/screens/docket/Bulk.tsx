import { useEffect, useRef } from 'react';
import { useDocketAct, useDocketBoard } from '../../api/docket';
import type { DocketBoard, DocketBoardSummary, DocketCard } from '../../api/types';
import { actorKey, labelChange, myAgent, orderStatuses, sharedLabels, type BulkValues } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { plural } from '../../lib/format';
import { FloatBar, FloatButton, WideOnly } from '../../ui/FloatBar';
import { Icon } from '../../ui/Icon';
import { PickList } from '../../ui/PickList';
import { AssigneePicker, DuePicker, EstimatePicker, LabelPicker, PriorityPicker, ProjectPicker, StatusPicker } from './pickers';

// Changes to the picked issues (or the one under the cursor): the property menus the keys S, P, A, L, Shift+P and
// Shift+E open, the bar that floats over the page while issues are selected, and moving them to another board.

export type PickKind = 'status' | 'priority' | 'assignee' | 'labels' | 'estimate' | 'due' | 'project' | 'board' | 'more';
export type BulkChange = (values: BulkValues) => unknown;

/** The menu for `kind`, opened over `cards` (a dialog, or a sheet on a phone): what they share is ticked. */
export function BulkPicker({
  d,
  kind,
  cards,
  boards = [],
  onChange,
  onClose,
  onOpen,
  onArchive,
  onHandOff,
  onMove,
}: {
  d: DocketBoard;
  kind: PickKind | null;
  cards: DocketCard[];
  boards?: DocketBoardSummary[]; // where they can move to
  onChange: BulkChange;
  onClose: (kind: PickKind) => void; // the menu of that kind closed (the parent clears it only if it is still the open one)
  onOpen: (kind: PickKind) => void; // More's next menu
  onArchive: () => unknown;
  onHandOff?: () => unknown; // to the viewer's agent, on into Ready
  onMove?: (to: DocketBoardSummary) => unknown;
}) {
  const [first] = cards;
  const all = <V,>(of: (c: DocketCard) => V) => (first && cards.every((c) => of(c) === of(first)) ? of(first) : undefined);
  const opening = (k: PickKind) => ({
    look: 'none' as const,
    open: kind === k && !!first,
    // a menu closing (its dialog says so again when its fade ends) closes only itself, not the next one opened
    onOpenChange: (o: boolean) => {
      if (!o) onClose(k);
    },
  });
  const shared = sharedLabels(cards);
  const anyAgent = cards.some((c) => c.assignee?.kind === 'agent');
  const mine = myAgent(d);
  const mineName = d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === mine)?.name || mine;
  const sameAssignee = all((c) => actorKey(c.assignee)) !== undefined;
  const elsewhere = moveTargets(boards, d.board.key);
  return (
    <>
      <StatusPicker d={d} {...opening('status')} value={all((c) => c.status) ?? ''} onChange={(status) => onChange({ status })} />
      <PriorityPicker
        {...opening('priority')}
        value={all((c) => c.priority) ?? 0}
        mixed={all((c) => c.priority) === undefined}
        onChange={(priority) => onChange({ priority })}
      />
      <AssigneePicker
        d={d}
        {...opening('assignee')}
        value={sameAssignee ? (first?.assignee ?? null) : null}
        onChange={(assignee) => onChange({ assignee })}
        handTo={mine && onHandOff ? { label: `Hand to ${mineName}`, onPick: onHandOff } : undefined}
      />
      <LabelPicker d={d} {...opening('labels')} value={shared} onChange={(next) => onChange(labelChange(shared, next))} />
      <EstimatePicker
        d={d}
        {...opening('estimate')}
        value={all((c) => c.estimate) ?? null}
        onChange={(estimate) => onChange({ estimate })}
      />
      <DuePicker {...opening('due')} value={all((c) => c.due) ?? ''} onChange={(due) => onChange({ due })} />
      <ProjectPicker
        d={d}
        {...opening('project')}
        value={all((c) => c.project) ?? ''}
        onChange={(project) => onChange({ project })}
      />
      {onMove && (
        <PickList
          open={kind === 'board' && !!first}
          onOpenChange={opening('board').onOpenChange}
          label="Move to board"
          placeholder="Move to board…"
          options={moveOptions(elsewhere)}
          selected={[]}
          onPick={(key) => {
            const to = elsewhere.find((b) => b.key === key);
            return to && onMove(to);
          }}
        />
      )}
      <PickList
        open={kind === 'more' && !!first}
        onOpenChange={opening('more').onOpenChange}
        label="More actions"
        options={[
          ...(d.scale.length
            ? [{ value: 'estimate', label: 'Set the estimate…', icon: <Icon name="triangle" size={15} /> }]
            : []),
          { value: 'due', label: 'Set the due date…', icon: <Icon name="calendar" size={15} /> },
          ...(d.projects.length ? [{ value: 'project', label: 'Add to project…', icon: <Icon name="files" size={15} /> }] : []),
          ...(mine && onHandOff ? [{ value: 'agent', label: `Hand to ${mineName}`, icon: <Icon name="bot" size={15} /> }] : []),
          ...(anyAgent ? [{ value: 'unagent', label: 'Take off the agent', icon: <Icon name="x" size={15} /> }] : []),
          ...(onMove && elsewhere.length
            ? [{ value: 'board', label: 'Move to board…', icon: <Icon name="board" size={15} /> }]
            : []),
          {
            value: 'archive',
            label: cards.length > 1 ? `Archive ${cards.length} issues` : 'Archive',
            icon: <Icon name="trash" size={15} />,
          },
        ]}
        selected={[]}
        onPick={(v) => {
          if (v === 'agent') return onHandOff?.();
          if (v === 'unagent') return onChange({ assignee: null });
          if (v === 'archive') return onArchive();
          if (v === 'estimate' || v === 'due' || v === 'project' || v === 'board') onOpen(v);
          return undefined;
        }}
      />
    </>
  );
}

/** The boards issues can move to: the viewer's others they can add to. */
export const moveTargets = (boards: DocketBoardSummary[], here: string) =>
  boards.filter((b) => b.key !== here && b.role !== 'viewer');

/** Those boards as Move to board offers them: who is on each, as its header's chip says (Private, or its members). */
export const moveOptions = (boards: DocketBoardSummary[]) =>
  boards.map((b) => ({
    value: b.key,
    label: b.name,
    icon: <Icon name={b.kind === 'private' ? 'lock' : 'agents'} size={15} />,
    hint: b.kind === 'private' ? 'Private' : plural(b.members, 'member'),
    group: b.kind === 'private' ? 'Private' : 'Team',
  }));

/** What moving `cards` to `to` asks first: where each status lands (by type, as Docket moves them), who newly sees
 * them, and Linear's link. `target` is the other board, read whole. */
export function moveQuestion(
  d: Pick<DocketBoard, 'board' | 'statuses'>,
  cards: Pick<DocketCard, 'status'>[],
  to: Pick<DocketBoardSummary, 'name' | 'kind'>,
  target: Pick<DocketBoard, 'board' | 'statuses'>,
): string {
  const n = cards.length;
  const there = orderStatuses(target.statuses);
  const lines = [...new Set(cards.map((c) => c.status))].flatMap((id) => {
    const from = d.statuses.find((s) => s.id === id);
    if (!from) return [];
    const land = there.find((s) => s.type === from.type) ?? there[0];
    return land ? [`${from.name} → ${land.name}`] : [];
  });
  const seen = d.board.kind === 'private' && to.kind === 'team' ? ` Members of ${to.name} will see these ${n} issues.` : '';
  const sameTeam = target.board.linear.state !== 'off' && target.board.linear.team === d.board.linear.team;
  const linear = d.board.linear.state !== 'off' && !sameTeam ? ' They stop syncing with Linear (the link stays).' : '';
  return `Move ${n === 1 ? 'this issue' : `these ${n} issues`} to ${to.name}? ${lines.join(', ')}.${seen}${linear}`;
}

/** Moves `cards` to `to` once its statuses are read and the viewer says yes; `onDone` either way. */
export function MoveIssues({
  d,
  cards,
  to,
  onDone,
}: {
  d: DocketBoard;
  cards: DocketCard[];
  to: DocketBoardSummary | null;
  onDone: (moved: boolean) => void;
}) {
  const target = useDocketBoard(to?.key ?? '');
  const act = useDocketAct(d.board.key);
  const { confirm, toast } = useFeedback();
  const asked = useRef('');
  const done = useRef(onDone);
  useEffect(() => {
    done.current = onDone;
  });
  useEffect(() => {
    if (!to) {
      asked.current = '';
      return;
    }
    if (asked.current === to.key) return;
    if (target.error) {
      asked.current = to.key;
      toast(target.error.message, true);
      done.current(false);
      return;
    }
    const there = target.data;
    if (!there) return;
    asked.current = to.key;
    void (async () => {
      if (!(await confirm(moveQuestion(d, cards, to, there), { action: 'Move' }))) {
        done.current(false);
        return;
      }
      // Docket's move-issues: each issue to the board's first status of its type, renumbered there
      const reply = await act('move-issues', { issues: cards.map((c) => c.id), board: to.key });
      // an issue its agent is working on stays, and Docket says why
      const stayed = reply?.results?.filter((r) => !r.moved) ?? [];
      const first = stayed[0];
      if (first) {
        const name = cards.find((c) => c.id === first.issue)?.identifier ?? first.issue;
        toast(stayed.length === 1 ? `${name} stayed: ${first.why}` : `${stayed.length} issues stayed: ${first.why}`, true);
      }
      done.current(!!reply);
    })();
  }, [to, target.data, target.error, d, cards, act, confirm, toast]);
  return null;
}

/** The bar over the page while issues are selected: how many, and the changes for them all. */
export function BulkBar({
  count,
  onPick,
  onClear,
  onHandOff,
  onArchive,
  canMove,
}: {
  count: number;
  onPick: (kind: PickKind) => void;
  onClear: () => void;
  onHandOff?: () => unknown;
  onArchive?: () => unknown;
  canMove?: boolean;
}) {
  if (!count) return null;
  const pick = (kind: PickKind) => () => {
    onPick(kind);
  };
  return (
    <FloatBar
      label="Selected issues"
      lead={
        <>
          {count}
          <WideOnly>selected</WideOnly>
        </>
      }
    >
      <FloatButton label="Status" icon="next" keys="S" onClick={pick('status')} />
      <FloatButton label="Priority" icon="sort" keys="P" onClick={pick('priority')} />
      <FloatButton label="Assignee" icon="user" keys="A" onClick={pick('assignee')} />
      <FloatButton label="Labels" icon="tag" keys="L" onClick={pick('labels')} />
      {onHandOff && <FloatButton label="Hand to agent" icon="bot" onClick={onHandOff} />}
      {canMove && <FloatButton label="Move to board" icon="board" onClick={pick('board')} />}
      {onArchive && <FloatButton label="Archive" icon="trash" onClick={onArchive} />}
      <FloatButton label="More actions" icon="more" onClick={pick('more')} />
      <FloatButton label="Clear the selection" icon="x" keys="Escape" onClick={onClear} />
    </FloatBar>
  );
}
