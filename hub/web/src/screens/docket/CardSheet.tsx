import * as stylex from '@stylexjs/stylex';
import { useState, type ReactNode } from 'react';
import { useDocketCard } from '../../api/docket';
import type { Docket, DocketCard, DocketColumnId, DocketLogEntry, DocketReply } from '../../api/types';
import { ageIn, COLUMN_IDS, isRunning, PRIORITIES, PRIORITY_LABEL, stageLabel, stepOf, STEPS } from '../../lib/docket';
import { useFeedback } from '../../lib/feedback';
import { ago } from '../../lib/format';
import { useNow } from '../../lib/useNow';
import { colors, font, radius, space, text } from '../../theme/tokens.stylex';
import { Button, LinkButton } from '../../ui/Button';
import { Sheet } from '../../ui/Dialog';
import { Icon } from '../../ui/Icon';
import { SubmitField, TextArea } from '../../ui/inputs';
import { Markdown } from '../../ui/Markdown';
import { PickMenu } from '../../ui/Menu';
import { LiveLine } from '../../ui/motion';
import { Chip } from '../../ui/status';
import { KeyValues } from '../../ui/text';
import { When } from '../../ui/When';
import { PrLine, RunLine, SpokenOnly, Waits } from './CardFace';

const styles = stylex.create({
  body: { display: 'grid', gap: space.xxl, minWidth: 0, paddingBlockEnd: space.xxl },
  title: {
    width: '100%',
    minWidth: 0,
    margin: 0,
    padding: space.xs,
    marginInline: `calc(-1 * ${space.xs})`,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: { default: 'transparent', ':hover': colors.line, ':focus': colors.accent },
    borderRadius: radius.md,
    backgroundColor: 'transparent',
    color: colors.fg,
    fontFamily: font.display,
    fontSize: text.xl,
    fontWeight: 650,
    lineHeight: 1.25,
    resize: 'none',
    // as tall as the title, not the textarea's two rows
    fieldSizing: 'content',
    outline: 'none',
  },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: space.sm, minWidth: 0 },
  section: { display: 'grid', gap: space.sm, minWidth: 0 },
  label: { margin: 0, fontSize: text.xs, fontWeight: 600, color: colors.faint },
  // a decision waits in place, framed in amber
  ask: {
    display: 'grid',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.warnLine,
    backgroundColor: colors.panel,
  },
  askHead: { display: 'flex', alignItems: 'center', gap: space.xs, fontSize: text.sm, fontWeight: 600, color: colors.warn },
  askText: { margin: 0, fontSize: text.md, overflowWrap: 'anywhere' },
  steps: {
    display: 'grid',
    gridTemplateColumns: 'repeat(5, minmax(0, 1fr))',
    gap: space.xxs,
    margin: 0,
    padding: 0,
    listStyle: 'none',
  },
  step: { display: 'grid', gap: space.xxs, fontSize: text.xs, color: colors.faint, minWidth: 0 },
  stepBar: { height: 4, borderRadius: 2, backgroundColor: colors.line },
  stepDone: { backgroundColor: colors.ok },
  stepNow: { backgroundColor: colors.info },
  stepWaits: { backgroundColor: colors.warn },
  stepFailed: { backgroundColor: colors.bad },
  stepLabelNow: { color: colors.fg, fontWeight: 600 },
  live: {
    position: 'relative',
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: space.sm,
    paddingBlockEnd: space.xs,
    fontSize: text.sm,
  },
  note: { margin: 0, fontSize: text.sm, color: colors.muted },
  plan: { display: 'grid', gap: space.xs, margin: 0, padding: 0, listStyle: 'none' },
  planItem: { display: 'flex', alignItems: 'flex-start', gap: space.sm, fontSize: text.md },
  check: {
    display: 'inline-grid',
    placeItems: 'center',
    width: 18,
    height: 18,
    flexShrink: 0,
    marginBlockStart: 1,
    borderRadius: radius.xs,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.control,
    color: colors.ok,
  },
  checkDone: { borderColor: colors.okLine, backgroundColor: colors.okSoft },
  planDone: { color: colors.muted, textDecoration: 'line-through' },
  prose: {
    padding: space.lg,
    borderRadius: radius.lg,
    backgroundColor: colors.sunk,
    fontSize: text.md,
    minWidth: 0,
    overflowWrap: 'anywhere',
  },
  faint: { color: colors.faint, fontSize: text.md, margin: 0 },
  log: { display: 'grid', gap: space.sm, margin: 0, padding: 0, listStyle: 'none' },
  logItem: { display: 'grid', gridTemplateColumns: '16px minmax(0, 1fr)', gap: space.sm, fontSize: text.sm },
  logIcon: { color: colors.faint, display: 'flex', paddingBlockStart: 2 },
  logText: { minWidth: 0, overflowWrap: 'anywhere' },
  logMeta: { color: colors.faint, fontSize: text.xs },
  actions: { display: 'flex', flexWrap: 'wrap', gap: space.sm },
});

type Act = (body: Record<string, unknown>, opts?: { quiet?: boolean; rethrow?: boolean }) => Promise<DocketReply | null>;

/** A card whole, in a sheet (a panel at the right on a desktop): its title and text to edit, where its run stands, any
 * decision waiting on you, its plan, its pull request, its history and what can be done with it. */
export function CardSheet({
  agent,
  d,
  id,
  side,
  names,
  act,
  onMove,
  onAssign,
  onClose,
}: {
  agent: string;
  d: Docket;
  id: string | null;
  side: boolean;
  names: Record<DocketColumnId, string>;
  act: Act;
  onMove: (id: string, column: DocketColumnId, before: string | null) => unknown;
  onAssign: (card: DocketCard) => unknown;
  onClose: () => void;
}) {
  const whole = useDocketCard(agent, id);
  // the board's copy first (it moves at once), the card's own read for its history
  const card = d.cards.find((c) => c.id === id) ?? whole.data?.card ?? null;
  const label = card ? [card.linear_key, names[card.column]].filter(Boolean).join(' · ') : 'Card';
  return (
    <Sheet
      open={id !== null}
      onOpenChange={(o) => {
        if (!o) onClose();
      }}
      label={label}
      side={side}
    >
      {card && (
        <Body
          key={card.id}
          card={card}
          d={d}
          log={whole.data?.log ?? []}
          names={names}
          act={act}
          onMove={onMove}
          onAssign={onAssign}
          onClose={onClose}
        />
      )}
    </Sheet>
  );
}

function Body({
  card,
  d,
  log,
  names,
  act,
  onMove,
  onAssign,
  onClose,
}: {
  card: DocketCard;
  d: Docket;
  log: DocketLogEntry[];
  names: Record<DocketColumnId, string>;
  act: Act;
  onMove: (id: string, column: DocketColumnId, before: string | null) => unknown;
  onAssign: (card: DocketCard) => unknown;
  onClose: () => void;
}) {
  const now = useNow(1000);
  const { confirm } = useFeedback();
  const running = isRunning(card);
  const edit = (values: Record<string, unknown>) => act({ op: 'edit', card: card.id, ...values });
  const archive = async () => {
    const ok = await confirm(
      `Archive “${card.title}”? It leaves the board${card.linear_key ? '; in Linear it is canceled, never deleted' : ''}.`,
      {
        action: 'Archive',
        danger: true,
      },
    );
    if (ok && (await act({ op: 'archive', card: card.id }))) onClose();
  };
  return (
    <div {...stylex.props(styles.body)}>
      <TitleField key={card.title} title={card.title} onSave={(title) => edit({ title })} />
      <div {...stylex.props(styles.row)}>
        <PickMenu
          label={card.priority ? PRIORITY_LABEL[card.priority] : 'Priority'}
          icon="sort"
          value={String(card.priority)}
          options={PRIORITIES.map((p) => ({ value: String(p), label: PRIORITY_LABEL[p] }))}
          onChange={(v) => {
            void edit({ priority: Number(v) });
          }}
        />
        <PickMenu
          label={`Move to…`}
          icon="next"
          value={card.column}
          options={COLUMN_IDS.map((c) => ({ value: c, label: names[c] }))}
          onChange={(c) => {
            if (c !== card.column) void onMove(card.id, c, null);
          }}
        />
        {d.projects.length > 0 && (
          <PickMenu
            label={card.project || 'Project'}
            icon="files"
            value={card.project}
            options={d.projects.map((p) => ({ value: p, label: p }))}
            onChange={(project) => {
              void edit({ project });
            }}
          />
        )}
        <Button
          label={card.agent ? 'Take off the agent' : 'Assign to the agent'}
          icon="bot"
          small
          variant={card.agent ? 'default' : 'primary'}
          onClick={() => onAssign(card)}
        />
      </div>
      {card.ask && <Decision card={card} d={d} now={now} act={act} />}
      <Run card={card} now={now} />
      {card.plan.length > 0 && (
        <section {...stylex.props(styles.section)} aria-label="Plan">
          <h3 {...stylex.props(styles.label)}>Plan</h3>
          <ul {...stylex.props(styles.plan)}>
            {card.plan.map((s) => (
              <li key={s.text} {...stylex.props(styles.planItem)}>
                <span {...stylex.props(styles.check, s.done && styles.checkDone)} aria-hidden>
                  {s.done && <Icon name="check" size={13} />}
                </span>
                <span {...stylex.props(s.done && styles.planDone)}>
                  <SpokenOnly>{s.done ? 'Done: ' : 'To do: '}</SpokenOnly>
                  {s.text}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {card.pr && (
        <section {...stylex.props(styles.section)} aria-label="Pull request">
          <h3 {...stylex.props(styles.label)}>Pull request</h3>
          <div {...stylex.props(styles.row)}>
            <PrLine card={card} />
            {card.rounds > 0 && (
              <span {...stylex.props(styles.faint)}>
                · fix round {card.rounds} of {d.settings.rounds}
              </span>
            )}
          </div>
          {card.pr_url && (
            <div>
              <LinkButton to={card.pr_url} label={`Open ${card.pr}`} icon="github" small />
            </div>
          )}
        </section>
      )}
      <Description body={card.body} onSave={(body) => edit({ body })} />
      <section {...stylex.props(styles.section)} aria-label="Details">
        <h3 {...stylex.props(styles.label)}>Details</h3>
        <KeyValues
          items={[
            ['Column', `${names[card.column]}, for ${ageIn(card, now)}`],
            [
              'Labels',
              card.labels.length ? (
                <span {...stylex.props(styles.row)}>
                  {card.labels.map((l) => (
                    <Chip key={l}>{l}</Chip>
                  ))}
                </span>
              ) : (
                '—'
              ),
            ],
            ['Written by', card.author_owner ? 'You' : card.author || 'Someone else'],
            ['From', card.origin === 'linear' ? 'Linear' : card.origin === 'agent' ? 'The agent (a proposal)' : 'This hub'],
            ...(card.linear_key ? [['Linear', <LinearState key="l" card={card} act={act} />] as [string, ReactNode]] : []),
            ...(card.branch ? [['Branch', <code key="b">{card.branch}</code>] as [string, ReactNode]] : []),
            ['Created', <When key="c" t={card.created} />],
          ]}
        />
      </section>
      <div {...stylex.props(styles.actions)}>
        {!running && card.column !== 'done' && (
          <Button label="Start now" icon="power" small onClick={() => act({ op: 'start', card: card.id })} />
        )}
        {running && <Button label="Stop" icon="x" small onClick={() => act({ op: 'stop', card: card.id })} />}
        {card.thread_link && <LinkButton to={card.thread_link} label="Open the T3 chat" icon="chat" small />}
        {card.linear_url && <LinkButton to={card.linear_url} label="Open in Linear" icon="ext" small />}
        <Button label="Archive" icon="trash" small variant="danger" onClick={archive} />
      </div>
      <Timeline log={log} names={names} />
    </div>
  );
}

/** The title, edited in place: saved when it loses focus or on Enter. */
function TitleField({ title, onSave }: { title: string; onSave: (title: string) => unknown }) {
  const [value, setValue] = useState(title);
  const save = () => {
    const next = value.trim();
    if (next && next !== title) void onSave(next);
    else setValue(title);
  };
  return (
    <TextArea
      value={value}
      onChange={setValue}
      label="Title"
      look={styles.title}
      spellCheck
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={save}
    />
  );
}

function Description({ body, onSave }: { body: string; onSave: (body: string) => Promise<unknown> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(body);
  return (
    <section {...stylex.props(styles.section)} aria-label="Description">
      <div {...stylex.props(styles.row)}>
        <h3 {...stylex.props(styles.label)}>Description</h3>
        {!editing && (
          <Button
            label="Edit"
            icon="edit"
            variant="quiet"
            small
            onClick={() => {
              setValue(body);
              setEditing(true);
            }}
          />
        )}
      </div>
      {editing ? (
        <>
          <TextArea
            value={value}
            onChange={setValue}
            label="Description"
            prose
            placeholder="What it is, and what done looks like"
          />
          <div {...stylex.props(styles.actions)}>
            <Button
              label="Save"
              variant="primary"
              small
              onClick={async () => {
                await onSave(value);
                setEditing(false);
              }}
            />
            <Button
              label="Cancel"
              variant="quiet"
              small
              onClick={() => {
                setEditing(false);
              }}
            />
          </div>
        </>
      ) : body ? (
        <div {...stylex.props(styles.prose)}>
          <Markdown text={body} />
        </div>
      ) : (
        <p {...stylex.props(styles.faint)}>No description.</p>
      )}
    </section>
  );
}

const ASK_TITLE = {
  plan: 'The plan waits for your OK',
  merge: 'Ready to merge',
  start: 'Start it?',
  stop: 'Stop the run?',
  project: 'Which repository?',
};

/** What the card waits on you for, decided right here. A merge OK can be taken back for 6 seconds. */
function Decision({ card, d, now, act }: { card: DocketCard; d: Docket; now: number; act: Act }) {
  const a = card.ask;
  const { undoable } = useFeedback();
  const [changing, setChanging] = useState(false);
  const [project, setProject] = useState(card.project || d.projects[0] || '');
  if (!a) return null;
  const decide = (yes: boolean, extra: Record<string, unknown> = {}) => act({ op: 'decide', card: card.id, yes, ...extra });
  const undo = async () =>
    (await act({ op: 'undo', card: card.id }, { quiet: true, rethrow: true }))?.message ?? 'Undone: nothing was merged.';
  const merging = a.kind === 'merge' && a.merge_at > now;
  return (
    <section {...stylex.props(styles.ask)} aria-label="Needs you">
      <div {...stylex.props(styles.askHead)}>
        <Icon name="alert" size={15} />
        Needs you · {ASK_TITLE[a.kind]}
      </div>
      <p {...stylex.props(styles.askText)}>{a.text}</p>
      {merging ? (
        <div {...stylex.props(styles.row)}>
          <span {...stylex.props(styles.note)}>Merging in {Math.max(1, Math.ceil(a.merge_at - now))} s</span>
          <Button label="Undo" small onClick={() => act({ op: 'undo', card: card.id })} />
        </div>
      ) : a.kind === 'project' ? (
        <div {...stylex.props(styles.row)}>
          <PickMenu
            label={project || 'Pick one'}
            icon="files"
            value={project}
            options={d.projects.map((p) => ({ value: p, label: p }))}
            onChange={setProject}
          />
          <Button
            label="Work there"
            variant="primary"
            small
            disabled={!project}
            onClick={() => decide(true, { text: project })}
          />
        </div>
      ) : (
        <div {...stylex.props(styles.row)}>
          <Button
            label={a.yes || 'Yes'}
            variant="primary"
            small
            onClick={async () => {
              const r = await decide(true);
              if (r && a.kind === 'merge') undoable(`Merging ${card.pr || card.title}`, Date.now() + 6000, undo, 'Merges in');
            }}
          />
          <Button label={a.no || 'No'} small variant={a.kind === 'plan' ? 'danger' : 'default'} onClick={() => decide(false)} />
          {a.kind === 'plan' && !changing && (
            <Button
              label="Change it…"
              variant="quiet"
              small
              onClick={() => {
                setChanging(true);
              }}
            />
          )}
        </div>
      )}
      {changing && (
        <SubmitField
          placeholder="What to do differently"
          button="Send"
          onSubmit={async (text) => {
            if (text.trim() && (await decide(false, { text: text.trim() }))) setChanging(false);
          }}
        />
      )}
    </section>
  );
}

/** Plan → Work → PR → Review → Merge, the step it is on in its colour (steel running, amber waiting on you, coral
 * failed), with the live line under it while the agent works. */
function Run({ card, now }: { card: DocketCard; now: number }) {
  const step = stepOf(card);
  const running = isRunning(card) && card.waits_on === '';
  return (
    <section {...stylex.props(styles.section)} aria-label="Progress">
      <ol {...stylex.props(styles.steps)}>
        {STEPS.map((s, i) => {
          const done = i < step;
          const here = i === step;
          const look =
            here && card.waits_on === 'you'
              ? styles.stepWaits
              : here && (card.stage === 'failed' || card.waits_on === 'stuck')
                ? styles.stepFailed
                : here
                  ? styles.stepNow
                  : done
                    ? styles.stepDone
                    : null;
          return (
            <li key={s} {...stylex.props(styles.step)} aria-current={here ? 'step' : undefined}>
              <span {...stylex.props(styles.stepBar, look)} />
              <span {...stylex.props(here && styles.stepLabelNow)}>{s}</span>
            </li>
          );
        })}
      </ol>
      <div {...stylex.props(styles.live)}>
        {!card.ask && <Waits card={card} />}
        {card.stage ? (
          <RunLine card={card} now={now} />
        ) : (
          <span {...stylex.props(styles.note)}>
            {card.agent ? 'The agent picks it up from Ready.' : 'Not assigned to the agent: it waits for you.'}
          </span>
        )}
        {running && <LiveLine />}
      </div>
      {card.note && <p {...stylex.props(styles.note)}>{card.note}</p>}
      {card.risk && (
        <p {...stylex.props(styles.note)}>
          Risk: {card.risk}
          {card.reasons.length ? ` (${card.reasons.join(', ')})` : ''}
        </p>
      )}
    </section>
  );
}

function LinearState({ card, act }: { card: DocketCard; act: Act }) {
  return (
    <span {...stylex.props(styles.row)}>
      <span>{card.linear_key}</span>
      {card.synced === 'pending' && <span {...stylex.props(styles.faint)}>syncing…</span>}
      {card.synced === 'error' && (
        <>
          <span {...stylex.props(styles.faint)}>{card.sync_note || 'Linear: not synced'}</span>
          <Button label="Retry" icon="refresh" small onClick={() => act({ op: 'retry', card: card.id })} />
        </>
      )}
    </span>
  );
}

const BY: Record<string, string> = { owner: 'You', pipeline: 'Agent', linear: 'Linear', '': 'You' };

function logLine(e: DocketLogEntry, names: Record<DocketColumnId, string>): [string, string] {
  const col = (c: string) => (c in names ? names[c as DocketColumnId] : c);
  switch (e.kind) {
    case 'created':
      return ['plus', `Created in ${col(e.to)}`];
    case 'edited':
      return ['edit', `Changed the ${e.detail || 'card'}`];
    case 'moved':
      return ['next', `Moved from ${col(e.from)} to ${col(e.to)}`];
    case 'reordered':
      return ['sort', 'Reordered'];
    case 'assigned':
      return ['bot', 'Assigned to the agent'];
    case 'unassigned':
      return ['bot', 'Taken off the agent'];
    case 'archived':
      return ['trash', 'Archived'];
    case 'stage':
      return ['history', `${stageLabel(e.to as DocketCard['stage']) || 'Idle'}${e.detail ? `: ${e.detail}` : ''}`];
    case 'asked':
      return ['alert', `Asked you: ${e.detail}`];
    case 'decided':
      return ['check', `Decided: ${e.detail}`];
    case 'sync':
      return ['refresh', `Linear: ${e.detail}`];
    case 'conflict':
      return ['alert', `Conflict: ${e.detail}`];
    case 'comment':
      return ['chat', e.detail];
    default:
      return ['history', e.detail || e.kind];
  }
}

function Timeline({ log, names }: { log: DocketLogEntry[]; names: Record<DocketColumnId, string> }) {
  if (!log.length) return null;
  return (
    <section {...stylex.props(styles.section)} aria-label="History">
      <h3 {...stylex.props(styles.label)}>History</h3>
      <ol {...stylex.props(styles.log)}>
        {log.map((e, i) => {
          const [icon, line] = logLine(e, names);
          return (
            <li key={`${e.at}-${i}`} {...stylex.props(styles.logItem)}>
              <span {...stylex.props(styles.logIcon)}>
                <Icon name={icon} size={14} />
              </span>
              <span {...stylex.props(styles.logText)}>
                {line}
                <br />
                <span {...stylex.props(styles.logMeta)}>
                  {BY[e.by] ?? e.by} · {ago(e.at)}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
