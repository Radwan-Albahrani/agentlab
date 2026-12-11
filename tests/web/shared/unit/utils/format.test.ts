import {
  ago,
  agoShort,
  clock,
  containerLabel,
  dateLabel,
  dayLabel,
  duration,
  exact,
  gb,
  gbFromMB,
  named,
  span,
  thousands,
  timeOfDay,
  upcoming,
  toneFor,
  versionLabel,
} from '@/shared/utils/format';

describe('format', () => {
  const now = 1_800_000_000_000;

  it("says an inbox row's time as Linear's: now, minutes, hours, days, then the date", () => {
    expect([10_000, 300_000, 7_200_000, 3 * 86_400_000].map((d) => agoShort(now - d, now))).toEqual([
      'now',
      '5m',
      '2h',
      '3d',
    ]);
    expect(agoShort(null, now)).toBe('');
    const old = new Date(now - 30 * 86_400_000);
    expect(agoShort(now - 30 * 86_400_000, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(old),
    );
  });

  it('says how long ago, briefly, then the clock and the date', () => {
    expect(ago(now - 10_000, now)).toBe('just now');
    expect(ago(now - 600_000, now)).toBe('10 min ago');
    expect(ago(now - 7_200_000, now)).toBe('2 h ago');
    expect(ago(0, now)).toBe('');
    expect(ago(now - 3 * 86_400_000, now)).toBe(clock(now - 3 * 86_400_000));
    const old = new Date(now - 30 * 86_400_000);
    expect(ago(now - 30 * 86_400_000, now)).toBe(
      new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(old),
    );
  });

  it('formats durations without zero padding, and sizes', () => {
    expect(duration(42_000)).toBe('42 s');
    expect(duration(600_000)).toBe('10 min');
    expect(duration(3 * 3_600_000 + 5 * 60_000)).toBe('3 h 5 min');
    expect(duration(2 * 3_600_000)).toBe('2 h');
    expect(gb(2 ** 30 * 1.5)).toBe('1.5 GB');
    expect(gb(null)).toBe('0.0 GB');
  });

  it('says a longer stretch in weeks, days and hours', () => {
    expect(span(68 * 3_600_000 + 9 * 60_000)).toBe('2 d 20 h');
    expect(span(3 * 3_600_000 + 49 * 60_000)).toBe('3 h 49 min');
    expect(span(9 * 86_400_000 + 5 * 3_600_000)).toBe('1 w 2 d');
    expect(span(14 * 86_400_000)).toBe('2 w');
    expect(span(2 * 86_400_000)).toBe('2 d');
    expect(span(5 * 3_600_000)).toBe('5 h');
    expect(span(720_000)).toBe('12 min');
    expect(span(20_000)).toBe('1 min');
  });

  it('picks a tone by fill level', () => {
    expect(toneFor(50)).toBe('ok');
    expect(toneFor(80)).toBe('warn');
    expect(toneFor(95)).toBe('bad');
  });

  it("says clock times in the reader's locale, without seconds", () => {
    const t = new Date(2026, 10, 16, 14, 5, 9).getTime();
    const d = new Date(t);
    expect(timeOfDay(t)).toBe(new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(d));
    expect(timeOfDay(t)).not.toMatch(/:09/);
    const week = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    expect(clock(t)).toBe(week.format(d));
    expect(exact(t)).toContain('2026');
    expect(exact(t)).toContain(timeOfDay(t));
    expect(dateLabel(t)).toBe(d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }));
  });

  it('groups by Today, Yesterday, then the date', () => {
    const noon = new Date(2026, 10, 16, 12).getTime();
    expect(dayLabel(noon - 3_600_000, noon)).toBe('Today');
    expect(dayLabel(noon - 86_400_000, noon)).toBe('Yesterday');
    expect(dayLabel(noon - 4 * 86_400_000, noon)).toBe(dateLabel(noon - 4 * 86_400_000));
  });

  it('says megabytes as gigabytes and big counts with separators', () => {
    expect(gbFromMB(1536)).toBe('1.5');
    expect(gbFromMB(65_536, 0)).toBe('64');
    expect(gbFromMB(0)).toBe('0.0');
    expect(thousands(12_345)).toBe((12_345).toLocaleString());
  });

  it('cleans labels', () => {
    expect(versionLabel('20261028-144742')).toBe('2026-10-28 14:47');
    expect(containerLabel('scout-abcdefghij0123456789klmn')).toBe('scout');
    expect(containerLabel('coolify-db')).toBe('coolify-db');
  });
});

describe('a time ahead', () => {
  it('is the clock today, a weekday and the clock within the week, then a date', () => {
    const noon = new Date(2026, 11, 7, 12, 0).getTime(); // a Monday
    const at = (days: number, hour: number) => new Date(2026, 11, 7 + days, hour, 0).getTime();
    expect(upcoming(at(0, 18), noon)).toBe(timeOfDay(at(0, 18)));
    expect(upcoming(at(1, 9), noon)).toBe(clock(at(1, 9)));
    expect(upcoming(at(3, 9), noon)).toBe(clock(at(3, 9)));
    expect(upcoming(at(10, 9), noon)).not.toContain(timeOfDay(at(10, 9)));
  });

  it('names the first of several and counts the rest', () => {
    expect(named([])).toBe('');
    expect(named(['Fix login'])).toBe('Fix login');
    expect(named(['Fix login', 'b', 'c'])).toBe('Fix login +2');
    expect(named(['Migrate billing to the new API', 'b'])).toBe('Migrate billing to the ne… +1');
  });
});
