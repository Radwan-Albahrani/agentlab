// image/phone-room.ts: how many phones a machine can carry (`android-emulator take` and `room`).
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emulators, refusal, type Machine } from '#image/phone-room.ts';

const dir = mkdtempSync(join(tmpdir(), 'phone-room-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// the measured machine: 24 cores, 9 of them taken by its host, no GPU
const MEASURED: Machine = {
  cores: 24,
  limit: 24,
  stolen: 9,
  idle: 12,
  pressure: 10,
  phones: 0,
  booting: 0,
  software: true,
};

// how many of `asked` phones get in, one after another
function admitted(m: Machine, asked: number): number {
  let phones = 0;
  while (phones < asked && !refusal({ ...m, phones })) phones++;
  return phones;
}

test('six software phones on the measured machine come out as two', () => {
  expect(admitted(MEASURED, 6)).toBe(2);
  expect(refusal({ ...MEASURED, phones: 2 })).toBe('2 phones are testing; the machine has no room for a third');
});

test('a machine with a GPU and idle cores takes more', () => {
  expect(admitted({ ...MEASURED, stolen: 0, idle: 22, software: false }, 12)).toBe(9);
  expect(admitted({ ...MEASURED, stolen: 0, idle: 22 }, 12)).toBe(4);
});

test('a first phone always goes in, a second only with room, idle cores and a processor that keeps up', () => {
  const worn: Machine = { ...MEASURED, stolen: 23, idle: 0, pressure: 90 };
  expect(refusal(worn)).toBe('');
  expect(refusal({ ...worn, phones: 1 })).toBe('1 phone is testing; the machine has no room for a second');
  expect(refusal({ ...MEASURED, phones: 1, pressure: 45 })).toContain('the processor is backed up');
  expect(refusal({ ...MEASURED, phones: 1, idle: 3 })).toContain('too few cores are idle');
  expect(refusal({ ...MEASURED, phones: 1, idle: 7, booting: 1 })).toContain('too few cores are idle');
  expect(refusal({ ...MEASURED, phones: 1, idle: 7 })).toBe('');
});

test('two at once need room for both', () => {
  expect(refusal(MEASURED, 2)).toBe('');
  expect(refusal({ ...MEASURED, idle: 6 }, 2)).toContain('too few cores are idle');
  expect(refusal({ ...MEASURED, limit: 8 }, 2)).toContain('no room for a second');
});

test('emulators are found by their processes, whoever started them', () => {
  const process = (pid: number, args: string[]): void => {
    mkdirSync(join(dir, String(pid)));
    writeFileSync(join(dir, String(pid), 'cmdline'), `${args.join('\0')}\0`);
  };
  process(1, ['/sdk/emulator/qemu/linux-x86_64/qemu-system-x86_64-headless', '-avd', 'kit', '-gpu', 'host']);
  process(2, ['/usr/bin/qemu-system-x86_64', '-m', '2048']);
  process(3, ['adb', 'fork-server']);
  expect(emulators(dir).map((args) => args.at(2))).toEqual(['kit']);
});
