import * as stylex from '@stylexjs/stylex';
import { useNowBoard, useOverview } from '../api/queries';
import type { NowAgent, Overview as Data } from '../api/types';
import { NowBoard } from '../app/NowBoard';
import { Reviews } from '../app/Reviews';
import { Screen } from '../app/Screen';
import { WATCHER_PENDING } from '../app/stacks';
import { useCanSee } from '../app/useCanSee';
import { ONLINE } from '../lib/agentState';
import { CHAT_APPS } from '../lib/companion';
import { gb, gbFromMB, pct, plural } from '../lib/format';
import { hueTheme } from '../theme/hues';
import { agent, colors, media, space, text } from '../theme/tokens.stylex';
import { LinkButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { Conversions } from '../ui/ConvertProgress';
import { Feed } from '../ui/Feed';
import { Icon } from '../ui/Icon';
import { Tiles } from '../ui/layout';
import { Empty, PageHead, Section, Stat } from '../ui/page';
import { Meter } from '../ui/status';
import { When } from '../ui/When';

const styles = stylex.create({
  meterCell: { display: 'grid', gap: space.xs, paddingBlockStart: space.xxs },
  apps: { display: 'inline-flex', alignItems: 'center', gap: space.xs },
  split: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1.3fr) minmax(0, 1fr)', [media.narrow]: '1fr' },
    gap: space.huge,
    alignItems: 'start',
  },
  // health as small multiples: a row per stack, one square per container
  health: { display: 'grid' },
  stack: {
    display: 'grid',
    gridTemplateColumns: '10px minmax(0, 1fr) auto',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.xxl,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
    marginBlockStart: -1,
    fontSize: text.md,
  },
  swatch: { width: 10, height: 10, backgroundColor: agent.hue },
  swatchInfra: { backgroundColor: 'transparent', borderWidth: 1, borderStyle: 'solid', borderColor: colors.faint },
  stackName: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  nested: { paddingInlineStart: 34 },
  dim: { color: colors.muted },
  downList: { color: colors.bad },
  warnWord: { color: colors.warn },
  cells: { display: 'flex', gap: 3, alignItems: 'center' },
  cell: { width: 10, height: 14, backgroundColor: colors.ok },
  cellBad: { backgroundColor: colors.bad },
  cellWarn: { backgroundColor: colors.warn },
  foot: {
    paddingBlock: space.sm,
    paddingInline: space.xxl,
    fontSize: text.xxs,
    color: colors.faint,
    borderTopWidth: 1,
    borderTopStyle: 'solid',
    borderTopColor: colors.line,
  },
});

/** Chats an agent is working on: the owner's and those started in the background, one number. */
const working = (agents: NowAgent[] | undefined) => agents?.reduce((n, a) => n + a.running + a.background, 0) ?? 0;

/** How everything is doing: the dashboard behind Home's one Status row. */
export function Status() {
  const query = useOverview();
  const now = useNowBoard();
  return (
    <Screen title="Status" query={query}>
      {(d) => <StatusView d={d} agents={now.data?.agents} />}
    </Screen>
  );
}

function Strip({ t, agents }: { t: NonNullable<Data['tiles']>; agents?: NowAgent[] }) {
  const busy = working(agents);
  const busyAgents = agents?.filter((a) => a.running + a.background > 0).length ?? 0;
  const off = t.agents.off ?? [];
  return (
    <Tiles>
      <Stat
        label="Working now"
        value={busy}
        sub={busy ? `across ${plural(busyAgents, 'agent')}` : 'all idle'}
        tone={busy ? 'info' : 'idle'}
      />
      <Stat
        label="Agents online"
        value={t.agents.online}
        of={`/${t.agents.total}`}
        sub={off.length ? off.map((a) => `${ONLINE[a.state].label.toLowerCase()}: ${a.name}`).join(' · ') : 'all online'}
        tone={off.some((a) => ONLINE[a.state].tone === 'bad') ? 'bad' : off.length ? 'warn' : 'ok'}
        to={off.length === 1 && off[0] ? `/agents/${off[0].name}` : t.agents.link ? '/agents' : null}
      />
      {t.companions && (
        <Stat
          label="Companions"
          value={t.companions.live}
          of={`/${t.companions.total}`}
          sub={
            t.companions.live === t.companions.total ? (
              <span {...stylex.props(styles.apps)}>
                live
                {(t.companions.appIds ?? []).map((id) => (
                  <span key={id} title={CHAT_APPS[id].name}>
                    <Icon name={CHAT_APPS[id].icon} size={14} />
                  </span>
                ))}
              </span>
            ) : (
              'some offline'
            )
          }
          tone={t.companions.live === t.companions.total ? 'ok' : 'bad'}
          to={t.companions.link}
        />
      )}
      {t.memory && (
        <Stat
          label="Agent memory"
          value={gbFromMB(t.memory.usedMB)}
          of=" GB"
          sub={
            <span {...stylex.props(styles.meterCell)}>
              <Meter pct={pct(t.memory.usedMB, t.memory.poolMB)} />
              {`of ${gbFromMB(t.memory.poolMB, 0)} GB shared`}
            </span>
          }
        />
      )}
      {t.disk && (
        <Stat
          label={t.diskLabel ?? 'Disk'}
          value={((t.disk.avail || 0) / 2 ** 30).toFixed(0)}
          of=" GB free"
          sub={
            <span {...stylex.props(styles.meterCell)}>
              <Meter pct={pct(t.disk.used, t.disk.size)} />
              {`of ${gb(t.disk.size, 0)}`}
            </span>
          }
          to="/storage"
        />
      )}
    </Tiles>
  );
}

function Health({ stacks }: { stacks: NonNullable<Data['stacks']> }) {
  const servicesLink = useCanSee()('/services');
  const down = stacks.rows.filter((s) => s.containers.some((c) => !c.healthy)).length;
  const containers = stacks.rows.reduce((n, s) => n + s.containers.length, 0);
  return (
    <Section
      title="Health"
      sub={stacks.rows.length ? (down ? `${plural(down, 'stack')} down` : `${containers} containers up`) : undefined}
      right={servicesLink ? <LinkButton label="Services" icon="layers" variant="quiet" small to="/services" /> : undefined}
    >
      <Card>
        {stacks.rows.length ? (
          <div {...stylex.props(styles.health)}>
            {stacks.rows.map((s) => {
              const bad = s.containers.filter((c) => !c.healthy);
              const owner = s.role && s.role !== 'agent' ? s.profile : null;
              return (
                <div key={s.id} {...stylex.props(hueTheme(s.profile), styles.stack, !!owner && styles.nested)}>
                  <i {...stylex.props(styles.swatch, !s.profile && styles.swatchInfra)} />
                  <span {...stylex.props(styles.stackName, !!owner && styles.dim)}>
                    {s.label}
                    {/* which one is down is written, not only coloured */}
                    {bad.length > 0 && (
                      <span {...stylex.props(styles.downList)}> · down: {bad.map((c) => c.service).join(', ')}</span>
                    )}
                    {/* containers up is not the agent answering: its own state beside them */}
                    {!bad.length && s.state && s.state !== 'online' && (
                      <span {...stylex.props(styles.warnWord)}> · {ONLINE[s.state].label.toLowerCase()}</span>
                    )}
                  </span>
                  {/* the squares only draw what the row and the section's line say in words */}
                  <span {...stylex.props(styles.cells)} aria-hidden>
                    {s.containers.map((c) => (
                      <i
                        key={c.name}
                        {...stylex.props(
                          styles.cell,
                          !!s.state && s.state !== 'online' && styles.cellWarn,
                          !c.healthy && styles.cellBad,
                        )}
                      />
                    ))}
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <Empty {...WATCHER_PENDING} />
        )}
        <div {...stylex.props(styles.foot)}>
          Checked <When t={stacks.at} />
        </div>
      </Card>
    </Section>
  );
}

function StatusView({ d, agents }: { d: Data; agents?: NowAgent[] }) {
  const canSee = useCanSee();
  return (
    <>
      <PageHead title="Status" sub="How everything is doing." />
      {d.tiles && <Strip t={d.tiles} agents={agents} />}
      {!!d.converts?.length && (
        <Section
          title="Converting to btrfs"
          right={canSee('/storage') && <LinkButton label="Storage" icon="disk" variant="quiet" small to="/storage" />}
        >
          <Conversions list={d.converts} />
        </Section>
      )}
      {agents && agents.length > 0 && (
        <Section title="Your agents, now">
          <NowBoard agents={agents} />
        </Section>
      )}
      {!!d.reviews?.length && (
        <Section title="Pull request reviews" sub="Tap a count to see those pull requests.">
          <Reviews reviews={d.reviews} />
        </Section>
      )}
      {(d.activity ?? d.stacks) && (
        <div {...stylex.props(styles.split)}>
          {d.activity && (
            <Section title="Recent activity">
              <Card>
                <Feed events={d.activity.slice(0, 6)} showSource />
              </Card>
            </Section>
          )}
          {d.stacks && <Health stacks={d.stacks} />}
        </div>
      )}
    </>
  );
}
