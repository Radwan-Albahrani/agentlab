import * as stylex from '@stylexjs/stylex';
import { LargeTitle } from 'liquid-glass-ui-sdk';
import { colors, font, media, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import { createContext, useContext, useLayoutEffect, useRef, type ReactNode, type RefObject } from 'react';

/** What a screen tells the bars: its title, where back goes, and its actions (at most two, the first primary). */
export interface BarConfig {
  title: string;
  back?: { label: string; to: string };
  actions?: ReactNode;
}

interface BarSlot {
  set: (bar: BarConfig) => void;
  largeTitle: RefObject<HTMLHeadingElement | null>;
}

export const BarContext = createContext<BarSlot | null>(null);

const styles = stylex.create({
  screen: { display: 'grid', alignContent: 'start', gap: { default: 26, [media.desktop]: space.huge }, minWidth: 0 },
  head: { display: 'grid', gap: space.sm, minWidth: 0 },
  status: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    flexWrap: 'wrap',
    marginTop: -6,
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.subhead,
  },
});

/**
 * One screen: a large title the bar collapses as you scroll, one quiet status line under it (never a sentence), then
 * its groups, spaced as Settings spaces them. `actions` go in the bar: one glass capsule, at most two buttons.
 */
export function Screen({ title, status, back, actions, children }: BarConfig & { status?: ReactNode; children: ReactNode }) {
  const slot = useContext(BarContext);
  const own = useRef<HTMLHeadingElement>(null);
  const set = slot?.set;
  useLayoutEffect(() => {
    set?.({ title, back, actions });
  }, [set, title, back?.label, back?.to, actions]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <article aria-labelledby="screen-title" {...stylex.props(styles.screen)}>
      <header {...stylex.props(styles.head)}>
        <LargeTitle ref={slot?.largeTitle ?? own} id="screen-title">
          {title}
        </LargeTitle>
        {status && <div {...stylex.props(styles.status)}>{status}</div>}
      </header>
      {children}
    </article>
  );
}
