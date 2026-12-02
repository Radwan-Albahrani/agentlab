import { afterAll, expect, test } from 'bun:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SafeFolder } from './safe.ts';

const root = mkdtempSync(join(tmpdir(), 'safe-'));
const me = process.getuid?.() ?? 0;
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function home(): string {
  return mkdtempSync(join(root, 'home-'));
}

test('a write replaces a planted symlink instead of following it', () => {
  const h = home();
  const secret = join(h, 'host-file');
  writeFileSync(secret, 'keep');
  using f = new SafeFolder(h, 'box', { create: true, uid: me });
  symlinkSync(secret, join(h, 'box', 'status.json'));
  f.write('status.json', 'new', { uid: me });
  expect(readFileSync(secret, 'utf8')).toBe('keep');
  expect(lstatSync(join(h, 'box', 'status.json')).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(h, 'box', 'status.json'), 'utf8')).toBe('new');
});

test('a read refuses symlinks and FIFOs, and reads regular files', () => {
  const h = home();
  using f = new SafeFolder(h, 'box', { create: true, uid: me });
  symlinkSync('/etc/hostname', join(h, 'box', 'link'));
  expect(Bun.spawnSync(['mkfifo', join(h, 'box', 'pipe')]).exitCode).toBe(0);
  writeFileSync(join(h, 'box', 'real.json'), '{"a": 1}');
  expect(f.read('link')).toBeUndefined();
  expect(f.read('pipe')).toBeUndefined();
  expect(f.readJson('real.json')).toEqual({ a: 1 });
  expect(f.isFile('link')).toBe(false);
  expect(f.isFile('real.json')).toBe(true);
  expect(f.names('.json')).toEqual(['real.json']);
});

test('.. is refused, and so is a folder that is a link', () => {
  const h = home();
  expect(() => new SafeFolder(h, '../x', { create: true })).toThrow('bad path part');
  mkdirSync(join(h, '.local'));
  const outside = mkdtempSync(join(root, 'outside-'));
  symlinkSync(outside, join(h, '.local', 'state'));
  expect(() => new SafeFolder(h, '.local/state/spool', { create: true, uid: me })).toThrow();
  expect(existsSync(join(outside, 'spool'))).toBe(false);
});

test('new folders and files get the owner and mode asked for; remove leaves folders alone', () => {
  const h = home();
  using f = new SafeFolder(h, 'a/b', { create: true, uid: me });
  f.write('secret.txt', 'v\n', { uid: me, mode: 0o600 });
  expect(statSync(join(h, 'a/b/secret.txt')).mode & 0o777).toBe(0o600);
  expect(statSync(join(h, 'a/b')).uid).toBe(me);
  mkdirSync(join(h, 'a/b/dir'));
  f.remove('dir');
  f.remove('missing');
  f.remove('secret.txt');
  expect(f.exists('secret.txt')).toBe(false);
  expect(f.exists('dir')).toBe(true);
});
