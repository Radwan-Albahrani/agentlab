import { useState } from 'react';
import { useChannels, useCompanion } from '../api/queries';
import type { ChannelsPage } from '../api/types';
import { byApp, channelDetail, lifePill } from '../lib/channels';
import { CHANNEL_STATE } from '../lib/companion';
import { ago } from '../lib/format';
import { useFolded } from '../lib/useFolded';
import {
  AppTile,
  Button,
  EmptyState,
  FoldingGroup,
  GlyphTile,
  Group,
  Icon,
  page as pageLink,
  press,
  Row,
  Screen,
  SkeletonRows,
  Status,
} from '../ds';
import { AddChannelSheet } from './channelSheets';
import { CompanionsOrChannels } from './kinds';

/** A companion that still runs its own chat apps: a row per app, to its page under the companion. */
function OwnApps({ name, display }: { name: string; display: string }) {
  const d = useCompanion(name).data;
  if (!d) return <SkeletonRows count={2} />;
  return (
    <Group header={display} footer={`${display} still runs its own chat apps; they move to your channels on its next update.`}>
      {d.apps.map((a) => {
        const [label, tone] = CHANNEL_STATE[a.state];
        return (
          <Row
            key={a.id}
            icon={<AppTile app={a.id} />}
            title={a.name}
            detail={a.detail || (a.since ? `Since ${ago(a.since)}` : undefined)}
            trailing={
              <Status tone={tone} toned={a.state === 'pairing' || a.state === 'needs_setup'} live={a.state === 'connecting'}>
                {label}
              </Status>
            }
            chevron
            render={pageLink(`/companions/${name}/channels/${a.id}`)}
          />
        );
      })}
    </Group>
  );
}

/** Your channels by app, each app a group you can fold; Add a channel right under them. */
function Mine({ page, onAdd }: { page: ChannelsPage; onAdd: () => void }) {
  const [folded, fold] = useFolded('channels');
  return (
    <>
      {byApp(page).map((g) => (
        <FoldingGroup
          key={g.app}
          header={g.name}
          count={g.channels.length}
          open={!folded.has(g.app)}
          onOpenChange={(open) => {
            fold(g.app, !open);
          }}
        >
          {g.channels.map((c) => {
            const [word, tone] = lifePill(c.state);
            return (
              <Row
                key={c.id}
                icon={<AppTile app={c.app} />}
                title={c.label}
                detail={channelDetail(c)}
                trailing={
                  <Status tone={tone} toned={c.state !== 'live'} live={c.state === 'connecting'}>
                    {word}
                  </Status>
                }
                chevron
                render={pageLink(`/channels/${c.id}`)}
              />
            );
          })}
        </FoldingGroup>
      ))}
      <Group>
        <Row icon={<GlyphTile icon="plus" />} title="Add a channel" variant="action" render={press(onAdd)} />
      </Group>
    </>
  );
}

/** Where your companions reach people: your channels, one per chat app account, grouped by app; an admin also sees
 * everyone else's, app and state only. */
export default function Channels() {
  const query = useChannels();
  const [adding, setAdding] = useState(false);
  const add = () => {
    setAdding(true);
  };
  const data = query.data;
  const unmoved = data?.companions.filter((c) => !c.moved) ?? [];
  return (
    <Screen title="Channels" menu={data ? [{ label: 'Add a channel', icon: 'plus', onSelect: add }] : undefined}>
      <CompanionsOrChannels value="channels" />
      {query.isError ? (
        <EmptyState icon={<Icon name="alert" />} tone="warn" title="Couldn’t load your channels">
          {query.error.message}
        </EmptyState>
      ) : !data ? (
        <SkeletonRows count={4} />
      ) : (
        <>
          {!data.reachable && (
            <Group>
              <Row
                icon={<GlyphTile icon="alert" tone="warn" />}
                title="Your channels service isn’t answering"
                detail="States show once it is back."
                wrap
              />
            </Group>
          )}
          {data.mine.length === 0 ? (
            <EmptyState
              icon={<Icon name="hash" />}
              title="No channels yet"
              action={
                <Button variant="filled" onClick={add}>
                  Add a channel
                </Button>
              }
            >
              A channel is a chat app account your companions answer on: a Slack bot, your WhatsApp.
            </EmptyState>
          ) : (
            <Mine page={data} onAdd={add} />
          )}
          {unmoved.map((c) => (
            <OwnApps key={c.name} name={c.name} display={c.display} />
          ))}
          {data.others.length > 0 && (
            <Group header="Other people">
              {data.others.map((c) => {
                const [word, tone] = lifePill(c.state);
                return (
                  <Row
                    key={c.id}
                    icon={<AppTile app={c.app} />}
                    title={c.owner}
                    detail={[data.apps.find((a) => a.id === c.app)?.name ?? c.app, c.reason].filter(Boolean).join(' · ')}
                    trailing={
                      <Status tone={tone} toned={c.state !== 'live'}>
                        {word}
                      </Status>
                    }
                  />
                );
              })}
            </Group>
          )}
          <AddChannelSheet apps={data.apps} open={adding} onOpenChange={setAdding} />
        </>
      )}
    </Screen>
  );
}
