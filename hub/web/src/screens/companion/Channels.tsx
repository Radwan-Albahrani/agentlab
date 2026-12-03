import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useCompanionSecrets } from '../../api/queries';
import type { ChatAppId, Companion, CompanionApp } from '../../api/types';
import { CHANNEL_STATE, chatApp } from '../../lib/companion';
import { ago } from '../../lib/format';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { useAct } from '../../api/useAct';
import { ActButton } from '../../ui/actions';
import { Button, LinkButton } from '../../ui/Button';
import { Disclosure, Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { SubmitField } from '../../ui/inputs';
import { Inline, Stack } from '../../ui/layout';
import { Markdown } from '../../ui/Markdown';
import { Section } from '../../ui/page';
import { Qr } from '../../ui/Qr';
import { List, Row } from '../../ui/Row';
import { Pill, Tag } from '../../ui/status';
import { Text } from '../../ui/text';
import { AddChannel, appsToAdd } from './AddChannel';
import { LinkWhatsApp } from './LinkWhatsApp';
import { RestartCompanion } from './Restart';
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
  pairing: { display: 'flex', gap: space.lg, alignItems: 'center', flexWrap: 'wrap' },
});

// how each app is set up from here: the steps, then the secrets the companion needs (saved and applied at once)
const STEPS: Record<ChatAppId, ((display: string) => string) | undefined> = {
  telegram: (display) =>
    [
      `1. In Telegram, open [@BotFather](https://t.me/BotFather), send \`/newbot\` and pick a name for ${display}. Paste the token it gives you into **Bot token** below.`,
      '2. Open [@userinfobot](https://t.me/userinfobot) and press **Start**: it replies with your user ID. Paste the number into **You (Telegram user ID)**.',
      `3. ${display} restarts with them. Open your new bot and press **Start**: that private chat is where it works with you.`,
    ].join('\n'),
  discord: (display) =>
    [
      `1. In the [Developer Portal](https://discord.com/developers/applications), press **New Application** and name it ${display}. Under **Bot**, press **Reset Token** and paste the token into **Bot token** below.`,
      '2. Same page, under **Privileged Gateway Intents**: turn on **Message Content Intent** (without it the bot reads no message text).',
      '3. **OAuth2 → URL Generator**: tick the `bot` scope, then View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Add Reactions, Attach Files and Embed Links. Open the URL it makes and add the bot to your server.',
      '4. In Discord, turn on **Settings → Advanced → Developer Mode**, then right-click yourself and **Copy User ID**. Paste the number into **You (Discord user ID)**.',
      `5. ${display} restarts with them. Message it in a DM, or tag it in a server channel: each task gets its own thread.`,
    ].join('\n'),
  slack: (display) =>
    [
      `1. Slack needs an app made from ${display}'s manifest: type \`/companion\` in the agent's chat and ask it to add Slack; it hands you the manifest link.`,
      '2. Install the app to your workspace, then paste its tokens and your member ID below.',
    ].join('\n'),
  whatsapp: (display) =>
    [
      `1. Nothing to create: agentctl gives ${display} its own WhatsApp bridge and writes the bridge's keys. They are missing, so the bridge isn't set up yet: ask an admin to run \`agentctl apply\`.`,
      `2. Once it runs, link your phone here: ${display} becomes a linked device of your own number.`,
    ].join('\n'),
};

/** Where the companion lives: one card per channel, in the state the hub derived for it (set up, needs you,
 * connecting, live, offline, paused), with what to do next; then Add a channel, for the apps it isn't on yet. */
export function Channels({ d }: { d: Companion }) {
  const secrets = useCompanionSecrets(d.name).data?.items ?? [];
  const [adding, setAdding] = useState<ChatAppId | null>(null);
  const [sheet, setSheet] = useState(false);
  // until agentctl has added it (about a minute), the app it was asked to add
  const pending = adding && !d.apps.some((a) => a.id === adding) ? chatApp(adding) : null;
  return (
    <Section title="Channels" icon="chat" sub={`Where people reach ${d.display}. It answers in the app each message came from.`}>
      <div {...stylex.props(styles.grid)}>
        {d.apps.map((a) => (
          <ChannelCard key={a.id} d={d} a={a} secrets={secrets.filter((s) => s.group === a.id)} />
        ))}
        {pending && (
          <section {...stylex.props(styles.card)} aria-label={pending.name}>
            <div {...stylex.props(styles.head)}>
              <Icon name={pending.icon} size={20} />
              <span {...stylex.props(styles.name)}>{pending.name}</span>
              <Pill tone="info" dot>
                Adding…
              </Pill>
            </div>
            <span {...stylex.props(styles.about)}>
              {d.display} is restarting with {pending.name}; the setup steps appear here when it&apos;s back.
            </span>
          </section>
        )}
        {!pending && appsToAdd(d).length > 0 && (
          <Inline>
            <Button
              label="Add a channel"
              icon="plus"
              onClick={() => {
                setSheet(true);
              }}
            />
          </Inline>
        )}
      </div>
      {sheet && <AddChannel d={d} open={sheet} onOpenChange={setSheet} onAdded={setAdding} />}
    </Section>
  );
}

/** One channel: its state, then only what that state asks of you. */
function ChannelCard({ d, a, secrets }: { d: Companion; a: CompanionApp; secrets: Secret[] }) {
  const app = chatApp(a.id);
  const act = useAct();
  const [label, tone] = CHANNEL_STATE[a.state];
  const secretList = <SecretList name={d.name} display={d.display} items={secrets} />;
  const url = (what: string) => `/api/companions/${d.name}/${what}`;
  // the home and the last app still on can't be paused (the hub refuses it too)
  const canPause = !a.home && d.apps.some((o) => o.id !== a.id && !o.paused);
  const word = a.features.find((f) => f.type === 'text'); // the word that calls it (WhatsApp)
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
          {a.state === 'down' && <RestartCompanion d={d} />}
          {a.state === 'paused' && (
            <ActButton
              label="Turn on"
              icon="power"
              variant="primary"
              small
              url={url('pause')}
              body={{ app: a.id, paused: false }}
              confirm={{ text: `Turn ${app.name} on again? ${d.display} restarts with it (about a minute).`, action: 'Turn on' }}
            />
          )}
        </span>
      </div>
      <span {...stylex.props(styles.about)}>
        {a.state === 'paused' ? `Turned off: ${d.display} neither reads nor sends anything there.` : app.about}
      </span>
      {a.state === 'needs_setup' && (
        <div {...stylex.props(styles.steps)}>
          <Markdown text={STEPS[a.id]?.(d.display) ?? ''} />
          {secretList}
        </div>
      )}
      {a.state === 'pairing' && app.pairing === 'device' && <LinkWhatsApp d={d} a={a} />}
      {a.state === 'pairing' && app.pairing === 'bot' && (
        <div {...stylex.props(styles.pairing)}>
          {a.link && <Qr text={a.link} label={`${app.name} link to ${d.display}`} />}
          <div {...stylex.props(styles.steps)}>
            {/* what its bot says it lacks (Discord: a shared server), else Telegram's Start */}
            {a.detail ? (
              <span>{a.detail}</span>
            ) : (
              <span>
                Open your bot and press <b>Start</b>: until then {d.display} can&apos;t write to you there. On a phone, scan the
                code or open the link.
              </span>
            )}
            {a.link && <LinkButton label="Open the bot" icon="arrow" small to={a.link} />}
          </div>
        </div>
      )}
      {(a.state === 'connecting' || a.state === 'down') && (
        <>
          <span {...stylex.props(styles.about)}>
            {a.state === 'down' ? `Offline${a.since ? `, lost ${ago(a.since)}` : ''}` : 'Connecting'}
            {a.detail ? `: ${a.detail}` : '.'}
          </span>
          <Disclosure label="Its secrets">{secretList}</Disclosure>
        </>
      )}
      {a.state === 'live' && app.pairing === 'device' && (
        <Inline>
          <Text size="md">
            Message yourself, or start a message with <b>{typeof word?.value === 'string' ? word.value : ''}</b> in any chat. Only
            you can call it.
          </Text>
          {a.link && <LinkButton label="Open your own chat" icon="arrow" small to={a.link} />}
        </Inline>
      )}
      {a.features
        .filter((f) => f.type === 'text')
        .map((f) => (
          <Stack key={f.key} gap="xs">
            <Text weight="semibold" size="md">
              {f.label}
            </Text>
            <Text tone="muted" size="md">
              {f.help}
            </Text>
            <SubmitField
              initial={typeof f.value === 'string' ? f.value : ''}
              keep
              primary={false}
              button="Save"
              onSubmit={(value) => act(url('feature'), { app: a.id, key: f.key, value })}
            />
          </Stack>
        ))}
      {a.features.some((f) => f.type === 'bool') && (
        <List>
          {a.features
            .filter((f) => f.type === 'bool')
            .map((f) => (
              <Row
                key={f.key}
                flat
                wrap
                title={f.label}
                detail={f.help}
                actions={
                  <Switch
                    on={f.value === true}
                    label={f.label}
                    onToggle={() => act(url('feature'), { app: a.id, key: f.key, value: f.value !== true })}
                  />
                }
              />
            ))}
        </List>
      )}
      {a.state === 'live' && (
        <Inline>
          <ActButton label="Send me a test" icon="send" small url={url('test')} body={{ app: a.id }} />
          {!a.home && (
            <ActButton
              label="Make home"
              icon="home"
              small
              url={url('home')}
              body={{ app: a.id }}
              confirm={{
                text: `Make ${app.name} home? What belongs to no conversation (work you start here, its own notices) reaches you there.`,
                action: 'Make home',
              }}
            />
          )}
          {canPause && (
            <ActButton
              label="Pause"
              small
              url={url('pause')}
              body={{ app: a.id, paused: true }}
              confirm={{
                text: `Pause ${app.name}? ${d.display} restarts without reading or sending anything there until you turn it on.`,
                action: 'Pause',
              }}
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
                {
                  confirm: {
                    text:
                      app.pairing === 'device'
                        ? `Take ${app.name} off ${d.display}? It is unlinked from your phone and stops answering there.`
                        : `Take ${app.name} off ${d.display}? It stops answering there; its secrets are kept.`,
                    action: 'Disconnect',
                    danger: true,
                  },
                },
              );
            }}
          />
        </Disclosure>
      )}
    </section>
  );
}
