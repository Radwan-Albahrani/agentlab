import { describe, expect, test } from 'bun:test';
import { githubName, repoFolder } from './repo.ts';

const REPOS = [
  { folder: 'companions', github: '' },
  { folder: 'netzero-platform', github: 'netzerosa/platform' },
  { folder: 'raqeeb', github: 'acme/raqeeb' },
];

describe('a repository setting in the workspace', () => {
  test('a folder by its name or its path in the workspace', () => {
    expect(repoFolder('netzero-platform', REPOS)).toBe('netzero-platform');
    expect(repoFolder('/workspace/netzero-platform', REPOS)).toBe('netzero-platform');
    expect(repoFolder('/workspace/netzero-platform/', REPOS)).toBe('netzero-platform');
    expect(repoFolder('platform', REPOS)).toBe('');
  });

  test('a GitHub owner/name or URL by the folder whose origin it is', () => {
    expect(repoFolder('netzerosa/platform', REPOS)).toBe('netzero-platform');
    expect(repoFolder('NetzeroSA/Platform', REPOS)).toBe('netzero-platform');
    expect(repoFolder('https://github.com/netzerosa/platform', REPOS)).toBe('netzero-platform');
    expect(repoFolder('git@github.com:netzerosa/platform.git', REPOS)).toBe('netzero-platform');
    expect(repoFolder('other/platform', REPOS)).toBe('');
  });

  test('owner/name of a folder with no GitHub origin, by its name as before; never one whose origin differs', () => {
    expect(repoFolder('acme/companions', REPOS)).toBe('companions');
    expect(repoFolder('someone/raqeeb', REPOS)).toBe('');
  });

  test('nothing set, nothing named', () => {
    expect(repoFolder('', REPOS)).toBe('');
    expect(repoFolder('  ', REPOS)).toBe('');
  });

  test('GitHub names of remotes and links', () => {
    expect(githubName('https://github.com/acme/app.git')).toBe('acme/app');
    expect(githubName('git@github.com:acme/app.git')).toBe('acme/app');
    expect(githubName('ssh://git@github.com/acme/app')).toBe('acme/app');
    expect(githubName('https://github.com/acme/app/pull/12')).toBe('acme/app');
    expect(githubName('https://github.com/acme/app/tree/docket/eng-1-fix')).toBe('acme/app');
    expect(githubName('https://gitlab.com/acme/app')).toBe('');
  });
});
