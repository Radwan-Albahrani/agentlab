import * as stylex from '@stylexjs/stylex';
import { useCleanup } from '../api/queries';
import type { Cleanup as Data, CleanupItem, CleanupKind, CleanupRun } from '../api/types';
import { useAct } from '../api/useAct';
import { Screen } from '../app/Screen';
import { ago, clock, duration, gb, plural } from '../lib/format';
import { useNow } from '../lib/useNow';
import { colors, font, media, radius, space, text } from '../theme/tokens.stylex';
import { Button, LinkButton } from '../ui/Button';
import { Card } from '../ui/Card';
import { Disclosure } from '../ui/controls';
import { Tiles } from '../ui/layout';
import { LiveLine, PulseDot } from '../ui/motion';
import { Callout, Empty, EmptyCard, PageHead, Section, Stat } from '../ui/page';
import { List, Row } from '../ui/Row';
import { Badge, type Tone } from '../ui/status';
import { Eyebrow } from '../ui/text';
import { When } from '../ui/When';

const styles = stylex.create({
  hero: {
    position: 'relative',
    overflow: 'hidden',
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr) auto', [media.narrow]: '1fr' },
    gap: { default: space.huge, [media.phone]: space.xxl },
    alignItems: 'end',
    paddingBlock: { default: space.huge, [media.phone]: space.xxl },
    paddingInline: { default: space.huge, [media.phone]: space.xxl },
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  heroLive: { borderColor: colors.infoLine },
  facts: { display: 'grid', gap: space.sm, minWidth: 0 },
  freed: {
    fontFamily: font.mono,
    fontSize: { default: text.hero, [media.phone]: text.display },
    fontWeight: 500,
    letterSpacing: '-.04em',
    lineHeight: 1,
    fontVariantNumeric: 'tabular-nums',
  },
  unit: { fontFamily: font.mono, fontSize: text.lg, color: colors.faint, marginInlineStart: space.xs, letterSpacing: 0 },
  line: { fontSize: text.md, color: colors.muted, overflowWrap: 'anywhere' },
  live: { display: 'flex', alignItems: 'center', gap: space.sm, fontSize: text.md, fontWeight: 500, color: colors.info },
  liveText: { minWidth: 0 }, // a long step wraps as one text beside the dot
  buttons: {
    display: 'flex',
    gap: space.sm,
    flexWrap: 'wrap',
    justifyContent: { default: 'flex-end', [media.narrow]: 'stretch' },
  },
  // on a phone the two buttons share the row, each half of it
  button: { flex: { default: '0 0 auto', [media.narrow]: '1 1 0' }, display: 'grid' },
  meta: {
    display: 'flex',
    alignItems: 'center',
    gap: space.xs,
    marginBlockStart: space.xxs,
    fontSize: text.sm,
    color: colors.faint,
    fontVariantNumeric: 'tabular-nums',
  },
  summary: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: space.md, rowGap: space.xxs },
  summaryWhen: { fontWeight: 500 },
  summaryRest: { fontSize: text.sm, color: colors.muted, fontVariantNumeric: 'tabular-nums' },
  left: { paddingBlockStart: space.md },
});

const ICON: Record<CleanupKind, string> = {
  container: 'layers',
  network: 'link',
  volume: 'disk',
  process: 'power',
  zombie: 'power',
  worktree: 'code',
  docker: 'layers',
  files: 'files',
  temp: 'clock',
};

const TONE: Record<CleanupItem['outcome'], Tone> = { cleaned: 'ok', skipped: 'idle', failed: 'bad' };

export function Cleanup() {
  const query = useCleanup();
  return (
    <Screen title="Cleanup" query={query}>
      {(d) => <Page d={d} />}
    </Screen>
  );
}

function Page({ d }: { d: Data }) {
  const [last, ...older] = d.runs;
  const empty = !last && !d.preview;
  return (
    <>
      <PageHead
        title="Cleanup"
        sub="What agentlab made and no longer uses: finished test containers, orphaned processes, idle worktrees and caches. Never anything it didn't make."
        right={<LinkButton label="Its jobs" icon="list" variant="quiet" small to="/jobs?where=host&kind=janitor" />}
      />
      {!d.reported && (
        <Callout tone="warn" icon="alert" title="The host isn't answering">
          The janitor's record shows once the host watcher (agentlab-watch) is back.
        </Callout>
      )}
      <Status d={d} />
      {d.failed && (
        <Callout tone="bad" icon="alert" title="The last cleanup failed">
          {d.failed.reason || 'It ran out of tries.'}
        </Callout>
      )}
      {d.runs.length > 0 && <Totals runs={d.runs} />}
      {d.preview && <RunDetail title="Preview" run={d.preview} />}
      {last && <RunDetail title="Last run" run={last} />}
      {empty && (
        <EmptyCard
          icon="broom"
          title="No cleanups yet"
          text="What each run cleans, and what it leaves alone and why, shows here. Preview shows what it would clean without touching anything."
        />
      )}
      {older.length > 0 && <History runs={older} />}
    </>
  );
}

function Status({ d }: { d: Data }) {
  const act = useAct();
  const now = useNow(1000);
  const last = d.runs[0];
  const running = d.running;
  const busy = running !== null;
  // the step its job last named ("Checking netzero's processes…") once it has one
  const started = running?.preview ? 'Looking for what it would clean…' : 'Cleaning up…';
  const words = !running ? null : running.state === 'queued' ? 'Waiting its turn…' : running.step || started;
  return (
    <section {...stylex.props(styles.hero, busy && styles.heroLive)} aria-label="Cleanup status">
      <div {...stylex.props(styles.facts)}>
        <Eyebrow>{last ? `Last cleanup · ${ago(last.at)}` : 'Not run yet'}</Eyebrow>
        <div {...stylex.props(styles.freed)}>
          {last ? gb(last.freed).replace(' GB', '') : '0'}
          <span {...stylex.props(styles.unit)}>GB reclaimed</span>
        </div>
        {last && (
          <div {...stylex.props(styles.line)}>
            {plural(last.cleaned, 'thing')} cleaned, {last.skipped} left alone · took {duration(last.took)}
          </div>
        )}
        {words ? (
          <output {...stylex.props(styles.live)}>
            <PulseDot tone="info" />
            <span {...stylex.props(styles.liveText)}>
              {words}
              {running && ` · ${duration(now - running.since / 1000)}`}
            </span>
          </output>
        ) : (
          d.next && (
            <div {...stylex.props(styles.line)}>
              Next {clock(d.next / 1000)} · twice a day, and at once when an agent's disk passes 90 %
            </div>
          )
        )}
      </div>
      <div {...stylex.props(styles.buttons)}>
        <span {...stylex.props(styles.button)}>
          <Button
            label="Preview"
            icon="eye"
            disabled={busy || !d.reported}
            hint={busy ? 'A cleanup is under way' : undefined}
            onClick={() => act('/api/cleanup/preview')}
          />
        </span>
        <span {...stylex.props(styles.button)}>
          <Button
            label="Clean up now"
            icon="broom"
            variant="primary"
            disabled={busy || !d.reported}
            hint={busy ? 'A cleanup is under way' : undefined}
            onClick={() =>
              act(
                '/api/cleanup/run',
                {},
                {
                  confirm: {
                    text: 'Clean up now? Only what agentlab made and nothing uses goes; live chats and running agents are never touched.',
                    action: 'Clean up',
                  },
                },
              )
            }
          />
        </span>
      </div>
      {busy && <LiveLine />}
    </section>
  );
}

function Totals({ runs }: { runs: CleanupRun[] }) {
  const freed = runs.reduce((n, r) => n + r.freed, 0);
  const cleaned = runs.reduce((n, r) => n + r.cleaned, 0);
  const failed = runs.reduce((n, r) => n + r.failed, 0);
  return (
    <Tiles cols={3} phoneCols={3}>
      <Stat label="Reclaimed" value={gb(freed)} sub={`in ${plural(runs.length, 'run')}`} />
      <Stat label="Cleaned" value={cleaned} sub="things" />
      <Stat label="Failed" value={failed} tone={failed ? 'bad' : 'idle'} sub={failed ? 'see below' : 'none'} />
    </Tiles>
  );
}

function Who({ i }: { i: CleanupItem }) {
  return (
    <span {...stylex.props(styles.meta)}>
      {i.agent ? <Badge name={i.agent} size="xs" /> : null}
      {i.agent || 'Server'}
      {i.bytes > 0 && ` · ${gb(i.bytes)}`}
    </span>
  );
}

const Items = ({ items }: { items: CleanupItem[] }) => (
  <List>
    {items.map((i, n) => (
      <Row
        key={n}
        icon={ICON[i.kind]}
        tone={TONE[i.outcome]}
        title={i.name}
        detail={
          <>
            {i.why}
            <Who i={i} />
          </>
        }
      />
    ))}
  </List>
);

function RunDetail({ title, run }: { title: string; run: CleanupRun }) {
  const done = run.items.filter((i) => i.outcome !== 'skipped');
  const left = run.items.filter((i) => i.outcome === 'skipped');
  const sub = run.dry
    ? `${ago(run.at)}: what a cleanup would do now. Nothing was touched.`
    : `${ago(run.at)}, ${run.why === 'scheduled' ? 'on schedule' : run.why}.`;
  return (
    <Section title={title} icon={run.dry ? 'eye' : 'history'} sub={sub} named>
      <Card>
        {done.length ? (
          <Items items={done} />
        ) : (
          <Empty
            title={run.dry ? 'Nothing to clean' : 'Nothing needed cleaning'}
            text="Everything agentlab made is still in use."
          />
        )}
      </Card>
      {left.length > 0 && (
        <div {...stylex.props(styles.left)}>
          <Disclosure label={`Left alone (${left.length}), and why`}>
            <Card>
              <Items items={left} />
            </Card>
          </Disclosure>
        </div>
      )}
    </Section>
  );
}

function History({ runs }: { runs: CleanupRun[] }) {
  return (
    <Section title="Earlier" icon="history" sub="The janitor keeps its last 30 runs." named>
      <Card>
        <List>
          {runs.map((r) => (
            <Row
              key={r.at}
              icon={r.failed ? 'alert' : 'check'}
              tone={r.failed ? 'bad' : r.cleaned ? 'ok' : 'idle'}
              title={
                <span {...stylex.props(styles.summary)}>
                  <span {...stylex.props(styles.summaryWhen)}>
                    <When t={r.at} plain />
                  </span>
                  <span {...stylex.props(styles.summaryRest)}>
                    {gb(r.freed)} · {r.cleaned} cleaned · {r.skipped} left{r.failed ? ` · ${r.failed} failed` : ''}
                  </span>
                </span>
              }
              detail={
                r.items.length > 0 && (
                  <Disclosure label="What it did">
                    <Items items={r.items} />
                  </Disclosure>
                )
              }
            />
          ))}
        </List>
      </Card>
    </Section>
  );
}
