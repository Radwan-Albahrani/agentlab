import * as stylex from '@stylexjs/stylex';
import { useEffect, useRef, useState } from 'react';
import { useCompanionLogs, useCompanionSecrets } from '../../api/queries';
import type { CompanionSecrets as Data } from '../../api/types';
import { colors, font, radius, space, text } from '../../theme/tokens.stylex';
import { CopyButton } from '../../ui/actions';
import { Button } from '../../ui/Button';
import { Card, CardBody } from '../../ui/Card';
import { useAct } from '../../api/useAct';
import { SubmitField } from '../../ui/inputs';
import { Empty, Section } from '../../ui/page';
import { IconBox, List, Row } from '../../ui/Row';
import { Appear, LiveLine } from '../../ui/motion';
import { Pill } from '../../ui/status';
import { Mono, Note } from '../../ui/text';
import { When } from '../../ui/When';
import { CHAT_APPS } from '../../lib/companion';
import { thousands } from '../../lib/format';

const styles = stylex.create({
  open: { backgroundColor: colors.raised },
  groups: { display: 'grid', gap: space.lg },
  console: {
    overflow: 'hidden',
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.sunk,
  },
  bar: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.sm,
    paddingInline: space.xxl,
    fontSize: text.xxs,
    color: colors.muted,
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,
    backgroundColor: colors.panel,
  },
  file: { fontWeight: 600, color: colors.fg },
  dot: { width: 7, height: 7, flexShrink: 0, backgroundColor: colors.info },
  count: { marginInlineStart: 'auto', fontVariantNumeric: 'tabular-nums', color: colors.faint },
  pre: {
    margin: 0,
    maxHeight: '62vh',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    fontFamily: font.mono,
    fontSize: text.xs,
    lineHeight: 1.65,
    paddingBlock: space.lg,
    paddingInline: space.xxl,
    color: colors.fg,
  },
  line: { display: 'block' },
  stamp: { color: colors.faint, marginInlineEnd: space.md },
  bad: { color: colors.bad },
  warn: { color: colors.warn },
});

export type Secret = Data['items'][number];

/** What the companion connects with, one card per connection (its chat app, GitHub, notes); each says whether it's
 * all set. Values are never shown: Replace sets a new one, and the companion restarts with it. */
export function CompanionSecrets({ name, display }: { name: string; display: string }) {
  const query = useCompanionSecrets(name);
  if (!query.data) return <Empty title="Loading…" icon="clock" />;
  const titled: [Secret['group'], string][] = [
    ...Object.values(CHAT_APPS).map((app): [Secret['group'], string] => [app.id, app.name]),
    ['github', 'GitHub · pull request reviews'],
    ['notes', 'Notes for the agent'],
  ];
  const groups = titled
    .map(([g, title]) => ({ key: g, title, items: query.data.items.filter((s) => s.group === g) }))
    .filter((g) => g.items.length);
  if (!groups.length) return <Empty title="No secrets" text="This companion signs in with nothing of its own." icon="key" />;
  return (
    <div {...stylex.props(styles.groups)}>
      {groups.map((g) => (
        <SecretGroup key={g.key} title={g.title} items={g.items} name={name} display={display} />
      ))}
    </div>
  );
}

/** One connection's secrets: folded while all are set (nothing to do), open while one is missing. */
function SecretGroup({ title, items, name, display }: { title: string; items: Secret[]; name: string; display: string }) {
  // only a required one left unset is missing: an optional one is a choice
  const missing = items.filter((s) => !s.set && s.required).length;
  const [open, setOpen] = useState(missing > 0);
  return (
    <Section
      title={title}
      right={
        <>
          <Pill tone={missing ? 'warn' : 'ok'} dot={!missing}>
            {missing ? `${missing} to set` : 'All set'}
          </Pill>
          <Button
            label={open ? 'Hide' : `Show ${items.length}`}
            variant="quiet"
            small
            onClick={() => {
              setOpen((o) => !o);
            }}
          />
        </>
      }
    >
      {open && (
        <Card>
          <SecretList name={name} display={display} items={items} />
        </Card>
      )}
    </Section>
  );
}

export function SecretList({ name, display, items: given }: { name: string; display: string; items: Secret[] }) {
  const act = useAct();
  const [open, setOpen] = useState<string | null>(null);
  // the missing ones first: they are what stops the companion; the optional unset ones after them
  const rank = (s: Secret) => (s.set ? 2 : s.required ? 0 : 1);
  const items = [...given].sort((a, b) => rank(a) - rank(b));
  // its group says what it's for: "Leafy · Slack bot token" reads "Slack bot token"
  const short = (label: string) => {
    const prefix = [`${display} · `, 'Companion · '].find((p) => label.startsWith(p));
    return prefix ? label.slice(prefix.length) : label;
  };
  return (
    <List>
      {items.map((s, i) => (
        <Appear key={s.file} i={i}>
          <div {...stylex.props(open === s.file && styles.open)}>
            <Row
              lead={<IconBox icon={s.set || !s.required ? 'key' : 'alert'} tone={s.set || !s.required ? 'idle' : 'warn'} />}
              title={short(s.label) || s.file}
              detail={s.about}
              meta={
                s.set ? (
                  <Mono>
                    <When t={s.modified} />
                  </Mono>
                ) : undefined
              }
              actions={
                <>
                  <Pill tone={s.set ? 'ok' : s.required ? 'warn' : 'idle'}>
                    {s.set ? 'Set' : s.required ? 'Not set' : 'Optional'}
                  </Pill>
                  <Button
                    label={s.set ? 'Replace' : 'Set'}
                    variant={s.set ? 'quiet' : s.required ? 'primary' : 'default'}
                    small
                    onClick={() => {
                      setOpen(open === s.file ? null : s.file);
                    }}
                  />
                </>
              }
            />
            {open === s.file && (
              <CardBody divided>
                {s.how && <Note>{s.how}</Note>}
                <SubmitField
                  type="password"
                  placeholder={s.file}
                  button="Save"
                  onSubmit={async (value) => {
                    // a companion secret keeps no versions: replacing one loses the old value
                    const confirm = s.set
                      ? {
                          text: `Replace ${short(s.label) || s.file}? ${display} restarts with the new one, and the old one is not kept.`,
                          action: 'Replace',
                          danger: true,
                        }
                      : null;
                    if (await act(`/api/companions/${name}/secret`, { file: s.file, value }, { confirm })) setOpen(null);
                  }}
                />
              </CardBody>
            )}
          </div>
        </Appear>
      ))}
    </List>
  );
}

const STAMP = /^(\d{4}-\d\d-\d\d[ T]\d\d:\d\d:\d\d(?:[.,]\d+)?)\s+(.*)$/;
const toneOf = (line: string) =>
  /\b(error|exception|traceback|failed|critical)\b/i.test(line) ? styles.bad : /\bwarn(ing)?\b/i.test(line) ? styles.warn : null;

function LogLine({ line }: { line: string }) {
  const m = STAMP.exec(line);
  const rest = m ? (m[2] ?? '') : line;
  return (
    <span {...stylex.props(styles.line, toneOf(rest))}>
      {m && <span {...stylex.props(styles.stamp)}>{m[1]}</span>}
      {rest || ' '}
    </span>
  );
}

export function CompanionLogs({ name }: { name: string }) {
  const query = useCompanionLogs(name);
  const logs = query.data;
  const pre = useRef<HTMLPreElement>(null);
  const pinned = useRef(true); // follows new lines until you scroll up
  const lines = logs?.text ? logs.text.replace(/\n$/, '').split('\n') : [];
  useEffect(() => {
    const el = pre.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [logs?.text]);
  return (
    <Section
      title="Logs"
      icon="log"
      sub={
        logs?.at ? (
          <>
            Updated{' '}
            <Mono>
              <When t={logs.at} />
            </Mono>{' '}
            · refreshes by itself
          </>
        ) : (
          'Nothing logged yet.'
        )
      }
      right={logs?.text ? <CopyButton text={logs.text} /> : undefined}
    >
      {logs?.text ? (
        <div {...stylex.props(styles.console)}>
          <div {...stylex.props(styles.bar)}>
            <i {...stylex.props(styles.dot)} />
            <span {...stylex.props(styles.file)}>Live log</span>
            <span {...stylex.props(styles.count)}>{thousands(lines.length)} lines</span>
            <LiveLine />
          </div>
          <pre
            ref={pre}
            {...stylex.props(styles.pre)}
            data-logs
            onScroll={(e) => {
              const el = e.currentTarget;
              pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
            }}
          >
            {lines.map((l, i) => (
              <LogLine key={i} line={l} />
            ))}
          </pre>
        </div>
      ) : (
        <Card>
          <Empty title="No log yet" text="It appears once the companion has started." icon="log" />
        </Card>
      )}
    </Section>
  );
}
