import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useCompanionSecrets } from '../../api/queries';
import type { ChatAppId, Companion, CompanionApp } from '../../api/types';
import { CHANNEL_STATE, CHAT_APPS, COMING_APP } from '../../lib/companion';
import { ago } from '../../lib/format';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { useAct } from '../../api/useAct';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton } from '../../ui/Button';
import { Disclosure } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { Inline } from '../../ui/layout';
import { Markdown } from '../../ui/Markdown';
import { Section } from '../../ui/page';
import { Pill, Tag } from '../../ui/status';
import { type Secret, SecretList } from './Upkeep';

const styles = stylex.create({
  grid: { display: 'grid', gap: space.lg },
  card: {
    display: 'grid',
    gap: space.md,
    padding: space.lg,
    borderRadius: radius.md,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  head: { display: 'flex', alignItems: 'center', gap: space.md, flexWrap: 'wrap' },
  name: { fontWeight: 700, fontSize: text.body },
  about: { color: colors.muted, fontSize: text.md },
  actions: { marginInlineStart: 'auto', display: 'flex', gap: space.sm },
  steps: { display: 'grid', gap: space.sm, fontSize: text.md },
  soon: { opacity: 0.7 },
});

// how each app is set up from here: the steps, then the secrets the companion needs (saved and applied at once)
const STEPS: Record<ChatAppId, (display: string) => string> = {
  telegram: (display) =>
    [
      `1. In Telegram, open [@BotFather](https://t.me/BotFather), send \`/newbot\` and pick a name for ${display}. Paste the token it gives you into **Bot token** below.`,
      '2. Open [@userinfobot](https://t.me/userinfobot) and press **Start**: it replies with your user ID. Paste the number into **You (Telegram user ID)**.',
      `3. ${display} restarts with them. Open your new bot and press **Start**: that private chat is where it works with you.`,
    ].join('\n'),
  slack: (display) =>
    [
      `1. Slack needs an app made from ${display}'s manifest: type \`/companion\` in the agent's chat and ask it to add Slack; it hands you the manifest link.`,
      '2. Install the app to your workspace, then paste its tokens and your member ID below.',
    ].join('\n'),
};

/** Where the companion lives: one card per channel, in the state the hub derived for it (set up, waiting for you,
 * connecting, live, down, paused), with what to do next; then the apps it isn't on yet, each with Add. */
export function Channels({ d }: { d: Companion }) {
  const secrets = useCompanionSecrets(d.name).data?.items ?? [];
  const [adding, setAdding] = useState<ChatAppId | null>(null);
  const act = useAct();
  const on = new Set(d.apps.map((a) => a.id));
  return (
    <Section title="Channels" icon="chat" sub={`Where people reach ${d.display}. It answers in the app each message came from.`}>
      <div {...stylex.props(styles.grid)}>
        {d.apps.map((a) => (
          <ChannelCard key={a.id} d={d} a={a} secrets={secrets.filter((s) => s.group === a.id)} />
        ))}
        {Object.values(CHAT_APPS)
          .filter((app) => !on.has(app.id))
          .map((app) => (
            <section key={app.id} {...stylex.props(styles.card)} aria-label={app.name}>
              <div {...stylex.props(styles.head)}>
                <Icon name={app.icon} size={20} />
                <span {...stylex.props(styles.name)}>{app.name}</span>
                <Pill tone={adding === app.id ? 'info' : 'idle'} dot={adding === app.id}>
                  {adding === app.id ? 'Adding…' : 'Not added'}
                </Pill>
                {adding !== app.id && (
                  <span {...stylex.props(styles.actions)}>
                    <Button
                      label={`Add ${app.name}`}
                      icon="plus"
                      variant="primary"
                      small
                      onClick={() => {
                        void act(
                          `/api/companions/${d.name}/connect`,
                          { app: app.id },
                          {
                            confirm: `Add ${app.name} to ${d.display}? It restarts with it (about a minute); then you set it up here.`,
                          },
                        ).then((ok) => {
                          if (ok) setAdding(app.id);
                        });
                      }}
                    />
                  </span>
                )}
              </div>
              <span {...stylex.props(styles.about)}>
                {adding === app.id
                  ? `${d.display} is restarting with ${app.name}; the setup steps appear here when it's back.`
                  : app.about}
              </span>
            </section>
          ))}
        <section {...stylex.props(styles.card, styles.soon)} aria-label={COMING_APP.name}>
          <div {...stylex.props(styles.head)}>
            <Icon name="chat" size={20} />
            <span {...stylex.props(styles.name)}>{COMING_APP.name}</span>
            <Pill tone="idle">Coming</Pill>
          </div>
          <span {...stylex.props(styles.about)}>{COMING_APP.about}</span>
        </section>
      </div>
    </Section>
  );
}

/** One channel: its state, then only what that state asks of you. */
function ChannelCard({ d, a, secrets }: { d: Companion; a: CompanionApp; secrets: Secret[] }) {
  const app = CHAT_APPS[a.id];
  const act = useAct();
  const [label, tone] = CHANNEL_STATE[a.state];
  const secretList = <SecretList name={d.name} display={d.display} items={secrets} />;
  const url = (what: string) => `/api/companions/${d.name}/${what}`;
  // the home and the last app still on can't be paused (the hub refuses it too)
  const canPause = !a.home && d.apps.some((o) => o.id !== a.id && !o.paused);
  return (
    <section {...stylex.props(styles.card)} aria-label={app.name}>
      <div {...stylex.props(styles.head)}>
        <Icon name={app.icon} size={20} />
        <span {...stylex.props(styles.name)}>{app.name}</span>
        <Pill tone={tone} dot={a.state === 'live' || a.state === 'connecting'}>
          {label}
        </Pill>
        {a.home && d.apps.length > 1 && <Tag>Home</Tag>}
        <span {...stylex.props(styles.actions)}>
          {a.state === 'down' && (
            <ActButton
              label="Restart"
              icon="power"
              small
              url={url('restart')}
              confirm={`Restart ${d.display}? Running tasks continue in T3 and are picked up again.`}
            />
          )}
          {a.state === 'paused' && (
            <ActButton
              label="Turn on"
              icon="power"
              variant="primary"
              small
              url={url('pause')}
              body={{ app: a.id, paused: false }}
              confirm={`Turn ${app.name} on again? ${d.display} restarts with it (about a minute).`}
            />
          )}
        </span>
      </div>
      <span {...stylex.props(styles.about)}>
        {a.state === 'paused' ? `Turned off: ${d.display} neither reads nor sends anything there.` : app.about}
      </span>
      {a.state === 'needs_setup' && (
        <div {...stylex.props(styles.steps)}>
          <Markdown text={STEPS[a.id](d.display)} />
          {secretList}
        </div>
      )}
      {a.state === 'pairing' && (
        <div {...stylex.props(styles.steps)}>
          <span>Open your bot and press Start: until then {d.display} can't write to you there.</span>
          {a.link && <LinkButton label="Open the bot" icon="arrow" small to={a.link} />}
        </div>
      )}
      {(a.state === 'connecting' || a.state === 'down') && (
        <>
          <span {...stylex.props(styles.about)}>
            {a.state === 'down' ? `Down${a.since ? `, lost ${ago(a.since)}` : ''}` : 'Connecting'}
            {a.detail ? `: ${a.detail}` : '.'}
          </span>
          <Disclosure label="Its secrets">{secretList}</Disclosure>
        </>
      )}
      {a.state === 'live' && d.apps.length > 1 && (
        <Inline>
          {!a.home && (
            <ActButton
              label="Make home"
              icon="home"
              small
              url={url('home')}
              body={{ app: a.id }}
              confirm={`Make ${app.name} home? What belongs to no conversation (work you start here, its own notices) reaches you there.`}
            />
          )}
          {canPause && (
            <ActButton
              label="Pause"
              small
              url={url('pause')}
              body={{ app: a.id, paused: true }}
              confirm={`Pause ${app.name}? ${d.display} restarts without reading or sending anything there until you turn it on.`}
            />
          )}
        </Inline>
      )}
      {d.apps.length > 1 && !a.home && (
        <Disclosure label="Take it off">
          <Button
            label={`Disconnect ${app.name}`}
            variant="danger"
            small
            onClick={() => {
              void act(
                url('disconnect'),
                { app: a.id },
                { confirm: `Take ${app.name} off ${d.display}? It stops answering there; its secrets are kept.` },
              );
            }}
          />
        </Disclosure>
      )}
    </section>
  );
}
