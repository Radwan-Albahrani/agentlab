import { useNav, useOverview } from '../../api/queries';
import { chooseNext } from '../../lib/nextHub';
import { containerLabel, gb, gbFromMB, pct, toneFor } from '../../lib/format';
import { useScheme, useSolidSurfaces } from '../../theme/mode';
import { GlyphTile, Group, link, Row, Screen, SkeletonRows, Status, SwitchRow } from '../ds';

/** The machine at a glance, how this hub looks, and the classic pages not rebuilt yet. */
// each classic page's own glyph, so the list reads at a glance
const CLASSIC_ICONS: Readonly<Record<string, string>> = {
  jobs: 'bolt',
  manage: 'people',
  services: 'server',
  config: 'gear',
  storage: 'disk',
  cleanup: 'archive',
  secrets: 'key',
  notifications: 'bell',
  activity: 'clock',
};

export default function System() {
  const overview = useOverview();
  const nav = useNav().data;
  const [scheme, toggleScheme] = useScheme();
  const [solid, setSolid] = useSolidSurfaces();
  const tiles = overview.data?.tiles;
  const stacks = overview.data?.stacks?.rows ?? [];
  const down = stacks.filter((s) => s.containers.some((c) => !c.healthy));
  const disk = tiles?.disk;
  const memory = tiles?.memory;

  return (
    <Screen
      title="System"
      status={
        overview.data && (
          <Status tone={down.length ? 'warn' : 'ok'}>{down.length ? `${down.length} not healthy` : 'All healthy'}</Status>
        )
      }
    >
      {!overview.data ? (
        <SkeletonRows count={5} />
      ) : (
        <Group header="Machine">
          {tiles?.agents && (
            <Row
              icon={<GlyphTile icon="bot" />}
              title="Agents"
              value={`${tiles.agents.online} of ${tiles.agents.total} online`}
            />
          )}
          {tiles?.companions && (
            <Row
              icon={<GlyphTile icon="chat" />}
              title="Companions"
              value={`${tiles.companions.live} of ${tiles.companions.total} live`}
            />
          )}
          {disk && (
            <Row
              icon={
                <GlyphTile
                  icon="disk"
                  tone={toneFor(pct(disk.used, disk.size)) === 'ok' ? undefined : toneFor(pct(disk.used, disk.size))}
                />
              }
              title={tiles.diskLabel || 'Disk'}
              value={`${gb(disk.used)} of ${gb(disk.size)}`}
            />
          )}
          {memory && (
            <Row
              icon={<GlyphTile icon="bolt" />}
              title="Memory"
              value={`${gbFromMB(memory.usedMB)} of ${gbFromMB(memory.poolMB)} GB`}
            />
          )}
        </Group>
      )}
      {stacks.length > 0 && (
        <Group header="Services" footer="Restart one from the classic Services page.">
          {stacks.map((s) => {
            const sick = s.containers.filter((c) => !c.healthy);
            return (
              <Row
                key={s.id}
                icon={<GlyphTile icon="server" />}
                title={s.label}
                detail={sick.length ? sick.map((c) => containerLabel(c.name)).join(', ') : `${s.containers.length} running`}
                trailing={<Status tone={sick.length ? 'bad' : 'ok'}>{sick.length ? 'Unhealthy' : 'Healthy'}</Status>}
              />
            );
          })}
        </Group>
      )}
      <Group header="Appearance" footer="Solid surfaces swap glass for plain panels, as Reduce Transparency does.">
        <SwitchRow icon={<GlyphTile icon="moon" />} title="Dark" checked={scheme === 'dark'} onCheckedChange={toggleScheme} />
        <SwitchRow icon={<GlyphTile icon="photo" />} title="Solid surfaces" checked={solid} onCheckedChange={setSolid} />
      </Group>
      <Group header="New hub" footer="Only this browser. The classic hub stays one tap away.">
        <SwitchRow
          icon={<GlyphTile icon="sparkle" tone="accent" />}
          title="Use the new hub"
          checked
          onCheckedChange={(on) => {
            if (!on) chooseNext(false);
          }}
        />
      </Group>
      <Group header="In the classic hub">
        {(nav?.system ?? []).map((p) => (
          <Row
            key={p.key}
            icon={<GlyphTile icon={CLASSIC_ICONS[p.key] ?? 'gear'} />}
            title={p.label}
            value={p.count || undefined}
            chevron
            render={link(p.path)}
          />
        ))}
      </Group>
    </Screen>
  );
}
