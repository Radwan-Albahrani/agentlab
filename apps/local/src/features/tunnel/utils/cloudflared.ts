// cloudflared, fetched into this program's own folder so nothing has to be installed by hand: a pinned release, each
// download checked against the SHA-256 pinned here (from the release's own asset digests) before it is kept.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileAtomic } from '@agentlab/platform/files';
import { binDir } from '../../../utils/paths.ts';
import { run } from '../../../utils/proc.ts';

export const CLOUDFLARED_VERSION = '2026.12.0';

export interface Asset {
  file: string; // the release asset
  sha256: string; // of that file; macOS ships a .tgz, which is unpacked after the check
}

export const ASSETS: Record<string, Asset> = {
  'darwin-arm64': {
    file: 'cloudflared-darwin-arm64.tgz',
    sha256: '898c3fbb9660b56c1badc03e9cb978e9c503c206dc9ce611126da681de726d60',
  },
  'darwin-x64': {
    file: 'cloudflared-darwin-amd64.tgz',
    sha256: '09d1bf18ac1659e14d008e4111be2e312b0227173ace39f96219c8e1fa3bf5a7',
  },
  'linux-arm64': {
    file: 'cloudflared-linux-arm64',
    sha256: '113022beb797eb4bb1fa4a32f451aac7ea013dbfad1a55ee22b59c424bf2d373',
  },
  'linux-x64': {
    file: 'cloudflared-linux-amd64',
    sha256: '55a73f40dfac9bee4a3bde83d8e8ff9364ba35816c4921adca949dc4fb9ba3ef',
  },
  'win32-x64': {
    file: 'cloudflared-windows-amd64.exe',
    sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
  },
};

export const assetFor = (platform = process.platform, arch = process.arch): Asset | undefined =>
  ASSETS[`${platform}-${arch}`];

// where the release's files are (a test points it at a server of its own)
const base = (env = process.env) =>
  env['AGENTLAB_LOCAL_CLOUDFLARED_BASE'] ??
  `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`;

export const cloudflaredPath = (dir = binDir(), platform = process.platform): string =>
  join(dir, `cloudflared-${CLOUDFLARED_VERSION}${platform === 'win32' ? '.exe' : ''}`);

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// The program's path, downloaded first when it is not there (or is not this version).
export async function ensureCloudflared(
  said: (line: string) => void,
  dir = binDir(),
  platform = process.platform,
  arch = process.arch,
): Promise<string> {
  const target = cloudflaredPath(dir, platform);
  if (existsSync(target)) return target;
  const asset = assetFor(platform, arch);
  if (!asset) throw new Error(`there is no cloudflared build for ${platform} on ${arch}`);
  said(`Getting cloudflared ${CLOUDFLARED_VERSION} (about 40 MB, once)`);
  const res = await fetch(`${base()}/${asset.file}`, { redirect: 'follow', signal: AbortSignal.timeout(600_000) });
  if (!res.ok) throw new Error(`could not download cloudflared: ${asset.file} answered ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (sha256(bytes) !== asset.sha256) {
    throw new Error("the cloudflared download's checksum doesn't match the pinned one: not using it");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let program = bytes;
  if (asset.file.endsWith('.tgz')) {
    const work = mkdtempSync(join(dir, 'get-'));
    try {
      writeFileSync(join(work, asset.file), bytes);
      const r = await run('tar', ['-xzf', join(work, asset.file), '-C', work, 'cloudflared'], { timeoutMs: 120_000 });
      if (r.code !== 0) throw new Error(`could not unpack cloudflared: ${r.out.slice(0, 200)}`);
      program = readFileSync(join(work, 'cloudflared'));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  // whole or not at all, runnable from the start
  writeFileAtomic(target, program, { mode: 0o755 });
  // an older version's file is no use any more
  for (const name of readdirSync(dir)) {
    if (name.startsWith('cloudflared-') && join(dir, name) !== target) rmSync(join(dir, name), { force: true });
  }
  return target;
}
