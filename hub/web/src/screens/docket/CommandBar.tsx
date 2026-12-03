import type { DocketBoard, DocketBoards, DocketCard } from '../../api/types';
import { Icon } from '../../ui/Icon';
import { PickList, type PickOption } from '../../ui/PickList';
import type { PickKind } from './Bulk';
import { StatusMark } from './pickers';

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
  onBoard,
  onSelectAll,
}: {
  d: DocketBoard;
  all: DocketBoards;
  canEdit: boolean;
  targets: DocketCard[];
  views: { id: string; name: string }[];
  layout: 'board' | 'list';
  onPick: (kind: PickKind) => void;
  onCreate: () => void;
  onOpen: (id: string) => void;
  onLayout: (layout: 'board' | 'list') => void;
  onView: (id: string) => void;
  onSaveView: () => void;
  onSettings: () => void;
  onMembers: () => void;
  onInbox: () => void;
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
  return [
    ...(targets.length && canEdit
      ? [
          change('status', 'Change status', 'next', 'S'),
          change('priority', 'Change priority', 'sort', 'P'),
          change('assignee', 'Assign to', 'user', 'A'),
          change('labels', 'Change labels', 'tag', 'L'),
          ...(d.scale.length ? [change('estimate', 'Set the estimate', 'triangle')] : []),
          change('due', 'Set the due date', 'calendar'),
          change('more', 'More actions', 'more'),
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

/** Cmd+K: every command of the page, searched as typed (a dialog, a sheet on a phone). */
export function CommandBar({ open, onOpenChange, list }: { open: boolean; onOpenChange: (o: boolean) => void; list: Command[] }) {
  return (
    <PickList
      label="Command bar"
      roomy
      placeholder="Type a command or search issues…"
      open={open}
      onOpenChange={onOpenChange}
      options={list}
      selected={[]}
      onPick={(v) => list.find((c) => c.value === v)?.run()}
    />
  );
}
