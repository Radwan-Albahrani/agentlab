import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, Pressable } from '../../ui/Button';
import { Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { InlineForm, TextInput } from '../../ui/inputs';

const styles = stylex.create({
  add: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    width: '100%',
    minHeight: { default: 34, [media.coarse]: 44 },
    paddingInline: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: { default: colors.line, ':hover': colors.line2 },
    backgroundColor: 'transparent',
    color: { default: colors.faint, ':hover': colors.fg },
    fontFamily: 'inherit',
    fontSize: text.md,
    cursor: 'pointer',
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  form: {
    display: 'grid',
    gap: space.sm,
    padding: space.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.panel,
  },
  options: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.md, fontSize: text.sm, color: colors.muted },
  option: { display: 'inline-flex', alignItems: 'center', gap: space.xs },
  buttons: { display: 'flex', gap: space.xs, marginInlineStart: 'auto' },
});

// opening the form puts the cursor in its title
const focusFirst = (el: HTMLDivElement | null) => {
  el?.querySelector('input')?.focus();
};

export interface QuickCard {
  title: string;
  status: string;
  linear: boolean;
  agent: boolean;
}

/** "Add an issue" at the top of a status that is not started: one line for the title, "Also in Linear" (on by default
 * when a team is set) and "Assign to the agent"; "More…" takes the title on to the whole new-issue dialog. Stays open
 * after adding, for the next one. */
export function QuickAdd({
  status,
  label,
  team,
  onAdd,
  onMore,
}: {
  status: string;
  label: string;
  team: string;
  onAdd: (card: QuickCard) => Promise<boolean>;
  onMore?: (title: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [linear, setLinear] = useState(!!team);
  const [agent, setAgent] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!open)
    return (
      <Pressable
        look={styles.add}
        onClick={() => {
          setOpen(true);
        }}
        label={`Add an issue to ${label}`}
      >
        <Icon name="plus" size={15} />
        Add an issue
      </Pressable>
    );
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    if (await onAdd({ title: title.trim(), status, linear: !!team && linear, agent })) setTitle('');
    setBusy(false);
  };
  return (
    <div {...stylex.props(styles.form)} ref={focusFirst}>
      <InlineForm onSubmit={submit}>
        <TextInput value={title} onChange={setTitle} label={`New issue in ${label}`} placeholder="What needs doing?" />
      </InlineForm>
      <div {...stylex.props(styles.options)}>
        {team && (
          <span {...stylex.props(styles.option)}>
            <Switch
              on={linear}
              label="Also in Linear"
              onToggle={() => {
                setLinear((v) => !v);
              }}
            />
            Also in Linear
          </span>
        )}
        <span {...stylex.props(styles.option)}>
          <Switch
            on={agent}
            label="Assign to the agent"
            onToggle={() => {
              setAgent((v) => !v);
            }}
          />
          Assign to the agent
        </span>
        <span {...stylex.props(styles.buttons)}>
          {onMore && (
            <Button
              label="More…"
              variant="quiet"
              small
              hint="Write it whole: description, priority, assignee, labels"
              onClick={() => {
                onMore(title.trim());
                setOpen(false);
                setTitle('');
              }}
            />
          )}
          <Button
            label="Cancel"
            variant="quiet"
            small
            onClick={() => {
              setOpen(false);
              setTitle('');
            }}
          />
          <Button label="Add" variant="primary" small busy={busy} disabled={!title.trim()} onClick={submit} />
        </span>
      </div>
    </div>
  );
}
