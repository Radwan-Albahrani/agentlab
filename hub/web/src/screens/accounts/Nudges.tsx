import * as stylex from '@stylexjs/stylex';
import { useNudges } from '../../api/queries';
import type { Nudge, NudgeState } from '../../api/types';
import { clock } from '../../lib/format';
import { colors, font, text } from '../../theme/tokens.stylex';
import { Button } from '../../ui/Button';
import { Card, CardBody } from '../../ui/Card';
import { useAct } from '../../ui/feedback';
import { Empty, Section } from '../../ui/page';
import { IconBox, List, Row } from '../../ui/Row';
import type { Tone } from '../../ui/status';
import { Pill } from '../../ui/status';

const styles = stylex.create({
  title: { color: colors.fg, textDecoration: { default: 'none', ':hover': 'underline' } },
  mono: { fontFamily: font.mono, fontSize: text.sm },
});

// state -> (icon, tone, pill label); the agent's resumer moves them (image/accounts/resumer.py)
const LOOK: Record<NudgeState, [string, Tone, string]> = {
  scheduled: ['clock', 'info', 'Scheduled'],
  failed: ['alert', 'warn', 'Retrying'],
  sent: ['check', 'ok', 'Continued'],
  dropped: ['x', 'idle', 'Started again'],
  gave_up: ['alert', 'bad', 'Gave up'],
};
const OPEN: NudgeState[] = ['scheduled', 'failed'];

/** When it says "continue", or said it. */
function when(n: Nudge): string {
  if (n.state === 'scheduled') return `continue at ${clock(n.due)}`;
  if (n.state === 'failed') return `T3 refused (${n.tries}×), trying again · ${n.note}`;
  if (n.state === 'sent') return `said continue ${clock(n.at)}${n.by === 'hub' ? ' · from the hub' : ''}`;
  if (n.state === 'dropped') return `started again before ${clock(n.due)}`;
  return `gave up after ${n.tries} tries · ${n.note}`;
}

/** The agent's chats a usage limit stopped, and the "continue" each gets a minute after the limit resets. */
export function Nudges({ agent }: { agent: string }) {
  const { data } = useNudges(agent);
  const act = useAct();
  const nudges = data?.nudges ?? [];
  const waiting = nudges.filter((n) => OPEN.includes(n.state)).length;
  return (
    <Section
      title="Usage-limit restarts"
      icon="clock"
      sub={
        waiting
          ? `${waiting} paused · each gets "continue" a minute after its limit resets`
          : 'Chats a usage limit stops get "continue" a minute after it resets'
      }
    >
      <Card>
        {nudges.length ? (
          <List>
            {nudges.map((n) => {
              const [icon, tone, label] = LOOK[n.state];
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
                      <Button
                        label="Nudge now"
                        icon="send"
                        variant="quiet"
                        small
                        onClick={() =>
                          act(
                            `/api/agents/${agent}/nudges/now`,
                            { run: n.run },
                            { confirm: `Say "continue" to "${title}" now? If the limit hasn't reset, it stops again.` },
                          )
                        }
                      />
                    ) : undefined
                  }
                />
              );
            })}
          </List>
        ) : (
          <CardBody>
            <Empty title="Nothing paused" text="No chat on this agent is waiting out a usage limit." icon="check" />
          </CardBody>
        )}
      </Card>
    </Section>
  );
}
