import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useNudges, useRestoreNudge } from '../../api/queries';
import type { Nudge, NudgeState } from '../../api/types';
import { clock } from '../../lib/format';
import { colors, font, text } from '../../theme/tokens.stylex';
import { Button, LinkButton } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { useAct } from '../../api/useAct';
import { useFeedback } from '../../lib/feedback';
import { Section } from '../../ui/page';
import { IconBox, List, Row } from '../../ui/Row';
import type { Tone } from '../../ui/status';
import { Pill } from '../../ui/status';

const styles = stylex.create({
  title: { color: colors.fg, textDecoration: { default: 'none', ':hover': 'underline' } },
  mono: { fontFamily: font.mono, fontSize: text.sm },
});

// state -> (icon, tone, pill label); the agent's resumer moves them (apps/accounts/src/resumer.ts)
const LOOK: Record<NudgeState, [string, Tone, string]> = {
  scheduled: ['clock', 'info', 'Scheduled'],
  failed: ['alert', 'warn', 'Retrying'],
  sent: ['check', 'ok', 'Continued'],
  dropped: ['x', 'idle', 'Started again'],
  gave_up: ['alert', 'bad', 'Gave up'],
  cancelled: ['x', 'idle', 'Cancelled'],
};
const OPEN: NudgeState[] = ['scheduled', 'failed'];
const SETTLED = 'settled: '; // a dropped nudge's note when its chat was settled, before why

function look(n: Nudge): [string, Tone, string] {
  return n.state === 'dropped' && n.note.startsWith(SETTLED) ? ['check', 'idle', 'Settled'] : LOOK[n.state];
}

/** When it says "continue", or said it. */
function when(n: Nudge): string {
  if (n.state === 'scheduled') return `continue at ${clock(n.due)}`;
  if (n.state === 'failed') return `T3 refused (${n.tries}×), trying again · ${n.note}`;
  if (n.state === 'sent') return `said continue ${clock(n.at)}${n.by === 'hub' ? ' · from the hub' : ''}`;
  if (n.state === 'dropped' && n.note.startsWith(SETTLED)) return `left alone: ${n.note.slice(SETTLED.length)}`;
  if (n.state === 'dropped') return `started again before ${clock(n.due)}`;
  if (n.state === 'cancelled') return `You cancelled it ${clock(n.at)}`;
  return `gave up after ${n.tries} tries · ${n.note}`;
}

/** "Don't continue": the nudge is cancelled at once, with a few seconds to take it back. */
function useCancel(agent: string) {
  const act = useAct();
  const restore = useRestoreNudge(agent);
  const { undoable } = useFeedback();
  return async (n: Nudge, title: string) => {
    if (!(await act(`/api/agents/${agent}/nudges/cancel`, { run: n.run }, { quiet: true }))) return;
    undoable(`Won't continue "${title}".`, Date.now() + 8000, () => restore(n.run), 'Undo for');
  };
}

/** "Continue" to every chat still paused, at once, after a confirm; shown while at least `min` are. */
export function NudgeAll({ agent, min = 2 }: { agent: string; min?: number }) {
  const open = (useNudges(agent).data?.nudges ?? []).filter((n) => OPEN.includes(n.state)).length;
  const act = useAct();
  const { confirm } = useFeedback();
  const [busy, setBusy] = useState(false);
  if (open < min && !busy) return null;
  const label = open > 1 ? `Nudge all ${open}` : 'Nudge now';
  const go = async () => {
    const what = open > 1 ? `all ${open} paused chats` : 'the paused chat';
    const ask = `Say "continue" to ${what} now? Any whose limit hasn't reset stops again; settled chats are left alone.`;
    if (!(await confirm(ask, { action: label }))) return;
    setBusy(true);
    await act(`/api/agents/${agent}/nudges/all`);
    setBusy(false);
  };
  return <Button label={label} icon="send" variant="quiet" small busy={busy} disabled={busy} onClick={go} />;
}

/** The agent's chats a usage limit stopped, and the "continue" each gets a minute after the limit resets. */
export function Nudges({ agent }: { agent: string }) {
  const { data } = useNudges(agent);
  const act = useAct();
  const cancel = useCancel(agent);
  const all = data?.nudges ?? [];
  const open = all.filter((n) => OPEN.includes(n.state));
  const past = all.filter((n) => !OPEN.includes(n.state));
  const [showPast, setShowPast] = useState(false);
  // what still waits is shown; ones that already restarted fold away, since they need nothing
  const nudges = showPast ? [...open, ...past] : open;
  return (
    <Section
      title="Usage-limit restarts"
      icon="clock"
      sub={
        open.length
          ? `${open.length} paused · each gets "continue" a minute after its limit resets`
          : 'Nothing paused now. A chat a usage limit stops gets "continue" a minute after it resets.'
      }
      right={
        <>
          {(open.length > 1 || past.length > 0) && <NudgeAll agent={agent} />}
          {past.length > 0 && (
            <Button
              label={showPast ? 'Hide past' : `Show past ${past.length}`}
              variant="quiet"
              small
              onClick={() => {
                setShowPast((s) => !s);
              }}
            />
          )}
          {/* each restart is a job: the Jobs page pauses, cancels or runs it now with every other one */}
          <LinkButton label="Jobs" icon="list" variant="quiet" small to={`/jobs?where=${encodeURIComponent(`agent:${agent}`)}`} />
        </>
      }
    >
      {nudges.length > 0 && (
        <Card>
          <List>
            {nudges.map((n) => {
              const [icon, tone, label] = look(n);
              const title = n.title || 'Untitled chat';
              return (
                <Row
                  key={n.run}
                  lead={<IconBox icon={icon} tone={tone} />}
                  title={
                    n.link ? (
                      <a href={n.link} {...stylex.props(styles.title)}>
                        {title}
                      </a>
                    ) : (
                      title
                    )
                  }
                  detail={
                    <span {...stylex.props(styles.mono)}>
                      hit the limit {clock(n.stopped)} · {n.resets_at ? `resets ${clock(n.resets_at)}` : 'reset time unknown'} ·{' '}
                      {when(n)}
                    </span>
                  }
                  meta={
                    <Pill tone={tone} dot>
                      {label}
                    </Pill>
                  }
                  actions={
                    OPEN.includes(n.state) ? (
                      <>
                        <Button label="Don't continue" icon="x" variant="quiet" small onClick={() => cancel(n, title)} />
                        <Button
                          label="Nudge now"
                          icon="send"
                          variant="quiet"
                          small
                          onClick={() =>
                            act(
                              `/api/agents/${agent}/nudges/now`,
                              { run: n.run },
                              {
                                confirm: {
                                  text: `Say "continue" to "${title}" now? If the limit hasn't reset, it stops again.`,
                                  action: 'Nudge now',
                                },
                              },
                            )
                          }
                        />
                      </>
                    ) : undefined
                  }
                />
              );
            })}
          </List>
        </Card>
      )}
    </Section>
  );
}
