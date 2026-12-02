import * as stylex from '@stylexjs/stylex';
import { Fragment, type ReactNode } from 'react';
import { colors, font, radius, space, text } from '../theme/tokens.stylex';

const styles = stylex.create({
  base: { margin: 0, overflowWrap: 'anywhere' },
  muted: { color: colors.muted },
  faint: { color: colors.faint },
  ok: { color: colors.ok },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
  fg: { color: colors.fg },
  xs: { fontSize: text.xs },
  md: { fontSize: text.md },
  body: { fontSize: text.body },
  lg: { fontSize: text.lg },
  semibold: { fontWeight: 600 },
  bold: { fontWeight: 700 },
  mono: { fontFamily: font.mono, fontSize: text.sm, fontVariantNumeric: 'tabular-nums' },
  eyebrow: {
    fontSize: text.xxs,
    fontWeight: 500,
    color: colors.faint,
    margin: 0,
  },
  right: { textAlign: 'right' },
  block: { display: 'block' },
  kbd: {
    fontFamily: font.mono,
    fontSize: text.xxs,
    fontWeight: 500,
    paddingBlock: 1,
    paddingInline: space.xs,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
    color: colors.muted,
  },
  keyValues: {
    display: 'grid',
    gridTemplateColumns: 'auto 1fr',
    rowGap: space.xs,
    columnGap: space.xl,
    fontSize: text.md,
    margin: 0,
  },
  key: { color: colors.faint },
  value: { margin: 0, overflowWrap: 'anywhere' },
  day: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.sm,
    fontSize: text.xs,
    fontWeight: 600,
    color: colors.faint,
    '::after': { content: '""', flexGrow: 1, height: 1, backgroundColor: colors.line },
  },
});

interface TextProps {
  tone?: 'muted' | 'faint' | 'ok' | 'bad' | 'warn' | 'fg';
  size?: 'xs' | 'md' | 'body' | 'lg';
  weight?: 'semibold' | 'bold';
  mono?: boolean;
  block?: boolean;
  right?: boolean;
  children: ReactNode;
}

export function Text({ tone, size, weight, mono, block, right, children }: TextProps) {
  const Tag = block ? 'div' : 'span';
  return (
    <Tag
      {...stylex.props(
        styles.base,
        tone && styles[tone],
        size && styles[size],
        weight && styles[weight],
        mono && styles.mono,
        block && styles.block,
        right && styles.right,
      )}
    >
      {children}
    </Tag>
  );
}

export const Note = ({ children }: { children: ReactNode }) => (
  <Text tone="faint" size="md">
    {children}
  </Text>
);
/** Numbers, times, ids and commands. */
export const Mono = ({ children }: { children: ReactNode }) => <Text mono>{children}</Text>;
export const Eyebrow = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.eyebrow)}>{children}</div>;
/** Where a new day starts in a list by time: "Today", then a hairline across. The only day separator. */
export const DayRule = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.day)}>{children}</div>;
/** A key to press: <Kbd>Ctrl</Kbd> + <Kbd>Enter</Kbd>. */
export const Kbd = ({ children }: { children: ReactNode }) => <kbd {...stylex.props(styles.kbd)}>{children}</kbd>;

export const KeyValues = ({ items }: { items: [string, ReactNode][] }) => (
  <dl {...stylex.props(styles.keyValues)}>
    {items.map(([k, v]) => (
      <Fragment key={k}>
        <dt {...stylex.props(styles.key)}>{k}</dt>
        <dd {...stylex.props(styles.value)}>{v}</dd>
      </Fragment>
    ))}
  </dl>
);
