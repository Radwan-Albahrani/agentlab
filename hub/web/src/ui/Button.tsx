import * as stylex from '@stylexjs/stylex';
import { Button as ButtonRoot } from '@ui-sdk/react/button';
import { buttonLook, pressRef, Tooltip, usePressRef, type ButtonVariant } from 'liquid-glass-ui-sdk';
import { cloneElement, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { Link } from 'react-router';
import { colors, media } from '../theme/tokens.stylex';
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
  const ref = usePressRef<HTMLButtonElement>(pressRef);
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
        // stays focusable while busy, and while disabled so its hint can say why
        focusableWhenDisabled: !!busy || !!hint,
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
  onClick?: () => unknown;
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
