import * as stylex from '@stylexjs/stylex';
import type { Companion, CompanionApp } from '../../api/types';
import { CHANNELS } from '../../app/menu';
import { CHANNEL_STATE, chatApp } from '../../lib/companion';
import { ago } from '../../lib/format';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { useAct } from '../../api/useAct';
import { ActButton } from '../../ui/actions';
import { LinkButton } from '../../ui/Button';
import { Switch } from '../../ui/controls';
import { Icon } from '../../ui/Icon';
import { SubmitField } from '../../ui/inputs';
import { Inline } from '../../ui/layout';
import { Section } from '../../ui/page';
import { Qr } from '../../ui/Qr';
import { Setting, Settings } from '../../ui/Settings';
import { Pill, Tag } from '../../ui/status';
import { Text } from '../../ui/text';
import { RestartCompanion } from './Restart';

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

/** Where the companion lives: one card per chat app of the channels it is attached to, in the state the hub derived
 * for it, with what to do next. Setting a channel up, linking WhatsApp and attaching it elsewhere are on Channels. */
export function Channels({ d }: { d: Companion }) {
  return (
    <Section title="Chat apps" icon="chat" sub={`Where people reach ${d.display}. It answers in the app each message came from.`}>
      <div {...stylex.props(styles.grid)}>
        {d.apps.map((a) => (
          <ChannelCard key={a.id} d={d} a={a} />
        ))}
        <Inline>
          <LinkButton label={d.apps.length ? 'Manage channels' : 'Attach it on a channel'} icon="plus" to={CHANNELS} />
        </Inline>
      </div>
    </Section>
  );
}

/** One channel: its state, then only what that state asks of you. */
function ChannelCard({ d, a }: { d: Companion; a: CompanionApp }) {
  const app = chatApp(a.id);
  const act = useAct();
  const [label, tone] = CHANNEL_STATE[a.state];
  const onChannels = <LinkButton label="Open Channels" icon="arrow" small to={CHANNELS} />;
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
        <Inline>
          <Text size="md">{a.detail ? `Its channel is not set up: ${a.detail}.` : 'Its channel is not set up.'}</Text>
          {onChannels}
        </Inline>
      )}
      {a.state === 'pairing' && app.pairing === 'device' && (
        <Inline>
          <Text size="md">Link your phone to its channel on the Channels page.</Text>
          {onChannels}
        </Inline>
      )}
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
        <span {...stylex.props(styles.about)}>
          {a.state === 'down' ? `Offline${a.since ? `, lost ${ago(a.since)}` : ''}` : 'Connecting'}
          {a.detail ? `: ${a.detail}` : '.'}
        </span>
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
      {a.features.length > 0 && (
        <Settings>
          {a.features.map((f) =>
            f.type === 'bool' ? (
              <Setting key={f.key} label={f.label} help={f.help} flush="end">
                <Switch
                  on={f.value === true}
                  label={f.label}
                  onToggle={() => act(url('feature'), { app: a.id, key: f.key, value: f.value !== true })}
                />
              </Setting>
            ) : (
              <Setting key={f.key} label={f.label} help={f.help} flush="below">
                <SubmitField
                  initial={typeof f.value === 'string' ? f.value : ''}
                  keep
                  primary={false}
                  button="Save"
                  onSubmit={(value) => act(url('feature'), { app: a.id, key: f.key, value })}
                />
              </Setting>
            ),
          )}
        </Settings>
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
    </section>
  );
}
