import type { Channel } from '@agentlab/core/hub-companions';
import { placeOn, placesOf, withPlace } from '@/features/companions/utils/places';
import { GITHUB_LOGIN, loginOf, suggest, withGithub, withoutGithub } from '@/features/companions/utils/teamLink';

const ch = (name: string, member: boolean): Channel => ({ id: `C_${name}`, name, member });
const all = [ch('random', false), ch('Tech', true), ch('general', true), ch('alerts', false), ch('design', true)];

describe('where it answers', () => {
  it('lists the channels it is in by name, then those it is not in by name', () => {
    const { inIt, notIn } = placesOf(all, '');
    expect(inIt.map((c) => c.name)).toEqual(['design', 'general', 'Tech']);
    expect(notIn.map((c) => c.name)).toEqual(['alerts', 'random']);
  });

  it('a search filters both lists, ignoring case and a leading #', () => {
    const { inIt, notIn } = placesOf(all, '#E');
    expect(inIt.map((c) => c.name)).toEqual(['design', 'general', 'Tech']);
    expect(notIn.map((c) => c.name)).toEqual(['alerts']);
    const only = placesOf(all, 'gen');
    expect(only.inIt.map((c) => c.name)).toEqual(['general']);
    expect(only.notIn).toEqual([]);
    expect(placesOf(all, 'zzz')).toEqual({ inIt: [], notIn: [] });
  });

  it('everything is on but what was turned off', () => {
    expect(placeOn([], 'dms')).toBe(true);
    expect(placeOn([], 'C_new')).toBe(true);
    expect(placeOn(['C_a'], 'C_a')).toBe(false);
  });

  it('turning a place off adds it once, turning it on removes it', () => {
    expect(withPlace([], 'C_a', false)).toEqual(['C_a']);
    expect(withPlace(['C_a'], 'C_a', false)).toEqual(['C_a']);
    expect(withPlace(['C_a', 'dms'], 'C_a', true)).toEqual(['dms']);
    expect(withPlace(['dms'], 'C_b', true)).toEqual(['dms']);
  });
});

describe('linking a teammate GitHub name', () => {
  const pairs = [
    { github: 'ali-dev', slack: 'U_ALI' },
    { github: 'idris-k', slack: 'U_IDRIS' },
  ];

  it('reads a typed name as a login: an @, a profile address and spaces are dropped', () => {
    expect(loginOf('  @ali-dev ')).toBe('ali-dev');
    expect(loginOf('https://github.com/ali-dev')).toBe('ali-dev');
    expect(loginOf('github.com/ali-dev/repo')).toBe('github.com');
    expect(GITHUB_LOGIN.test('ali-dev')).toBe(true);
    expect(GITHUB_LOGIN.test('-bad')).toBe(false);
    expect(GITHUB_LOGIN.test('has space')).toBe(false);
  });

  it('saves one name for the person, replacing their earlier one, and takes the name from anyone else', () => {
    expect(withGithub(pairs, 'U_ALI', 'ali-new')).toEqual([
      { github: 'idris-k', slack: 'U_IDRIS' },
      { github: 'ali-new', slack: 'U_ALI' },
    ]);
    expect(withGithub(pairs, 'U_SAM', 'IDRIS-K')).toEqual([
      { github: 'ali-dev', slack: 'U_ALI' },
      { github: 'IDRIS-K', slack: 'U_SAM' },
    ]);
    expect(withoutGithub(pairs, 'U_ALI')).toEqual([{ github: 'idris-k', slack: 'U_IDRIS' }]);
  });

  it('suggests the names nobody else has, the ones that look like the person first', () => {
    const known = [
      { login: 'idris-k', avatar: '' },
      { login: 'sam-rivers', avatar: '' },
      { login: 'x', avatar: '' },
      { login: 'sam-r', avatar: '' },
    ];
    const got = suggest({ value: 'U_SAM', label: 'Sam Rivers' }, known, pairs);
    expect(got.map((g) => g.login)).toEqual(['sam-rivers', 'sam-r', 'x']);
    expect(got[0]?.likely).toBe(true);
    expect(got.some((g) => g.login === 'idris-k')).toBe(false);
    // the person's own current name stays on offer
    expect(suggest({ value: 'U_IDRIS', label: 'Idris K' }, known, pairs).map((g) => g.login)).toContain('idris-k');
  });
});
