import * as stylex from '@stylexjs/stylex';
import {
  BackButton,
  backdrop,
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
import { createContext, useContext, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { Link } from 'react-router';
import { colors, space, text } from '../theme/tokens.stylex';
import { Icon } from './Icon';

// The hub's frame, drawn by the liquid-glass-ui kit: on a phone a bar of glass circles over a large title that
// collapses as you scroll, on a wide screen a floating glass sidebar and toolbar. Content stays solid underneath.

/** Marks the scrolling content the glass floats over, so Safari can bend it too. */
export const backdropMark = backdrop;

const styles = stylex.create({
  // a link's text, and what it ends with (a count, a state), across the item's width
  itemBody: { display: 'flex', alignItems: 'center', gap: space.sm, minWidth: 0, width: '100%' },
  itemLabel: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  itemEnd: { marginInlineStart: 'auto', display: 'inline-flex', alignItems: 'center', gap: space.xs },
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
});

// the kit's sidebar link is a flex row of icon, text and a red badge; the hub's counts aren't alarms, so the text
// cell takes the row and holds the item's own end
const ITEM_ROW = { display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)' };
// a companion sits under its agent
const NESTED_ROW = { ...ITEM_ROW, paddingInlineStart: 28 };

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
                    style={item.nested ? NESTED_ROW : ITEM_ROW}
                    render={<Link to={item.to} />}
                  >
                    <span {...stylex.props(styles.itemBody)}>
                      <span {...stylex.props(styles.itemLabel)}>{item.label}</span>
                      {item.end && <span {...stylex.props(styles.itemEnd)}>{item.end}</span>}
                    </span>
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

/** The glass "more" circle: the look's switches; its menu grows out of the circle. */
export function MoreCircle({ look, size }: { look: MoreChoice[]; size?: 'sm' | 'md' }) {
  return (
    <Menu>
      <MenuTrigger variant="circle" size={size} aria-label="More">
        <Icon name="more" />
      </MenuTrigger>
      <MenuContent align="end">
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

/** A large title that is also the switch between the phone's sections: it opens a menu of them. */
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
      // narrow phones: four tabs share what the search circle and the foot's margins leave (ui/Search)
      style={{ '--lg-tab-width': `min(72px, calc((100vw - 108px) / ${sections.length}))` } as CSSProperties}
      value={value}
      onValueChange={(v) => {
        if (typeof v === 'string') onChange(v);
      }}
    >
      {sections.map((s) => (
        <TabBarItem key={s.value} value={s.value} icon={<Icon name={s.icon} />} badge={s.count || undefined}>
          {s.label}
        </TabBarItem>
      ))}
    </TabBar>
  );
}

interface LinkRow {
  to: string; // a hub path, or a link out (http), which opens in a new tab
  onPress?: () => void; // opens something on this page instead (a sheet): the row is a button
  id?: string; // when rows share a `to`
  title: string;
  detail?: ReactNode;
  icon: ReactNode;
  tile?: boolean | 'warn' | 'bad'; // the icon on a coloured tile, as Settings draws its pages; toned when it is wrong
  end?: ReactNode;
}

const TILE = { warn: colors.warn, bad: colors.bad };

function rowElement(r: LinkRow) {
  // the kit's Row fills it with the icon, title and detail, which name it
  // oxlint-disable-next-line jsx-a11y/control-has-associated-label
  if (r.onPress) return <button type="button" onClick={r.onPress} />;
  // oxlint-disable-next-line jsx-a11y/control-has-associated-label, jsx-a11y/anchor-has-content
  if (/^https?:/.test(r.to)) return <a href={r.to} target="_blank" rel="noreferrer" />;
  return <Link to={r.to} />;
}

/** The kit's grouped list of whole-row links, each ending in a chevron: a section's way into its pages. */
export function LinkList({ label, rows }: { label: string; rows: LinkRow[] }) {
  return (
    <List aria-label={label}>
      {rows.map((r, i) => (
        <Row
          key={r.id ?? r.to}
          icon={r.icon}
          iconColor={r.tile ? (r.tile === true ? colors.accent : TILE[r.tile]) : undefined}
          title={r.title}
          detail={r.detail}
          trailing={
            <>
              {r.end}
              <Icon name={/^https?:/.test(r.to) && !r.onPress ? 'ext' : 'next'} size={16} />
            </>
          }
          last={i === rows.length - 1}
          render={rowElement(r)}
        />
      ))}
    </List>
  );
}

/** Pages put their large title through this: on a section's first page the shell makes it the section switch. */
export const TitleSwitch = createContext<((title: ReactNode) => ReactNode) | null>(null);

export const useTitleSwitch = () => useContext(TitleSwitch);
