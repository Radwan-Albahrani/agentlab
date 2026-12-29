// Whether this machine can carry more phones (android-emulator take and room): exit 0 yes, exit 3 no, one line saying why.
//   phone-room.ts <more> <booting> [serial...]
import { readdirSync, readFileSync } from 'node:fs';

export interface Machine {
  cores: number; // the host's
  limit: number; // the container may use
  stolen: number; // cores the host's own host takes
  idle: number; // cores
  pressure: number; // /proc/pressure/cpu some avg60, in percent
  phones: number; // emulators running or booting here
  booting: number; // of those, the ones not using their cores yet
  software: boolean; // phones draw with the processor
}

const SOFTWARE_CORES = 4;
const GPU_CORES = 2;
const PRESSURE_MAX = 30;

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
const nth = (n: number): string => ORDINALS[n - 1] ?? `${n}th`;
const testing = (n: number): string => `${n} ${n === 1 ? 'phone is' : 'phones are'} testing`;

/** Why `more` phones cannot start now, '' when they can. A first phone always can. */
export function refusal(m: Machine, more = 1): string {
  const wanted = m.phones + more;
  if (wanted <= 1) return '';
  const cost = m.software ? SOFTWARE_CORES : GPU_CORES;
  const own = Math.max(0, Math.min(m.limit, m.cores - m.stolen));
  const kept = Math.min(m.limit, m.cores) / 4; // for the chats, bundlers and builds
  const capacity = Math.max(1, Math.floor((own - kept) / cost));
  const full = `the machine has no room for a ${nth(Math.max(2, m.phones + 1))}`;
  if (wanted > capacity) return `${testing(m.phones)}; ${full}`;
  if (m.pressure > PRESSURE_MAX) return `${testing(m.phones)} and the processor is backed up; ${full}`;
  if (m.idle - m.booting * cost < more * cost) return `${testing(m.phones)} and too few cores are idle; ${full}`;
  return '';
}

interface Times {
  total: number;
  idle: number;
  steal: number;
  cores: number;
}

function times(proc: string): Times {
  const lines = readFileSync(`${proc}/stat`, 'utf8').split('\n');
  // user nice system idle iowait irq softirq steal
  const f = (lines[0] ?? '').trim().split(/\s+/).slice(1, 9).map(Number);
  return {
    total: f.reduce((a, b) => a + b, 0),
    idle: (f[3] ?? 0) + (f[4] ?? 0),
    steal: f[7] ?? 0,
    cores: lines.filter((l) => /^cpu\d/.test(l)).length,
  };
}

/** The command lines of the Android emulators running on this machine, whoever started them. */
export function emulators(proc: string): string[][] {
  return readdirSync(proc)
    .filter((name) => /^\d+$/.test(name))
    .flatMap((pid) => {
      try {
        const args = readFileSync(`${proc}/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
        const qemu = args[0]?.split('/').at(-1)?.startsWith('qemu-system-');
        return qemu && args.includes('-avd') ? [args] : [];
      } catch {
        return [];
      }
    });
}

const after = (args: string[], flag: string): string | undefined =>
  args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;

function renderNode(dri: string): boolean {
  try {
    return readdirSync(dri).some((name) => name.startsWith('renderD'));
  } catch {
    return false;
  }
}

async function measure(serials: string[], booting: number, env: NodeJS.ProcessEnv): Promise<Machine> {
  const proc = env['ANDROID_PROC'] ?? '/proc';
  const running = emulators(proc);
  const named = new Set(serials);
  for (const args of running) {
    const port = after(args, '-port');
    if (port) named.add(`emulator-${port}`);
  }
  const phones = Math.max(named.size, running.length);
  const software =
    !renderNode(env['ANDROID_DRI'] ?? '/dev/dri') ||
    running.some((args) => /^(swiftshader|swangle|off|guest)/.test(after(args, '-gpu') ?? ''));

  const first = times(proc);
  // a first phone needs no look at the processor
  if (phones > 0) await new Promise((done) => setTimeout(done, Number(env['ANDROID_SAMPLE_SECONDS'] ?? 3) * 1000));
  const last = times(proc);
  const moved = last.total > first.total;
  const share = (key: 'idle' | 'steal'): number =>
    moved ? (last[key] - first[key]) / (last.total - first.total) : last[key] / (last.total || 1);

  const [quota, period] = (env['ANDROID_QUOTA'] ?? 'max').split(' ');
  let pressure = 0;
  try {
    pressure = Number(/^some .*avg60=([\d.]+)/m.exec(readFileSync(`${proc}/pressure/cpu`, 'utf8'))?.[1] ?? 0);
  } catch {
    // a kernel without pressure figures
  }
  return {
    cores: last.cores,
    limit: quota && quota !== 'max' ? Number(quota) / Number(period) : last.cores,
    stolen: share('steal') * last.cores,
    idle: share('idle') * last.cores,
    pressure,
    phones,
    booting,
    software,
  };
}

if (import.meta.main) {
  const [more, booting, ...serials] = process.argv.slice(2);
  const why = refusal(await measure(serials, Number(booting), process.env), Number(more));
  if (why) {
    console.log(why);
    process.exitCode = 3;
  }
}
