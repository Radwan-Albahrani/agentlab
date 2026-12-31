import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { Markdown } from '@/shared/components/Markdown';
import type { Mentions } from '@/shared/utils/mentions';

// An @mention in shown Markdown is a pill, only for a handle the board knows and never inside code or a link.

const KNOWN: Mentions = { handles: new Set(['sam', 'alex', 'types']), me: 'alex' };

/** What shows as a pill: its words and whose it is. */
function pills(text: string, mentions: Mentions = KNOWN) {
  const { container } = render(<Markdown text={text} mentions={mentions} />);
  return [...container.querySelectorAll<HTMLElement>('[data-mention]')].map((el) => [
    el.textContent,
    el.dataset.mention,
  ]);
}

describe('mention pills', () => {
  it('marks a known handle before punctuation, and the viewer’s more strongly', () => {
    expect(pills('Ask @Sam, then @alex. And **@sam**:\n@sam')).toEqual([
      ['@Sam', 'other'],
      ['@alex', 'me'],
      ['@sam', 'other'],
      ['@sam', 'other'],
    ]);
  });

  it('leaves unknown handles, emails and package names as text', () => {
    expect(pills('@noah, mail sam@example.com, install @types/node')).toEqual([]);
  });

  it('leaves code and links as text', () => {
    expect(pills('`@sam` and\n\n```\n@alex\n```\n\n[ask @sam](https://example.com) https://example.com/@sam')).toEqual(
      [],
    );
  });

  it('marks nothing without handles', () => {
    const { container } = render(<Markdown text="@sam" />);
    expect(container.querySelector('[data-mention]')).toBeNull();
    expect(container.textContent).toBe('@sam');
  });
});
