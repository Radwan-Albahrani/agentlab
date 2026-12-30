import { expect, test } from 'bun:test';
import { gainsFromPackages, isFullInstall } from '#backend/src/features/throttle/utils/full-install.ts';

test('a worktree without packages gets the kept ones before a full install that would not delete them', () => {
  const gains = (command: string) => {
    const [tool = '', ...args] = command.split(' ');
    return gainsFromPackages(tool, args, {});
  };
  for (const command of ['bun install', 'bun ci', 'npm install', 'pnpm i', 'yarn']) {
    expect(gains(command), command).toBe(true);
  }
  for (const command of ['npm ci', 'pnpm ci', 'bun add zod', 'npm install -g eslint', 'bun test']) {
    expect(gains(command), command).toBe(false);
  }
});

const full = (command: string, env: Record<string, string> = {}) => {
  const [tool = '', ...args] = command.split(' ');
  return isFullInstall(tool, args, env);
};

test('only an install of everything the lockfile holds is a full one', () => {
  for (const command of ['bun install', 'bun i --frozen-lockfile', 'npm ci', 'pnpm install', 'yarn']) {
    expect(full(command), command).toBe(true);
  }
  for (const command of [
    'bun add zod',
    'bun install zod',
    'bun install --production',
    'bun install --filter=web',
    'pnpm install --prod',
    'npm ci --omit=dev',
    'npm install -g eslint',
    'bun test',
    'npm',
    'make install',
  ]) {
    expect(full(command), command).toBe(false);
  }
  expect(full('npm ci', { NODE_ENV: 'production' })).toBe(false);
});
