import * as stylex from '@stylexjs/stylex';
import { createContext, useContext, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { taskIndexAt } from '../lib/editing';
import { fromSlack, tidy } from '../lib/markdown';
import { colors, font, radius, space, text } from '../theme/tokens.stylex';

const styles = stylex.create({
  // inline in its line of text: no outer margins, blocks spaced by the gap
  root: { display: 'grid', gap: space.sm, minWidth: 0, overflowWrap: 'anywhere', lineHeight: 1.5 },
  p: { margin: 0 },
  // underlined: a link inside text is told apart by more than its colour
  a: { color: colors.accent, textDecoration: 'underline', textUnderlineOffset: 2 },
  strong: { fontWeight: 700 },
  code: {
    fontFamily: font.mono,
    fontSize: '0.9em',
    paddingInline: space.xxs,
    borderRadius: radius.xs,
    backgroundColor: colors.sunk,
  },
  pre: {
    margin: 0,
    padding: space.md,
    borderRadius: radius.sm,
    backgroundColor: colors.sunk,
    overflowX: 'auto',
    fontFamily: font.mono,
    fontSize: text.sm,
  },
  quote: {
    margin: 0,
    paddingInlineStart: space.md,
    borderInlineStartWidth: 3,
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: colors.line2,
    color: colors.muted,
  },
  list: { margin: 0, paddingInlineStart: space.xl, display: 'grid', gap: space.xxs },
  tasks: { paddingInlineStart: space.xxs, listStyle: 'none' },
  task: { display: 'block' },
  box: {
    width: 15,
    height: 15,
    margin: 0,
    marginInlineEnd: space.sm,
    verticalAlign: '-2px',
    accentColor: colors.accent,
    cursor: { default: 'pointer', ':disabled': 'default' },
  },
  heading: { margin: 0, fontSize: text.base, fontWeight: 700 },
  tableWrap: { overflowX: 'auto' },
  table: { borderCollapse: 'collapse', fontSize: text.sm },
  cell: {
    paddingBlock: space.xxs,
    paddingInline: space.sm,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    textAlign: 'start',
  },
  hr: { width: '100%', borderWidth: 0, height: 1, backgroundColor: colors.line },
});

// the text as shown and what ticks a box in it; null: the boxes only show
const TaskToggle = createContext<{ source: string; toggle: (n: number) => unknown } | null>(null);
const TaskIndex = createContext(-1);

function TaskItem({ offset, children }: { offset: number; children: ReactNode }) {
  const tasks = useContext(TaskToggle);
  return (
    <li {...stylex.props(styles.task)}>
      <TaskIndex.Provider value={tasks ? taskIndexAt(tasks.source, offset) : -1}>{children}</TaskIndex.Provider>
    </li>
  );
}

function TaskBox({ checked }: { checked: boolean }) {
  const tasks = useContext(TaskToggle);
  const n = useContext(TaskIndex);
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={!tasks}
      aria-label={checked ? 'Done' : 'To do'}
      onChange={() => {
        void tasks?.toggle(n);
      }}
      {...stylex.props(styles.box)}
    />
  );
}

const components: Components = {
  p: ({ children }) => <p {...stylex.props(styles.p)}>{children}</p>,
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer" {...stylex.props(styles.a)}>
      {children}
    </a>
  ),
  strong: ({ children }) => <strong {...stylex.props(styles.strong)}>{children}</strong>,
  code: ({ children, className }) =>
    className ? <code>{children}</code> : <code {...stylex.props(styles.code)}>{children}</code>,
  pre: ({ children }) => <pre {...stylex.props(styles.pre)}>{children}</pre>,
  blockquote: ({ children }) => <blockquote {...stylex.props(styles.quote)}>{children}</blockquote>,
  ul: ({ children, className }) => (
    <ul {...stylex.props(styles.list, className?.includes('contains-task-list') && styles.tasks)}>{children}</ul>
  ),
  li: ({ children, className, node }) =>
    className?.includes('task-list-item') ? (
      <TaskItem offset={node?.position?.start.offset ?? 0}>{children}</TaskItem>
    ) : (
      <li>{children}</li>
    ),
  input: ({ checked, type }) => (type === 'checkbox' ? <TaskBox checked={!!checked} /> : null),
  ol: ({ children }) => <ol {...stylex.props(styles.list)}>{children}</ol>,
  h1: ({ children }) => <p {...stylex.props(styles.heading)}>{children}</p>,
  h2: ({ children }) => <p {...stylex.props(styles.heading)}>{children}</p>,
  h3: ({ children }) => <p {...stylex.props(styles.heading)}>{children}</p>,
  table: ({ children }) => (
    <div {...stylex.props(styles.tableWrap)}>
      <table {...stylex.props(styles.table)}>{children}</table>
    </div>
  ),
  th: ({ children }) => <th {...stylex.props(styles.cell)}>{children}</th>,
  td: ({ children }) => <td {...stylex.props(styles.cell)}>{children}</td>,
  hr: () => <hr {...stylex.props(styles.hr)} />,
  img: ({ alt }) => <span>{alt}</span>, // no remote images in the hub: their alt text instead
};

// one line inside a sentence (an outcome, a status): its paragraph adds nothing around the words
const inlineComponents: Components = { ...components, p: ({ children }) => <>{children}</> };

/** Text as it was meant to look: Markdown (tables, lists, code, links, :emoji:), line breaks as written, never raw
 * HTML. `slack`: written in Slack's own markup (a message copied from Slack), read as Markdown first. `inline`: a
 * line inside a sentence, no block around it. `onToggleTask`: a task list's boxes can be ticked, each by its place
 * among the text's tasks (0, 1, …). */
export function Markdown({
  text,
  slack,
  inline,
  onToggleTask,
}: {
  text: string;
  slack?: boolean;
  inline?: boolean;
  onToggleTask?: (n: number) => unknown;
}) {
  const shown = tidy(slack ? fromSlack(text) : text);
  const body = (
    <TaskToggle.Provider value={onToggleTask ? { source: shown, toggle: onToggleTask } : null}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={inline ? inlineComponents : components}>
        {shown}
      </ReactMarkdown>
    </TaskToggle.Provider>
  );
  return inline ? <span>{body}</span> : <div {...stylex.props(styles.root)}>{body}</div>;
}
