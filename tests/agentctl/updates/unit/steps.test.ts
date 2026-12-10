// agentctl update's quiet output: a line per step, the details in a log, warnings and failures always in full.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { Cluster } from '#agentctl/src/utils/config.ts';
import { hubUrls } from '@agentlab/platform/cluster';
import * as deps from '#agentctl/src/features/deps/utils/deps.ts';
import * as health from '#agentctl/src/features/stacks/utils/health.ts';
import { line, Steps, verbose, WIDTH, type Sink } from '#agentctl/src/utils/steps.ts';
import * as update from '#agentctl/src/features/updates/command.ts';
import { OUT, say, warn } from '#agentctl/src/utils/util.ts';
import { BASE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';

function sink(tty = false, now = (): number => 0): Sink & { text: () => string } {
  const out: string[] = [];
  return { tty, write: (t) => out.push(t), text: () => out.join(''), now };
}

afterEach(() => {
  quiet();
});

describe('Steps', () => {
  test('quiet: one line per step with its result and time, the details only in the log, then the summary', async () => {
    OUT.json = false;
    let ms = 0;
    const s = sink(false, () => ms);
    const steps = new Steps(true, s);
    ms = 2_000; // before the step: not its time
    const got = await steps.run(
      'build images',
      () => {
        say('  build agentlab/hub:latest from apps/hub/Dockerfile');
        ms += 72_000;
        return ['hub'];
      },
      (b) => `${b.length}/6 built`,
    );
    expect(got).toEqual(['hub']);
    ms += 3_000; // a marked step: the time since the line before
    steps.mark('dependencies', 'up to date');
    steps.done('rolled out in 41s');
    expect(s.text()).toBe(
      '✓ build images         1/6 built · 1m 12s\n✓ dependencies         up to date · 3s\n  rolled out in 41s\n',
    );
    expect(OUT.log).toEqual(['  build agentlab/hub:latest from apps/hub/Dockerfile']);
    expect(OUT.quiet).toBe(false); // the detailed output is back on after the summary
  });

  test('a failing step is marked and its error goes on up, to be printed in full', async () => {
    OUT.json = false;
    const s = sink();
    const steps = new Steps(true, s);
    let thrown = '';
    try {
      await steps.run(
        'apply',
        () => {
          throw new Error('coolify said no');
        },
        () => '',
      );
    } catch (error) {
      thrown = (error as Error).message;
    }
    expect(thrown).toBe('coolify said no');
    expect(s.text()).toBe('✗ apply                failed · 0s\n');
  });

  test('warnings print in full while the steps are quiet', async () => {
    OUT.json = false;
    const written: string[] = [];
    spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      written.push(String(t));
      return true;
    });
    const steps = new Steps(true, sink());
    const long = `pepper: could not ask the alex agent to merge the template ${'x'.repeat(120)}`;
    await steps.run(
      'apply',
      () => {
        warn(long);
      },
      () => 'done',
    );
    expect(written).toEqual([`! ${long}\n`]);
  });

  test('verbose, or --json, prints no step lines and keeps every detail', async () => {
    const s = sink();
    OUT.json = true;
    OUT.messages = [];
    const steps = new Steps(true, s);
    expect(steps.on).toBe(false);
    await steps.run(
      'apply',
      () => {
        say('  deploy agentlab-core');
      },
      () => 'done',
    );
    expect(s.text()).toBe('');
    expect(OUT.messages).toEqual(['deploy agentlab-core']);
    OUT.json = false;
    expect(new Steps(false, s).on).toBe(false);
  });

  test('--verbose or AGENTLAB_VERBOSE turns it on', () => {
    expect(verbose(true, {})).toBe(true);
    expect(verbose(false, { AGENTLAB_VERBOSE: '1' })).toBe(true);
    expect(verbose(false, { AGENTLAB_VERBOSE: 'no' })).toBe(false);
    expect(verbose(false, {})).toBe(false);
  });

  test('every line fits 80 columns', () => {
    const l = line('✓', 'companion templates', `2 merged, ${'1 agent asked, '.repeat(10)}`);
    expect(l.length).toBeLessThanOrEqual(WIDTH); // ✓ and … are one unit each
    expect(l.endsWith('…')).toBe(true);
    const timed = line('✓', 'companion templates', `2 merged, ${'1 agent asked, '.repeat(10)}`, '2m 07s');
    expect(timed.length).toBeLessThanOrEqual(WIDTH);
    expect(timed.endsWith('… · 2m 07s')).toBe(true);
  });
});

describe('Lines', () => {
  test('the summary claims a rollback only when one was armed, and says when nothing changed', () => {
    expect(update.summaryLine(41, true, true)).toBe('rolled out in 41s · rollback armed');
    expect(update.summaryLine(150, true, false)).toBe('rolled out in 2m 30s');
    expect(update.summaryLine(12, false, false)).toBe('nothing changed, checked in 12s');
  });

  test('agents and templates', () => {
    const cfg: Cluster = resolve();
    spyOn(health, 'state').mockImplementation((_c, a) => [a.id === 'sara' ? 'healthy' : 'starting', '']);
    const waited = { updated: [], deferred: ['omar'], resumed: {} };
    expect(update.agentsLine(cfg, waited)).toBe(`1/${cfg.agents.length} healthy, 1 waits (busy)`);
    const r = { template_from: 'a', template_to: 'b', detail: '' };
    expect(
      update.templatesLine({
        leafy: { ...r, result: 'up-to-date' },
        pepper: { ...r, result: 'conflict', asked_agent: 'b' },
        basil: { ...r, result: 'merged' },
      }),
    ).toBe('1 agent asked, 1 merged');
    expect(update.templatesLine({ leafy: { ...r, result: 'up-to-date' } })).toBe('');
  });
});

describe('Next', () => {
  test('nothing when all is well; else each thing left with its command or link', () => {
    const cfg: Cluster = resolve(`${BASE}\n[[companions]]\nname = "pepper"\nagent = "sara"\n`);
    spyOn(deps, 'read').mockReturnValue({ checked_at: 1, upgraded: 0, held: [] });
    expect(update.nextSteps(cfg, { result: 'ok', agents_deferred: [] })).toEqual([]);
    const r = { template_from: 'a', template_to: 'b', detail: '' };
    const next = update.nextSteps(cfg, {
      result: 'deferred',
      agents_deferred: ['omar'],
      companion_templates: { pepper: { ...r, result: 'conflict', asked_agent: 'b' } },
    });
    expect(next.map((n) => n.run)).toEqual([`${hubUrls(cfg).url}/companions/pepper`, 'agentctl update --resume']);
    expect(next[0]?.what).toBe('sara was asked to merge its new template for pepper: check it went in');
    expect(update.nextSteps(cfg, { result: 'held', release: 'abc-none' }).map((n) => n.run)).toEqual([
      'agentctl update --force',
    ]);
  });
});
