import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors, font, media, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton } from '../../ui/Button';
import { Disclosure } from '../../ui/controls';
import { Brand, Icon } from '../../ui/Icon';
import { Note } from '../../ui/text';

const styles = stylex.create({
  // the brand's mark on a square tile
  mark: {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
    color: colors.fg,
  },
  markMd: { width: 36, height: 36 },
  markLg: { width: 44, height: 44 },
  glyph: { display: 'grid', placeItems: 'center' },
  glyphMd: { transform: 'scale(1.05)' },
  glyphLg: { transform: 'scale(1.3)' },

  box: {
    display: 'grid',
    gap: space.xl,
    padding: { default: space.xxl, [media.phone]: space.lg },
    borderRadius: radius.xs,
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    minWidth: 0,
  },
  steps: { listStyle: 'none', margin: 0, padding: 0, display: 'grid' },
  step: { display: 'grid', gridTemplateColumns: '28px minmax(0, 1fr)', columnGap: space.lg },
  rail: { display: 'flex', flexDirection: 'column', alignItems: 'center' },
  line: { flex: '1', width: 1, minHeight: space.lg, marginBlock: space.xxs, backgroundColor: colors.line2 },
  lineDone: { backgroundColor: colors.okLine },
  num: {
    width: 28,
    height: 28,
    borderRadius: radius.xs,
    display: 'grid',
    placeItems: 'center',
    fontFamily: font.mono,
    fontSize: text.xs,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    color: colors.faint,
    backgroundColor: colors.panel,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    transitionProperty: 'background-color, border-color, color',
    transitionDuration: '140ms',
  },
  // amber: the one step waiting on the person
  numNow: { color: colors.accentFg, borderColor: colors.accent, backgroundColor: colors.accent },
  numDone: { color: colors.ok, borderColor: colors.okLine, backgroundColor: colors.okSoft },
  stepBody: { display: 'grid', gap: space.sm, minWidth: 0, paddingTop: 4, paddingBottom: space.xxl },
  stepBodyLast: { paddingBottom: 0 },
  title: { fontWeight: 600, fontSize: text.body, lineHeight: 1.35 },
  titleTodo: { color: colors.muted, fontWeight: 500 },
  sub: { color: colors.muted, fontSize: text.md, marginTop: -2 },
  code: {
    fontFamily: font.mono,
    fontSize: text.xxl,
    fontWeight: 600,
    fontVariantNumeric: 'tabular-nums',
    lineHeight: 1,
    letterSpacing: '.18em',
    paddingBlock: space.lg,
    paddingInlineStart: space.xxl,
    paddingInlineEnd: `calc(${space.xxl} - .18em)`,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line2,
    backgroundColor: colors.sunk,
    display: 'inline-block',
    userSelect: 'all',
  },
  term: {
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    backgroundColor: colors.sunk,
    color: colors.fg,
    borderRadius: radius.xs,
    padding: space.lg,
    fontFamily: font.mono,
    fontSize: text.xs,
    lineHeight: 1.5,
    maxHeight: 240,
    overflow: 'auto',
    marginBlockStart: 0,
    marginBlockEnd: space.sm,
    marginInline: 0,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  end: { display: 'flex', alignItems: 'center', gap: space.md, flexWrap: 'wrap' },
  result: { display: 'inline-flex', alignItems: 'center', gap: space.xs, fontWeight: 600, fontSize: text.md },
  resultOk: { color: colors.ok },
  resultBad: { color: colors.bad },
});

/** A provider's logo on a square tile. */
export function BrandMark({ name, label, size = 'md' }: { name: string; label?: string; size?: 'md' | 'lg' }) {
  return (
    <span {...stylex.props(styles.mark, size === 'lg' ? styles.markLg : styles.markMd)}>
      <span {...stylex.props(styles.glyph, size === 'lg' ? styles.glyphLg : styles.glyphMd)}>
        <Brand name={name} label={label} />
      </span>
    </span>
  );
}

export const FlowBox = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.box)}>{children}</div>;

export const Steps = ({ children }: { children: ReactNode }) => <ol {...stylex.props(styles.steps)}>{children}</ol>;

const code = (n: number) => String(n).padStart(2, '0');

/** `now`: the step waiting on the person, in amber. */
export function Step({
  n,
  done,
  now,
  last,
  title,
  sub,
  children,
}: {
  n: number;
  done?: boolean;
  now?: boolean;
  last?: boolean;
  title: string;
  sub?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li {...stylex.props(styles.step)}>
      <div {...stylex.props(styles.rail)}>
        <span {...stylex.props(styles.num, now && !done && styles.numNow, done && styles.numDone)}>
          {done ? <Icon name="check" size={14} /> : code(n)}
        </span>
        {!last && <span {...stylex.props(styles.line, done && styles.lineDone)} />}
      </div>
      <div {...stylex.props(styles.stepBody, last && styles.stepBodyLast)}>
        <div {...stylex.props(styles.title, !done && !now && styles.titleTodo)}>{title}</div>
        {sub && <div {...stylex.props(styles.sub)}>{sub}</div>}
        {children}
      </div>
    </li>
  );
}

export const DeviceCode = ({ code: c }: { code: string }) => <span {...stylex.props(styles.code)}>{c}</span>;

export function Terminal({ screen, children }: { screen: string; children?: ReactNode }) {
  return (
    <Disclosure label="Terminal">
      <pre {...stylex.props(styles.term)}>{screen}</pre>
      {children}
    </Disclosure>
  );
}

export function OpenSignInStep({
  provider,
  url,
  title = 'Open the sign-in page',
  sub,
}: {
  provider: string;
  url?: string | null;
  title?: string;
  sub?: ReactNode;
}) {
  return (
    <Step n={1} done={!!url} now={!url} title={title} sub={sub}>
      {url ? (
        <div>
          <LinkButton label={`Open ${provider} sign-in`} icon="ext" variant="primary" to={url} />
        </div>
      ) : (
        <Note>Waiting for the sign-in link…</Note>
      )}
    </Step>
  );
}

/** The flow's outcome (when known) beside its Cancel / Close button. */
export function FlowEnd({ finished, ok, onEnd }: { finished: boolean; ok?: ReactNode; onEnd: () => unknown }) {
  return (
    <div {...stylex.props(styles.end)}>
      <Button label={finished ? 'Close' : 'Cancel'} small onClick={onEnd} />
      {ok}
    </div>
  );
}

export function Result({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span {...stylex.props(styles.result, ok ? styles.resultOk : styles.resultBad)}>
      <Icon name={ok ? 'check' : 'alert'} size={16} />
      {children}
    </span>
  );
}
