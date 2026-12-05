import * as stylex from '@stylexjs/stylex';
import {
  BackButton,
  List,
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
  Row,
  ScrollEdge,
  Sidebar,
  SidebarHeader,
  SidebarItem,
  SidebarLabel,
  SidebarNav,
  TabBar,
  TabBarItem,
  Toolbar,
  ToolbarGroup,
  ToolbarTitle,
  TopBar,
} from 'liquid-glass-ui-sdk';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { Link } from 'react-router';
import { colors, media, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';
import { menuItems, type MenuEntry } from './Menu';
import { SwipeRows } from './Swipe';

// The hub's frame, drawn by the liquid-glass-ui kit: on a phone a bar of glass circles over a large title that
// collapses as you scroll, on a wide screen a floating glass sidebar and toolbar. Content stays solid underneath.

/** Marks the scrolling content the glass floats over, so Safari can bend it too. */
export { backdrop as backdropMark } from 'liquid-glass-ui-sdk';

const styles = stylex.create({
  // the tab bar's labels don't fit a phone under 380 px: its icons alone show, their names still read out
  tabLabel: {
    position: { default: null, [media.tiny]: 'absolute' },
    width: { default: null, [media.tiny]: 1 },
    height: { default: null, [media.tiny]: 1 },
    overflow: { default: null, [media.tiny]: 'hidden' },
    clipPath: { default: null, [media.tiny]: 'inset(50%)' },
    whiteSpace: { default: null, [media.tiny]: 'nowrap' },
  },
  titleButton: { display: 'inline-flex', alignItems: 'center', gap: space.xs, textAlign: 'start' },
  titleChevron: { display: 'inline-flex', color: colors.accent, fontSize: text.xl },
  deskBar: {
    position: 'fixed',
    zIndex: 20,
    top: space.md,
    left: 264,
    right: space.lg,
    display: 'flex',
    alignItems: 'center',
    gap: space.md,
    pointerEvents: 'none',
  },
  deskSide: { display: 'flex', alignItems: 'center', gap: space.md, pointerEvents: 'auto', minWidth: 0 },
  spacer: { flexGrow: 1 },
  // no width of its own, so the line can't widen the row; it fills what the row gives it
  oneLine: { display: 'block', width: 0, minWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
});

// a companion sits under its agent
const NESTED_ROW = { paddingInlineStart: 28 };

interface NavLinkItem {
  to: string;
  label: string;
  icon: ReactNode;
  end?: ReactNode;
  current: boolean;
  nested?: boolean;
}

interface NavGroup {
  title?: string;
  items: NavLinkItem[];
}

/** The wide screen's floating glass sidebar: a header, then groups of links whose current one has a gliding fill. */
export function SideNav({ header, groups }: { header: ReactNode; groups: NavGroup[] }) {
  return (
    <Sidebar aria-label="Main">
      <SidebarHeader>{header}</SidebarHeader>
      {groups.map(
        (g, i) =>
          g.items.length > 0 && (
            <div key={g.title ?? i}>
              {g.title && <SidebarLabel id={`nav-${i}`}>{g.title}</SidebarLabel>}
              <SidebarNav {...(g.title ? { 'aria-labelledby': `nav-${i}` } : { 'aria-label': 'Home' })}>
                {g.items.map((item) => (
                  <SidebarItem
                    key={item.to}
                    current={item.current}
                    icon={item.icon}
                    style={item.nested ? NESTED_ROW : undefined}
                    render={<Link to={item.to} />}
                    trailing={item.end}
                  >
                    {item.label}
                  </SidebarItem>
                ))}
              </SidebarNav>
            </div>
          ),
      )}
    </Sidebar>
  );
}

export interface Back {
  label: string;
  onBack: () => void;
}

/** The wide screen's floating toolbar: back, the page's title and state, then its search and more. */
export function DeskBar({
  back,
  title,
  subtitle,
  search,
  more,
}: {
  back?: Back;
  title: string;
  subtitle?: ReactNode;
  search: ReactNode;
  more: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.deskBar)}>
      <div {...stylex.props(styles.deskSide)}>
        {back && <BackButton label={back.label} onClick={back.onBack} />}
        <Toolbar aria-label="Page">
          <ToolbarGroup>
            <ToolbarTitle title={title} subtitle={subtitle} />
          </ToolbarGroup>
        </Toolbar>
      </div>
      <span {...stylex.props(styles.spacer)} />
      <div {...stylex.props(styles.deskSide)}>
        {search}
        {more}
      </div>
    </div>
  );
}

/** The phone's bar: a back circle, the title once the large one has scrolled under it, and a more circle. */
export function PhoneBar({
  back,
  title,
  more,
  largeTitle,
}: {
  back?: Back;
  title: string;
  more: ReactNode;
  largeTitle: RefObject<HTMLElement | null>;
}) {
  return (
    <TopBar
      scroller="window"
      largeTitle={largeTitle}
      title={title}
      leading={back ? <BackButton aria-label={`Back to ${back.label}`} onClick={back.onBack} /> : undefined}
      trailing={more}
    />
  );
}

/** Progressive blur where content scrolls under the bars: the top always, the foot on a phone. */
export function ScrollEdges({ foot }: { foot: boolean }) {
  return (
    <>
      <ScrollEdge side="top" scroller="window" />
      {foot && <ScrollEdge side="bottom" scroller="window" />}
    </>
  );
}

interface MoreChoice {
  label: string;
  checked: boolean;
  onChange: (on: boolean) => void;
}

/** The glass "more" circle: the page's own actions first, then places the tab bar has no room for, then the look's
 * switches; its menu grows out of the circle. */
export function MoreCircle({
  look,
  page = [],
  places = [],
  size,
}: {
  look: MoreChoice[];
  page?: MenuEntry[];
  places?: MenuEntry[];
  size?: 'sm' | 'md';
}) {
  return (
    <Menu>
      <MenuTrigger variant="circle" size={size} aria-label="More">
        <Icon name="more" />
      </MenuTrigger>
      <MenuContent align="end">
        {page.length > 0 && <MenuGroup>{menuItems(page)}</MenuGroup>}
        {places.length > 0 && <MenuGroup>{menuItems(places)}</MenuGroup>}
        <MenuGroup>
          <MenuGroupLabel>Appearance</MenuGroupLabel>
          {look.map((c) => (
            <MenuCheckboxItem
              key={c.label}
              value={c.label}
              checked={c.checked}
              onCheckedChange={c.onChange}
              closeOnSelect={false}
            >
              {c.label}
            </MenuCheckboxItem>
          ))}
        </MenuGroup>
      </MenuContent>
    </Menu>
  );
}

export interface Section {
  value: string;
  label: string;
  icon: string;
  count?: number;
}

/** A title that is also the switch between a few views (a Section's kinds): it opens a menu of them. */
export function SectionTitle({
  title,
  sections,
  value,
  onChange,
}: {
  title: ReactNode;
  sections: Section[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <Menu>
      <MenuTrigger variant="none" aria-label={`${typeof title === 'string' ? title : 'Section'}, switch section`}>
        <span {...stylex.props(styles.titleButton)}>
          {title}
          <span {...stylex.props(styles.titleChevron)}>
            <Icon name="chevron" size={20} />
          </span>
        </span>
      </MenuTrigger>
      <MenuContent align="start">
        <MenuRadioGroup value={value} onValueChange={onChange}>
          {sections.map((s) => (
            <MenuRadioItem key={s.value} value={s.value} closeOnSelect>
              {s.count ? `${s.label} · ${s.count}` : s.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuContent>
    </Menu>
  );
}

/** The phone's floating glass tab bar of the sections, each with what waits in it; the search places it at the foot. */
export function SectionTabs({
  sections,
  value,
  onChange,
}: {
  sections: Section[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <TabBar
      aria-label="Sections"
      // narrow phones: the tabs share what the search circle and the foot's margins leave (ui/Search)
      style={{ '--lg-tab-width': `min(72px, calc((100vw - 108px) / ${sections.length}))` } as CSSProperties}
      value={value}
      onValueChange={(v) => {
        if (typeof v === 'string') onChange(v);
      }}
    >
      {sections.map((s) => (
        <TabBarItem key={s.value} value={s.value} icon={<Icon name={s.icon} />} badge={s.count || undefined}>
          <span {...stylex.props(styles.tabLabel)}>{s.label}</span>
        </TabBarItem>
      ))}
    </TabBar>
  );
}

interface LinkRow {
  to?: string; // a hub path, or a link out (http), which opens in a new tab; neither it nor onPress: a plain row
  onPress?: () => void; // opens something on this page instead (a sheet): the row is a button
  chevron?: false; // a button that acts at once (Restart) rather than opening something
  id?: string; // when rows share a `to`, or have none
  title: string;
  detail?: ReactNode;
  icon: ReactNode;
  tile?: boolean | 'warn' | 'bad'; // the icon on a coloured tile, as Settings draws its pages; toned when it is wrong
  end?: ReactNode;
  swipe?: () => void; // a swipe left on the row: a touch shortcut, offered elsewhere too
  oneLine?: boolean; // the detail stays on one line, cut short with an ellipsis
}

const TILE = { warn: colors.warn, bad: colors.bad };

function rowElement(r: LinkRow) {
  // the kit's Row fills it with the icon, title and detail, which name it
  // oxlint-disable-next-line jsx-a11y/control-has-associated-label
  if (r.onPress) return <button type="button" onClick={r.onPress} />;
  if (r.to === undefined) return undefined;
  // oxlint-disable-next-line jsx-a11y/control-has-associated-label, jsx-a11y/anchor-has-content
  if (/^https?:/.test(r.to)) return <a href={r.to} target="_blank" rel="noreferrer" />;
  return <Link to={r.to} />;
}

/** The kit's grouped list of whole-row links, each ending in a chevron: a section's way into its pages. A row without
 * a link or press is a plain one (a value at its end). */
export function LinkList({ label, rows }: { label: string; rows: LinkRow[] }) {
  const list = (
    <List aria-label={label}>
      {rows.map((r, i) => (
        <Row
          key={r.id ?? r.to ?? r.title}
          icon={r.icon}
          iconColor={r.tile ? (r.tile === true ? colors.accent : TILE[r.tile]) : undefined}
          title={r.title}
          detail={r.oneLine && r.detail ? <span {...stylex.props(styles.oneLine)}>{r.detail}</span> : r.detail}
          trailing={
            <>
              {r.end}
              {(r.to !== undefined || r.onPress) && r.chevron !== false && (
                <Icon name={r.to && /^https?:/.test(r.to) && !r.onPress ? 'ext' : 'next'} size={16} />
              )}
            </>
          }
          last={i === rows.length - 1}
          render={rowElement(r)}
        />
      ))}
    </List>
  );
  if (!rows.some((r) => r.swipe)) return list;
  return <SwipeRows onSwipe={(i) => rows[i]?.swipe?.()}>{list}</SwipeRows>;
}
