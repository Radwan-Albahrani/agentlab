import type { Docket, DocketCard } from '../../api/types';
import { labelChange, sharedLabels, type BulkValues } from '../../lib/docket';
import { FloatBar, FloatButton, WideOnly } from '../../ui/FloatBar';
import { Icon } from '../../ui/Icon';
import { PickList } from '../../ui/PickList';
import {
  AssigneePicker,
  DuePicker,
  EstimatePicker,
  LabelPicker,
  PriorityPicker,
  StatusPicker,
  type AssigneePick,
} from './pickers';

// Changes to the picked issues (or the one under the cursor): the pickers the keys S, P, A and L open, and the bar
// that floats over the page while issues are selected.

export type PickKind = 'status' | 'priority' | 'assignee' | 'labels' | 'estimate' | 'due' | 'more';
export type BulkChange = (values: BulkValues) => unknown;

/** The picker for `kind`, opened over `cards` (a dialog, or a sheet on a phone): what they share is ticked. */
export function BulkPicker({
  d,
  kind,
  cards,
  onChange,
  onClose,
  onOpen,
  onArchive,
}: {
  d: Docket;
  kind: PickKind | null;
  cards: DocketCard[];
  onChange: BulkChange;
  onClose: (kind: PickKind) => void; // the picker of that kind closed (the parent clears it only if it is still the open one)
  onOpen: (kind: PickKind) => void; // More's next picker
  onArchive: () => unknown;
}) {
  const [first] = cards;
  const all = <V,>(of: (c: DocketCard) => V) => (first && cards.every((c) => of(c) === of(first)) ? of(first) : undefined);
  const opening = (k: PickKind) => ({
    look: 'none' as const,
    open: kind === k && !!first,
    // a picker closing (its dialog says so again when its fade ends) closes only itself, not the next one opened
    onOpenChange: (o: boolean) => {
      if (!o) onClose(k);
    },
  });
  const assign = (pick: AssigneePick) =>
    onChange(pick.kind === 'person' ? { assignee: pick.person } : { agent: pick.on, persona: pick.persona });
  const shared = sharedLabels(cards);
  const anyAgent = cards.some((c) => c.agent);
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
        value={{
          assignee: all((c) => c.assignee?.id) !== undefined ? (first?.assignee ?? null) : null,
          agent: cards.every((c) => c.agent),
          persona: all((c) => c.persona) ?? '',
        }}
        onChange={assign}
      />
      <LabelPicker d={d} {...opening('labels')} value={shared} onChange={(next) => onChange(labelChange(shared, next))} />
      <EstimatePicker
        d={d}
        {...opening('estimate')}
        value={all((c) => c.estimate) ?? null}
        onChange={(estimate) => onChange({ estimate })}
      />
      <DuePicker {...opening('due')} value={all((c) => c.due) ?? ''} onChange={(due) => onChange({ due })} />
      <PickList
        open={kind === 'more' && !!first}
        onOpenChange={opening('more').onOpenChange}
        label="More actions"
        options={[
          ...(d.estimates.length
            ? [{ value: 'estimate', label: 'Set the estimate…', icon: <Icon name="triangle" size={15} /> }]
            : []),
          { value: 'due', label: 'Set the due date…', icon: <Icon name="calendar" size={15} /> },
          { value: 'agent', label: 'Assign to the agent', icon: <Icon name="bot" size={15} /> },
          ...(anyAgent ? [{ value: 'unagent', label: 'Take off the agent', icon: <Icon name="x" size={15} /> }] : []),
          {
            value: 'archive',
            label: cards.length > 1 ? `Archive ${cards.length} issues` : 'Archive',
            icon: <Icon name="trash" size={15} />,
          },
        ]}
        selected={[]}
        onPick={(v) => {
          if (v === 'agent') return onChange({ agent: true });
          if (v === 'unagent') return onChange({ agent: false });
          if (v === 'archive') return onArchive();
          if (v === 'estimate' || v === 'due') onOpen(v);
          return undefined;
        }}
      />
    </>
  );
}

/** The bar over the page while issues are selected: how many, and the changes for them all. */
export function BulkBar({ count, onPick, onClear }: { count: number; onPick: (kind: PickKind) => void; onClear: () => void }) {
  if (!count) return null;
  return (
    <FloatBar
      label="Selected issues"
      lead={
        <>
          {count}
          <WideOnly>{count === 1 ? 'issue' : 'issues'} selected</WideOnly>
        </>
      }
    >
      <FloatButton
        label="Status"
        icon="next"
        keys="S"
        onClick={() => {
          onPick('status');
        }}
      />
      <FloatButton
        label="Priority"
        icon="sort"
        keys="P"
        onClick={() => {
          onPick('priority');
        }}
      />
      <FloatButton
        label="Assignee"
        icon="user"
        keys="A"
        onClick={() => {
          onPick('assignee');
        }}
      />
      <FloatButton
        label="Labels"
        icon="tag"
        keys="L"
        onClick={() => {
          onPick('labels');
        }}
      />
      <FloatButton
        label="More actions"
        icon="more"
        onClick={() => {
          onPick('more');
        }}
      />
      <FloatButton label="Clear the selection" icon="x" keys="Escape" onClick={onClear} />
    </FloatBar>
  );
}
