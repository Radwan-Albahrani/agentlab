import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PUBLIC_READY, publicReadyFor, readPublicReady, type PublicReady } from './public-ready.ts';

const HOST = '{name}-{agent}.example.com';
const ready = (over: Partial<PublicReady> = {}): PublicReady => ({ ok: true, why: '', at: 1, hostname: HOST, ...over });

describe('readPublicReady', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ready-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test('null when missing, broken or the wrong shape; the marker otherwise', () => {
    expect(readPublicReady(dir)).toBeNull();
    writeFileSync(join(dir, PUBLIC_READY), '{nope');
    expect(readPublicReady(dir)).toBeNull();
    writeFileSync(join(dir, PUBLIC_READY), JSON.stringify({ ok: 'yes' }));
    expect(readPublicReady(dir)).toBeNull();
    writeFileSync(join(dir, PUBLIC_READY), 'null');
    expect(readPublicReady(dir)).toBeNull();
    writeFileSync(join(dir, PUBLIC_READY), JSON.stringify(ready({ ok: false, why: 'x' })));
    expect(readPublicReady(dir)).toEqual(ready({ ok: false, why: 'x' }));
  });
});

describe('publicReadyFor', () => {
  test('live only for an ok marker of the same pattern', () => {
    expect(publicReadyFor(ready(), HOST)).toEqual({ live: true });
  });

  test('missing marker, other pattern and not ok are not live, each with a reason', () => {
    const missing = publicReadyFor(null, HOST);
    expect(missing.live).toBe(false);
    expect('why' in missing && missing.why).toContain('agentctl apply');
    const other = publicReadyFor(ready(), '{name}.{agent}.pub.example.com');
    expect(other.live).toBe(false);
    expect('why' in other && other.why).toContain('hostname changed');
    expect(
      publicReadyFor(
        ready({ ok: false, why: "the zone already has a *.example.com record agentlab didn't create" }),
        HOST,
      ),
    ).toEqual({
      live: false,
      why: "the zone already has a *.example.com record agentlab didn't create",
    });
    const blank = publicReadyFor(ready({ ok: false, why: '' }), HOST);
    expect(blank.live).toBe(false);
    expect('why' in blank && blank.why).not.toBe('');
  });
});
