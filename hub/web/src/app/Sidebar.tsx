import * as stylex from '@stylexjs/stylex';
import type { MouseEvent } from 'react';
import { useLocation } from 'react-router';
import { useNowBoard } from '../api/queries';
import { hueTheme } from '../theme/hues';
import { agent, colors, font, radius, space, text } from '../theme/tokens.stylex';
import { SideNav } from '../ui/chrome';
import { Icon } from '../ui/Icon';
import { Blink } from '../ui/motion';
import { AgentDot, Badge, Count, Dot } from '../ui/status';
import { agentsTitle, HOST_GROUP, isActive, type Menu, type MenuItem } from './menu';

const styles = stylex.create({
  logo: {
    width: 22,
    height: 22,
    borderRadius: radius.sm,
    backgroundColor: colors.accent,
    color: colors.accentFg,
    display: 'grid',
    placeItems: 'center',
    userSelect: 'none',
    cursor: 'default',
  },
  companionIcon: { color: agent.hue, display: 'flex' },
  note: { fontFamily: font.mono, fontSize: text.xs, color: colors.muted },
  // running: an indigo count beside a blinking block; waiting on you: a blue count
  busy: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: space.xs,
    fontFamily: font.mono,
    fontSize: text.xs,
    color: colors.info,
  },
});

type Activity = Partial<Record<string, { running: number; waiting: number }>>;

function MarkIcon({ item }: { item: MenuItem }) {
  const m = item.mark;
  if ('agent' in m) return <Badge name={m.agent} size="xs" />;
  if ('companionOf' in m)
    return (
      <span {...stylex.props(hueTheme(m.companionOf), styles.companionIcon)}>
        <Icon name="bot" size={16} />
      </span>
    );
  return <Icon name={m.icon} size={16} />;
}

function Trailing({ item, live }: { item: MenuItem; live?: { running: number; waiting: number } }) {
  if (live?.waiting) return <Count n={live.waiting} />;
  if (live?.running)
    return (
      <span {...stylex.props(styles.busy)} title={`${live.running} working`}>
        <Blink />
        {live.running}
      </span>
    );
  if (item.count) return <Count n={item.count} />;
  if (item.state) return <AgentDot state={item.state} />;
  if (item.dot !== undefined) return <Dot ok={item.dot} />;
  if (item.note) return <span {...stylex.props(styles.note)}>{item.note}</span>;
  return null;
}

/** The wide screen's glass sidebar: home, the host agent on its own, every agent with its companions under it, then
 *  the system pages. */
export function Sidebar({ menu, onLogo }: { menu: Menu; onLogo: (e: MouseEvent) => void }) {
  const { pathname } = useLocation();
  const activity: Activity = Object.fromEntries(
    (useNowBoard().data?.agents ?? []).map((a) => [a.name, { running: a.running + a.background, waiting: a.waiting }]),
  );
  const links = (items: MenuItem[]) =>
    items.map((item) => ({
      to: item.to,
      label: item.label,
      icon: <MarkIcon item={item} />,
      end: <Trailing item={item} live={'agent' in item.mark ? activity[item.mark.agent] : undefined} />,
      current: isActive(item, pathname),
      nested: 'companionOf' in item.mark,
    }));
  return (
    <SideNav
      header={
        <>
          {/* Not a control on purpose: hidden presenting switch; Alt+Shift+P is its keyboard twin. */}
          <span {...stylex.props(styles.logo)} role="presentation" onClick={onLogo}>
            <Icon name="agents" size={14} />
          </span>
          Agents
        </>
      }
      groups={[
        { items: links(menu.main) },
        ...(menu.host.length ? [{ title: HOST_GROUP, items: links(menu.host) }] : []),
        { title: agentsTitle(menu), items: links(menu.agents) },
        { title: 'System', items: links(menu.system) },
      ]}
    />
  );
}
