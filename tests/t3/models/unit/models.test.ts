// Which model a new chat runs on, from T3's settings, and which t3 runs: the running server's own.
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelArgs, standardModel } from '../../../../packages/t3/src/models.ts';
import { binary } from '../../../../packages/t3/src/runtime.ts';

const root = mkdtempSync(join(tmpdir(), 't3-models-'));
let n = 0;

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function home(): string {
  const dir = join(root, String((n += 1)));
  mkdirSync(join(dir, 'userdata'), { recursive: true });
  return dir;
}

// A userdata folder with these settings.
function userdata(settings: Record<string, unknown>): string {
  const dir = join(home(), 'userdata');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings));
  return dir;
}

const OPUS = { instanceId: 'claudeAgent', model: 'opus' };
const HAIKU = { instanceId: 'claudeAgent', model: 'haiku' };
const SONNET = 'claude-sonnet-5-5';

describe('the t3 that runs', () => {
  test("is the running server's own, else the installed one", () => {
    const dir = home();
    expect(binary(dir)).toBe('t3');
    writeFileSync(join(dir, 'userdata', 'server-runtime.json'), JSON.stringify({ serverVersion: '0.1.9' }));
    expect(binary(dir)).toBe('t3'); // that version's binary is gone
    const old = join(dir, 'runtime', 'versions', '0.1.9');
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, 't3'), '#!/bin/sh\n');
    chmodSync(join(old, 't3'), 0o755);
    expect(binary(dir)).toBe(join(old, 't3'));
  });
});

describe('a new chat’s model', () => {
  test("the fast model is T3's quick model at low effort, on the default's provider only", () => {
    const fast = { kind: 'fast' } as const;
    expect(modelArgs(userdata({ defaultModelSelection: OPUS, textGenerationModelSelection: HAIKU }), fast)).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'haiku',
      '--option',
      'effort=low',
    ]);
    const other = userdata({ defaultModelSelection: OPUS, textGenerationModelSelection: { instanceId: 'codex' } });
    expect(modelArgs(other, fast)).toEqual([]);
  });

  test("the default at an effort, by its driver's option; none asked for is T3's own default", () => {
    const instances = { work: { driver: 'codex' } };
    const codex = userdata({
      defaultModelSelection: { instanceId: 'work', model: 'gpt' },
      providerInstances: instances,
    });
    expect(modelArgs(codex, { kind: 'default', effort: 'low' })).toEqual([
      '--provider',
      'work',
      '--model',
      'gpt',
      '--option',
      'reasoningEffort=low',
    ]);
    expect(modelArgs(codex, { kind: 'default' })).toEqual([]);
  });

  test('Sonnet only on a Claude default that is not Sonnet already; else the default model', () => {
    const instances = {
      claudeAgent: { driver: 'claudeAgent' },
      work: { driver: 'codex' },
      mine: { driver: 'claudeAgent' },
    };
    const standard = { kind: 'standard' } as const;
    const mine = userdata({
      defaultModelSelection: { instanceId: 'mine', model: 'opus' },
      providerInstances: instances,
    });
    expect(standardModel(mine)).toEqual({ instanceId: 'mine', model: SONNET });
    const work = userdata({
      defaultModelSelection: { instanceId: 'work', model: 'gpt' },
      providerInstances: instances,
    });
    expect(modelArgs(work, standard)).toEqual([]);
    const sonnet = userdata({ defaultModelSelection: { instanceId: 'claudeAgent', model: SONNET } });
    expect(modelArgs(sonnet, standard)).toEqual([]);
    expect(modelArgs(userdata({}), standard)).toEqual([]);
  });

  test('a review ladder pick: Sonnet at its effort, else the default at it', () => {
    const dir = userdata({ defaultModelSelection: OPUS });
    expect(modelArgs(dir, { kind: 'pick', pick: { model: 'sonnet', effort: 'low' } })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      SONNET,
      '--option',
      'effort=low',
    ]);
    expect(modelArgs(dir, { kind: 'pick', pick: { model: 'opus', effort: 'medium' } })).toEqual([
      '--provider',
      'claudeAgent',
      '--model',
      'opus',
      '--option',
      'effort=medium',
    ]);
  });
});
