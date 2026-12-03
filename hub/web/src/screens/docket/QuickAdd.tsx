import * as stylex from '@stylexjs/stylex';
import { colors, media, radius, space, text } from '../../theme/tokens.stylex';
import { Pressable } from '../../ui/Button';
import { Icon } from '../../ui/Icon';

const styles = stylex.create({
  // a desktop's line at the top of a status; a phone has the group's + for it
  add: {
    appearance: 'none',
    display: { default: 'flex', [media.phone]: 'none' },
    alignItems: 'center',
    gap: space.xs,
    width: '100%',
    minHeight: 34,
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
});

/** "Add an issue" at the top of a status that is not started: the new-issue dialog, in that status. */
export function QuickAdd({ label, onAdd }: { label: string; onAdd: () => void }) {
  return (
    <Pressable look={styles.add} onClick={onAdd} label={`Add an issue to ${label}`}>
      <Icon name="plus" size={15} />
      Add an issue
    </Pressable>
  );
}
