import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { colors, media, space, text } from '../theme/tokens.stylex';

const styles = stylex.create({
  list: { display: 'grid' },
  setting: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr) minmax(0, 1.6fr)', [media.narrow]: '1fr' },
    gap: { default: space.xxl, [media.narrow]: space.md },
    padding: space.xxl,
    alignItems: 'start',
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
  // a sheet's row: flush with the headings over it
  flush: { gridTemplateColumns: '1fr', gap: space.md, paddingBlock: space.lg, paddingInline: 0 },
  end: { gridTemplateColumns: 'minmax(0, 1fr) auto', gap: space.lg, alignItems: 'center' },
  label: { fontWeight: 700 },
  flushLabel: { fontWeight: 500 },
  help: { marginBlockStart: space.xxs, marginBlockEnd: '0', marginInline: 0, color: colors.muted, fontSize: text.md },
});

export const Settings = ({ children }: { children: ReactNode }) => <div {...stylex.props(styles.list)}>{children}</div>;

/** A setting: its label and help, the control beside them (under them when narrow). `flush`: a sheet's row, flush
 * with the headings over it, its control at the row's end (a switch, a menu) or below the label (a wide one). */
export function Setting({
  label,
  help,
  flush,
  children,
}: {
  label: string;
  help?: string;
  flush?: 'end' | 'below';
  children: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.setting, !!flush && styles.flush, flush === 'end' && styles.end)}>
      <div>
        <div {...stylex.props(styles.label, !!flush && styles.flushLabel)}>{label}</div>
        {help && <p {...stylex.props(styles.help)}>{help}</p>}
      </div>
      {children}
    </div>
  );
}
