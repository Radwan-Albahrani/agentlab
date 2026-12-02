// What the Accounts app writes keeps the Python app's bytes (the files outlive the conversion), and a secret is never
// readable by others.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import * as connectors from './connectors.ts';
import * as envfile from './envfile.ts';
import { testCtx } from './testing.ts';

describe('files', () => {
  test('connectors are kept private and indented as before', () => {
    const ctx = testCtx();
    const store = { linear: { url: 'https://mcp.linear.app/mcp', header: 'Bearer é' } };
    connectors.save(ctx, store);
    expect(readFileSync(ctx.paths.mcpStore, 'utf8')).toBe(JSON.stringify(store, null, 1));
    expect(statSync(ctx.paths.mcpStore).mode & 0o777).toBe(0o600);
    expect(readdirSync(dirname(ctx.paths.mcpStore))).toEqual(['mcp.json']);
    expect(connectors.load(ctx)).toEqual(store);
  });

  test('the env file is private and in its format', () => {
    const ctx = testCtx();
    envfile.save(ctx.paths.envFile, { B: "it's", A: '1' });
    expect(readFileSync(ctx.paths.envFile, 'utf8')).toBe(
      '# Managed by the Accounts page. One variable per line; values are single-quoted.\n' +
        "export A='1'\nexport B='it'\\''s'\n",
    );
    expect(statSync(ctx.paths.envFile).mode & 0o777).toBe(0o600);
  });
});
