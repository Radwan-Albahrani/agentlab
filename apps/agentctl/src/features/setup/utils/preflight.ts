// Host checks the install steps need, run before any change (doctor shows them too).
import { readdirSync, readFileSync } from 'node:fs';
import { machine, release } from 'node:os';
import type { Cluster } from '../../../utils/config.ts';
import { exists, run, which } from '../../../utils/util.ts';

export type Problem = [id: string, message: string, fix: string];

// The packages host/install/*.sh install from the distro (Docker and cloudflared come from their own repositories).
export const BASE = [
  'ca-certificates',
  'curl',
  'gnupg',
  'nftables',
  'jq',
  'sqlite3',
  'e2fsprogs',
  'btrfs-progs',
  'rsync',
  'git',
  'psmisc',
];
// Java 17+ for Android tools, newest first; keep in step with host/install/65-android-sdk.sh.
export const JRES = ['openjdk-21-jre-headless', 'openjdk-25-jre-headless', 'openjdk-17-jre-headless'];
export const SYSBOX_ARCH = new Set(['x86_64', 'aarch64']);

// What the checks read of the host; tests replace these.
export const host = {
  listsEmpty: (): boolean => {
    try {
      return !readdirSync('/var/lib/apt/lists').some((n) => n.endsWith('Packages'));
    } catch {
      return true;
    }
  },
  machine: (): string => machine(),
  release: (): string => release(),
  wsl: (): boolean => {
    try {
      return readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
    } catch {
      return false;
    }
  },
  kvm: (): boolean => exists('/dev/kvm'),
};

export function candidate(pkg: string): boolean {
  const [, out] = run(['apt-cache', 'policy', pkg], { check: false });
  const m = /Candidate:\s*(\S+)/.exec(out);
  return m !== null && m[1] !== '(none)';
}

// The BASE packages this host lacks (a host installed before one joined BASE); none off apt hosts.
export function missingBase(): string[] {
  if (!which('dpkg')) return [];
  return BASE.filter((p) => !run(['dpkg', '-s', p], { check: false })[1].includes('Status: install ok installed'));
}

export function jre(): string {
  return JRES.find((p) => candidate(p)) ?? '';
}

export function kernel(): [number, number] {
  const m = /^(\d+)\.(\d+)/.exec(host.release());
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
}

function older(a: [number, number], b: [number, number]): boolean {
  return a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
}

// [id, message, fix] that would stop an install step; `refresh` updates apt's lists first.
export function problems(cfg: Cluster, refresh = false): Problem[] {
  const out: Problem[] = [];
  if (!which('apt-get') || !which('dpkg')) {
    return [
      [
        'host-apt',
        'unsupported host: agentlab installs with apt (Debian or Ubuntu)',
        'use Debian 12/13 or Ubuntu 24.04',
      ],
    ];
  }
  if (refresh && host.listsEmpty()) run(['apt-get', 'update', '-qq'], { check: false });
  if (host.listsEmpty()) {
    out.push(['host-packages', "apt's package lists are empty, so packages can't be checked", 'apt-get update']);
  } else {
    const missing = BASE.filter((p) => !candidate(p));
    if (missing.length)
      out.push(['host-packages', `unsupported host: apt has no ${missing.join(', ')}`, 'enable the main repository']);
  }
  if (cfg.isolation === 'sysbox') {
    if (host.wsl()) {
      out.push([
        'host-sysbox',
        'unsupported host: Sysbox cannot run on WSL',
        'isolation = "unconfined" (one person only)',
      ]);
    } else if (!SYSBOX_ARCH.has(host.machine())) {
      out.push([
        'host-sysbox',
        `unsupported host: Sysbox has no build for ${host.machine()}`,
        'an x86_64 or arm64 machine',
      ]);
    } else if (older(kernel(), [5, 12])) {
      out.push([
        'host-sysbox',
        `unsupported host: Sysbox needs Linux 5.12+, this is ${host.release()}`,
        'upgrade the kernel',
      ]);
    }
  }
  if (cfg.android.enabled) {
    if (!host.kvm()) {
      out.push([
        'host-android',
        'unsupported host: no /dev/kvm for the Android emulator',
        'bare metal or nested virtualization, or [android] enabled = false',
      ]);
    }
    if (!host.listsEmpty() && !jre()) {
      out.push([
        'host-android',
        'unsupported host: apt has no Java 17+ for the Android tools',
        'enable a repository with openjdk-21/25/17, or [android] enabled = false',
      ]);
    }
    if (!host.listsEmpty() && !candidate('unzip')) {
      out.push(['host-android', 'unsupported host: apt has no unzip', 'enable the main repository']);
    }
  }
  return out;
}
