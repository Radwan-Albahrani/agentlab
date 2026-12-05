import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { useStorage } from '../api/queries';
import type {
  Convert,
  DiskImage,
  DiskScan,
  Event,
  PersonDisk,
  Pool,
  ProfileUsage,
  Reconcile,
  Storage as Data,
} from '../api/types';
import { Screen } from '../app/Screen';
import { btrfsSummary, fsLine } from '../lib/convert';
import { ago, gb, pct, plural, toneFor } from '../lib/format';
import { colors, font, media, motion, radius, space, text } from '../theme/tokens.stylex';
import { ActButton } from '../ui/actions';
import { LinkButton, Peek } from '../ui/Button';
import { FeedSection } from '../ui/Feed';
import { Icon } from '../ui/Icon';
import { Tile, Tiles } from '../ui/layout';
import { Appear, Num, useTween } from '../ui/motion';
import { Empty, EmptyCard, PageHead, Section } from '../ui/page';
import { Ring } from '../ui/Ring';
import { StackedBar } from '../ui/StackedBar';
import { Conversions } from '../ui/ConvertProgress';
import { Badge } from '../ui/status';
import { Eyebrow } from '../ui/text';
import { When } from '../ui/When';
import { UnusedDisks } from './UnusedDisks';

const ALERT_AT = 80; // matches the Needs you alert
const ALERT_PCT = `${String(ALERT_AT)}\u00A0%`; // a no-break space, escaped: the lint allows no raw one in a template

const styles = stylex.create({
  hero: {
    display: 'grid',
    gridTemplateColumns: { default: 'auto minmax(0, 1fr) minmax(0, 300px)', [media.narrow]: '1fr' },
    gap: { default: space.huge, [media.phone]: space.xxxl },
    alignItems: 'center',
    paddingBlock: { default: space.huge, [media.phone]: space.xxxl },
    paddingInline: { default: space.huge, [media.phone]: space.xxl },
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  heroSolo: { gridTemplateColumns: { default: 'auto minmax(0, 1fr)', [media.narrow]: '1fr' } },
  gauge: { position: 'relative', display: 'grid', placeItems: 'center', justifySelf: { default: null, [media.narrow]: 'start' } },
  gaugeSvg: { transform: 'rotate(-90deg)' },
  track: { stroke: colors.sunk },
  ok: { stroke: colors.ok, color: colors.ok },
  warn: { stroke: colors.warn, color: colors.warn },
  bad: { stroke: colors.bad, color: colors.bad },
  gaugeText: { position: 'absolute', display: 'grid', justifyItems: 'center', lineHeight: 1 },
  gaugePct: {
    fontFamily: font.mono,
    fontSize: text.xxl,
    fontWeight: 500,
    letterSpacing: '-.03em',
    fontVariantNumeric: 'tabular-nums',
  },
  gaugeLabel: {
    fontSize: text.xxs,
    color: colors.faint,
    marginBlockStart: space.xxs,
  },
  facts: { display: 'grid', gap: space.sm, minWidth: 0 },
  free: {
    fontFamily: font.mono,
    fontSize: { default: text.hero, [media.phone]: text.display },
    fontWeight: 500,
    letterSpacing: '-.04em',
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
  },
  freeUnit: {
    fontFamily: font.mono,
    fontSize: text.lg,
    color: colors.faint,
    fontWeight: 400,
    marginInlineStart: space.xs,
    letterSpacing: 0,
  },
  used: { fontFamily: font.mono, color: colors.muted, fontSize: text.md, fontVariantNumeric: 'tabular-nums' },
  // the bar with a tick where the alert starts
  bar: {
    position: 'relative',
    height: 10,
    marginBlockStart: space.sm,
    borderRadius: radius.xs,
    backgroundColor: colors.sunk,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  barFill: (p: number) => ({
    display: 'block',
    height: '100%',
    width: `${p}%`,
    transitionProperty: 'width',
    transitionDuration: '600ms',
    transitionTimingFunction: motion.settle,
  }),
  fillOk: { backgroundColor: colors.ok },
  fillWarn: { backgroundColor: colors.warn },
  fillBad: { backgroundColor: colors.bad },
  tick: {
    position: 'absolute',
    top: -5,
    bottom: -5,
    left: `${ALERT_AT}%`,
    width: 2,
    backgroundColor: colors.warn,
  },
  scale: {
    display: 'flex',
    justifyContent: 'space-between',
    fontSize: text.xxs,
    color: colors.faint,
  },
  tickLabel: { color: colors.warn },
  cleanup: {
    display: 'grid',
    gap: space.md,
    alignContent: 'start',
    paddingBlock: space.xl,
    paddingInline: space.xxl,
    borderRadius: radius.lg,
    backgroundColor: colors.raised,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
  },
  cleanupHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space.sm,
    fontSize: text.xs,
    fontWeight: 600,
  },
  cleanupIcon: { display: 'flex', color: colors.faint },
  cleanupText: { margin: 0, fontSize: text.md, color: colors.muted },
  cleanupLast: { fontFamily: font.mono, fontSize: text.xs, color: colors.faint, fontVariantNumeric: 'tabular-nums' },
  cleanupFreed: { color: colors.ok },
  cleanupButtons: { display: 'flex', flexWrap: 'wrap', gap: space.sm },
  person: {
    display: 'grid',
    gap: space.xs,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    minWidth: 0,
  },
  fs: { fontSize: text.xs, color: colors.muted, overflowWrap: 'anywhere' },
  personHead: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0 },
  email: {
    fontFamily: font.mono,
    fontSize: text.sm,
    fontWeight: 500,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    flex: '1',
    minWidth: 0,
  },
  badges: { display: 'flex', gap: space.xxs, flexShrink: 0 },
  missing: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    color: colors.warn,
    fontSize: text.md,
    paddingBlock: space.md,
  },
  // breakdown: one hairline panel per agent, its colour only on the badge
  usage: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))',
    gap: space.xxl,
    alignItems: 'start',
  },
  usageCard: {
    overflow: 'hidden',
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    minWidth: 0,
  },
  usageHead: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xxl,
    backgroundColor: colors.raised,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
  },
  usageName: {
    flex: '1',
    minWidth: 0,
    fontSize: text.xs,
    fontWeight: 600,
  },
  usageTotal: {
    fontFamily: font.mono,
    fontSize: text.lg,
    fontWeight: 500,
    textAlign: 'right',
    fontVariantNumeric: 'tabular-nums',
  },
  usageShare: { fontFamily: font.mono, fontSize: text.xxs, color: colors.faint, textAlign: 'right' },
  usageBody: { display: 'grid', gap: space.lg, paddingBlock: space.xl, paddingInline: space.xxl },
  rank: { display: 'grid', gap: space.sm, margin: 0, padding: 0, listStyle: 'none' },
  rankRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    gap: space.xxs,
    columnGap: space.lg,
    alignItems: 'center',
    fontFamily: font.mono,
    fontSize: text.xs,
  },
  rankPath: { color: colors.fg, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  rankSize: { color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  rankTrack: { gridColumnStart: 1, gridColumnEnd: -1, height: 4, backgroundColor: colors.sunk, overflow: 'hidden' },
  rankFill: (p: number) => ({ display: 'block', height: '100%', width: `${p}%`, backgroundColor: colors.faint }),
  rankHint: {
    gridColumnStart: 1,
    gridColumnEnd: -1,
    marginTop: -2,
    fontFamily: font.sans,
    fontSize: text.xxs,
    color: colors.faint,
  },
  sums: {
    display: 'grid',
    gap: space.sm,
    marginBottom: space.xl,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  sumRow: {
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    columnGap: space.lg,
    fontSize: text.sm,
    color: colors.muted,
  },
  sumNum: { fontFamily: font.mono, fontVariantNumeric: 'tabular-nums', color: colors.fg, textAlign: 'right' },
  sumTotal: { paddingTop: space.sm, borderTopWidth: 1, borderTopStyle: 'solid', borderTopColor: colors.line, color: colors.fg },
});

const FILL = { ok: styles.fillOk, warn: styles.fillWarn, bad: styles.fillBad };

export function Storage() {
  const query = useStorage();
  return (
    <Screen title="Storage" query={query}>
      {(d) => <StorageView d={d} />}
    </Screen>
  );
}

const mounted = (p: PersonDisk): p is PersonDisk & Pool => !!p.size;
// a person's disk name, as agentctl makes it (config.person)
const slug = (email: string) =>
  email
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

function StorageView({ d }: { d: Data }) {
  const shared = d.mode === 'shared';
  const disks = d.people.filter(mounted);
  // per person, the headline adds up every mounted disk
  const total: Pool | null =
    d.pool ??
    (disks.length
      ? disks.reduce((a, p) => ({ size: a.size + p.size, used: a.used + p.used, avail: a.avail + p.avail }), {
          size: 0,
          used: 0,
          avail: 0,
        })
      : null);
  const cleanup = d.manage ? <Cleanup events={d.events} /> : null;
  return (
    <>
      <PageHead
        eyebrow={
          total
            ? [
                shared ? 'shared pool' : plural(disks.length, 'disk'),
                `${pct(total.used, total.size).toFixed(0)}% used`,
                btrfsSummary(shared ? [d.pool ?? {}] : d.people),
              ]
                .filter(Boolean)
                .join(' · ')
            : shared
              ? 'shared pool'
              : 'a disk per person'
        }
        title="Storage"
        sub={
          shared
            ? `All agents share one pool on the server. Above ${ALERT_PCT} it shows under Needs you.`
            : `Each person's agents share a disk of their own, so one full disk never stops anyone else. Above ${ALERT_PCT} it shows under Needs you.`
        }
        right={d.manage && <ActButton label="Rescan" icon="refresh" url="/api/storage/rescan" />}
      />
      {d.reported ? (
        <>
          {total ? (
            <Capacity
              disk={total}
              title={d.pool ? 'Agents pool' : disks.length === 1 ? 'One disk' : `${disks.length} disks together`}
              side={cleanup}
              fs={
                d.pool
                  ? fsLine(
                      d.pool,
                      d.converts?.find((c) => c.disk === 'pool'),
                    )
                  : null
              }
            />
          ) : (
            cleanup
          )}
          {!!d.converts?.length && (
            <Section
              title="Converting to btrfs"
              icon="disk"
              sub="Copied in the background while the agents work; each disk switches over in seconds once its agents are idle."
            >
              <Conversions
                list={d.converts}
                retry={d.manage}
                names={Object.fromEntries(d.people.map((p) => [slug(p.email), p.email]))}
              />
            </Section>
          )}
          {!shared && d.people.length > 0 && (
            <Section title="Disks" icon="disk" sub="One per person, shared by their agents.">
              <Tiles list min={300}>
                {d.people.map((p, i) => (
                  <Appear key={p.email} i={i}>
                    <PersonTile
                      p={p}
                      convert={d.converts?.find((c) => c.disk === slug(p.email))}
                      image={d.images?.find((i) => i.person === slug(p.email))}
                    />
                  </Appear>
                ))}
              </Tiles>
            </Section>
          )}
          {d.manage && <UnusedDisks images={d.images ?? []} />}
          <Breakdown scan={d.scan} />
        </>
      ) : (
        <>
          <EmptyCard title="No numbers yet" text="The host watcher (agentlab-watch) reports every 30 s." icon="alert" />
          {cleanup}
        </>
      )}
      {d.manage && (
        <FeedSection
          title="Cleanups and alerts"
          sub="Cleanups twice a day, plus any you start here, and each step of a disk's conversion."
          events={d.events}
        />
      )}
    </>
  );
}

const SIZE = 148;
const STROKE = 10;

function Gauge({ p }: { p: number }) {
  const r = (SIZE - STROKE) / 2;
  const c = 2 * Math.PI * r;
  const shown = useTween(Math.max(0, Math.min(100, p)), 900, 1);
  const tone = styles[toneFor(p)];
  return (
    <div {...stylex.props(styles.gauge)}>
      <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} {...stylex.props(styles.gaugeSvg)} aria-hidden="true">
        <circle cx={SIZE / 2} cy={SIZE / 2} r={r} fill="none" strokeWidth={STROKE} {...stylex.props(styles.track)} />
        <circle
          cx={SIZE / 2}
          cy={SIZE / 2}
          r={r}
          fill="none"
          strokeWidth={STROKE}
          strokeLinecap="butt"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - shown / 100)}
          {...stylex.props(tone)}
        />
      </svg>
      <div {...stylex.props(styles.gaugeText)}>
        <span {...stylex.props(styles.gaugePct, tone)}>{shown.toFixed(0)}%</span>
        <span {...stylex.props(styles.gaugeLabel)}>used</span>
      </div>
    </div>
  );
}

function Capacity({ disk, title, side, fs }: { disk: Pool; title: string; side: ReactNode; fs?: string | null }) {
  const used = pct(disk.used, disk.size);
  return (
    <section {...stylex.props(styles.hero, !side && styles.heroSolo)} aria-label="Capacity">
      <Gauge p={used} />
      <div {...stylex.props(styles.facts)}>
        <Eyebrow>{title}</Eyebrow>
        <div {...stylex.props(styles.free)}>
          <Num value={disk.avail / 2 ** 30} digits={disk.avail < 10 * 2 ** 30 ? 1 : 0} />
          <span {...stylex.props(styles.freeUnit)}>GB free</span>
        </div>
        <div {...stylex.props(styles.used)}>
          {gb(disk.used)} used of {gb(disk.size, 0)}
          {fs && ` · ${fs}`}
        </div>
        <div {...stylex.props(styles.bar)}>
          <span {...stylex.props(styles.barFill(Number(Math.min(100, used).toFixed(1))), FILL[toneFor(used)])} />
          <i {...stylex.props(styles.tick)} title={`Alert at ${ALERT_AT} %`} />
        </div>
        <div {...stylex.props(styles.scale)}>
          <span>0</span>
          <span {...stylex.props(styles.tickLabel)}>alert at {ALERT_AT} %</span>
        </div>
      </div>
      {side}
    </section>
  );
}

function Cleanup({ events }: { events: Event[] }) {
  const last = events.filter((e) => e.kind === 'cleanup').toSorted((a, b) => b.at - a.at)[0];
  return (
    <div {...stylex.props(styles.cleanup)}>
      <div {...stylex.props(styles.cleanupHead)}>
        <span {...stylex.props(styles.cleanupIcon)}>
          <Icon name="broom" size={14} />
        </span>
        Reclaim space
      </div>
      <p {...stylex.props(styles.cleanupText)}>
        Inside every agent: Docker leftovers unused for a day, package caches, idle worktrees, and node_modules or venvs in
        scratch folders untouched for 2 days. It also runs twice a day.
      </p>
      {last && (
        <div {...stylex.props(styles.cleanupLast)}>
          Last: <When t={last.at} />
          {last.detail && <span {...stylex.props(styles.cleanupFreed)}> · {last.detail}</span>}
        </div>
      )}
      <div {...stylex.props(styles.cleanupButtons)}>
        <LinkButton to="/cleanup" label="What it cleaned" variant="quiet" />
        <ActButton
          label="Clean up now"
          icon="broom"
          variant="primary"
          url="/api/storage/cleanup"
          confirm={{
            text: 'Clean up every agent now? Docker leftovers unused for a day, package caches, idle worktrees and stale scratch builds go.',
            action: 'Clean up',
            danger: true,
          }}
        />
      </div>
    </div>
  );
}

function PersonTile({ p, convert, image }: { p: PersonDisk; convert?: Convert; image?: DiskImage }) {
  const fs = fsLine(p, convert);
  const used = mounted(p) ? pct(p.used, p.size) : 0;
  const tone = toneFor(used);
  return (
    <Tile tone={!mounted(p) || tone === 'warn' ? 'warn' : tone === 'bad' ? 'bad' : undefined}>
      <div {...stylex.props(styles.person)}>
        <div {...stylex.props(styles.personHead)}>
          <Peek tip={p.email} look={styles.email}>
            {p.email}
          </Peek>
          <span {...stylex.props(styles.badges)}>
            {p.agents.map((a) => (
              <Badge key={a} name={a} size="xs" />
            ))}
          </span>
        </div>
        {mounted(p) ? (
          <>
            <Ring bare pct={used} label="Used" value={gb(p.used)} sub={`of ${gb(p.size, 0)} · ${gb(p.avail)} free`} />
            {(fs || image) && (
              <div {...stylex.props(styles.fs)} title="The disk's filesystem as mounted, and what its image file takes">
                {[fs, image && `${gb(image.real)} on the server's disk`].filter(Boolean).join(' · ')}
              </div>
            )}
          </>
        ) : (
          <div {...stylex.props(styles.missing)}>
            <Icon name="alert" size={18} />
            Disk not mounted: their agents cannot start without it.
          </div>
        )}
      </div>
    </Tile>
  );
}

function Breakdown({ scan }: { scan: DiskScan | undefined }) {
  const sub = scan
    ? `Space on disk, after compression; data shared by folders counts once. Measured ${ago(scan.at)} (took ${scan.took} s), every 3 hours.`
    : 'First measurement runs in the background.';
  const all = scan?.profiles.reduce((n, x) => n + x.total, 0) ?? 0;
  return (
    <Section title="Where the space goes" icon="poll" sub={sub}>
      {scan?.reconcile && <Sums r={scan.reconcile} />}
      {scan?.profiles.length ? (
        <div {...stylex.props(styles.usage)}>
          {scan.profiles.map((x, i) => (
            <Appear key={x.name} i={i}>
              <ProfileBreakdown usage={x} share={scan.profiles.length > 1 ? pct(x.total, all) : null} />
            </Appear>
          ))}
        </div>
      ) : (
        <EmptyMeasuring />
      )}
    </Section>
  );
}

const NOISE = 100 * 2 ** 20; // differences under 100 MB are not worth a line

/** How the folders below add up to the pool's used figure above. */
function Sums({ r }: { r: Reconcile }) {
  const sign = r.since >= 0 ? '+' : '−';
  return (
    <div {...stylex.props(styles.sums)} aria-label="How it adds up">
      <div {...stylex.props(styles.sumRow)}>
        <span>Agents' folders, at the last scan</span>
        <span {...stylex.props(styles.sumNum)}>{gb(r.folders)}</span>
      </div>
      {r.overhead >= NOISE && (
        <div {...stylex.props(styles.sumRow)}>
          <span>The disk's own bookkeeping (file tables, checksums)</span>
          <span {...stylex.props(styles.sumNum)}>{gb(r.overhead)}</span>
        </div>
      )}
      {Math.abs(r.since) >= NOISE && (
        <div {...stylex.props(styles.sumRow)}>
          <span>{r.since >= 0 ? 'Written since the scan' : 'Freed since the scan'}</span>
          <span {...stylex.props(styles.sumNum)}>
            {sign}
            {gb(Math.abs(r.since))}
          </span>
        </div>
      )}
      <div {...stylex.props(styles.sumRow, styles.sumTotal)}>
        <span>Used now</span>
        <span {...stylex.props(styles.sumNum)}>{gb(r.now)}</span>
      </div>
    </div>
  );
}

const EmptyMeasuring = () => (
  <div {...stylex.props(styles.usageCard)}>
    <Empty title="Measuring…" text="A full scan takes about a minute." icon="clock" />
  </div>
);

function ProfileBreakdown({ usage: x, share }: { usage: ProfileUsage; share: number | null }) {
  const top = x.biggest[0]?.bytes ?? 0;
  return (
    <div {...stylex.props(styles.usageCard)}>
      <div {...stylex.props(styles.usageHead)}>
        <Badge name={x.name} size="xs" />
        <span {...stylex.props(styles.usageName)}>{x.name}</span>
        <div>
          <div {...stylex.props(styles.usageTotal)}>{gb(x.total)}</div>
          {share !== null && <div {...stylex.props(styles.usageShare)}>{share.toFixed(0)}% of all</div>}
        </div>
      </div>
      <div {...stylex.props(styles.usageBody)}>
        <StackedBar parts={x.top.map((i) => ({ label: i.path, bytes: i.bytes }))} total={x.total} />
        {x.biggest.length > 0 && (
          <>
            <Eyebrow>Biggest folders</Eyebrow>
            <ul {...stylex.props(styles.rank)}>
              {x.biggest.map((i) => (
                <li key={i.path} {...stylex.props(styles.rankRow)}>
                  <Peek tip={i.path} look={styles.rankPath}>
                    {i.path}
                  </Peek>
                  <span {...stylex.props(styles.rankSize)}>{gb(i.bytes)}</span>
                  <span {...stylex.props(styles.rankTrack)}>
                    <i {...stylex.props(styles.rankFill(Number(pct(i.bytes, top).toFixed(1))))} />
                  </span>
                  {i.hint && <span {...stylex.props(styles.rankHint)}>{i.hint}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
    </div>
  );
}
