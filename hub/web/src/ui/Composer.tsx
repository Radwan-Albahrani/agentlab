import * as stylex from '@stylexjs/stylex';
import { Dialog as Root, DialogBackdrop, DialogContent, DialogTitle } from '@ui-sdk/react/dialog';
import { Toolbar, ToolbarButton } from 'liquid-glass-ui-sdk';
import { createContext, use, useEffect, useRef, type CSSProperties, type ReactNode } from 'react';
import { useWide } from '../lib/useMedia';
import { colors, motion, radius, space, text } from '../theme/tokens.stylex';
import { Button } from './Button';
import { Icon } from './Icon';
import { useVisible } from './viewport';

// Linear's iOS sheet: the whole screen on a phone, its dock pinned on the keyboard; a centred dialog on a desktop.

const fading = ':is([data-starting-style], [data-ending-style])';

const styles = stylex.create({
  backdrop: {
    position: 'fixed',
    inset: 0,
    backgroundColor: colors.overlay,
    opacity: { default: 1, [fading]: 0 },
    transitionProperty: 'opacity',
    transitionDuration: { default: '200ms', [motion.still]: '0s' },
  },
  // the top layer's dialog defaults (a max size, auto margins, a frame) give way to the visible part of the screen
  phone: {
    position: 'fixed',
    insetInline: 0,
    bottom: 'auto',
    width: '100%',
    maxWidth: 'none',
    maxHeight: 'none',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: colors.bg,
    color: colors.fg,
    outline: 'none',
    overflow: 'hidden',
    transform: { default: 'none', [fading]: 'translateY(100%)' },
    transitionProperty: 'transform',
    transitionDuration: { default: '320ms', ':is([data-ending-style])': '220ms', [motion.still]: '0s' },
    transitionTimingFunction: motion.settle,
  },
  desk: {
    position: 'fixed',
    inset: 0,
    margin: 'auto',
    width: 'min(720px, calc(100vw - 32px))',
    height: 'fit-content',
    maxWidth: 'none',
    maxHeight: 'min(760px, calc(100dvh - 64px))',
    padding: 0,
    display: 'flex',
    flexDirection: 'column',
    borderRadius: radius.xxl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    color: colors.fg,
    boxShadow: colors.popShadow,
    outline: 'none',
    overflow: 'hidden',
    opacity: { default: 1, [fading]: 0 },
    transform: { default: 'none', [fading]: 'scale(0.97)' },
    transitionProperty: 'opacity, transform',
    transitionDuration: { default: '180ms', [motion.still]: '0s' },
    transitionTimingFunction: motion.settle,
  },
  bar: {
    display: 'grid',
    gridTemplateColumns: 'minmax(40px, 1fr) auto minmax(40px, 1fr)',
    alignItems: 'center',
    gap: space.sm,
    flexShrink: 0,
    paddingBlock: space.sm,
    paddingInline: space.lg,
  },
  barPhone: { paddingTop: `calc(env(safe-area-inset-top) + ${space.sm})` },
  start: { display: 'flex', justifyContent: 'flex-start', minWidth: 0 },
  middle: { display: 'flex', justifyContent: 'center', minWidth: 0 },
  end: { display: 'flex', justifyContent: 'flex-end', minWidth: 0 },
  title: {
    margin: 0,
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: text.lg,
    fontWeight: 600,
  },
  hidden: { position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
  scroll: {
    display: 'flex',
    flexDirection: 'column',
    gap: space.lg,
    flexGrow: 1,
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    paddingInline: space.xxl,
    paddingBlockStart: space.xs,
  },
  // a fieldset groups and names its controls; none of its own frame
  set: { minWidth: 0, margin: 0, padding: 0, borderWidth: 0 },
  // the dock stays on the scroller's foot, which is the keyboard's top while it is up
  dock: {
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    display: 'grid',
    gap: space.xs,
    marginTop: 'auto',
    marginInline: `calc(-1 * ${space.xxl})`,
    paddingBlockStart: space.sm,
    paddingInline: space.lg,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  dockPhone: { backgroundColor: colors.bg },
  dockDesk: { backgroundColor: colors.panel, paddingBlockEnd: space.md },
  // a row that scrolls sideways under a thumb, its scrollbar hidden as iOS's
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    minWidth: 0,
    overflowX: 'auto',
    overscrollBehaviorX: 'contain',
    scrollbarWidth: 'none',
    marginInline: `calc(-1 * ${space.lg})`,
    paddingInline: space.lg,
    // room for a chip's focus ring, which the sideways scroll would clip
    paddingBlock: 3,
  },
  wrap: { flexWrap: 'wrap', overflowX: 'visible' },
  keys: { gap: space.xxs, color: colors.muted },
});

const Keyboard = createContext<number | null>(null);

export function FullSheet({
  open,
  onClose,
  label,
  center,
  close = { label: 'Close', icon: 'x' },
  action,
  initialFocus,
  children,
}: {
  open: boolean;
  onClose: () => unknown; // the close circle, Escape, a press outside
  label: string; // names it; the bar's title unless `center` takes its place
  center?: ReactNode;
  close?: { label: string; icon: string };
  action?: ReactNode; // the bar's end: the submit circle, a menu
  initialFocus?: string; // a selector, or 'content' for the sheet itself (no keyboard comes up)
  children: ReactNode;
}) {
  const wide = useWide();
  const seen = useVisible(open && !wide);
  const place: CSSProperties | undefined = wide ? undefined : { top: seen.top, height: seen.height };
  const body = useRef<HTMLDivElement>(null);
  // the sheet shrinks above the keyboard: the field being typed in stays in sight, clear of the dock
  useEffect(() => {
    const active = document.activeElement;
    const box = body.current;
    if (seen.keyboard === 0 || !box || !(active instanceof HTMLElement) || !box.contains(active)) return;
    // only the body scrolls (scrollIntoView would move the sheet too): the field to its middle
    const field = active.getBoundingClientRect();
    const view = box.getBoundingClientRect();
    box.scrollTop += field.top + field.height / 2 - (view.top + view.height / 2);
  }, [seen.keyboard, seen.height]);
  return (
    <Root
      open={open}
      onOpenChange={(o) => {
        if (!o) void onClose();
      }}
    >
      <DialogBackdrop {...stylex.props(styles.backdrop)} />
      <DialogContent
        initialFocus={initialFocus}
        data-keyboard-up={seen.keyboard > 0 || undefined}
        style={place}
        {...stylex.props(wide ? styles.desk : styles.phone)}
      >
        <div {...stylex.props(styles.bar, !wide && styles.barPhone)}>
          <span {...stylex.props(styles.start)}>
            <Button label={close.label} icon={close.icon} iconOnly onClick={onClose} />
          </span>
          <span {...stylex.props(styles.middle)}>
            <DialogTitle {...stylex.props(center ? styles.hidden : styles.title)}>{label}</DialogTitle>
            {center}
          </span>
          <span {...stylex.props(styles.end)}>{action}</span>
        </div>
        <Keyboard value={wide ? null : seen.keyboard}>
          <div ref={body} {...stylex.props(styles.scroll)}>
            {children}
          </div>
        </Keyboard>
      </DialogContent>
    </Root>
  );
}

/** The FullSheet's foot: pinned on top of the keyboard while one is up, else over the home indicator. */
export function Dock({ label, children }: { label: string; children: ReactNode }) {
  const keyboard = use(Keyboard);
  const foot = keyboard === null ? undefined : { paddingBottom: keyboard > 0 ? 8 : 'max(8px, env(safe-area-inset-bottom))' };
  return (
    <fieldset
      aria-label={label}
      data-dock
      style={foot}
      {...stylex.props(styles.set, styles.dock, keyboard === null ? styles.dockDesk : styles.dockPhone)}
    >
      {children}
    </fieldset>
  );
}

/** Properties as a row of chips: one line that scrolls sideways (`wrap`: lines that wrap, under a title). */
export function ChipRow({ label, wrap, children }: { label: string; wrap?: boolean; children: ReactNode }) {
  return (
    <fieldset aria-label={label} {...stylex.props(styles.set, styles.row, wrap && styles.wrap)}>
      {children}
    </fieldset>
  );
}

interface FormatKey<K extends string> {
  value: K;
  label: string;
  icon: string;
}

// a press keeps the text field's focus, and so the keyboard
const keepFocus = (e: { preventDefault: () => void }) => {
  e.preventDefault();
};

/** The formatting keys over the keyboard (a mention, lists, code, a quote): one tab stop, arrows between them. */
export function FormatBar<K extends string>({ keys, onPress }: { keys: readonly FormatKey<K>[]; onPress: (key: K) => void }) {
  return (
    <Toolbar aria-label="Formatting" {...stylex.props(styles.row, styles.keys)}>
      {keys.map((k) => (
        <ToolbarButton
          key={k.value}
          circle
          size="sm"
          aria-label={k.label}
          title={k.label}
          onPointerDown={keepFocus}
          onMouseDown={keepFocus}
          onClick={() => {
            onPress(k.value);
          }}
        >
          <Icon name={k.icon} size={18} />
        </ToolbarButton>
      ))}
    </Toolbar>
  );
}
