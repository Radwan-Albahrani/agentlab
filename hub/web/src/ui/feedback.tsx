import * as stylex from '@stylexjs/stylex';
import { createToaster, Toast, ToastClose, ToastRegion, ToastTitle } from '@ui-sdk/react/toast';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { FeedbackContext } from '../lib/feedback';
import { colors, motion, radius, space, text } from '../theme/tokens.stylex';
import { ConfirmDialog } from './Dialog';
import { Icon } from './Icon';

const fading = ':is([data-starting-style], [data-ending-style])';

const styles = stylex.create({
  // the region is a top-layer popover: clear the UA popover box, then pin it bottom-right
  region: {
    position: 'fixed',
    top: 'auto',
    left: 'auto',
    insetInlineEnd: 'max(20px, env(safe-area-inset-right))',
    bottom: 'max(20px, env(safe-area-inset-bottom))',
    width: 'min(340px, calc(100vw - 32px))',
    margin: 0,
    padding: 0,
    borderWidth: 0,
    overflow: 'visible',
    backgroundColor: 'transparent',
    color: colors.fg,
    outline: 'none',
  },
  toast: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    marginBlockStart: space.sm,
    paddingBlock: space.md,
    paddingInlineStart: space.md,
    paddingInlineEnd: space.sm,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.raised,
    color: colors.fg,
    boxShadow: colors.popShadow,
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
    outlineOffset: 2,
    transitionProperty: 'opacity, transform',
    transitionDuration: '160ms',
    transitionTimingFunction: motion.settle,
    opacity: { default: 1, [fading]: 0 },
    transform: { default: 'none', [fading]: 'translateY(8px) scale(.97)' },
  },
  mark: {
    flex: 'none',
    width: 20,
    height: 20,
    borderRadius: radius.xs,
    display: 'grid',
    placeItems: 'center',
    backgroundColor: colors.okSoft,
    color: colors.ok,
  },
  markBad: { backgroundColor: colors.badSoft, color: colors.bad },
  title: {
    flexGrow: 1,
    minWidth: 0,
    margin: 0,
    fontSize: text.md,
    fontWeight: 500,
    lineHeight: 1.4,
    overflowWrap: 'anywhere',
  },
  close: {
    flex: 'none',
    appearance: 'none',
    borderWidth: 0,
    padding: space.xxs,
    borderRadius: radius.sm,
    display: 'flex',
    cursor: 'pointer',
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: { default: colors.faint, ':hover': colors.fg },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
});

export function FeedbackProvider({ children }: { children: ReactNode }) {
  const [toaster] = useState(() => createToaster<string>());
  const [ask, setAsk] = useState<{ text: string; resolve: (ok: boolean) => void } | null>(null);
  const toast = useCallback(
    (msg: string, bad = false) => {
      toaster(msg, { type: bad ? 'error' : 'info', duration: bad ? 6000 : 3200 });
    },
    [toaster],
  );
  const confirm = useCallback(
    (text: string) =>
      new Promise<boolean>((resolve) => {
        setAsk({ text, resolve });
      }),
    [],
  );
  const value = useMemo(() => ({ toast, confirm }), [toast, confirm]);
  const answer = (ok: boolean) => {
    ask?.resolve(ok);
    setAsk(null);
  };
  return (
    <FeedbackContext.Provider value={value}>
      {children}
      <ConfirmDialog text={ask?.text ?? null} onAnswer={answer} />
      <ToastRegion
        toaster={toaster}
        side="bottom"
        align="end"
        maxVisible={3}
        // it drops its name while empty, and agents read results from the page itself
        data-agent-hidden
        {...stylex.props(styles.region)}
      >
        {(t) => (
          <Toast {...stylex.props(styles.toast)}>
            <span {...stylex.props(styles.mark, t.type === 'error' && styles.markBad)}>
              <Icon name={t.type === 'error' ? 'alert' : 'check'} size={12} />
            </span>
            <ToastTitle {...stylex.props(styles.title)} />
            <ToastClose {...stylex.props(styles.close)} aria-label="Dismiss">
              <Icon name="x" size={14} />
            </ToastClose>
          </Toast>
        )}
      </ToastRegion>
    </FeedbackContext.Provider>
  );
}
