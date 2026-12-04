import * as stylex from '@stylexjs/stylex';
import { Link } from 'react-router';
import type { AgentCard as Data } from '../api/types';
import { ONLINE } from '../lib/agentState';
import { capitalize, gbFromMB, pct } from '../lib/format';
import { hueTheme } from '../theme/hues';
import { colors, font, radius, space, text } from '../theme/tokens.stylex';
import { LinkButton, QuickAction, QuickActions } from '../ui/Button';
import { Brand, Icon } from '../ui/Icon';
import { Inline, Split, Stack } from '../ui/layout';
import { IconBox, List, Row } from '../ui/Row';
import { Badge, Chip, CompanionAvatar, Dot, HostTag, Meter, Pill } from '../ui/status';
import { Eyebrow, Text } from '../ui/text';
import { HOST_AGENT, HOST_AGENT_NOTE } from './menu';

const styles = stylex.create({
  card: {
    overflow: 'hidden',
    borderRadius: radius.xl,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
    minWidth: 0,
  },
  off: { opacity: 0.7 },
  head: {
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    paddingBlock: space.md,
    paddingInline: space.xxl,
    backgroundColor: { default: colors.raised, ':hover': colors.hover },
    borderBottomWidth: 1,
    borderBottomStyle: 'solid',
    borderBottomColor: colors.line,

    transitionProperty: 'background-color',
    transitionDuration: '120ms',
  },
  name: { fontFamily: font.display, fontSize: text.lg, fontWeight: 600 },
  note: { fontFamily: font.mono, fontSize: text.xs, color: colors.faint },
  open: { marginInlineStart: 'auto', color: colors.faint, display: 'flex', alignItems: 'center', gap: space.sm },
  body: { display: 'grid', gap: space.xl, paddingBlock: space.xl, paddingInline: space.xxl },
});

/** "Ready · Claude + Codex · no GitHub", or why it isn't. */
export function readiness(a: Data): string {
  const signed = (k: string) => a.accounts?.find((x) => x.key === k)?.signedIn;
  const ai = ['claude', 'codex'].filter(signed).map(capitalize);
  return ai.length ? `Ready · ${ai.join(' + ')}${signed('github') ? '' : ' · no GitHub'}` : 'No AI account yet';
}

/** The ways into an agent: its web chat, terminal, files and live browser view; `pair` adds pairing the T3 app
 *  (where the page has no Devices of its own). */
export function Launch({ agent, links, pair }: { agent: string; links: NonNullable<Data['links']>; pair?: boolean }) {
  return (
    <QuickActions>
      <QuickAction href={links.chat} icon="chat" label="Web chat" />
      {links.terminal && <QuickAction href={links.terminal} icon="terminal" label="Terminal" />}
      {links.files && <QuickAction href={links.files} icon="files" label="Files" />}
      {links.browser !== undefined && (
        <QuickAction
          href={links.browser}
          icon="browser"
          label="Browser"
          off="No browser open: the view starts when the agent opens one"
        />
      )}
      {pair && <QuickAction to={`/agents/${agent}#devices`} icon="phone" label="Pair" />}
    </QuickActions>
  );
}

/** An agent at a glance; its header opens the agent's page. */
export function AgentCard({ a }: { a: Data }) {
  // the hub's one state: a card is fine only when the agent answers
  const off = ONLINE[a.state ?? (a.online ? 'online' : 'offline')];
  return (
    <div {...stylex.props(hueTheme(a.name), styles.card, !a.online && styles.off)}>
      <Link to={`/agents/${a.name}`} {...stylex.props(styles.head)}>
        <Badge name={a.name} />
        <div>
          <div {...stylex.props(styles.name)}>{a.host ? HOST_AGENT : a.name}</div>
          <div {...stylex.props(styles.note)}>
            {a.host && `${HOST_AGENT_NOTE} · `}
            {a.online ? readiness(a) : off.label}
          </div>
        </div>
        <span {...stylex.props(styles.open)}>
          {a.host && <HostTag />}
          {a.online ? <Icon name="arrow" size={18} /> : <Pill tone={off.tone}>{off.label}</Pill>}
        </span>
      </Link>
      {a.online && <Details a={a} />}
    </div>
  );
}

function Details({ a }: { a: Data }) {
  const accounts = `/agents/${a.name}/accounts`;
  const r = a.resources;
  const jobs = r
    ? [r.running.length && `${r.running.length} heavy running`, r.waiting.length && `${r.waiting.length} waiting`]
        .filter(Boolean)
        .join(' · ') || 'idle'
    : '';
  return (
    <div {...stylex.props(styles.body)}>
      {/* someone else's agent: its state, never its way in or a sign-in for it */}
      {a.mine && a.links && <Launch agent={a.name} links={a.links} pair />}
      {r && (
        <Stack gap="xs">
          <Split>
            <Text tone="muted" size="md">
              <b>{gbFromMB(r.usedMB)}</b> of {gbFromMB(r.limitMB || 0, 0)} GB memory{a.host && ' on this machine'}
            </Text>
            <Text tone="faint" size="md">
              {jobs}
            </Text>
          </Split>
          <Meter pct={pct(r.usedMB, r.limitMB || 1)} />
        </Stack>
      )}
      {!!a.companions?.length && (
        <Stack gap="xs">
          <Eyebrow>Companions</Eyebrow>
          <Inline gap="xs">
            {a.companions.map((c) => (
              <Chip key={c.name} avatar to={`/agents/${a.name}/${c.name}`}>
                <CompanionAvatar profile={a.name} size="sm" />
                {c.display}
                <Dot ok={c.live} />
              </Chip>
            ))}
          </Inline>
        </Stack>
      )}
      <Stack gap="xxs">
        <Eyebrow>Accounts</Eyebrow>
        <List>
          {a.accounts?.map((x) => (
            <Row
              key={x.key}
              flat
              lead={
                <IconBox>
                  <Brand name={x.key} />
                </IconBox>
              }
              title={x.label}
              detail={x.signedIn ? x.detail : x.active ? 'Sign-in in progress' : 'Not signed in'}
              actions={
                x.signedIn ? (
                  <Pill tone="ok">Signed in</Pill>
                ) : !a.mine ? (
                  <Pill>Not signed in</Pill>
                ) : (
                  <LinkButton
                    label={x.active ? 'Finish' : 'Sign in'}
                    variant={x.active ? 'default' : 'primary'}
                    small
                    to={accounts}
                  />
                )
              }
            />
          ))}
        </List>
      </Stack>
      <Stack gap="xs">
        <Eyebrow>Connectors</Eyebrow>
        <Inline gap="xs">
          {a.connectors?.map((c) =>
            c.signedIn ? (
              <Pill key={c.key} tone="ok">
                <Icon name="check" size={13} />
                {c.name}
              </Pill>
            ) : (
              <Chip key={c.key} warn={c.added} to={a.mine ? accounts : undefined}>
                {c.added ? `${c.name} · sign in` : `+ ${c.name}`}
              </Chip>
            ),
          )}
        </Inline>
      </Stack>
    </div>
  );
}
