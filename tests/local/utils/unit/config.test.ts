import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  forgetConfig,
  loadConfig,
  newToken,
  saveConfig,
  type Config,
} from '../../../../apps/local/src/utils/config.ts';
import { configDir } from '../../../../apps/local/src/utils/paths.ts';

const root = mkdtempSync(join(tmpdir(), 'local-config-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const config = (over: Partial<Config> = {}): Config => ({
  version: 1,
  name: 'laptop',
  level: 'files',
  folders: ['/home/sara/projects'],
  way: 'ngrok',
  port: 8000,
  token: newToken(),
  hub: 'https://hub.example.com/agents/sara/accounts',
  address: '',
  ngrok: { authtoken: 'ngrok-secret' },
  ...over,
});

describe('the saved setup', () => {
  test('comes back exactly as saved, so the address and token stay the same across restarts', () => {
    const dir = join(root, 'same');
    const saved = config();
    saveConfig(saved, dir);
    expect(loadConfig(dir)).toEqual(saved);
  });

  test('is readable by its owner only: the folder 0700 and the file 0600', () => {
    if (process.platform === 'win32') return;
    const dir = join(root, 'private');
    saveConfig(config(), dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    saveConfig(config({ port: 8001 }), dir);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
  });

  test('a token is 32 random bytes in hex, a new one each time', () => {
    const a = newToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newToken()).not.toBe(a);
  });

  test('nothing saved reads as no setup; a broken file is an error, not a silent new setup', () => {
    const dir = join(root, 'broken');
    expect(loadConfig(dir)).toBeUndefined();
    saveConfig(config(), dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...config(), token: 'short' }));
    expect(() => loadConfig(dir)).toThrow();
  });

  test('refuses to save what it could not read back', () => {
    expect(() => {
      saveConfig(config({ name: 'Not A Name' }), join(root, 'bad'));
    }).toThrow();
  });

  test('forgetting removes the folder and everything in it', () => {
    const dir = join(root, 'forget');
    saveConfig(config(), dir);
    forgetConfig(dir);
    expect(() => readFileSync(join(dir, 'config.json'))).toThrow();
  });

  test('lives in each system’s per-user config folder, or where AGENTLAB_LOCAL_HOME says', () => {
    expect(configDir({ HOME: '/home/sara' }, 'linux')).toBe('/home/sara/.config/agentlab-local');
    expect(configDir({ HOME: '/home/sara', XDG_CONFIG_HOME: '/cfg' }, 'linux')).toBe('/cfg/agentlab-local');
    expect(configDir({ HOME: '/Users/sara' }, 'darwin')).toBe('/Users/sara/Library/Application Support/agentlab-local');
    expect(configDir({ HOME: '/x', APPDATA: 'C:/Users/sara/AppData/Roaming' }, 'win32')).toBe(
      join('C:/Users/sara/AppData/Roaming', 'agentlab-local'),
    );
    expect(configDir({ AGENTLAB_LOCAL_HOME: '/elsewhere' }, 'linux')).toBe('/elsewhere');
  });
});
