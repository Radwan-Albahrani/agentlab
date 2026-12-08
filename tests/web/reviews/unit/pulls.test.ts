import type { Pull } from '@agentlab/core/hub-companions';
import {
  arrange,
  grouped,
  matches,
  outdated,
  planLine,
  sizeLine,
} from '../../../../apps/web/src/features/reviews/utils/pulls';

const pull = (over: Partial<Pull>): Pull => ({
  id: 'example/app#1',
  repo: 'example/app',
  number: 1,
  title: 'feat(api): add audited MCP tools',
  url: '',
  draft: false,
  author: 'example-admin',
  avatar: '',
  labels: [{ name: 'lane:red', color: 'd73a4a' }],
  additions: 10,
  deletions: 2,
  created: '2026-11-01T10:00:00Z',
  updated: '2026-11-02T10:00:00Z',
  head: 'aaa',
  ci: 'passing',
  review: null,
  outcome: 'unreviewed',
  ...over,
});

describe('pull requests', () => {
  it('searches words, numbers and qualifiers', () => {
    const p = pull({});
    expect(matches(p, 'mcp')).toBe(true);
    expect(matches(p, '#1')).toBe(true);
    expect(matches(p, 'label:red author:example')).toBe(true);
    expect(matches(p, 'label:green')).toBe(false);
    expect(matches(p, 'is:draft')).toBe(false);
    expect(matches(p, 'repo:app tools')).toBe(true);
  });

  it('filters by the outcome the hub gives each, and sorts', () => {
    const items = [
      pull({ id: 'a', additions: 500, updated: '2026-11-02T09:00:00Z' }),
      pull({ id: 'b', draft: true, updated: '2026-11-02T11:00:00Z', outcome: 'draft' }),
      pull({ id: 'c', review: { status: 'done', outcome: '', task: 't', head: 'aaa', at: '' }, outcome: 'clean' }),
    ];
    expect(arrange(items, '', 'updated', 'all').map((p) => p.id)).toEqual(['b', 'c', 'a']);
    expect(arrange(items, '', 'largest', 'all')[0]?.id).toBe('a');
    expect(arrange(items, '', 'updated', 'unreviewed').map((p) => p.id)).toEqual(['a']);
    expect(arrange(items, '', 'updated', 'clean').map((p) => p.id)).toEqual(['c']);
    expect(arrange(items, '', 'updated', 'draft').map((p) => p.id)).toEqual(['b']);
    expect(arrange(items, '', 'updated', 'blocking')).toEqual([]);
  });

  it('puts your own first and notices reviews of older commits', () => {
    const { mine, others } = grouped([pull({ id: 'a' }), pull({ id: 'b', author: 'example-dev' })], 'example-admin');
    expect(mine.map((p) => p.id)).toEqual(['a']);
    expect(others.map((p) => p.id)).toEqual(['b']);
    const review = { status: 'done' as const, outcome: '', task: 't', head: 'old', at: '' };
    expect(outdated(pull({ review }))).toBe(true);
    expect(outdated(pull({ review: { ...review, head: 'aaa' } }))).toBe(false);
  });

  it('says which rungs of the ladder a review climbed', () => {
    const plan = {
      complexity: 'small',
      risk: false,
      guard: false,
      sized: 'quick',
      reviewer: 'standard',
      lanes: 2,
      models: '',
    } as const;
    expect(planLine(plan)).toBe('Quick sized it · Standard lead');
    expect(planLine({ ...plan, sized: 'standard', advised: 2 })).toBe(
      'Standard sized it · Standard lead · Deep advised 2×',
    );
    expect(planLine({ ...plan, sized: 'deep', reviewer: 'deep' })).toBe('Deep sized it · Deep lead');
    expect(planLine({ ...plan, sized: 'fixed', reviewer: 'deep' })).toBe('Fixed tier · Deep lead');
    expect(planLine({ ...plan, sized: 'none', reviewer: 'deep' })).toBe('Sizing failed · Deep lead');
  });

  it('says what a review was sized as', () => {
    const plan = {
      complexity: 'small',
      risk: false,
      guard: false,
      sized: 'quick',
      reviewer: 'standard',
      lanes: 2,
      models: '',
    } as const;
    expect(sizeLine(plan)).toBe('small · 2 lanes');
    expect(sizeLine({ ...plan, lanes: 1 })).toBe('small · 1 lane');
    expect(sizeLine({ ...plan, complexity: 'trivial', lanes: 0 })).toBe('trivial · one pass');
    expect(sizeLine({ ...plan, complexity: 'large', risk: true })).toBe('large · risky · 2 lanes');
    expect(sizeLine({ ...plan, complexity: 'large', risk: true, guard: true })).toBe('large · guarded · 2 lanes');
  });
});
