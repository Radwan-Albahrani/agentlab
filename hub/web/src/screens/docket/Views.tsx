import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { DocketView } from '../../api/types';
import type { DocketAct } from '../../api/docket';
import { ALL_ISSUES, MY_ISSUES } from '../../lib/docket';
import { space } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { TextInput } from '../../ui/inputs';
import { MoreMenu, PickMenu } from '../../ui/Menu';

const styles = stylex.create({
  form: { display: 'grid', gap: space.lg },
});

/** The views to pick: all issues, My issues, then the owner's saved ones (kept on the agent, so every device has them). */
export const viewList = (saved: DocketView[]) => [
  { id: ALL_ISSUES, name: 'All issues' },
  { id: MY_ISSUES, name: 'My issues' },
  ...saved.map((v) => ({ id: v.id, name: v.name })),
];

/** The view picker, and for a saved view a menu to update or remove it. */
export function ViewMenu({
  saved,
  value,
  changed,
  act,
  onPick,
  onUpdate,
}: {
  saved: DocketView[];
  value: string;
  changed: boolean; // the filters differ from the view's own
  act: DocketAct;
  onPick: (id: string) => void;
  onUpdate: () => unknown;
}) {
  const list = viewList(saved);
  const current = list.find((v) => v.id === value) ?? list[0];
  const own = saved.find((v) => v.id === value);
  return (
    <>
      <PickMenu
        label={`View: ${current?.name ?? 'All issues'}`}
        icon="layers"
        value={current?.id ?? ALL_ISSUES}
        options={list.map((v) => ({ value: v.id, label: v.name }))}
        onChange={onPick}
      />
      {own && (
        <MoreMenu
          label={`More for the view ${own.name}`}
          entries={[
            ...(changed ? [{ label: 'Update with these filters', icon: 'check', onSelect: onUpdate }] : []),
            {
              label: 'Remove the view',
              icon: 'trash',
              danger: true,
              onSelect: async () => {
                if (await act({ op: 'view_delete', view: own.id })) onPick(ALL_ISSUES);
              },
            },
          ]}
        />
      )}
    </>
  );
}

/** Names the filters, grouping and layout shown now as a view. */
export function SaveView({ open, onClose, onSave }: { open: boolean; onClose: () => void; onSave: (name: string) => unknown }) {
  const [name, setName] = useState('');
  const save = async () => {
    if (!name.trim()) return;
    await onSave(name.trim());
    setName('');
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Save as a view"
      text="What the page shows now: its filters, grouping and layout."
    >
      <div {...stylex.props(styles.form)}>
        <TextInput value={name} onChange={setName} label="View name" placeholder="Urgent bugs" onEnter={save} />
        <DialogActions>
          <Button label="Cancel" variant="quiet" onClick={onClose} />
          <Button label="Save view" variant="primary" disabled={!name.trim()} onClick={save} />
        </DialogActions>
      </div>
    </Dialog>
  );
}
