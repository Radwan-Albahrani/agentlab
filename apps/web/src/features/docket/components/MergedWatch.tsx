import * as stylex from '@stylexjs/stylex';
import { Button, Icon } from 'liquid-glass-ui-sdk';
import { colors, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { Link } from 'react-router';

// A merged run's pull request on its way to production: the offer to watch it, or the link to the watch it has.

const styles = stylex.create({
  link: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xxs,
    minHeight: 32,
    minWidth: 0,
    fontSize: type.footnote,
    color: { default: colors.muted, ':hover': colors.fg },
    textDecoration: 'none',
  },
});

export function MergedWatch({
  watch,
  busy,
  onStart,
}: {
  watch: { to: string; label: string } | undefined;
  busy: boolean;
  onStart: () => void;
}) {
  if (watch)
    return (
      <Link to={watch.to} {...stylex.props(styles.link)}>
        <Icon name="eye" size={13} />
        {`Watch: ${watch.label}`}
      </Link>
    );
  return (
    <Button variant="gray" size="sm" disabled={busy} onClick={onStart}>
      <Icon name="eye" />
      Watch to production
    </Button>
  );
}
