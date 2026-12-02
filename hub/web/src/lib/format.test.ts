import {
  ago,
  containerLabel,
  dateLabel,
  dayLabel,
  duration,
  gb,
  gbFromMB,
  span,
  thousands,
  timeOfDay,
  toneFor,
  versionLabel,
  wallClock,
} from './format';

describe('format', () => {
  const now = 1_800_000_000;

  it('says how long ago, briefly', () => {
    expect(ago(now - 10, now)).toBe('just now');
    expect(ago(now - 600, now)).toBe('10 min ago');
    expect(ago(now - 7200, now)).toBe('2 h ago');
    expect(ago(0, now)).toBe('');
    expect(ago(now - 3 * 86400, now)).toMatch(/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d\d:\d\d$/);
    expect(ago(now - 30 * 86400, now)).toMatch(/^[A-Z][a-z]{2} \d\d$/);
  });

  it('formats durations and sizes', () => {
    expect(duration(42)).toBe('42 s');
    expect(duration(600)).toBe('10 min');
    expect(duration(3 * 3600 + 5 * 60)).toBe('3 h 05 m');
    expect(gb(2 ** 30 * 1.5)).toBe('1.5 GB');
    expect(gb(null)).toBe('0.0 GB');
  });

  it('says a longer stretch in weeks, days and hours', () => {
    expect(span(68 * 3600 + 9 * 60)).toBe('2 d 20 h');
    expect(span(3 * 3600 + 49 * 60)).toBe('3 h 49 m');
    expect(span(9 * 86_400 + 5 * 3600)).toBe('1 w 2 d');
    expect(span(14 * 86_400)).toBe('2 w');
    expect(span(2 * 86_400)).toBe('2 d');
    expect(span(5 * 3600)).toBe('5 h');
    expect(span(720)).toBe('12 min');
    expect(span(20)).toBe('1 min');
  });

  it('picks a tone by fill level', () => {
    expect(toneFor(50)).toBe('ok');
    expect(toneFor(80)).toBe('warn');
    expect(toneFor(95)).toBe('bad');
  });

  it('says times and dates as the screens used to inline them', () => {
    const t = new Date(2026, 10, 16, 14, 5, 9).getTime() / 1000;
    const d = new Date(t * 1000);
    expect(timeOfDay(t)).toBe(d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true }));
    expect(timeOfDay(t)).toBe('2:05 PM');
    expect(wallClock(t)).toBe(d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    expect(dateLabel(t)).toBe(d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }));
  });

  it('groups by Today, Yesterday, then the date', () => {
    const noon = new Date(2026, 10, 16, 12).getTime() / 1000;
    expect(dayLabel(noon - 3600, noon)).toBe('Today');
    expect(dayLabel(noon - 86400, noon)).toBe('Yesterday');
    expect(dayLabel(noon - 4 * 86400, noon)).toBe(dateLabel(noon - 4 * 86400));
  });

  it('says megabytes as gigabytes and big counts with separators', () => {
    expect(gbFromMB(1536)).toBe('1.5');
    expect(gbFromMB(65536, 0)).toBe('64');
    expect(gbFromMB(0)).toBe('0.0');
    expect(thousands(12345)).toBe((12345).toLocaleString());
  });

  it('cleans labels', () => {
    expect(versionLabel('20261028-144742')).toBe('2026-10-28 14:47');
    expect(containerLabel('scout-abcdefghij0123456789klmn')).toBe('scout');
    expect(containerLabel('coolify-db')).toBe('coolify-db');
  });
});
