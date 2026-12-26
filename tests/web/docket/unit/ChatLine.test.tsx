import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import type { IssueCard as DocketCard } from '@agentlab/core/docket';
import { ChatLine } from '@/features/docket/components/IssueCard';

const opened = vi.hoisted(() => vi.fn<(href: string) => void>());
vi.mock(import('@/shared/api/t3'), async (real) => ({
  ...(await real()),
  useOpenT3: () => (href) => () => opened(href),
}));

test('opens the chat that is on the card', async () => {
  const chat = 't3code://threads/env-1/t-1';
  render(<ChatLine card={{ chat } as DocketCard} />);
  await userEvent.click(screen.getByRole('button', { name: 'Chat is on it' }));
  expect(opened).toHaveBeenCalledExactlyOnceWith(chat);
});
