import * as stylex from '@stylexjs/stylex';
import {
  Icon,
  Menu,
  MenuContent,
  MenuContextTrigger,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from 'liquid-glass-ui-sdk';
import { colors, font, media, radius, size, space, type } from 'liquid-glass-ui-sdk/tokens.stylex';
import type { ReactNode } from 'react';
import { useWide } from './hooks/useMedia';
import { glyph } from './marks';
import { MenuActions, type RowAction } from './RowMenu';

// An issue's comments as Linear has them: one card per thread, its comments split by hairlines, each with its whole
// menu behind ··· (and a long press), and the activity between the cards as slim lines.

const styles = stylex.create({
  card: {
    display: 'grid',
    minWidth: 0,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    borderRadius: radius.md,
    backgroundColor: colors.panel,
    transitionProperty: 'border-color, box-shadow',
    transitionDuration: '200ms',
  },
  // the thread the composer is answering
  marked: { borderColor: colors.accent, boxShadow: `0 0 0 1px ${colors.accent}` },
  item: {
    minWidth: 0,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  // a long press opens the menu, not the browser's text selection
  press: {
    display: 'block',
    userSelect: { default: null, [media.coarse]: 'none' },
    // oxlint-disable-next-line stylex/valid-styles -- iOS Safari's own long-press callout (a link in a comment)
    WebkitTouchCallout: { default: null, [media.coarse]: 'none' },
  },
  comment: {
    display: 'grid',
    gridTemplateColumns: '24px minmax(0, 1fr) auto',
    columnGap: space.md,
    rowGap: space.sm,
    alignItems: 'center',
    paddingBlock: space.lg,
    paddingInline: space.lg,
    fontFamily: font.sans,
  },
  face: { display: 'grid', justifyItems: 'center' },
  head: { display: 'flex', alignItems: 'baseline', gap: space.sm, minWidth: 0, whiteSpace: 'nowrap' },
  name: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', fontSize: type.subhead, fontWeight: 700 },
  tag: {
    flexShrink: 0,
    paddingInline: space.xs,
    borderRadius: radius.xs,
    backgroundColor: colors.idleSoft,
    color: colors.muted,
    fontSize: 11,
    fontWeight: 600,
  },
  time: { flexShrink: 0, fontSize: type.footnote, color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  // the menu's 44px target takes no height or edge room of its own
  more: { gridColumn: 3, marginBlock: -10, marginInlineEnd: -10 },
  target: {
    width: { default: size.touch, [media.desktop]: 32 },
    height: { default: size.touch, [media.desktop]: 32 },
    color: colors.muted,
  },
  body: {
    gridColumnStart: 1,
    gridColumnEnd: -1,
    display: 'grid',
    gap: space.md,
    minWidth: 0,
    fontSize: 15,
    lineHeight: '21px',
  },
  emojis: { display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' },
  emoji: { justifyContent: 'center', fontSize: 20 },
  line: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    minHeight: 28,
    paddingInline: space.lg,
    fontFamily: font.sans,
    fontSize: type.footnote,
    color: colors.muted,
    minWidth: 0,
  },
  lineIcon: { display: 'grid', justifyItems: 'center', width: 24, flexShrink: 0 },
  lineText: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  lineEnd: { flexShrink: 0, fontVariantNumeric: 'tabular-nums' },
  // a line inside a card: a companion thinking, a resolved thread
  inCard: { paddingBlock: space.md, minHeight: size.touch },
  wrap: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  reply: {
    appearance: 'none',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    width: '100%',
    minHeight: size.touch,
    paddingInline: space.lg,
    borderWidth: 0,
    borderRadius: radius.md,
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    color: colors.muted,
    fontFamily: font.sans,
    fontSize: type.subhead,
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: { default: 'none', ':focus-visible': 'solid' },
    outlineWidth: 2,
    outlineOffset: -2,
    outlineColor: colors.focus,
  },
  slot: { paddingBlock: space.md, paddingInline: space.lg },
});

/** A thread's card: its `children` are ThreadComment, ThreadStatus, ThreadReply and ThreadSlot. `marked`: the composer
 * is answering it. */
export function ThreadCard({ anchor, marked, children }: { anchor?: string; marked?: boolean; children: ReactNode }) {
  return (
    <div id={anchor} data-marked={marked ? true : undefined} {...stylex.props(styles.card, marked && styles.marked)}>
      {children}
    </div>
  );
}

interface CommentMenuSpec {
  label: string;
  /** Said at the menu's head ("Only in Docket", "Edited"). */
  notes: string[];
  /** Emojis to react with. */
  reactions: readonly string[];
  onReact: (emoji: string) => void;
  actions: RowAction[];
}

/** A comment in a thread's card: face, name, tag and time on one line, the ··· menu at its end (a long press opens it
 * too), the words under across the card. */
export function ThreadComment({
  anchor,
  label,
  face,
  name,
  tag,
  time,
  menu,
  children,
}: {
  /** Its place on the page, for a link to open at it (#comment-<id>). */
  anchor: string;
  label: string;
  face: ReactNode;
  name: string;
  tag?: string | undefined;
  time: string;
  menu?: CommentMenuSpec | undefined;
  children: ReactNode;
}) {
  const wide = useWide();
  const comment = (more: ReactNode) => (
    <article id={anchor} aria-label={label} {...stylex.props(styles.comment)}>
      <div {...stylex.props(styles.face)}>{face}</div>
      <div {...stylex.props(styles.head)}>
        <span {...stylex.props(styles.name)}>{name}</span>
        {tag && <span {...stylex.props(styles.tag)}>{tag}</span>}
        <span {...stylex.props(styles.time)}>{time}</span>
      </div>
      {more}
      <div {...stylex.props(styles.body)}>{children}</div>
    </article>
  );
  if (!menu) return <div {...stylex.props(styles.item)}>{comment(null)}</div>;
  return (
    <div {...stylex.props(styles.item)}>
      <Menu>
        <MenuContextTrigger disabled={wide} {...stylex.props(styles.press)}>
          {comment(
            <span {...stylex.props(styles.more)}>
              <MenuTrigger variant="circle" size="sm" bare aria-label={menu.label} {...stylex.props(styles.target)}>
                <Icon name={glyph('more')} />
              </MenuTrigger>
            </span>,
          )}
        </MenuContextTrigger>
        <MenuContent align="end">
          {menu.notes.length > 0 && (
            <MenuGroup>
              <MenuGroupLabel>{menu.notes.join(' · ')}</MenuGroupLabel>
            </MenuGroup>
          )}
          {menu.reactions.length > 0 && (
            <>
              <MenuGroup {...stylex.props(styles.emojis)}>
                {menu.reactions.map((emoji) => (
                  <MenuItem
                    key={emoji}
                    aria-label={`React ${emoji}`}
                    onSelect={() => {
                      menu.onReact(emoji);
                    }}
                    {...stylex.props(styles.emoji)}
                  >
                    {emoji}
                  </MenuItem>
                ))}
              </MenuGroup>
              <MenuSeparator />
            </>
          )}
          <MenuActions actions={menu.actions} />
        </MenuContent>
      </Menu>
    </div>
  );
}

/** A slim line of activity between the cards: a small icon, its words cut to one line, the time. */
export function ThreadLine({ icon, text, time }: { icon: string; text: string; time: string }) {
  return (
    <article aria-label={text} {...stylex.props(styles.line)}>
      <span aria-hidden {...stylex.props(styles.lineIcon)}>
        <Icon name={glyph(icon)} size={14} />
      </span>
      <span title={text} {...stylex.props(styles.lineText)}>
        {text}
      </span>
      <span {...stylex.props(styles.lineEnd)}>{time}</span>
    </article>
  );
}

/** A line inside a thread's card: a companion thinking, a resolved thread; `action` at its end. */
export function ThreadStatus({
  gutter,
  label,
  wrap,
  action,
  children,
}: {
  gutter: ReactNode;
  label: string;
  wrap?: boolean;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <article aria-label={label} {...stylex.props(styles.item, styles.line, styles.inCard)}>
      <span {...stylex.props(styles.lineIcon)}>{gutter}</span>
      <span {...stylex.props(styles.lineText, wrap && styles.wrap)}>{children}</span>
      {action}
    </article>
  );
}

/** A thread's foot: "Reply…" with the viewer's face. */
export function ThreadReply({ face, onPress }: { face: ReactNode; onPress: () => void }) {
  return (
    <div {...stylex.props(styles.item)}>
      <button type="button" onClick={onPress} {...stylex.props(styles.reply)}>
        <span {...stylex.props(styles.lineIcon)}>{face}</span>
        Reply…
      </button>
    </div>
  );
}

/** Anything else in a thread's card (a reply's editor on a desktop). */
export const ThreadSlot = ({ children }: { children: ReactNode }) => (
  <div {...stylex.props(styles.item, styles.slot)}>{children}</div>
);
