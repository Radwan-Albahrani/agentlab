import * as stylex from '@stylexjs/stylex';
import { Fragment } from 'react';
import { colors, space, text } from '../../theme/tokens.stylex';
import { Sheet } from '../../ui/Dialog';
import { Kbd } from '../../ui/text';

const styles = stylex.create({
  group: { display: 'grid', gap: space.xs, marginBlockEnd: space.lg },
  title: { fontSize: text.xs, fontWeight: 600, color: colors.muted, margin: 0 },
  list: { display: 'grid', gridTemplateColumns: '1fr auto', columnGap: space.md, rowGap: space.xs, margin: 0 },
  what: { margin: 0, fontSize: text.sm, color: colors.fg },
  keys: { margin: 0, display: 'flex', gap: space.xxs, justifyContent: 'flex-end', alignItems: 'center' },
});

const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent);
const MOD = isMac ? '⌘' : 'Ctrl';

const GROUPS: { title: string; keys: [string, string[]][] }[] = [
  {
    title: 'Anywhere on a board',
    keys: [
      ['New issue', ['C']],
      ['Search issues', ['/']],
      ['Command bar', [MOD, 'K']],
      ['These shortcuts', ['?']],
    ],
  },
  {
    title: 'Moving and picking',
    keys: [
      ['Next or previous issue', ['J', 'K']],
      ['Pick the issue', ['X']],
      ['Pick the issues passed over', ['⇧', 'J']],
      ['Pick every issue shown', [MOD, 'A']],
      ['Let go of the picked issues', ['Esc']],
    ],
  },
  {
    title: 'The picked issues, or the one under the pointer',
    keys: [
      ['Status', ['S']],
      ['Priority', ['P']],
      ['Assignee', ['A']],
      ['Assign to me', ['I']],
      ['Labels', ['L']],
      ['Project', ['⇧', 'P']],
      ['Estimate', ['⇧', 'E']],
    ],
  },
  {
    title: 'In an open issue',
    keys: [
      ['Edit the title and description', ['E']],
      ['Status, priority, assignee, labels', ['S', 'P', 'A', 'L']],
      ['Send a comment', [MOD, '↵']],
    ],
  },
];

/** Docket's keys, Linear's where it has them; "?" opens it. */
export function Shortcuts({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Sheet
      open={open}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label="Keyboard shortcuts"
    >
      {GROUPS.map((g) => (
        <section key={g.title} {...stylex.props(styles.group)}>
          <h3 {...stylex.props(styles.title)}>{g.title}</h3>
          <dl {...stylex.props(styles.list)}>
            {g.keys.map(([what, keys]) => (
              <Fragment key={what}>
                <dt {...stylex.props(styles.what)}>{what}</dt>
                <dd {...stylex.props(styles.keys)}>
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </dd>
              </Fragment>
            ))}
          </dl>
        </section>
      ))}
    </Sheet>
  );
}
