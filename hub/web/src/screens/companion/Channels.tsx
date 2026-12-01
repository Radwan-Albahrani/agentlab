import * as stylex from '@stylexjs/stylex';
import { useState } from 'react';
import { useCompanionSecrets } from '../../api/queries';
import type { ChatAppId, Companion } from '../../api/types';
import { chatApp } from '../../lib/companion';
import { colors, radius, space, text } from '../../theme/tokens.stylex';
import { useAct } from '../../ui/feedback';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { Markdown } from '../../ui/Markdown';
import { Section } from '../../ui/page';
import { Pill } from '../../ui/status';
import { SecretList } from './Upkeep';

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

interface Look {
  state: 'live' | 'connecting' | 'setup' | 'adding' | 'off' | 'soon';
  label: string;
  tone: 'ok' | 'info' | 'warn' | 'idle';
}

const ABOUT: Record<ChatAppId | 'whatsapp', string> = {
  slack: "A bot in your workspace's channels and DMs.",
  telegram: 'A bot in your private chat (a topic per task) and any groups you add it to.',
  whatsapp: 'Your own account, answering only when you type /leafy.',
};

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

/** Where the companion lives: one card per chat app, saying whether it's live there, what's missing, or how to add it.
 * Adding one restarts the companion with it; its setup steps and secrets are right on the card. */
export function Channels({ d }: { d: Companion }) {
  const secrets = useCompanionSecrets(d.name).data?.items ?? [];
  const [adding, setAdding] = useState<ChatAppId | null>(null);
  const act = useAct();
  const has = new Map(d.apps.map((a) => [a.id, a]));
  const look = (id: ChatAppId): Look => {
    const on = has.get(id);
    if (!on)
      return adding === id
        ? { state: 'adding', label: 'Adding…', tone: 'info' }
        : { state: 'off', label: 'Not added', tone: 'idle' };
    const missing = secrets.filter((s) => s.group === id && !s.set && !s.label.includes('optional')).length;
    if (missing) return { state: 'setup', label: `${String(missing)} to set up`, tone: 'warn' };
    return on.connected
      ? { state: 'live', label: 'Live', tone: 'ok' }
      : { state: 'connecting', label: 'Connecting…', tone: 'info' };
  };
  return (
    <Section title="Channels" icon="chat" sub={`Where people reach ${d.display}. It answers in the app each message came from.`}>
      <div {...stylex.props(styles.grid)}>
        {(['slack', 'telegram'] as const).map((id) => {
          const app = chatApp(id);
          const l = look(id);
          return (
            <section key={id} {...stylex.props(styles.card)} aria-label={app.name}>
              <div {...stylex.props(styles.head)}>
                <Icon name={app.icon} size={20} />
                <span {...stylex.props(styles.name)}>{app.name}</span>
                <Pill tone={l.tone} dot={l.state === 'live' || l.state === 'adding'}>
                  {l.label}
                </Pill>
                <span {...stylex.props(styles.actions)}>
                  {l.state === 'off' && (
                    <Button
                      label={`Add ${app.name}`}
                      icon="plus"
                      variant="primary"
                      small
                      onClick={() => {
                        void act(
                          `/api/companions/${d.name}/connect`,
                          { app: id },
                          {
                            confirm: `Add ${app.name} to ${d.display}? It restarts with it (about a minute); then you set it up here.`,
                          },
                        ).then((ok) => {
                          if (ok) setAdding(id);
                        });
                      }}
                    />
                  )}
                  {has.has(id) && d.apps.length > 1 && (
                    <Button
                      label="Disconnect"
                      variant="quiet"
                      small
                      onClick={() => {
                        void act(
                          `/api/companions/${d.name}/disconnect`,
                          { app: id },
                          { confirm: `Take ${app.name} off ${d.display}? It stops answering there; its secrets are kept.` },
                        );
                      }}
                    />
                  )}
                </span>
              </div>
              <span {...stylex.props(styles.about)}>{ABOUT[id]}</span>
              {l.state === 'adding' && (
                <span {...stylex.props(styles.about)}>
                  {d.display} is restarting with {app.name}; the setup steps appear here when it's back.
                </span>
              )}
              {(l.state === 'setup' || l.state === 'connecting') && (
                <div {...stylex.props(styles.steps)}>
                  <Markdown text={STEPS[id](d.display)} />
                  <SecretList name={d.name} display={d.display} items={secrets.filter((s) => s.group === id)} />
                </div>
              )}
            </section>
          );
        })}
        <section {...stylex.props(styles.card, styles.soon)} aria-label="WhatsApp">
          <div {...stylex.props(styles.head)}>
            <Icon name="chat" size={20} />
            <span {...stylex.props(styles.name)}>WhatsApp</span>
            <Pill tone="idle">Coming</Pill>
          </div>
          <span {...stylex.props(styles.about)}>{ABOUT.whatsapp}</span>
        </section>
      </div>
    </Section>
  );
}
