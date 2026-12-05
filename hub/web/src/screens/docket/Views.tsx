import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import type { DocketView } from '../../api/types';
import { ALL_ISSUES, MY_ISSUES } from '../../lib/docket';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Segments, Switch } from '../../ui/controls';
import { Dialog, DialogActions } from '../../ui/Dialog';
import { TextInput } from '../../ui/inputs';
import { MoreMenu, PickMenu } from '../../ui/Menu';

const styles = stylex.create({
  form: { display: 'grid', gap: space.lg },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontSize: text.sm, color: colors.muted },
});

/** The views to pick: Assigned to me (the viewer's and their agents'), All, then the saved ones the viewer sees
 * (theirs, and the board's shared ones), kept on the board so every device has them. */
export const viewList = (saved: DocketView[]) => [
  { id: MY_ISSUES, name: 'Assigned to me' },
  { id: ALL_ISSUES, name: 'All' },
  ...saved.map((v) => ({ id: v.id, name: v.shared ? `${v.name} (shared)` : v.name })),
];

/** The view picker (`tabs`: a desktop's row of them, else a menu), and for a saved view a menu to update or remove
 * it. */
export function ViewMenu({
  tabs,
  saved,
  value,
  changed,
  onRemove,
  onPick,
  onUpdate,
}: {
  tabs?: boolean;
  saved: DocketView[];
  value: string;
  changed: boolean; // the filters differ from the view's own
  onRemove: (id: string) => unknown;
  onPick: (id: string) => void;
  onUpdate: () => unknown;
}) {
  const list = viewList(saved);
  const current = list.find((v) => v.id === value) ?? list[0];
  const own = saved.find((v) => v.id === value);
  return (
    <>
      {tabs ? (
        <Segments
          label="View"
          value={current?.id ?? MY_ISSUES}
          options={list.map((v) => ({ value: v.id, label: v.name }))}
          onChange={onPick}
        />
      ) : (
        <PickMenu
          label={current?.name ?? 'Assigned to me'}
          value={current?.id ?? MY_ISSUES}
          options={list.map((v) => ({ value: v.id, label: v.name }))}
          onChange={onPick}
        />
      )}
      {own && (
        <MoreMenu
          label={`More for the view ${own.name}`}
          entries={[
            ...(changed ? [{ label: 'Update with these filters', icon: 'check', onSelect: onUpdate }] : []),
            {
              label: 'Remove the view',
              icon: 'trash',
              danger: true,
              onSelect: () => onRemove(own.id),
            },
          ]}
        />
      )}
    </>
  );
}

/** Names the filters, grouping and layout shown now as a view; on a team board a member can share it with the board. */
export function SaveView({
  open,
  canShare,
  onClose,
  onSave,
}: {
  open: boolean;
  canShare: boolean;
  onClose: () => void;
  onSave: (name: string, shared: boolean) => unknown;
}) {
  const [name, setName] = useState('');
  const [shared, setShared] = useState(false);
  const save = async () => {
    if (!name.trim()) return;
    await onSave(name.trim(), canShare && shared);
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
        {canShare && (
          <span {...stylex.props(styles.option)}>
            <Switch
              on={shared}
              label="Share with the board"
              onToggle={() => {
                setShared((s) => !s);
              }}
            />
            Share with the board
          </span>
        )}
        <DialogActions>
          <Button label="Cancel" variant="quiet" onClick={onClose} />
          <Button label="Save view" variant="primary" disabled={!name.trim()} onClick={save} />
        </DialogActions>
      </div>
    </Dialog>
  );
}
