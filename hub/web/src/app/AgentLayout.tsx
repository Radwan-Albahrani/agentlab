import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Link, Outlet, useLocation, useParams } from 'react-router';
import { useNav } from '../api/queries';
import { hueTheme } from '../theme/hues';
import { colors, radius, space, text } from '../theme/tokens.stylex';
import { Icon } from '../ui/Icon';
import { Badge, CompanionAvatar } from '../ui/status';

const styles = stylex.create({
  // one row of the agent and its companions; it scrolls sideways on a phone rather than wrapping
  bar: {
    display: 'flex',
    gap: space.xs,
    overflowX: 'auto',
    scrollbarWidth: 'none',
    paddingBlock: space.xs,
    paddingInline: space.xs,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderStyle: 'solid',
    borderColor: colors.line,
    backgroundColor: colors.panel,
  },
  item: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.sm,
    flexShrink: 0,
    minHeight: 40,
    paddingInline: space.lg,
    borderRadius: radius.md,
    fontSize: text.md,
    fontWeight: 500,
    textDecoration: 'none',
    whiteSpace: 'nowrap',
    color: { default: colors.muted, ':hover': colors.fg },
    backgroundColor: { default: 'transparent', ':hover': colors.hover },
    outline: { default: 'none', ':focus-visible': `2px solid ${colors.accent}` },
  },
  current: { color: colors.fg, backgroundColor: colors.raised, fontWeight: 600 },
  dot: { width: 7, height: 7, borderRadius: '50%', flexShrink: 0 },
  live: { backgroundColor: colors.ok },
  down: { backgroundColor: colors.bad },
  waiting: {
    minWidth: 18,
    paddingInline: space.xs,
    borderRadius: 999,
    fontSize: text.xxs,
    fontWeight: 600,
    textAlign: 'center',
    color: colors.warn,
    backgroundColor: colors.warnSoft,
  },
});

/** The agent, its sign-ins and its companions as one row of links, on every page under the agent (AgentLayout). */
export function AgentLayout() {
  const { profile, name = '' } = useParams();
  return (
    <>
      <AgentNav profile={profile ?? name} />
      <Outlet />
    </>
  );
}

function AgentNav({ profile }: { profile: string }) {
  const agent = useNav().data?.agents.find((a) => a.name === profile);
  const companions = agent?.companions ?? [];
  const here = useLocation().pathname.replace(/\/$/, '');
  return (
    <nav aria-label={`${profile} and its companions`} {...stylex.props(hueTheme(profile), styles.bar)}>
      <Item to={`/agents/${profile}`} here={here}>
        <span aria-hidden>
          <Badge name={profile} size="xs" />
        </span>
        {profile}
        {agent && (
          <span {...stylex.props(styles.dot, agent.up ? styles.live : styles.down)} aria-label={agent.up ? 'running' : 'down'} />
        )}
      </Item>
      <Item to={`/agents/${profile}/accounts`} here={here}>
        <Icon name="key" size={14} />
        Sign-ins
      </Item>
      {companions.map((c) => (
        <Item key={c.name} to={`/agents/${profile}/${c.name}`} here={here}>
          <span aria-hidden>
            <CompanionAvatar profile={profile} size="sm" />
          </span>
          {c.display}
          <span {...stylex.props(styles.dot, c.live ? styles.live : styles.down)} aria-label={c.live ? 'live' : 'offline'} />
          {c.waiting > 0 && (
            <span {...stylex.props(styles.waiting)} aria-label={`${c.waiting} need you`}>
              {c.waiting}
            </span>
          )}
        </Item>
      ))}
    </nav>
  );
}

/** A link to the page, or, on that page, the same item marked as where you are (no link to the page you're on). */
function Item({ to, here, children }: { to: string; here: string; children: ReactNode }) {
  return to === here ? (
    <span aria-current="page" {...stylex.props(styles.item, styles.current)}>
      {children}
    </span>
  ) : (
    <Link to={to} {...stylex.props(styles.item)}>
      {children}
    </Link>
  );
}
