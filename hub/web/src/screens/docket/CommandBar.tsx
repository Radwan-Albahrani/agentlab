import * as stylex from '@stylexjs/stylex';
import type { DocketActor, DocketBoard, DocketBoards, DocketCard } from '../../api/types';
import { actorKey, myAgent, type BulkValues } from '../../lib/docket';
import { space } from '../../theme/tokens.stylex';
import { Icon } from '../../ui/Icon';
import { PickList, type PickOption } from '../../ui/PickList';
import { Pill } from '../../ui/status';
import { moveTargets, type PickKind } from './Bulk';
import { StatusMark } from './pickers';

const styles = stylex.create({
  scope: { display: 'flex', paddingInline: space.xs, paddingBlockEnd: space.sm },
});

export interface Command extends PickOption {
  run: () => unknown;
}

/** What Cmd+K offers, in Linear's order: the picked issues' changes, Docket's own moves, the other boards, then every
 * issue to open. A viewer gets no changes. */
export function commands({
  d,
  all,
  canEdit,
  targets,
  views,
  layout,
  onPick,
  onCreate,
  onOpen,
  onLayout,
  onView,
  onSaveView,
  onSettings,
  onMembers,
  onInbox,
  onShortcuts,
  onBoard,
  onSelectAll,
  onBulk,
  onHandOff,
  onArchive,
}: {
  d: DocketBoard;
  all: DocketBoards;
  canEdit: boolean;
  targets: DocketCard[];
  views: { id: string; name: string }[];
  layout: 'board' | 'list';
  onPick: (kind: PickKind) => void;
  onBulk?: (values: BulkValues) => unknown; // a change to the targets at once (Assign to me)
  onHandOff?: () => unknown;
  onArchive?: () => unknown;
  onCreate: () => void;
  onOpen: (id: string) => void;
  onLayout: (layout: 'board' | 'list') => void;
  onView: (id: string) => void;
  onSaveView: () => void;
  onSettings: () => void;
  onMembers: () => void;
  onInbox: () => void;
  onShortcuts: () => void;
  onBoard: (key: string) => void;
  onSelectAll: () => void;
}): Command[] {
  const what = targets.length === 1 ? (targets[0]?.identifier ?? '') : `${targets.length} issues`;
  const icon = (name: string) => <Icon name={name} size={15} />;
  const change = (kind: PickKind, label: string, name: string, hint?: string): Command => ({
    value: `pick:${kind}`,
    label: `${label}…`,
    icon: icon(name),
    hint,
    group: what,
    run: () => {
      onPick(kind);
    },
  });
  const status = (c: DocketCard) => d.statuses.find((s) => s.id === c.status);
  const me: DocketActor = { kind: 'person', email: d.me.email };
  const allMine = targets.length > 0 && targets.every((c) => actorKey(c.assignee) === actorKey(me));
  const agentName = d.assignable.find((a) => a.assignee.kind === 'agent' && a.assignee.agent === myAgent(d))?.name;
  const run = (value: string, label: string, name: string, go: () => unknown, hint?: string): Command => ({
    value,
    label,
    icon: icon(name),
    hint,
    group: what,
    run: go,
  });
  return [
    ...(targets.length && canEdit
      ? [
          change('assignee', 'Assign to', 'user', 'A'),
          ...(onBulk
            ? [
                run(
                  'assign-me',
                  allMine ? 'Un-assign from me' : 'Assign to me',
                  'user',
                  () => onBulk({ assignee: allMine ? null : me }),
                  'I',
                ),
              ]
            : []),
          change('status', 'Change status', 'next', 'S'),
          change('priority', 'Change priority', 'sort', 'P'),
          ...(d.projects.length ? [change('project', 'Add to project', 'files', '⇧P')] : []),
          change('labels', 'Change or add labels', 'tag', 'L'),
          ...(d.scale.length ? [change('estimate', 'Change estimate', 'triangle', '⇧E')] : []),
          change('due', 'Set due date', 'calendar'),
          ...(onHandOff && agentName ? [run('hand', `Hand to ${agentName}`, 'bot', onHandOff)] : []),
          ...(moveTargets(all.boards, d.board.key).length ? [change('board', 'Move to board', 'board')] : []),
          ...(onArchive ? [run('archive', 'Archive…', 'trash', onArchive)] : []),
        ]
      : []),
    ...(canEdit ? [{ value: 'create', label: 'New issue', icon: icon('plus'), hint: 'C', group: 'Docket', run: onCreate }] : []),
    {
      value: 'layout',
      label: layout === 'board' ? 'Show as a list' : 'Show as a board',
      icon: icon(layout === 'board' ? 'rows' : 'board'),
      group: 'Docket',
      run: () => {
        onLayout(layout === 'board' ? 'list' : 'board');
      },
    },
    ...views.map((v) => ({
      value: `view:${v.id}`,
      label: `Go to ${v.name}`,
      icon: icon('layers'),
      group: 'Docket',
      run: () => {
        onView(v.id);
      },
    })),
    { value: 'save-view', label: 'Save as a view…', icon: icon('plus'), group: 'Docket', run: onSaveView },
    ...(canEdit
      ? [{ value: 'select-all', label: 'Select all shown issues', icon: icon('multiple'), group: 'Docket', run: onSelectAll }]
      : []),
    { value: 'inbox', label: 'Open the inbox', icon: icon('bell'), group: 'Docket', run: onInbox },
    { value: 'keys', label: 'Keyboard shortcuts', icon: icon('info'), hint: '?', group: 'Docket', run: onShortcuts },
    ...(d.board.kind === 'team'
      ? [{ value: 'members', label: 'Board members', icon: icon('agents'), group: 'Docket', run: onMembers }]
      : []),
    {
      value: 'settings',
      label: 'Board settings: statuses, pipeline, companions, Linear',
      icon: icon('sliders'),
      group: 'Docket',
      keywords: ['companions', 'statuses', 'labels', 'linear', 'pipeline'],
      run: onSettings,
    },
    ...all.boards
      .filter((b) => b.key !== d.board.key)
      .map((b) => ({
        value: `board:${b.key}`,
        label: `Go to ${b.name}`,
        icon: icon(b.kind === 'private' ? 'lock' : 'board'),
        hint: b.key,
        group: 'Boards',
        run: () => {
          onBoard(b.key);
        },
      })),
    ...d.issues.map((c) => ({
      value: `open:${c.id}`,
      label: c.title,
      icon: <StatusMark status={status(c)} decorative />,
      hint: c.identifier,
      keywords: [c.identifier, c.linear.key],
      group: 'Open an issue',
      run: () => {
        onOpen(c.id);
      },
    })),
  ];
}

/** Cmd+K: every command of the page, searched as typed (a dialog, a sheet on a phone). With issues picked it acts on
 * them first, named in a chip atop ("2 issues"); a property opens its own menu in its place. */
export function CommandBar({
  open,
  onOpenChange,
  list,
  scope,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  list: Command[];
  scope?: string; // what the changes act on
}) {
  return (
    <PickList
      label="Command bar"
      roomy
      placeholder="Type a command or search…"
      open={open}
      onOpenChange={onOpenChange}
      head={scope ? <ScopeChip>{scope}</ScopeChip> : undefined}
      options={list}
      selected={[]}
      onPick={(v) => list.find((c) => c.value === v)?.run()}
    />
  );
}

/** The palette's targets, as Linear's chip: "2 issues". */
const ScopeChip = ({ children }: { children: string }) => (
  <div {...stylex.props(styles.scope)}>
    <Pill>{children}</Pill>
  </div>
);

/** What the palette's chip says: the one issue, or how many. */
export const scopeOf = (targets: Pick<DocketCard, 'identifier'>[]) =>
  targets.length === 1 ? (targets[0]?.identifier ?? '') : targets.length ? `${targets.length} issues` : '';
