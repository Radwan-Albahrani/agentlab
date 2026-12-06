import * as stylex from '@stylexjs/stylex';
import { colors, media } from 'liquid-glass-ui-sdk/tokens.stylex';

// A watch monitor's last ticks against its usual level: the reading as a 2 px line, the usual as a faint dashed one,
// a tick that fired as a dot in the bad colour, a tick that couldn't be read as a gap. One series, so no legend: the
// row it sits in names it, and its label says it in words for a screen reader.

const W = 96;
const H = 28;
const PAD = 3;

const styles = stylex.create({
  svg: { display: 'block', flexShrink: 0, width: { default: 80, [media.coarse]: 96 }, height: H, overflow: 'visible' },
  line: { fill: 'none', stroke: colors.muted, strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round' },
  usual: { fill: 'none', stroke: colors.faint, strokeWidth: 1, strokeDasharray: '3 3' },
  fired: { fill: colors.bad, stroke: colors.panel, strokeWidth: 2 },
  empty: { fill: 'none', stroke: colors.line, strokeWidth: 1, strokeDasharray: '2 4' },
  // a phone gives the row's words the whole width and draws the line under them; a desktop at the row's end
  below: { display: { default: 'block', [media.desktop]: 'none' }, marginBlockStart: 6 },
  trailing: { display: { default: 'none', [media.desktop]: 'block' } },
});

interface SparkPoint {
  value: number;
  usual: number;
  verdict: 'quiet' | 'fired' | 'missed';
}

/** `at`: where it shows in its row, under the row's words on a phone or at its end on a desktop (a row gives it both,
 * each shows at its own width). */
export function Sparkline({ points, label, at }: { points: SparkPoint[]; label: string; at: 'below' | 'trailing' }) {
  const look = stylex.props(styles.svg, styles[at]);
  const read = points.filter((p) => p.verdict !== 'missed');
  // headroom over the usual level, so calm noise sits low and a rise stands out
  const top = Math.max(1, ...read.map((p) => p.value), ...points.map((p) => p.usual * 2.5)) * 1.1;
  const x = (i: number) => (points.length < 2 ? W / 2 : PAD + (i * (W - 2 * PAD)) / (points.length - 1));
  const y = (v: number) => H - PAD - (v / top) * (H - 2 * PAD);
  if (!read.length)
    return (
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} {...look}>
        <line x1={PAD} x2={W - PAD} y1={H - PAD} y2={H - PAD} {...stylex.props(styles.empty)} />
      </svg>
    );
  // a missed tick breaks the line in two
  let d = '';
  let pen = false;
  points.forEach((p, i) => {
    if (p.verdict === 'missed') {
      pen = false;
      return;
    }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`;
    pen = true;
  });
  const usual = points.at(-1)?.usual ?? 0;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} {...look}>
      <line x1={PAD} x2={W - PAD} y1={y(usual)} y2={y(usual)} {...stylex.props(styles.usual)} />
      <path d={d} {...stylex.props(styles.line)} />
      {points.map((p, i) =>
        p.verdict === 'fired' ? (
          <circle key={i} cx={x(i)} cy={y(p.value)} r={4} {...stylex.props(styles.fired)}>
            <title>{`${Math.round(p.value)} (usually ${Math.round(p.usual)})`}</title>
          </circle>
        ) : null,
      )}
    </svg>
  );
}
