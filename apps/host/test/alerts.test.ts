// Alerts before things die: each incident's machine alerts once and notes its recovery; the sensors read memory,
// autoheal's restarts, the containers and the watchdog's log.
import { describe, expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Container } from '@agentlab/contracts/host';
import * as alerts from '../src/watch/alerts.ts';
import { fakeHost } from './helpers.ts';

function run(kind: Parameters<typeof alerts.fresh>[0], events: [alerts.AlertEvent['type'], number][]): string[] {
  let at: alerts.Persisted = alerts.fresh(kind);
  const out: string[] = [];
  for (const [type, t] of events) {
    const { to, notice } = alerts.step(at, { type, at: t });
    at = to;
    out.push(notice ? `${to.value}:${notice}` : to.value);
  }
  return out;
}

describe('the alert machine', () => {
  test('memory: a brief spike never alerts; held two minutes it alerts once; five good minutes recover it', () => {
    expect(
      run('memory', [
        ['bad', 0],
        ['good', 15],
      ]),
    ).toEqual(['pressure', 'ok']);
    expect(
      run('memory', [
        ['bad', 0],
        ['bad', 60],
        ['bad', 120],
        ['bad', 135],
        ['good', 150],
        ['bad', 165],
        ['good', 180],
        ['good', 300],
        ['good', 480],
        ['good', 495],
      ]),
    ).toEqual([
      'pressure',
      'pressure',
      'alerted:alert',
      'alerted',
      'clearing',
      'alerted',
      'clearing',
      'clearing',
      'recovered:recover',
      'ok',
    ]);
  });

  test('a fire alerts at once, and again only after it recovered', () => {
    expect(
      run('autoheal', [
        ['fire', 0],
        ['fire', 30],
        ['good', 60],
        ['good', 200],
        ['fire', 215],
      ]),
    ).toEqual(['alerted:alert', 'alerted', 'clearing', 'recovered:recover', 'alerted:alert']);
  });

  test('a stored state it does not know throws', () => {
    const bogus = { ...alerts.fresh('memory'), value: 'exploded' as alerts.AlertState };
    expect(() => alerts.step(bogus, { type: 'bad', at: 0 })).toThrow();
  });
});

describe('sensors', () => {
  test('memory from PSI and meminfo', () => {
    const { host } = fakeHost();
    const dir = join(host.paths.data, 'proc');
    mkdirSync(dir, { recursive: true });
    const files = { pressure: join(dir, 'pressure'), meminfo: join(dir, 'meminfo') };
    writeFileSync(
      files.pressure,
      'some avg10=31.50 avg60=10.00 avg300=2.00 total=1\nfull avg10=1.00 avg60=0 avg300=0 total=1\n',
    );
    writeFileSync(files.meminfo, 'MemTotal:       16000000 kB\nMemFree: 1 kB\nMemAvailable:    4000000 kB\n');
    const s = alerts.readMemory(files);
    expect(s).toEqual({ some: 31.5, full: 1, available: 4_096_000_000, total: 16_384_000_000 });
    if (!s) throw new Error('no sample');
    expect(alerts.memoryReading(s).event).toBe('bad');
    expect(alerts.memoryReading({ ...s, some: 0 }).event).toBe('good');
    expect(alerts.memoryReading({ ...s, some: 0, available: s.total * 0.05 }).event).toBe('bad');
  });

  test('autoheal restarts alert once per container, recover when it is healthy, ignore old lines', async () => {
    const fake = fakeHost();
    const { host } = fake;
    const log = alerts.autohealLog(host);
    mkdirSync(host.paths.watch, { recursive: true });
    const t = 1_000_000;
    appendFileSync(log, `${JSON.stringify({ at: t - 7200, container: 'old', streak: 6, ok: true })}\n`);
    appendFileSync(log, `${JSON.stringify({ at: t, container: 'jellyfin', streak: 7, ok: true })}\n`);
    let health = 'running starting';
    fake.answer = (cmd) => (cmd[1] === 'inspect' ? { code: 0, out: health } : { code: 0, out: '' });
    const first = await alerts.check(host, { pressure: '/none', meminfo: '/none' }, t + 10);
    expect(first.map((n) => [n.key, n.phase, n.title])).toEqual([
      ['autoheal:jellyfin', 'alert', 'jellyfin restarted by autoheal'],
    ]);
    expect(await alerts.check(host, { pressure: '/none', meminfo: '/none' }, t + 25)).toEqual([]); // still starting
    health = 'running healthy';
    expect(await alerts.check(host, { pressure: '/none', meminfo: '/none' }, t + 40)).toEqual([]);
    const back = await alerts.check(host, { pressure: '/none', meminfo: '/none' }, t + 200);
    expect(back.map((n) => [n.key, n.phase])).toEqual([['autoheal:jellyfin', 'recovered']]);
    expect(alerts.notices(host).map((n) => n.phase)).toEqual(['alert', 'recovered']);
    expect(host.store.events(['alert']).map((e) => e.title)).toEqual([
      'jellyfin is healthy again',
      'jellyfin restarted by autoheal',
    ]);
  });

  test('services: crash loops and agentlab stacks exited with an error are down; a stop on purpose is not', () => {
    const c = (over: Partial<Container>): Container => ({
      name: 'x',
      service: 'hub',
      stack: 'agentlab-core',
      state: 'running',
      status: 'Up 2 hours',
      image: null,
      created: null,
      ...over,
    });
    expect(alerts.down(c({ state: 'restarting' }))).toBe(true);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (1) 3 minutes ago' }))).toBe(true);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (143) 3 minutes ago' }))).toBe(false);
    expect(alerts.down(c({ state: 'exited', status: 'Exited (1) 3 minutes ago', stack: 'coolify' }))).toBe(false);
    expect(alerts.down(c({}))).toBe(false);
    const file: alerts.AlertsFile = { machines: {}, notices: [], autoheal: { offset: 0 }, watchdog: { seen: null } };
    const at = 5000;
    const snap = { at, items: [c({ name: 'hub', state: 'restarting' }), c({ name: 'fine' })] };
    expect(alerts.servicesReadings(snap, file, at).map((r) => [r.key, r.event])).toEqual([['services:hub', 'bad']]);
    expect(alerts.servicesReadings({ ...snap, at: at - 1000 }, file, at)).toEqual([]); // a stale look says nothing
  });

  test('the watchdog: each new firing once, none from long ago, no recovery push', () => {
    const fake = fakeHost();
    const { host } = fake;
    const path = join(host.paths.data, 'watchdog.log');
    const stamp = (d: Date): string =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ` +
      `${d.toTimeString().slice(0, 8)}`;
    const t = Math.floor(Date.now() / 1000);
    writeFileSync(
      path,
      `${stamp(new Date((t - 86400) * 1000))} WSL frozen for about 6 minutes: shutting it down; the boot task brings the homelab back\r\n` +
        `${stamp(new Date((t - 600) * 1000))} WSL did not answer within 60 s (3 of 3)\r\n` +
        `${stamp(new Date((t - 300) * 1000))} WSL frozen for about 6 minutes: shutting it down; the boot task brings the homelab back\r\n`,
    );
    fake.cfg = { ...fake.cfg, alerts: { watchdog_log: path } };
    const file = alerts.load(host);
    const first = alerts.apply(host, file, alerts.watchdogReadings(path, file, t), t);
    expect(first.map((n) => [n.kind, n.phase, n.title])).toEqual([
      ['watchdog', 'alert', 'The host froze and was restarted'],
    ]);
    expect(first[0]?.body).toContain('about 6 minutes');
    const later = [t + 15, t + 30, t + 45].flatMap((at) =>
      alerts.apply(host, file, alerts.watchdogReadings(path, file, at), at),
    );
    expect(later).toEqual([]);
    expect(file.machines).toEqual({});
    appendFileSync(path, `${stamp(new Date((t + 50) * 1000))} WSL frozen for about 8 minutes: shutting it down\r\n`);
    const again = alerts.apply(host, file, alerts.watchdogReadings(path, file, t + 60), t + 60);
    expect(again.map((n) => n.phase)).toEqual(['alert']);
  });
});
