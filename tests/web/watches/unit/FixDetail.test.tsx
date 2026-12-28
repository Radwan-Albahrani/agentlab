import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { HitView } from '@agentlab/core/watch';
import { FixDetail } from '@/features/watches/screens/watches';

const fix: NonNullable<HitView['fix']> = {
  state: 'drafting',
  verdict: 'ours',
  summary: '',
  pr: null,
  review: '',
  reviewUrl: '',
  why: '',
  sha: '',
  adopted: null,
  findings: '',
  run: '',
  card: '',
  question: '',
};

const show = (extra: Partial<typeof fix>) => {
  const hit = { id: 'h1', models: { triage: '', fix: '' }, fix: { ...fix, ...extra } } as unknown as HitView;
  render(
    <MemoryRouter>
      <FixDetail hit={hit} />
    </MemoryRouter>,
  );
};

describe('a watch’s fix', () => {
  it('links its Docket issue and shows what it asks', () => {
    show({ card: 'https://hub.example.com/docket/AG-12', question: 'Drop the tiles or page them?' });
    expect(screen.getByRole('link', { name: /Docket AG-12/ }).getAttribute('href')).toBe('/docket/AG-12');
    expect(screen.queryByText('Drop the tiles or page them?')).not.toBeNull();
    expect(screen.queryByText('Answer on its issue or in the watch’s chat.')).not.toBeNull();
  });

  it('asks in the watch’s chat when it has no issue', () => {
    show({ question: 'Drop the tiles or page them?' });
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText('Answer in the watch’s chat.')).not.toBeNull();
  });

  it('shows no question once it has ended', () => {
    show({ state: 'merged', question: 'Drop the tiles or page them?' });
    expect(screen.queryByText('Needs your answer')).toBeNull();
  });
});
