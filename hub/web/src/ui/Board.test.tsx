import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLaidWhenIdle } from './Board';

function Columns() {
  const root = useRef<HTMLDivElement>(null);
  useLaidWhenIdle(root);
  return (
    <div ref={root}>
      {['a', 'b'].map((column) => (
        <div key={column}>
          {[0, 1, 2, 3].map((n) => (
            <div key={n} data-card={`${column}${n}`} />
          ))}
        </div>
      ))}
    </div>
  );
}

// the cards with the attribute, in page order
const marked = (container: HTMLElement, attribute: string) =>
  [...container.querySelectorAll<HTMLElement>(`[${attribute}]`)].map((card) => card.dataset.card);

const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

describe('useLaidWhenIdle', () => {
  beforeEach(() => {
    // jsdom has no requestIdleCallback: the hook waits on a timer instead, as in Safari
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('lays the cards out a few a frame, row by row across the columns, each skipped again once drawn', () => {
    const { container } = render(<Columns />);
    expect(marked(container, 'data-laying')).toEqual([]);
    wait(120); // idle, then a frame
    expect(marked(container, 'data-laying')).toEqual(['a0', 'a1', 'a2', 'b0', 'b1', 'b2']);
    wait(16);
    expect(marked(container, 'data-laid')).toEqual(['a0', 'a1', 'a2', 'b0', 'b1', 'b2']);
    expect(marked(container, 'data-laying')).toEqual(['a3', 'b3']);
    wait(16);
    expect(marked(container, 'data-laid')).toHaveLength(8);
    expect(marked(container, 'data-laying')).toEqual([]);
  });

  it('waits while the page scrolls', () => {
    const { container } = render(<Columns />);
    wait(50);
    act(() => {
      dispatchEvent(new Event('scroll'));
    });
    wait(200);
    expect(marked(container, 'data-laying')).toEqual([]);
    wait(400);
    expect(marked(container, 'data-laid')).toHaveLength(8);
  });
});
