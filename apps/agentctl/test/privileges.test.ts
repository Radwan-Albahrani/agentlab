// Ported from cli/tests/test_cli.py's Privileges: which commands need root, and how they get it through sudo.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { HelpShown, ParseError } from '../src/args.ts';
import { globalFirst, main, parseArgs } from '../src/main.ts';
import * as privileges from '../src/privileges.ts';
import * as util from '../src/util.ts';
import { LAUNCHER, NEEDS, Needs } from '../src/util.ts';
import { BASE, quiet, tempDir } from './helpers.ts';

let tmp: string;
let done: () => void;
let path: string;
let sudoOk: boolean; // what `sudo -n true` answers

beforeEach(() => {
  [tmp, done] = tempDir();
  path = `${tmp}/cluster.toml`;
  writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
  spyOn(privileges.host, 'isRoot').mockReturnValue(false);
  spyOn(privileges.host, 'dockerOk').mockReturnValue(true);
  spyOn(privileges.host, 'which').mockReturnValue('/usr/bin/sudo');
  spyOn(privileges.host, 'isatty').mockReturnValue(false);
  sudoOk = false;
  spyOn(util, 'run').mockImplementation((cmd) => [cmd.join(' ') === 'sudo -n true' && sudoOk ? 0 : 1, '']);
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const args = (...argv: string[]): ReturnType<typeof parseArgs> => parseArgs(globalFirst(['--config', path, ...argv]));

// elevate with an exec that records the sudo command line instead of running it
function elevate(...argv: string[]): string[] | null {
  let ran: string[] | null = null;
  privileges.elevate(args(...argv), argv, (cmd) => {
    ran = cmd;
    return undefined as never;
  });
  return ran;
}

describe('Privileges', () => {
  test('companion create takes its apps, and connect takes one', () => {
    expect(args('companion', 'create', 'sara', 'h').list('app')).toEqual([]);
    expect(args('companion', 'create', 'sara', 'h', '--app', 'telegram', '--app', 'slack').list('app')).toEqual([
      'telegram',
      'slack',
    ]);
    expect(args('companion', 'connect', 'sara', 'h', 'telegram').value('app')).toBe('telegram');
    expect(args('companion', 'connect', 'sara', 'h', 'discord').value('app')).toBe('discord');
    expect(args('companion', 'create', 'sara', 'h', '--app', 'discord').list('app')).toEqual(['discord']);
    expect(args('companion', 'disconnect', 'sara', 'h', 'slack').action).toBe('disconnect');
    expect(() => args('companion', 'create', 'sara', 'h', '--kind', 'telegram')).toThrow(ParseError);
    expect(() => args('companion', 'connect', 'sara', 'h', 'irc')).toThrow(ParseError);
    let help = '';
    try {
      parseArgs(['companion', 'create', '--help']);
    } catch (error) {
      if (!(error instanceof HelpShown)) throw error;
      help = error.text;
    }
    expect(help).toContain('--app');
    expect(help).not.toContain('--kind');
  });

  test('argument errors name the command they are about, like argparse', () => {
    const error = (...argv: string[]): [string, string] => {
      try {
        parseArgs(argv);
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        return [e.prog, e.message];
      }
      throw new Error('parsed');
    };
    expect(error('agent', 'bogus')[0]).toBe('agentctl agent');
    expect(error('agent', 'remove')).toEqual(['agentctl agent remove', 'the following arguments are required: id']);
    // what no level knows is named once, by agentctl itself
    expect(error('agent', 'remove', 'omar', 'more', '--bogus')).toEqual([
      'agentctl',
      'unrecognized arguments: more --bogus',
    ]);
  });

  test('which commands elevate', () => {
    const root = [
      ['init'],
      ['install'],
      ['apply'],
      ['cloudflare', 'setup'],
      ['backup', 'run'],
      ['backup', 'restore', '2026-01-01', 'sara'],
      ['agent', 'add', 'kim', 'kim@example.com'],
      ['agent', 'remove', 'omar', '--yes'],
      ['agent', 'adopt', 'sara'],
      ['companion', 'create', 'sara', 'helper'],
      ['companion', 'remove', 'sara', 'helper'],
      ['companion', 'connect', 'sara', 'helper', 'telegram'],
      ['companion', 'disconnect', 'sara', 'helper', 'slack'],
    ];
    const plain = [
      ['doctor'],
      ['status'],
      ['config'],
      ['config', 'edit'],
      ['agent', 'list'],
      ['backup', 'list'],
      ['apply', '--dry-run'],
      ['agent', 'add', 'kim', 'kim@example.com', '--dry-run'],
      ['agent', 'remove', 'omar'],
      ['images', 'build'],
    ];
    for (const argv of root) expect([argv, privileges.needsRoot(args(...argv))]).toEqual([argv, true]);
    for (const argv of plain) expect([argv, privileges.needsRoot(args(...argv))]).toEqual([argv, false]);
  });

  test('a dry run and images elevate when they cannot read Docker', () => {
    spyOn(privileges.host, 'dockerOk').mockReturnValue(false);
    expect(privileges.needsRoot(args('apply', '--dry-run'))).toBe(true);
    expect(privileges.needsRoot(args('images', 'build'))).toBe(true);
  });

  test('root and read-only commands never call sudo', () => {
    expect(elevate('doctor')).toBeNull();
    spyOn(privileges.host, 'isRoot').mockReturnValue(true);
    expect(elevate('apply')).toBeNull();
  });

  test('agents get exit 2 instead of a password prompt', () => {
    let error: unknown;
    try {
      elevate('--json', 'apply');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Needs);
    expect((error as Needs).result).toEqual({ needs: 'sudo', command: 'sudo agentctl --json apply' });
  });

  test('needing sudo is exit 2 JSON from main', async () => {
    let printed = '';
    spyOn(process.stdout, 'write').mockImplementation((s) => {
      printed += String(s);
      return true;
    });
    const code = await main(['--config', path, '--json', 'install']);
    const data = JSON.parse(printed) as { result: { needs: string }; error: string };
    expect(code).toBe(NEEDS);
    expect(data.result.needs).toBe('sudo');
    expect(data.error).toContain('sudo agentctl');
  });

  test('allowed sudo reruns the same command non-interactively, through the launcher', () => {
    sudoOk = true;
    const cmd = elevate('--json', 'apply') ?? [];
    expect(cmd.slice(0, 3)).toEqual(['sudo', '-n', LAUNCHER]);
    expect(cmd.slice(-4)).toEqual(['--config', resolvePath(path), '--json', 'apply']);
  });

  test('a person at a terminal gets the password prompt', () => {
    spyOn(privileges.host, 'isatty').mockReturnValue(true);
    expect(elevate('apply')).not.toContain('-n');
  });
});
