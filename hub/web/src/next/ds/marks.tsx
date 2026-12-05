import * as stylex from '@stylexjs/stylex';
import { Icon, isIconName, Tile, type IconName } from 'liquid-glass-ui-sdk';
import { colors, font, radius, size, text } from 'liquid-glass-ui-sdk/tokens.stylex';
import { chatApp } from '../../lib/companion';
import { AGENT_HUES, APP_COLORS } from './theme';

// Who and where, drawn small: an agent's rounded square in its hue, a person's circle, a chat app's own tile.

const styles = stylex.create({
  mark: {
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    color: colors.onAccent,
    fontFamily: font.sans,
    fontWeight: 600,
    userSelect: 'none',
  },
  agent: { width: size.avatar, height: size.avatar, borderRadius: radius.sm, fontSize: text.subhead },
  small: { width: size.tile, height: size.tile, borderRadius: radius.tile, fontSize: text.footnote },
  large: { width: 64, height: 64, borderRadius: 16, fontSize: 26 },
  person: {
    width: size.avatar,
    height: size.avatar,
    borderRadius: 999,
    fontSize: text.subhead,
    backgroundColor: colors.tileFill,
  },
  photo: { objectFit: 'cover' },
  hue: (color: string) => ({ backgroundColor: color }),
  appGlyph: { width: '1.15em', height: '1.15em' },
});

const HUES = Object.values(AGENT_HUES);

/** An agent's hue: the one its owner chose, else one picked from its name (stable across reloads and devices). */
export function agentHue(name: string, chosen?: Record<string, string>): string {
  const named = chosen?.[name];
  if (named && AGENT_HUES[named]) return AGENT_HUES[named];
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length] ?? colors.tileFill;
}

const initial = (name: string) => (name.trim()[0] ?? '?').toUpperCase();

/** An agent: a rounded square in its hue with its initial. */
export function AgentMark({
  name,
  hues,
  size: shape = 'regular',
}: {
  name: string;
  hues?: Record<string, string>;
  size?: 'small' | 'regular' | 'large';
}) {
  const box = shape === 'small' ? styles.small : shape === 'large' ? styles.large : styles.agent;
  return (
    <span aria-hidden {...stylex.props(styles.mark, box, styles.hue(agentHue(name, hues)))}>
      {initial(name)}
    </span>
  );
}

/** A person: their picture in the chat app when there is one, else a grey circle with their initial. */
export function PersonMark({ name, src }: { name: string; src?: string }) {
  if (src) return <img alt="" src={src} {...stylex.props(styles.mark, styles.person, styles.photo)} />;
  return (
    <span aria-hidden {...stylex.props(styles.mark, styles.person)}>
      {initial(name)}
    </span>
  );
}

/** A chat app's tile, in the app's own colour: the one tile that keeps an identity colour. */
export function AppTile({ app }: { app: string }) {
  const a = chatApp(app);
  return (
    <Tile color={APP_COLORS[a.id] ?? undefined}>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...stylex.props(styles.appGlyph)}
      >
        <path d={a.path} />
      </svg>
    </Tile>
  );
}

// the classic hub's icon names the hub still sends, as the kit's glyphs
const HUB_ICONS: Readonly<Record<string, IconName>> = { github: 'branch', broom: 'archive', arrow: 'forward', slack: 'chat' };

/** A kit glyph for a name from the hub's data; an unknown name shows the info glyph, never an empty tile. */
export function glyph(name: string): IconName {
  return isIconName(name) ? name : (HUB_ICONS[name] ?? 'info');
}

/** A neutral tile with one of the kit's glyphs: what most rows lead with. */
export const GlyphTile = ({ icon, tone }: { icon: string; tone?: 'accent' | 'ok' | 'warn' | 'bad' | 'info' }) => (
  <Tile tone={tone}>
    <Icon name={glyph(icon)} />
  </Tile>
);
