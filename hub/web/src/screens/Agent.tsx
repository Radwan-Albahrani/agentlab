import * as stylex from '@stylexjs/stylex';
import { useParams } from 'react-router';
import { useAgent, useNowBoard } from '../api/queries';
import type { AgentPage, ChatAppId } from '../api/types';
import { AgentCard, Launch } from '../app/AgentCard';
import { NowBoard } from '../app/NowBoard';
import { Screen } from '../app/Screen';
import { StackBlock } from '../app/stacks';
import { useCanSee } from '../app/useCanSee';
import { statePill } from '../lib/companion';
import { gb, pct, plural } from '../lib/format';
import { media, space } from '../theme/tokens.stylex';
import { Devices } from './accounts/Devices';
import { Nudges } from './accounts/Nudges';
import { LinkButton } from '../ui/Button';
import { AgentLinkCard, Card, CardBody } from '../ui/Card';
import { Grow, Split, Stack } from '../ui/layout';
import { Empty, Hero, Section } from '../ui/page';
import { Ring } from '../ui/Ring';
import { Badge, CompanionAvatar, Pill, Tag } from '../ui/status';
import { Text } from '../ui/text';

// every chat app a companion can live in, set up or not, so the agent page says what's there and what isn't
const CHANNELS: { id: ChatAppId | 'whatsapp'; name: string; about: string; soon?: boolean }[] = [
  { id: 'slack', name: 'Slack', about: "A bot in your workspace's channels and DMs." },
  { id: 'telegram', name: 'Telegram', about: 'A bot in your private chat, a topic per task, plus any groups.' },
  { id: 'whatsapp', name: 'WhatsApp', about: 'Your own account, answering only to /leafy.', soon: true },
];

const styles = stylex.create({
  grid: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1.1fr) minmax(0, 1fr)', [media.narrow]: '1fr' },
    gap: space.xxl,
    alignItems: 'start',
  },
  side: { display: 'grid', gap: space.xxl, minWidth: 0 },
  launch: { maxWidth: 560 },
});

export function Agent() {
  const { name = '' } = useParams();
  const query = useAgent(name);
  return (
    <Screen title={name} query={query}>
      {(d) => <AgentView name={name} d={d} />}
    </Screen>
  );
}

function AgentView({ name, d }: { name: string; d: AgentPage }) {
  const canSee = useCanSee();
  const live = useNowBoard().data?.agents.find((a) => a.name === name);
  const r = d.agent.resources;
  return (
    <>
      <Hero
        profile={name}
        avatar={<Badge name={name} size="xl" />}
        title={
          <>
            {name}{' '}
            <Pill tone={d.up ? 'ok' : 'bad'} dot>
              {d.up ? 'Running' : 'Down'}
            </Pill>
          </>
        }
        sub={
          <>
            {d.owner ? `${d.owner} · ` : ''}
            {plural(d.companions.length, 'companion')}
            {d.agent.online ? '' : ' · not answering'}
          </>
        }
        actions={
          <>
            <LinkButton label="Sign-ins & connectors" icon="key" to={`/agents/${name}/accounts`} />
            {canSee('/config') && <LinkButton label="Config" icon="sliders" to={`/config/agentlab-agent-${name}`} />}
          </>
        }
      />
      {d.agent.links && (
        <div {...stylex.props(styles.launch)}>
          <Launch agent={name} links={d.agent.links} />
        </div>
      )}
      {d.agent.online && <Devices agent={name} />}
      {d.agent.online && <Nudges agent={name} />}
      {d.agent.online && d.agent.onboarded === false && (
        <Card accent="info">
          <CardBody>
            <Split>
              <Text>
                <b>Finish setting up {name}.</b> Sign in to Claude Code or Codex; the chat opens once that is done.
              </Text>
              <LinkButton label="Set up" icon="arrow" variant="primary" to={`/agents/${name}/onboarding`} />
            </Split>
          </CardBody>
        </Card>
      )}
      {live && (
        <Section title="Right now" sub="counts only, refreshed every few seconds">
          <NowBoard agents={[live]} linked={false} />
        </Section>
      )}
      <div {...stylex.props(styles.grid)}>
        <Section title="Accounts">
          <AgentCard a={d.agent} linked={false} />
        </Section>
        <div {...stylex.props(styles.side)}>
          {(!!r || !!d.disk) && (
            <Section title="Resources">
              <Stack gap="lg">
                {r && (
                  <Ring
                    label="Memory"
                    pct={pct(r.usedMB, r.limitMB || 1)}
                    value={`${(r.usedMB / 1024).toFixed(1)} GB`}
                    sub={`of ${((r.limitMB || 0) / 1024).toFixed(0)} GB${r.running.length ? ` · ${r.running.length} heavy running` : ''}`}
                  />
                )}
                {d.disk && (
                  <Ring
                    label="Disk"
                    pct={pct(d.disk.used, d.disk.size)}
                    value={`${gb(d.disk.avail, 0)} free`}
                    sub={`${gb(d.disk.used)} of ${gb(d.disk.size, 0)} used`}
                  />
                )}
              </Stack>
            </Section>
          )}
          <Section title="Channels" sub="Where people reach this agent">
            <Stack>
              {CHANNELS.map((app) => {
                const mine = d.companions.filter((c) => c.apps.some((a) => a.id === app.id));
                // a companion can be on more than one app: each says whether it's connected there
                const [only, ...more] = d.companions;
                const add = only && !more.length ? only.display : 'your companion';
                return mine.length ? (
                  mine.map((c) => {
                    const here = c.apps.find((a) => a.id === app.id);
                    const state = c.state === 'live' && here?.connected === false ? 'disconnected' : c.state;
                    const [label, tone] = statePill(state, app.id);
                    return (
                      <AgentLinkCard key={`${app.id}-${c.name}`} profile={name} to={`/agents/${name}/${c.name}`}>
                        <CompanionAvatar profile={name} />
                        <Grow>
                          <Text weight="semibold">{c.display}</Text>
                          <Tag>{app.name}</Tag>
                          <Text block tone="muted" size="md">
                            {c.waiting ? `${c.waiting} need you · ` : ''}
                            {c.working} working · {plural(c.tasks, 'task')}
                          </Text>
                        </Grow>
                        <Pill tone={tone} dot>
                          {label}
                        </Pill>
                      </AgentLinkCard>
                    );
                  })
                ) : (
                  <Card key={app.id}>
                    <CardBody>
                      <Split>
                        <Grow>
                          <Text weight="semibold">{app.name}</Text> <Tag>{app.soon ? 'coming' : 'not set up'}</Tag>
                          <Text block tone="muted" size="md">
                            {app.about}
                            {!app.soon &&
                              (only
                                ? ` Add it to ${add} and set it up right here.`
                                : ' Type /companion in the agent’s chat and it sets one up with you.')}
                          </Text>
                        </Grow>
                        {!app.soon && only ? (
                          <LinkButton label={`Add to ${add}`} icon="plus" small to={`/agents/${name}/${only.name}#channels`} />
                        ) : (
                          !app.soon &&
                          d.agent.links?.chat && <LinkButton label="Open the chat" icon="chat" small to={d.agent.links.chat} />
                        )}
                      </Split>
                    </CardBody>
                  </Card>
                );
              })}
            </Stack>
          </Section>
        </div>
      </div>
      {d.containers && (
        <Section title="Containers">
          <Card>
            {d.containers.length ? (
              d.containers.map((s) => <StackBlock key={s.id} stack={s} />)
            ) : (
              <Empty title="No containers found" icon="layers" />
            )}
          </Card>
        </Section>
      )}
    </>
  );
}
