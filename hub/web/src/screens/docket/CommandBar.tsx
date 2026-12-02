import type { Docket, DocketCard } from '../../api/types';
import { Icon } from '../../ui/Icon';
import { PickList, type PickOption } from '../../ui/PickList';
import type { PickKind } from './Bulk';
import { StatusMark } from './pickers';

export interface Command extends PickOption {
  run: () => unknown;
}

/** What Cmd+K offers, in Linear's order: the picked issues' changes, Docket's own moves, then every issue to open. */
export function commands({
  d,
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
  onSelectAll,
}: {
  d: Docket;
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
    ...(targets.length
      ? [
          change('status', 'Change status', 'next', 'S'),
          change('priority', 'Change priority', 'sort', 'P'),
          change('assignee', 'Assign to', 'user', 'A'),
          change('labels', 'Change labels', 'tag', 'L'),
          ...(d.estimates.length ? [change('estimate', 'Set the estimate', 'triangle')] : []),
          change('due', 'Set the due date', 'calendar'),
          change('more', 'More actions', 'more'),
        ]
      : []),
    {
      value: 'create',
      label: 'New issue',
      icon: icon('plus'),
      hint: 'C',
      group: 'Docket',
      run: onCreate,
    },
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
    { value: 'select-all', label: 'Select all shown issues', icon: icon('multiple'), group: 'Docket', run: onSelectAll },
    {
      value: 'settings',
      label: 'Docket settings: statuses, companions, Linear',
      icon: icon('sliders'),
      group: 'Docket',
      keywords: ['companions', 'statuses', 'labels', 'linear'],
      run: onSettings,
    },
    ...d.cards.map((c) => ({
      value: `open:${c.id}`,
      label: c.title,
      icon: <StatusMark status={status(c)} decorative />,
      hint: c.identifier,
      keywords: [c.identifier, c.linear_key],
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
