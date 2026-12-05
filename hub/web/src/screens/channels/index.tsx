import { useState } from 'react';
import { useNavigate, useParams } from 'react-router';
import { useChannels } from '../../api/queries';
import type { ChannelApp, ChannelAttach, ChannelSecret, ChannelsPage, MyChannel } from '../../api/types';
import { useAct } from '../../api/useAct';
import { CHANNELS } from '../../app/menu';
import { Screen } from '../../app/Screen';
import { attachLine, canPause, canResume, lifeLine, lifePill, missingSecrets, showsLinking } from '../../lib/channels';
import { plural } from '../../lib/format';
import { Button, LinkButton } from '../../ui/Button';
import { Card, CardBody } from '../../ui/Card';
import { LinkList } from '../../ui/chrome';
import { Icon } from '../../ui/Icon';
import { Stack } from '../../ui/layout';
import { Callout, EmptyCard, PageHead, Section } from '../../ui/page';
import { Pill } from '../../ui/status';
import { Text } from '../../ui/text';
import { LinkChannel } from '../companion/LinkWhatsApp';
import { AddSheet, AttachSheet, SecretSheet } from './sheets';

const appOf = (page: ChannelsPage, id: string): ChannelApp | undefined => page.apps.find((a) => a.id === id);

const StatePill = ({ state }: { state: MyChannel['state'] }) => {
  const [word, tone] = lifePill(state);
  return <Pill tone={tone}>{word}</Pill>;
};

const WORD_TONE = { ok: 'ok', warn: 'warn', bad: 'bad', info: undefined, idle: undefined } as const;

/** A list row's subtitle: the state's word in its colour, then what else there is to say. */
function LifeLine({ state, rest }: { state: MyChannel['state']; rest: (string | null | undefined)[] }) {
  const [word, tone] = lifePill(state);
  return (
    <>
      <Text tone={WORD_TONE[tone]}>{word}</Text>
      {rest.filter(Boolean).map((r) => ` · ${r}`)}
    </>
  );
}

const Unreachable = () => (
  <Callout tone="warn" icon="alert">
    Your channels service isn&apos;t answering; states show once it is back.
  </Callout>
);

/** "2 tokens to set", else what the service says, else who listens there. */
function channelDetail(c: MyChannel): string {
  const missing = missingSecrets(c);
  if (missing) return `${plural(missing, 'token')} to set`;
  if (c.state !== 'live' && lifeLine(c)) return lifeLine(c);
  return c.attach.length ? c.attach.map((a) => a.display).join(', ') : 'No companion';
}

/** The viewer's channels as one group; an admin's view adds everyone else's, app and state only. */
export function Channels() {
  const query = useChannels();
  const [adding, setAdding] = useState(false);
  const add = () => {
    setAdding(true);
  };
  return (
    <Screen title="Channels" query={query}>
      {(page) => (
        <>
          <PageHead title="Channels" beside right={page.mine.length > 0 && <Button label="Add" icon="plus" onClick={add} />} />
          <Stack gap="xxl">
            {!page.reachable && <Unreachable />}
            {page.mine.length === 0 ? (
              <EmptyCard
                title="No channels yet"
                text="Connect a chat app for your companions to listen on."
                icon="chat"
                action={<Button label="Add a channel" icon="plus" variant="primary" onClick={add} />}
              />
            ) : (
              <LinkList
                label="Your channels"
                rows={page.mine.map((c) => ({
                  to: `${CHANNELS}/${c.id}`,
                  title: c.label,
                  detail: <LifeLine state={c.state} rest={[channelDetail(c)]} />,
                  oneLine: true,
                  icon: <Icon name={c.app} size={18} />,
                  tile: true,
                }))}
              />
            )}
            {page.others.length > 0 && (
              <Section title="Other people" named>
                <LinkList
                  label="Other people"
                  rows={page.others.map((c) => ({
                    id: c.id,
                    title: c.owner,
                    detail: <LifeLine state={c.state} rest={[appOf(page, c.app)?.name ?? c.app, c.reason]} />,
                    oneLine: true,
                    icon: <Icon name={c.app} size={18} />,
                    tile: true,
                  }))}
                />
              </Section>
            )}
          </Stack>
          {adding && (
            <AddSheet
              apps={page.apps}
              onClose={() => {
                setAdding(false);
              }}
            />
          )}
        </>
      )}
    </Screen>
  );
}

type Open = { kind: 'secret'; s: ChannelSecret } | { kind: 'attach'; a?: ChannelAttach } | null;

/** One channel: its state and controls, its secrets, WhatsApp's linking, the companions on it, and Remove. */
export function ChannelPage() {
  const { id = '' } = useParams();
  const [asked, setAsked] = useState(false);
  const query = useChannels(asked);
  const c = query.data?.mine.find((x) => x.id === id);
  return (
    <Screen title={c?.label ?? 'Channel'} query={query}>
      {(page) =>
        c ? (
          <Channel
            page={page}
            c={c}
            onAsked={() => {
              setAsked(true);
            }}
          />
        ) : (
          <>
            <PageHead title="Channel" />
            <EmptyCard
              title="This channel is gone"
              icon="chat"
              action={<LinkButton to={CHANNELS} label="All channels" icon="back" />}
            />
          </>
        )
      }
    </Screen>
  );
}

function Channel({ page, c, onAsked }: { page: ChannelsPage; c: MyChannel; onAsked: () => void }) {
  const act = useAct();
  const navigate = useNavigate();
  const [open, setOpen] = useState<Open>(null);
  const app = appOf(page, c.app);
  const url = `/api/channels/${c.id}`;
  const close = () => {
    setOpen(null);
  };
  const going = c.state === 'removing' || c.state === 'removed';
  const controls = [
    canPause(c.state) && { id: 'pause', title: 'Pause', icon: 'pause', what: 'pause' },
    canResume(c.state) && { id: 'resume', title: 'Resume', icon: 'play', what: 'resume' },
    c.state !== null && !going && { id: 'restart', title: 'Restart', icon: 'refresh', what: 'restart' },
  ].filter((x) => !!x);
  return (
    <>
      <PageHead title={c.label} />
      <Stack gap="xxl">
        {!page.reachable && <Unreachable />}
        <LinkList
          label="State"
          rows={[
            {
              id: 'state',
              title: app?.name ?? c.app,
              detail:
                [lifeLine(c), c.retries > 0 && plural(c.retries, 'retry', 'retries')].filter(Boolean).join(' · ') || undefined,
              icon: <Icon name={c.app} size={18} />,
              tile: c.state === 'failed' || c.state === 'offline' ? 'bad' : true,
              end: <StatePill state={c.state} />,
            },
            ...controls.map((k) => ({
              id: k.id,
              title: k.title,
              icon: <Icon name={k.icon} size={18} />,
              tile: true as const,
              chevron: false as const,
              onPress: () => {
                void act(`${url}/${k.what}`);
              },
            })),
          ]}
        />
        {showsLinking(c, app) && (
          <Section title="Link your phone" named>
            <Card>
              <CardBody>
                <LinkChannel c={c} onAsked={onAsked} />
              </CardBody>
            </Card>
          </Section>
        )}
        {c.secrets.length > 0 && (
          <Section title="Tokens" named>
            <LinkList
              label="Tokens"
              rows={c.secrets.map((s) => ({
                id: s.file,
                title: s.label,
                icon: <Icon name="key" size={18} />,
                tile: s.required && !s.set ? 'warn' : true,
                end: s.set ? 'Set' : s.required ? 'Not set' : 'Optional',
                onPress: () => {
                  setOpen({ kind: 'secret', s });
                },
              }))}
            />
          </Section>
        )}
        <Section title="Companions" named>
          <LinkList
            label="Companions"
            rows={[
              ...c.attach.map((a) => ({
                id: a.companion,
                title: a.name && a.name !== a.display ? `${a.display} · ${a.name}` : a.display,
                detail: attachLine(a) || undefined,
                icon: <Icon name="bot" size={18} />,
                tile: true as const,
                onPress: () => {
                  setOpen({ kind: 'attach', a });
                },
              })),
              // a bot channel holds one companion
              ...(c.takesMore
                ? [
                    {
                      id: 'attach',
                      title: 'Attach a companion',
                      icon: <Icon name="plus" size={18} />,
                      tile: true as const,
                      onPress: () => {
                        setOpen({ kind: 'attach' });
                      },
                    },
                  ]
                : []),
            ]}
          />
        </Section>
        {!going && (
          <LinkList
            label={`Remove ${c.label}`}
            rows={[
              {
                id: 'remove',
                title: `Remove ${c.label}`,
                icon: <Icon name="trash" size={18} />,
                tile: 'bad',
                chevron: false,
                onPress: () => {
                  void act(
                    `${url}/remove`,
                    {},
                    {
                      confirm: {
                        text: `Remove ${c.label}? Its companions stop listening there; its secrets are kept in the archive.`,
                        action: 'Remove',
                        danger: true,
                      },
                    },
                  ).then((ok) => {
                    if (ok) void navigate(CHANNELS);
                  });
                },
              },
            ]}
          />
        )}
      </Stack>
      {open?.kind === 'secret' && <SecretSheet c={c} s={open.s} onClose={close} />}
      {open?.kind === 'attach' && <AttachSheet c={c} page={page} editing={open.a} onClose={close} />}
    </>
  );
}
