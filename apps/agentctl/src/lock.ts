// flock(2) on agentctl's lock file: changes wait for each other, and the conversion job takes it for its switch.
import { dlopen, FFIType } from 'bun:ffi';
import { closeSync, ftruncateSync, openSync, writeSync } from 'node:fs';

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;

let libc: { symbols: { flock: (fd: number, op: number) => number } } | undefined;

function flock(fd: number, op: number): boolean {
  libc ??= dlopen('libc.so.6', { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
  return libc.symbols.flock(fd, op) === 0;
}

export interface Held {
  fd: number;
  release(): void;
}

// The lock file opened for appending, or undefined when it can't be (not root): no lock to share.
export function openLock(path: string): number | undefined {
  try {
    return openSync(path, 'a+');
  } catch {
    return undefined;
  }
}

// The lock file opened to look at (doctor); throws when it isn't there.
export function openRead(path: string): number {
  return openSync(path, 'r');
}

// Exclusive, without waiting: true when taken.
export function tryExclusive(fd: number): boolean {
  return flock(fd, LOCK_EX | LOCK_NB);
}

// Shared, without waiting: true when nobody holds it exclusively.
export function tryShared(fd: number): boolean {
  return flock(fd, LOCK_SH | LOCK_NB);
}

// What the holder writes into the lock file: its pid and command.
export function record(fd: number, text: string): void {
  ftruncateSync(fd, 0);
  writeSync(fd, text, 0);
}

export function close(fd: number): void {
  closeSync(fd);
}

let held: number | undefined; // the lock this process took for its change, held until it exits

export function hold(fd: number): void {
  held = fd;
}

// Let go of the held lock, so the command this process re-runs (on new code) can take it.
export function letGo(): void {
  if (held === undefined) return;
  closeSync(held);
  held = undefined;
}
