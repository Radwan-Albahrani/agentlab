import * as stylex from '@stylexjs/stylex';
import type { ReactNode } from 'react';
import { Link, Outlet, useLocation, useParams } from 'react-router';
import { useNav } from '../api/queries';
import { hueTheme } from '../theme/hues';
import { colors, media, radius, space, text } from '../theme/tokens.stylex';
import { Icon } from '../ui/Icon';
import { AgentDot, Badge, CompanionAvatar, Dot } from '../ui/status';
import { HOST_AGENT } from './menu';

const styles = stylex.create({
  // one row of the agent and its companions; it scrolls sideways on a phone rather than wrapping
  bar: {
    // what sits out of flow inside (a dot's hidden word) scrolls with the row instead of widening the page
    position: 'relative',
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
    minHeight: { default: 40, [media.coarse]: 44 },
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
        {agent?.host ? HOST_AGENT : profile}
        {agent && <AgentDot state={agent.state} />}
      </Item>
      {agent?.mine && (
        <Item to={`/agents/${profile}/accounts`} here={here}>
          <Icon name="key" size={14} />
          Sign-ins
        </Item>
      )}
      {/* Docket is the people's agents': the host agent has none of its own */}
      {agent?.mine && !agent.host && (
        <Item to={`/agents/${profile}/docket`} here={here}>
          <Icon name="board" size={14} />
          Docket
        </Item>
      )}
      {companions.map((c) => (
        <Item key={c.name} to={`/agents/${profile}/${c.name}`} here={here}>
          <span aria-hidden>
            <CompanionAvatar profile={profile} size="sm" />
          </span>
          {c.display}
          <Dot ok={c.live} />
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
