import * as stylex from '@stylexjs/stylex';
import { Glass, Toolbar, ToolbarButton, ToolbarSeparator } from 'liquid-glass-ui-sdk';
import { easing } from 'liquid-glass-ui-sdk/motion.stylex';
import { useRef, type ReactNode } from 'react';
import { useWide } from '../lib/useMedia';
import { colors, media, motion, radius, space, text } from '../theme/tokens.stylex';
import { Hint } from './Button';
import { Icon } from './Icon';
import { useChromeAway } from './viewport';

const rise = stylex.keyframes({
  from: { opacity: 0, transform: 'translateY(12px) scale(0.98)' },
  to: { opacity: 1, transform: 'none' },
});

const styles = stylex.create({
  // over the page's foot: centred on the content beside the sidebar, above the phone's tab bar
  dock: {
    position: 'fixed',
    zIndex: 25,
    bottom: { default: space.xxl, [media.nav]: 'calc(env(safe-area-inset-bottom) + 84px)' },
    insetInlineStart: { default: 280, [media.nav]: 0 },
    insetInlineEnd: 0,
    display: 'flex',
    justifyContent: 'center',
    paddingInline: space.lg,
    pointerEvents: 'none',
  },
  bar: {
    pointerEvents: 'auto',
    maxWidth: '100%',
    animationName: { default: rise, [motion.still]: 'none' },
    // slides up on the kit's pop spring, as its dialogs grow in
    animationDuration: easing.popMs,
    animationTimingFunction: easing.pop,
  },
  // the thick glass: the rows under it stay unreadable, so its icons read clearly
  group: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 2,
    maxWidth: '100%',
    minWidth: 0,
    padding: 3,
    borderRadius: radius.pill,
  },
  count: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    paddingInline: space.md,
    fontSize: text.sm,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    color: colors.fg,
  },
  word: { display: { default: 'inline', [media.phone]: 'none' } },
  away: { visibility: 'hidden' },
});

/** A glass bar floating at the foot of the page for what is picked (a bulk edit): `lead` says what, then its buttons,
 * one tab stop with arrow keys between them. */
export function FloatBar({ label, lead, children }: { label: string; lead: ReactNode; children: ReactNode }) {
  const own = useRef<HTMLDivElement>(null);
  const away = useChromeAway(own, !useWide());
  return (
    <div ref={own} {...stylex.props(styles.dock, away && styles.away)}>
      <Toolbar aria-label={label} {...stylex.props(styles.bar)}>
        <Glass weight="thick" {...stylex.props(styles.group)}>
          <span {...stylex.props(styles.count)}>{lead}</span>
          <ToolbarSeparator />
          {children}
        </Glass>
      </Toolbar>
    </div>
  );
}

/** A word shown on a wide screen only (a phone's bar keeps to its icons). */
export const WideOnly = ({ children }: { children: ReactNode }) => <span {...stylex.props(styles.word)}>{children}</span>;

/** One of FloatBar's buttons: an icon, its name as the tooltip (and the name a screen reader says). */
export function FloatButton({
  label,
  icon,
  keys,
  onClick,
}: {
  label: string;
  icon: string;
  keys?: string;
  onClick: () => unknown;
}) {
  return (
    <Hint
      tip={keys ? `${label} (${keys})` : label}
      names
      render={
        <ToolbarButton
          circle
          size="sm"
          aria-label={label}
          aria-keyshortcuts={keys}
          onClick={() => {
            void onClick();
          }}
        />
      }
    >
      <Icon name={icon} size={17} />
    </Hint>
  );
}
