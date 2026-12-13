import { Button, GlyphTile, Group, LongValue, Mono, press, Row, useNow } from '@agentlab/ui';
import { useT3Desktop } from '@/shared/api/queries';
import { copyText, useAct } from '@/shared/hooks/act';
import { buildLook } from '@/features/t3-frontend/utils/look';

const STEPS: readonly [string, string][] = [
  ['1. Open the setting', 'T3 desktop: View → Use Custom Frontend…'],
  ['2. Paste the address', 'T3 shows a fingerprint: check it matches'],
  ['3. Choose Trust and Use', 'View → Restore Bundled Frontend undoes it'],
];

/** "Use in T3 desktop" on System: the address to paste into T3's custom frontend setting, the fingerprint to compare and
 * the build behind it. Nothing where this hub does not serve it. */
export function T3Desktop() {
  const d = useT3Desktop().data;
  const act = useAct();
  const now = useNow(1000);
  if (!d || d.state === 'off') return null;
  const look = buildLook(d, now);
  const building = d.state === 'building';
  const sha = d.fingerprint; // a hash, so an identifier
  return (
    <Group
      header="Use in T3 desktop"
      footer="The T3 app you already use, with Docket, Agents, Companions and the rest of this hub inside it. On Windows and Linux, press Alt to show its menu."
    >
      <Row icon={<GlyphTile icon="link" />} title={<LongValue value={d.url} />} />
      <Row
        icon={<GlyphTile icon="copy" />}
        title="Copy address"
        render={press(() => void copyText(d.url, 'Address copied'))}
      />
      <Row
        icon={<GlyphTile icon="key" />}
        title={sha ? <Mono>{sha}</Mono> : 'Made with the first build'}
        detail="Fingerprint to compare"
        wrap
      />
      <Row
        icon={<GlyphTile icon={look.icon} tone={look.tone} />}
        title={look.title}
        detail={look.detail}
        trailing={
          d.canRebuild ? (
            <Button
              variant="gray"
              size="sm"
              disabled={building}
              onClick={() => void act('/api/t3-frontend/build', {}, { quiet: true })}
            >
              {building ? 'Building…' : 'Rebuild'}
            </Button>
          ) : undefined
        }
      />
      {d.error && <Row icon={<GlyphTile icon="info" tone="warn" />} title={d.error} wrap />}
      {STEPS.map(([title, detail]) => (
        <Row key={title} icon={<GlyphTile icon="forward" />} title={title} detail={detail} />
      ))}
    </Group>
  );
}
