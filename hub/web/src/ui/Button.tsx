import * as stylex from '@stylexjs/stylex';
import { Button as ButtonRoot } from '@ui-sdk/react/button';
import { buttonLook, pressRef, Tooltip, type ButtonVariant } from 'liquid-glass-ui-sdk';
import {
  cloneElement,
  useCallback,
  useRef,
  type ComponentProps,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Link } from 'react-router';
import { colors, media, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';

/** The hub's four kinds, drawn as the kit's buttons: default (grey), primary (filled), quiet (text) and danger. */
export type Variant = 'default' | 'primary' | 'quiet' | 'danger';

const KIT: Record<Variant, ButtonVariant> = { default: 'tinted', primary: 'filled', quiet: 'plain', danger: 'tinted' };

const styles = stylex.create({
  // the kit's tinted button in grey: a control that acts, not the one this page asks for
  default: {
    backgroundColor: { default: colors.idleSoft, ':hover': colors.hover },
    color: colors.fg,
  },
  primary: {},
  quiet: { color: { default: colors.muted, ':hover': colors.fg } },
  danger: { backgroundColor: { default: colors.badSoft, ':hover': colors.badSoft }, color: colors.bad },
  // a thumb's target where a finger is the pointer
  sm: { minHeight: { default: null, [media.coarse]: 40 } },
  iconOnly: { paddingInline: 0, aspectRatio: '1', minWidth: { default: null, [media.coarse]: 40 } },
  // a busy button is disabled too; it shows as busy, not unavailable
  busy: { cursor: 'progress' },
  // plain text that answers a tap: no button look, the text's own size and colour
  peek: {
    appearance: 'none',
    padding: 0,
    margin: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: 'inherit',
    fontWeight: 'inherit',
    lineHeight: 'inherit',
    color: 'inherit',
    textAlign: 'start',
    minWidth: 0,
    maxWidth: '100%',
    cursor: 'help',
    borderRadius: 2,
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  // a row of round actions under a name, as iOS draws a contact's Message and Call
  // they wrap in a narrow card; on a phone they share the row, on the smallest phones three to a row
  quick: {
    display: { default: 'flex', [media.tiny]: 'grid' },
    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
    flexWrap: { default: 'wrap', [media.phone]: 'nowrap' },
    gap: space.sm,
    rowGap: { default: space.sm, [media.tiny]: space.lg },
    minWidth: 0,
  },
  quickItem: {
    flex: { default: '0 0 72px', [media.phone]: '1 1 0' },
    display: 'grid',
    justifyItems: 'center',
    gap: space.xs,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    fontFamily: 'inherit',
    fontSize: text.xs,
    fontWeight: 500,
    textDecoration: 'none',
    color: { default: colors.accent, ':hover': colors.fg },
    cursor: 'pointer',
    borderRadius: 12,
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
  },
  quickOff: { color: { default: colors.faint, ':hover': colors.faint }, cursor: 'not-allowed' },
  quickCircle: {
    width: 48,
    height: 48,
    display: 'grid',
    placeItems: 'center',
    borderRadius: '50%',
    backgroundColor: colors.accentSoft,
    transitionProperty: 'background-color',
    transitionDuration: '120ms',
  },
  quickCircleOff: { backgroundColor: colors.idleSoft },
  quickLabel: { maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

export interface ButtonLook {
  label: string;
  icon?: string | null;
  variant?: Variant;
  small?: boolean;
  iconOnly?: boolean; // the label becomes the tooltip
}

/** The kit's button look for a UI SDK part that isn't a Button (a menu, dialog or collapsible trigger). */
export const look = ({ variant = 'default', small, iconOnly }: ButtonLook, busy?: boolean) =>
  buttonLook({
    variant: KIT[variant],
    size: small ? 'sm' : 'md',
    extra: [styles[variant], small && styles.sm, iconOnly && styles.iconOnly, busy && styles.busy],
  });

// none of the four is glass, so the kit's ButtonFace would add nothing
const inner = ({ icon, label, iconOnly, small }: ButtonLook) => (
  <>
    {icon && <Icon name={icon} size={small ? 16 : 17} />}
    {!iconOnly && <span>{label}</span>}
  </>
);

type RootProps = ComponentProps<typeof ButtonRoot>;

/** A tooltip on `render`: it names the control (`names`), or describes one that has a name. `toggle`: a tap opens and
 * closes it too, for a trigger whose only job is the tip. */
export function Hint({
  tip,
  names,
  toggle,
  render,
  children,
}: {
  tip: string;
  names: boolean;
  toggle?: boolean;
  render: ReactElement;
  children?: ReactNode;
}) {
  // the control it names or describes is what an agent finds; the tip would only repeat its name
  return (
    <Tooltip type={names ? 'label' : 'description'} toggleable={toggle} tip={<span data-agent-hidden>{tip}</span>}>
      {children === undefined ? render : cloneElement(render, undefined, children)}
    </Tooltip>
  );
}

/** Text that shows `tip` on a tap, hover or focus: what a cut-off title or a short time would otherwise hide from a
 * phone. `look` styles the text (its truncation). Never inside another control: a button can't hold one. */
export function Peek({ tip, look: own, children }: { tip: string; look?: stylex.StyleXStyles; children: ReactNode }) {
  return (
    <Hint tip={tip} names={false} toggle render={<button type="button" {...stylex.props(styles.peek, own)} />}>
      {children}
    </Hint>
  );
}

function Pressed({ tip, names, props, children }: { tip?: string; names: boolean; props: RootProps; children: ReactNode }) {
  // let go on the null call, not by a returned cleanup: react-router's Link merges refs and drops that cleanup
  const unpress = useRef<(() => void) | undefined>(undefined);
  const ref = useCallback((el: HTMLButtonElement | null) => {
    unpress.current?.();
    unpress.current = el ? pressRef(el) : undefined;
  }, []);
  const root = (
    <ButtonRoot {...props} ref={ref}>
      {children}
    </ButtonRoot>
  );
  return tip ? <Hint tip={tip} names={names} render={root} /> : root;
}

const external = (href: string) => /^(https?:|t3code:|slack:)/.test(href);

/** In-app routes stay in the app; anything else opens a new tab. */
export function LinkButton({ to, ...l }: ButtonLook & { to: string }) {
  const link: RootProps['render'] = external(to)
    ? ({ children, ...props }) => (
        <a {...props} href={to} target="_blank" rel="noopener">
          {children}
        </a>
      )
    : (props) => <Link {...props} to={to} />;
  return (
    <Pressed
      tip={l.iconOnly ? l.label : undefined}
      names
      props={{ ...look(l), render: link, 'aria-label': l.iconOnly ? l.label : undefined }}
    >
      {inner(l)}
    </Pressed>
  );
}

export function Button({
  onClick,
  busy,
  disabled,
  hint,
  type = 'button',
  ...l
}: ButtonLook & {
  onClick?: () => unknown;
  busy?: boolean;
  disabled?: boolean;
  hint?: string; // tooltip
  type?: 'button' | 'submit';
}) {
  const tip = hint ?? (l.iconOnly ? l.label : undefined);
  return (
    <Pressed
      tip={tip}
      names={!hint}
      props={{
        ...look(l, busy),
        type,
        // a returned promise keeps the button pending, so it can't run twice
        onClick,
        disabled: !!disabled || !!busy,
        // stays focusable while busy, and while disabled so its tooltip (a hint, or an icon's name) can say why
        focusableWhenDisabled: !!busy || !!tip,
        'aria-busy': busy ? true : undefined,
        'aria-label': l.iconOnly ? l.label : undefined,
      }}
    >
      {inner(l)}
    </Pressed>
  );
}

/** A UI SDK button with the caller's own look, for controls that aren't styled like buttons (tabs, tiles, search bars). */
export function Pressable({
  look: own,
  onClick,
  label,
  disabled,
  title,
  children,
}: {
  look: stylex.StyleXStyles;
  onClick?: (e: MouseEvent<HTMLElement>) => unknown;
  label?: string; // for a control without visible text
  disabled?: boolean;
  title?: string;
  children: ReactNode;
}) {
  return (
    <ButtonRoot type="button" {...stylex.props(own)} onClick={onClick} disabled={disabled} title={title} aria-label={label}>
      {children}
    </ButtonRoot>
  );
}

/** Round actions in a row, each a circle over its name: the ways into something, as on an iOS contact. */
export const QuickActions = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.quick)}>{children}</div>;

/** One of QuickActions: `to` an in-app route, `href` a page of its own in a new tab; with neither it is off, and
 *  `off` says why. */
export function QuickAction({
  to,
  href,
  icon,
  label,
  off,
}: {
  to?: string;
  href?: string | null;
  icon: string;
  label: string;
  off?: string;
}) {
  const on = !!(to || href);
  const face = (
    <>
      <span {...stylex.props(styles.quickCircle, !on && styles.quickCircleOff)}>
        <Icon name={icon} size={20} />
      </span>
      <span {...stylex.props(styles.quickLabel)}>{label}</span>
    </>
  );
  if (to)
    return (
      <Link to={to} {...stylex.props(styles.quickItem)}>
        {face}
      </Link>
    );
  if (href)
    return (
      <a href={href} target="_blank" rel="noopener" {...stylex.props(styles.quickItem)}>
        {face}
      </a>
    );
  return (
    <Hint
      tip={off ?? `${label} is not available`}
      names={false}
      render={<ButtonRoot type="button" disabled focusableWhenDisabled {...stylex.props(styles.quickItem, styles.quickOff)} />}
    >
      {face}
    </Hint>
  );
}
