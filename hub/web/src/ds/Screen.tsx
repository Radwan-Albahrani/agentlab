import * as stylex from '@stylexjs/stylex';
import { LargeTitle } from 'liquid-glass-ui-sdk';
import { colors, font, media, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ReactNode,
  type RefObject,
} from 'react';
import type { RowAction } from './RowMenu';

/** One of a screen's own items in the bar's one ••• menu: its other actions, and its primary one for phones too. */
type ScreenMenuItem = RowAction;

/** How wide a screen runs on a desktop: `wide` fills the window (a board), `readable` keeps a form or long text to a
 * line length; the rest sit in a roomy column. Phones are always the full width. */
export type ScreenWidth = 'wide' | 'readable';

/** What a screen tells the bars: its title, where back goes, its actions (at most two, the first primary), its own
 * items for the ••• menu and its width, which the bars' actions line up with. */
export interface BarConfig {
  title: string;
  back?: { label: string; to: string };
  actions?: ReactNode;
  menu?: ScreenMenuItem[];
  width?: ScreenWidth;
}

interface BarSlot {
  set: (bar: BarConfig) => void;
  largeTitle: RefObject<HTMLHeadingElement | null>;
}

export const BarContext = createContext<BarSlot | null>(null);

// the screen's actions and menu items as it last drew them, and the bars that show them
let shownActions: ReactNode = null;
let shownMenu: readonly ScreenMenuItem[] = [];
const listeners = new Set<() => void>();
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
};
const readActions = () => shownActions;
const readMenu = () => shownMenu;
const NO_MENU: ScreenMenuItem[] = [];

/** The current screen's actions, in the bar. */
function ScreenActions() {
  return useSyncExternalStore(subscribe, readActions);
}

/** The current screen's own items, first in the bar's ••• menu (empty when it has none). */
export function useScreenMenu() {
  return useSyncExternalStore(subscribe, readMenu);
}

const styles = stylex.create({
  screen: { display: 'grid', alignContent: 'start', gap: { default: 26, [media.desktop]: space.huge }, minWidth: 0 },
  head: { display: 'grid', gap: space.sm, minWidth: 0 },
  // whose page it is, above its title, as a contact's picture sits above their name
  mark: { display: 'flex', marginBottom: space.xs },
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
  // a part and its dot wrap together, so a line never ends on a dot
  // pulled back by half the line's gap, so its dot sits as far from the part before it as from its own text
  part: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: `calc(${space.md} / 2)`,
    marginInlineStart: `calc(${space.md} / -2)`,
    minWidth: 0,
  },
  // an inline title: the phone's bar shows it small and centred; a desktop, which has no bar title, over the page
  inline: {
    margin: 0,
    textAlign: 'center',
    fontFamily: font.sans,
    fontSize: type.headline,
    fontWeight: 600,
    position: { default: 'absolute', [media.desktop]: 'static' },
    width: { default: 1, [media.desktop]: 'auto' },
    height: { default: 1, [media.desktop]: 'auto' },
    overflow: { default: 'hidden', [media.desktop]: 'visible' },
    clipPath: { default: 'inset(50%)', [media.desktop]: 'none' },
    whiteSpace: 'nowrap',
  },
  inlineScreen: { gap: { default: space.xxxl, [media.desktop]: space.xxl } },
});

/** A later part of a screen's status line, after its dot: Live · Slack. */
export const StatusPart = ({ children }: { children: ReactNode }) => (
  <span {...stylex.props(styles.part)}>
    <span aria-hidden>·</span>
    <span>{children}</span>
  </span>
);

/**
 * One screen: a large title the bar collapses as you scroll, one quiet status line under it (never a sentence), then
 * its groups, spaced as Settings spaces them. `actions` go in the bar: one glass capsule, at most two buttons.
 * `inline`: the title stays small in the bar (an issue's key), and the page's own heading comes first.
 */
export function Screen({
  title,
  status,
  back,
  actions,
  menu = NO_MENU,
  mark,
  inline,
  width,
  children,
}: BarConfig & { status?: ReactNode; mark?: ReactNode; inline?: boolean; children: ReactNode }) {
  const slot = useContext(BarContext);
  const own = useRef<HTMLHeadingElement>(null);
  const set = slot?.set;
  const hasActions = actions !== undefined && actions !== null && actions !== false;
  // the bar reads these from the store, so a screen drawing new ones never redraws the shell (and so itself)
  useLayoutEffect(() => {
    if (shownActions === actions && shownMenu === menu) return;
    shownActions = actions;
    shownMenu = menu;
    for (const l of listeners) l();
  });
  // a screen gone takes its items with it
  useLayoutEffect(
    () => () => {
      shownActions = null;
      shownMenu = NO_MENU;
      for (const l of listeners) l();
    },
    [],
  );
  useLayoutEffect(() => {
    set?.({ title, back, actions: hasActions ? <ScreenActions /> : undefined, width });
  }, [set, title, back?.label, back?.to, hasActions, width]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    document.title = `${title} · Agents`;
  }, [title]);
  // with no large title in the page, the bar shows its own from the start
  if (inline)
    return (
      <article aria-labelledby="screen-title" {...stylex.props(styles.screen, styles.inlineScreen)}>
        <h1 id="screen-title" {...stylex.props(styles.inline)}>
          {title}
        </h1>
        {children}
      </article>
    );
  return (
    <article aria-labelledby="screen-title" {...stylex.props(styles.screen)}>
      <header {...stylex.props(styles.head)}>
        {mark && <div {...stylex.props(styles.mark)}>{mark}</div>}
        <LargeTitle ref={slot?.largeTitle ?? own} id="screen-title">
          {title}
        </LargeTitle>
        {status && <div {...stylex.props(styles.status)}>{status}</div>}
      </header>
      {children}
    </article>
  );
}
