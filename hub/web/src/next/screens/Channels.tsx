import { useCompanion } from '../../api/queries';
import { CHANNEL_STATE } from '../../lib/companion';
import { ago } from '../../lib/format';
import { AppTile, EmptyState, Group, Icon, page, Row, Screen, SkeletonRows, Status } from '../ds';
import { CompanionsOrChannels, useCompanionList } from './kinds';

/** One companion's channels: a row per chat app, where it stands and since when. */
function CompanionChannels({ name, display }: { name: string; display: string }) {
  const d = useCompanion(name).data;
  if (!d) return <SkeletonRows count={2} />;
  return (
    <Group header={display}>
      {d.apps.map((a) => {
        const [label, tone] = CHANNEL_STATE[a.state];
        return (
          <Row
            key={a.id}
            icon={<AppTile app={a.id} />}
            title={a.name}
            detail={
              [a.home && 'Home', a.detail || (a.since ? `Since ${ago(a.since)}` : '')].filter(Boolean).join(' · ') || undefined
            }
            trailing={
              <Status tone={tone} toned={a.state === 'pairing' || a.state === 'needs_setup'} live={a.state === 'connecting'}>
                {label}
              </Status>
            }
            chevron
            render={page(`/next/channels/${name}/${a.id}`)}
          />
        );
      })}
    </Group>
  );
}

/** Where your companions reach people: every chat app each one is on, grouped by companion. */
export default function Channels() {
  const { list, loading } = useCompanionList();
  const mine = list.filter((c) => c.mine);
  return (
    <Screen title="Channels">
      <CompanionsOrChannels value="channels" />
      {loading ? (
        <SkeletonRows count={4} />
      ) : mine.length === 0 ? (
        <EmptyState icon={<Icon name="hash" />} title="No channels yet">
          A channel is a chat app one of your companions answers in.
        </EmptyState>
      ) : (
        mine.map((c) => <CompanionChannels key={c.name} name={c.name} display={c.display} />)
      )}
    </Screen>
  );
}
