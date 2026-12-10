// The WSL host's Windows tasks: agentlab-boot and agentlab-watchdog, their generated scripts, the hand-made tasks they
// retire, removal, and the watchdog's states and events as the host reads them.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { type Check, Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import { IllegalStateError } from '#agentctl/src/core/utils/machine.ts';
import { clock, OUT, Plan, REPO } from '#agentctl/src/core/util.ts';
import * as wslhost from '#agentctl/src/features/safeguards/utils/wslhost.ts';
import { doctorWith } from '#tests/agentctl/support/doctor.ts';
import { problems, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;
let calls: string[];
let listed: { admin: boolean; tasks: Partial<wslhost.Task>[] };
let reply: string;
let saved: string | undefined;

const OLD_BOOT = {
  path: '\\Homelab\\',
  name: 'Homelab Boot',
  state: 'Running',
  trigger: 'MSFT_TaskBootTrigger',
  execute: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
  arguments: '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File D:\\homelab\\scripts\\boot.ps1',
  last_run: '',
  last_result: 267009,
};

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve();
  cfg.data = join(tmp, 'data');
  cfg.wsl_autostart = true;
  cfg.wsl = { ...cfg.wsl, vhds: ["E:\\WSL\\it's.vhd"], mounts: ['/srv/media'] };
  calls = [];
  listed = { admin: true, tasks: [] };
  reply = 'registered agentlab-boot boot\nregistered agentlab-watchdog boot\nstarted\n';
  saved = process.env['WSL_DISTRO_NAME'];
  process.env['WSL_DISTRO_NAME'] = 'Ubuntu-24.04';
  spyOn(wslhost.host, 'isWsl').mockReturnValue(true);
  spyOn(wslhost.host, 'canRun').mockReturnValue(true);
  spyOn(wslhost.host, 'initDistro').mockReturnValue('');
  spyOn(wslhost.host, 'rootDisk').mockReturnValue(null);
  spyOn(wslhost.host, 'trim').mockImplementation(() => undefined);
  wslhost.host.mnt = join(tmp, 'mnt');
  spyOn(wslhost, 'ps').mockImplementation((command) => {
    calls.push(command);
    if (command.includes('ConvertTo-Json')) return [0, JSON.stringify(listed)];
    return [0, reply];
  });
});

afterEach(() => {
  mock.restore();
  wslhost.host.mnt = '/mnt';
  if (saved === undefined) delete process.env['WSL_DISTRO_NAME'];
  else process.env['WSL_DISTRO_NAME'] = saved;
  done();
  quiet();
});

const GIB = 2 ** 30;
const data = (file: string): string => join(tmp, 'mnt', 'c', 'ProgramData', 'agentlab', file);
const changes = (): string[] => OUT.changes.map((c) => c.change);
const registers = (): string[] => calls.filter((c) => !c.includes('ConvertTo-Json'));

// A task as Windows lists it once agentlab registered it.
function ours(name: string, file: string, trigger: string, state = 'Running'): Partial<wslhost.Task> {
  const script = { name: file, path: '', windows: `${wslhost.WINDOWS_DATA}\\${file}`, text: '' };
  return {
    path: wslhost.TASK_PATH,
    name,
    state,
    trigger,
    execute: 'powershell.exe',
    arguments: wslhost.taskArguments(script),
    last_run: '',
    last_result: 0,
  };
}

describe('scripts', () => {
  test('each starts with its settings from cluster.toml, quoted for PowerShell, then the template', () => {
    const [boot, watchdog] = wslhost.scripts(cfg, 'Ubuntu-24.04');
    expect(boot?.text).toContain("$Distro = 'Ubuntu-24.04'\n");
    expect(boot?.text).toContain("$Vhds = @('E:\\WSL\\it''s.vhd')\n$Mounts = @('/srv/media')\n");
    expect(boot?.text).toEndWith(readFileSync(join(REPO, 'host', 'wsl', 'boot.ps1'), 'utf8'));
    expect(boot?.text).toContain(`$DiskSize = ${String(120 * GIB)}\n$DiskFixed = $false\n$CompactAt = '02:30'\n`);
    expect(boot?.windows).toBe('C:\\ProgramData\\agentlab\\boot.ps1');
    expect(watchdog?.text).toContain("$BootTask = 'agentlab-boot'\n$Limit = 3\n");
  });

  test('the watchdog script names the same states and actions as the TypeScript that reads it', () => {
    const text = readFileSync(join(REPO, 'host', 'wsl', 'watchdog.ps1'), 'utf8');
    for (const s of wslhost.WATCHDOG.states) expect(text).toContain(`'${s}'`);
    for (const a of wslhost.WATCHDOG_ACTIONS) expect(text).toContain(`Fired '${a}'`);
  });

  test('without the watchdog only the boot script is written', () => {
    cfg.wsl.watchdog = false;
    expect(wslhost.scripts(cfg, 'Ubuntu').map((s) => s.name)).toEqual(['boot.ps1']);
  });

  test('[wsl] values are checked before they reach a script', () => {
    expect(problems(undefined, { wsl__vhds: ['E:/no.vhd'] })).toContain('[wsl] vhds must be a list');
    expect(problems(undefined, { wsl__mounts: ['/srv/my media'] })).toContain('[wsl] mounts must be a list');
    expect(problems(undefined, { wsl__retire_tasks: ["\\x\\it's"] })).toContain('[wsl] retire_tasks');
    expect(problems(undefined, { wsl__retire_tasks: ['\\Homelab\\Homelab Boot'] })).toBe('');
  });
});

describe('ensure', () => {
  test('a new host gets both scripts and both tasks in one call, at Windows startup and every 2 min', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    expect(readFileSync(data('boot.ps1'), 'utf8')).toContain("$Distro = 'Ubuntu-24.04'");
    expect(existsSync(data('watchdog.ps1'))).toBe(true);
    expect(registers().length).toBe(1);
    const call = registers()[0] ?? '';
    expect(call).toContain('-AtStartup');
    expect(call).toContain('-RepetitionInterval (New-TimeSpan -Minutes 2)');
    expect(call).toContain('-LogonType S4U -RunLevel Highest');
    expect(call).not.toContain('Unregister-ScheduledTask');
    expect(OUT.warnings).toEqual([]);
  });

  test('a host that has it all as wanted changes nothing', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    calls = [];
    OUT.changes = [];
    listed.tasks = [
      ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger'),
      ours(wslhost.WATCHDOG_TASK, 'watchdog.ps1', 'MSFT_TaskTimeTrigger', 'Ready'),
    ];
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers()).toEqual([]);
    expect(changes()).toEqual([]);
  });

  test('a host found in order is not asked again by the next apply, only by a dry run or a changed script', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    listed.tasks = [
      ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger'),
      ours(wslhost.WATCHDOG_TASK, 'watchdog.ps1', 'MSFT_TaskTimeTrigger', 'Ready'),
    ];
    await wslhost.ensure(cfg, new Plan(false)); // finds everything as wanted: recorded
    calls = [];
    await wslhost.ensure(cfg, new Plan(false));
    expect(calls).toEqual([]); // no PowerShell start
    await wslhost.ensure(cfg, new Plan(true));
    expect(calls.length).toBeGreaterThan(0); // a dry run sees the real state
    calls = [];
    cfg.wsl = { ...cfg.wsl, mounts: ['/srv/media', '/srv/more'] };
    await wslhost.ensure(cfg, new Plan(false));
    expect(calls.length).toBeGreaterThan(0); // the script it would write changed
  });

  test('a dry run shows the scripts, the tasks, and every hand-made one it retires, changing nothing', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    cfg.wsl.retire_files = ['D:\\homelab\\scripts\\boot-check.sh'];
    mkdirSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts'), { recursive: true });
    writeFileSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts', 'boot.ps1'), 'old');
    writeFileSync(join(tmp, 'mnt', 'd', 'homelab', 'scripts', 'boot-check.sh'), 'old');
    listed.tasks = [OLD_BOOT];
    await wslhost.ensure(cfg, new Plan(true));
    expect(changes()).toEqual([
      'write C:\\ProgramData\\agentlab\\boot.ps1',
      'write C:\\ProgramData\\agentlab\\watchdog.ps1',
      'register the \\agentlab\\agentlab-boot task for Ubuntu-24.04 (at Windows startup; runs ' +
        'C:\\ProgramData\\agentlab\\boot.ps1)',
      'register the \\agentlab\\agentlab-watchdog task (every 2 min; runs C:\\ProgramData\\agentlab\\watchdog.ps1)',
      'start \\agentlab\\agentlab-boot and wait up to 3 min for its keepalive, so WSL stays up while the old tasks go',
      'disable, stop and remove the \\Homelab\\Homelab Boot task (running; runs D:\\homelab\\scripts\\boot.ps1)',
      'keep D:\\homelab\\scripts\\boot.ps1 as D:\\homelab\\scripts\\boot.ps1.retired',
      'keep D:\\homelab\\scripts\\boot-check.sh as D:\\homelab\\scripts\\boot-check.sh.retired',
    ]);
    expect(OUT.messages.join('\n')).toContain("+$Mounts = @('/srv/media')");
    expect(registers()).toEqual([]);
    expect(existsSync(data('boot.ps1'))).toBe(false);
  });

  test('the old tasks go only after agentlab-boot keeps WSL up, and their scripts are kept as .retired', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    const scripts = join(tmp, 'mnt', 'd', 'homelab', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'boot.ps1'), 'old');
    listed.tasks = [OLD_BOOT];
    reply += 'keepalive up\nremoved \\Homelab\\Homelab Boot\n';
    await wslhost.ensure(cfg, new Plan(false));
    const call = registers()[0] ?? '';
    const order = [
      'Register-ScheduledTask',
      'Start-ScheduledTask',
      'keepalive up',
      'Disable-ScheduledTask',
      'Unregister',
    ];
    const at = order.map((x) => call.indexOf(x));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(existsSync(join(scripts, 'boot.ps1'))).toBe(false);
    expect(readFileSync(join(scripts, 'boot.ps1.retired'), 'utf8')).toBe('old');
  });

  test('when the keepalive does not come up the old tasks and scripts stay', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    const scripts = join(tmp, 'mnt', 'd', 'homelab', 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(scripts, 'boot.ps1'), 'old');
    listed.tasks = [OLD_BOOT];
    reply += 'keepalive not up\n';
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('the old tasks stay');
    expect(existsSync(join(scripts, 'boot.ps1'))).toBe(true);
  });

  test('without Windows admin it registers nothing over hand-made tasks and says how', async () => {
    cfg.wsl.retire_tasks = ['\\Homelab\\Homelab Boot'];
    listed = { admin: false, tasks: [OLD_BOOT] };
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers()).toEqual([]);
    expect(OUT.warnings.join(' ')).toContain('opened as administrator');
  });

  describe('without the right to write C:\\ProgramData\\agentlab', () => {
    const denied = (): void => {
      spyOn(wslhost.host, 'write').mockImplementation((s) => {
        throw Object.assign(new Error(`EACCES: permission denied, open '${s.path}'`), { code: 'EACCES' });
      });
    };
    const inOrder = (): void => {
      listed.tasks = [
        ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger'),
        ours(wslhost.WATCHDOG_TASK, 'watchdog.ps1', 'MSFT_TaskTimeTrigger', 'Ready'),
      ];
    };
    const doctorScripts = async (): Promise<Check | undefined> => {
      const c = new Checks();
      await Effect.runPromise(doctorWith().wsl.wslTasks(cfg, c));
      return c.items.find((i) => i.id === 'wsl-scripts');
    };

    test('apply goes on: the old scripts stay, it warns they are stale and how to fix it, and it is not recorded as in order', async () => {
      await wslhost.ensure(cfg, new Plan(false)); // written while it could
      const old = readFileSync(data('boot.ps1'), 'utf8');
      cfg.wsl = { ...cfg.wsl, mounts: ['/srv/media', '/srv/more'] };
      denied();
      inOrder();
      calls = [];
      await wslhost.ensure(cfg, new Plan(false));
      expect(readFileSync(data('boot.ps1'), 'utf8')).toBe(old);
      expect(OUT.warnings).toHaveLength(1);
      expect(OUT.warnings[0]).toContain('out of date (C:\\ProgramData\\agentlab\\boot.ps1');
      expect(OUT.warnings[0]).toContain('wsl --shutdown');
      expect(OUT.warnings[0]).toContain('opened as administrator');
      expect(registers()).toEqual([]);
      // the next apply looks again instead of trusting an earlier run
      calls = [];
      await wslhost.ensure(cfg, new Plan(false));
      expect(calls.length).toBeGreaterThan(0);
    });

    test('a task that needs registering still is, with the script it has', async () => {
      await wslhost.ensure(cfg, new Plan(false));
      cfg.wsl = { ...cfg.wsl, mounts: ['/srv/media', '/srv/more'] };
      denied();
      listed.tasks = [];
      calls = [];
      await wslhost.ensure(cfg, new Plan(false));
      expect(registers().length).toBe(1);
      expect(OUT.warnings.join(' ')).toContain('out of date');
    });

    test('a script that is not there yet means no task is registered', async () => {
      denied();
      await wslhost.ensure(cfg, new Plan(false));
      expect(registers()).toEqual([]);
      expect(OUT.warnings.join(' ')).toContain('nothing was registered');
    });

    test('any other write error is still an error', async () => {
      spyOn(wslhost.host, 'write').mockImplementation(() => {
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      });
      const err = await wslhost.ensure(cfg, new Plan(false)).catch((e: unknown) => e);
      expect((err as Error).message).toContain('ENOSPC');
    });

    test('doctor reports the stale script with the same fix', async () => {
      await wslhost.ensure(cfg, new Plan(false));
      expect((await doctorScripts())?.ok).toBe(true);
      cfg.wsl = { ...cfg.wsl, mounts: ['/srv/media', '/srv/more'] };
      const got = await doctorScripts();
      expect([got?.ok, got?.message]).toEqual([
        false,
        'WSL task scripts out of date: C:\\ProgramData\\agentlab\\boot.ps1 (the tasks run what is there)',
      ]);
      expect(got?.fix).toBe(wslhost.STALE_FIX);
    });
  });

  test('falling back to sign-in says how to start at boot', async () => {
    reply = 'registered agentlab-boot sign-in\nstarted\n';
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('administrator');
  });

  test('the distro name is remembered for systemd runs, and without one nothing is registered', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    process.env['WSL_DISTRO_NAME'] = '';
    expect(wslhost.distro(cfg)).toBe('Ubuntu-24.04');
    cfg.data = join(tmp, 'other');
    calls = [];
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('from a WSL terminal');
    expect(calls).toEqual([]);
  });

  test('turned off, it removes agentlab tasks and scripts', async () => {
    await wslhost.ensure(cfg, new Plan(false));
    cfg.wsl_autostart = false;
    listed.tasks = [ours(wslhost.BOOT_TASK, 'boot.ps1', 'MSFT_TaskBootTrigger')];
    calls = [];
    await wslhost.ensure(cfg, new Plan(false));
    expect(registers().length).toBe(1);
    expect(registers()[0]).toContain("Unregister-ScheduledTask -TaskPath '\\agentlab\\' -TaskName 'agentlab-boot'");
    expect(existsSync(data('boot.ps1'))).toBe(false);
  });

  test('not WSL does nothing', async () => {
    spyOn(wslhost.host, 'isWsl').mockReturnValue(false);
    await wslhost.ensure(cfg, new Plan(false));
    expect(calls).toEqual([]);
  });
});

describe('the watchdog as the host reads it', () => {
  test('its saved state is one its machine names', () => {
    expect(wslhost.watchdogState('missing 2\n')).toEqual({ state: 'missing', misses: 2 });
    expect(wslhost.watchdogState(undefined)).toEqual({ state: 'ok', misses: 0 });
    expect(() => wslhost.watchdogState('frozen 1')).toThrow(IllegalStateError);
  });

  test('one event per line; a half-written or foreign line is skipped', () => {
    const line = { at: '2026-12-05T10:00:00Z', kind: 'watchdog', action: 'restart', reason: 'no answer' };
    const text = `${JSON.stringify(line)}\n{"at":"x","kind":"watchdog","action":"dance","reason":""}\n{"at":`;
    expect(wslhost.watchdogEvents(text)).toEqual([line as wslhost.WatchdogEvent]);
  });

  test('the events file is on the Windows side, where it outlives a WSL restart', () => {
    expect(wslhost.WATCHDOG_EVENTS).toBe('/mnt/c/ProgramData/agentlab/watchdog.jsonl');
  });
});

describe("the distro's disk: capped at the budget, compacted by the boot task", () => {
  const boot = (): string => readFileSync(join(REPO, 'host', 'wsl', 'boot.ps1'), 'utf8');

  test('the cap is the [storage] budget plus [wsl] disk_headroom (40G), whole MiB', () => {
    expect(wslhost.diskCap(cfg)).toEqual({ bytes: 120 * GIB, held: '' });
    expect(wslhost.diskCap(resolve(undefined, { storage__budget: '250G', wsl__disk_headroom: '60G' })).bytes).toBe(
      310 * GIB,
    );
    expect(wslhost.diskCap(resolve(undefined, { wsl__disk_headroom: '1.5m' })).bytes).toBe(100 * GIB + 2 ** 20);
    expect(problems(undefined, { wsl__disk_headroom: 'lots' })).toContain('[wsl] disk_headroom');
  });

  test('it never asks to shrink below what the disk holds plus room, and apply says why', async () => {
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 1024 * GIB, used: 115 * GIB });
    const held = wslhost.diskCap(cfg);
    expect(held.bytes).toBe(0);
    expect(held.held).toContain('not shrinking the WSL disk to 120.0 GiB ([storage] budget + [wsl] disk_headroom)');
    expect(wslhost.scripts(cfg, 'Ubuntu')[0]?.text).toContain('$DiskSize = 0\n');
    await wslhost.ensure(cfg, new Plan(false));
    expect(OUT.warnings.join(' ')).toContain('not shrinking the WSL disk');

    // this host: a 1 TiB disk holding 97 GiB
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 1024 * GIB, used: 97 * GIB });
    expect(wslhost.diskCap(cfg).bytes).toBe(120 * GIB);
    // growing, or a disk already at its cap, is always fine however full it is
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 120 * GIB, used: 119 * GIB });
    expect(wslhost.diskCap(cfg).bytes).toBe(120 * GIB);
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 60 * GIB, used: 59 * GIB });
    expect(wslhost.diskCap(cfg).bytes).toBe(120 * GIB);
  });

  test('the boot task resizes before it starts the distro, only when the size differs, and never below its file', () => {
    const text = boot();
    const loop = text.slice(text.indexOf('while ($true)'));
    expect(loop.indexOf('Set-DiskSize')).toBeLessThan(loop.indexOf('Start-Distro'));
    // a cap below the file waits for a compaction, which loops straight back to the resize
    expect(text).toContain('it waits for the next compaction');
    expect(text).toContain('if (-not $size -or $size -eq $DiskSize) { return }');
    expect(text).toContain('if ($DiskSize -lt $size -and $DiskSize -lt $file)');
    expect(text).toContain('& $wsl --manage $Distro --resize "$([Math]::Floor($DiskSize / 1MB))MB"');
    expect(text).toContain('Log "FAIL: resizing failed (code $LASTEXITCODE), starting it as it is:');
  });

  test('a compaction trims, shuts WSL down, compacts, records the result and starts it all again', () => {
    const text = boot();
    const compact = text.slice(text.indexOf('function Compress-DistroDisk'));
    const order = [
      'fstrim -a',
      '& $wsl --shutdown',
      '$keepalive.WaitForExit()',
      '--manage $Distro --compact',
      'Save-Compaction $ok',
    ];
    const at = order.map((x) => compact.indexOf(x));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(text).toContain("if ($compacted) { Log 'starting it again after the compaction'; $wait = 15; continue }");
    // the boot task stays running, so the watchdog sees a stopped distro and does nothing
    const watchdog = readFileSync(join(REPO, 'host', 'wsl', 'watchdog.ps1'), 'utf8');
    expect(watchdog).toContain("if ($answer -eq 'stopped') { exit 0 }");
  });

  test('compact_time: an hour before the first quiet time, or HH:MM', () => {
    expect(resolve().wsl.compact_time).toBe('02:30');
    expect(resolve(undefined, { updates__time: '00:30' }).wsl.compact_time).toBe('23:30');
    expect(resolve(undefined, { wsl__compact_time: '01:15' }).wsl.compact_time).toBe('01:15');
    expect(problems(undefined, { wsl__compact_time: '25:00' })).toContain('[wsl] compact_time must be HH:MM');
  });

  test('a big cleanup trims and asks for a compaction; a small one does not', () => {
    const trim = spyOn(wslhost.host, 'trim');
    expect(wslhost.requestCompaction(cfg, 2 * GIB, 'storage clean')).toBe(false);
    expect(existsSync(data('compact.request'))).toBe(false);
    expect(wslhost.requestCompaction(cfg, 12 * GIB, 'storage clean')).toBe(true);
    expect(trim).toHaveBeenCalledTimes(1);
    expect(readFileSync(data('compact.request'), 'utf8')).toMatch(/^\S+Z storage clean freed 12\.0 GiB\n$/);
    spyOn(wslhost.host, 'isWsl').mockReturnValue(false);
    expect(wslhost.requestCompaction(cfg, 12 * GIB, 'storage clean')).toBe(false);
  });

  test('a fixed disk: [wsl] disk_type writes $DiskFixed, and no cleanup asks to compact it', () => {
    expect(resolve().wsl.disk_type).toBe('dynamic');
    expect(problems(undefined, { wsl__disk_type: 'sparse' })).toContain(
      '[wsl] disk_type must be one of dynamic, fixed',
    );
    const fixed = resolve(undefined, { wsl__disk_type: 'fixed' });
    fixed.wsl_autostart = true;
    expect(wslhost.scripts(fixed, 'Ubuntu')[0]?.text).toContain('$DiskFixed = $true\n');
    const trim = spyOn(wslhost.host, 'trim');
    expect(wslhost.requestCompaction(fixed, 50 * GIB, 'storage clean')).toBe(false);
    expect(trim).not.toHaveBeenCalled();
    expect(existsSync(data('compact.request'))).toBe(false);
  });

  test('the boot task never resizes or compacts a fixed disk, from the config or the VHDX header', () => {
    const text = boot();
    const loop = text.slice(text.indexOf('while ($true)'));
    expect(loop).toContain('$fixed = Test-FixedDisk\n    Set-DiskSize $fixed');
    expect(loop).toContain('$why = Get-CompactDue $fixed');
    // the fixed check comes before any resize, and a compaction request for a fixed disk is dropped
    const size = text.slice(text.indexOf('function Set-DiskSize'));
    expect(size.indexOf('if ($fixed) {')).toBeLessThan(size.indexOf('--resize'));
    const due = text.slice(text.indexOf('function Get-CompactDue'));
    expect(due.indexOf('if ($fixed) {')).toBeLessThan(due.indexOf("return 'weekly'"));
    expect(due).toContain('Remove-Item $compactAsked');
    // File Parameters' LeaveBlockAllocated bit marks a fixed VHDX
    expect(text).toContain("$items['caa16737-fa36-4d43-b3b6-33f0aa44e76b']");
    expect(text).toContain('$info.Fixed = ($r.ReadUInt32() -band 1) -eq 1');
  });

  test('the last compaction as the boot task wrote it', () => {
    const line = { at: '2026-12-08T02:31:00Z', ok: true, why: 'weekly', before: 170, after: 100, detail: '158 -> 93' };
    expect(wslhost.lastCompaction(`${JSON.stringify(line)}\n`)).toEqual(line);
    expect(wslhost.lastCompaction('{"at":')).toBeNull();
    expect(wslhost.lastCompaction(undefined)).toBeNull();
  });
});

describe('doctor on the WSL disk', () => {
  const check = async (): Promise<Record<string, Check>> => {
    const c = new Checks();
    await Effect.runPromise(doctorWith().wsl.wslDisk(cfg, c));
    return Object.fromEntries(c.items.map((i) => [i.id, i]));
  };
  const compacted = (line: Partial<wslhost.Compaction>): void => {
    mkdirSync(data(''), { recursive: true });
    writeFileSync(data('compact.last'), JSON.stringify({ why: 'weekly', before: 0, after: 0, detail: '', ...line }));
  };

  test('a disk at the budget passes; a bigger one says the boot task resizes it at the next start', async () => {
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 120 * GIB, used: 60 * GIB });
    expect((await check())['wsl-disk']?.ok).toBe(true);
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 1024 * GIB, used: 60 * GIB });
    const got = (await check())['wsl-disk'];
    expect([got?.ok, got?.message]).toEqual([
      false,
      'WSL disk: 1024.0 GiB, 60.0 GiB used; [storage] budget + [wsl] disk_headroom caps it at 120.0 GiB',
    ]);
    expect(got?.fix).toContain('resizes it the next time WSL starts');
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 1024 * GIB, used: 115 * GIB });
    expect((await check())['wsl-disk']?.fix).toContain('not shrinking the WSL disk');
  });

  test('the last compaction: none yet, done this week, failed, or too long ago', async () => {
    spyOn(clock, 'now').mockReturnValue(Date.parse('2026-12-08T12:00:00Z') / 1000);
    expect((await check())['wsl-compact']?.message).toBe(
      'WSL disk not compacted yet: the boot task compacts it weekly at 02:30',
    );
    compacted({ at: '2026-12-08T02:31:00Z', ok: true, detail: '158.0 GiB -> 93.0 GiB' });
    expect((await check())['wsl-compact']?.ok).toBe(true);
    compacted({ at: '2026-12-08T02:31:00Z', ok: false, detail: 'code 1: in use' });
    const failed = (await check())['wsl-compact'];
    expect([failed?.ok, failed?.message]).toEqual([
      false,
      'WSL disk last compacted 2026-12-08T02:31:00Z (weekly): failed: code 1: in use',
    ]);
    compacted({ at: '2026-11-20T02:31:00Z', ok: true });
    expect((await check())['wsl-compact']?.ok).toBe(false);
  });

  test('a fixed disk: passes at the cap, says to match the config otherwise, and is never due a compaction', async () => {
    cfg.wsl = { ...cfg.wsl, disk_type: 'fixed' };
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 120 * GIB, used: 83 * GIB });
    const fixed = (await check())['wsl-disk'];
    expect([fixed?.ok, fixed?.message]).toEqual([true, 'WSL disk: a fixed 120.0 GiB, 83.0 GiB used']);
    compacted({ at: '2026-11-01T02:31:00Z', ok: false, detail: 'code 1' });
    const compact = (await check())['wsl-compact'];
    expect([compact?.ok, compact?.message]).toEqual([true, 'WSL disk is fixed-size, so it is never compacted']);
    spyOn(wslhost.host, 'rootDisk').mockReturnValue({ size: 140 * GIB, used: 83 * GIB });
    const got = (await check())['wsl-disk'];
    expect([got?.ok, got?.message]).toEqual([
      false,
      'WSL disk: a fixed 140.0 GiB, 83.0 GiB used; [storage] budget + [wsl] disk_headroom says 120.0 GiB',
    ]);
    expect(got?.fix).toContain('a fixed disk is never resized');
  });
});
