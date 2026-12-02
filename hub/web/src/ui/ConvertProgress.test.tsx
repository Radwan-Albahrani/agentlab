import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { Convert } from '../api/types';
import { Conversions } from './ConvertProgress';

const GB = 2 ** 30;
const base = { at: 0, why: '', data: 27 * GB, running: true };

describe('Conversions', () => {
  it('shows each disk with its line, a bar while it moves and the reason while it is stuck', () => {
    const list: Convert[] = [
      { ...base, disk: 'pool', state: 'copying', copied: 11.4 * GB, eta: 360, fresh: true, agents: ['admin'] },
      { ...base, disk: 'sara-example-com', state: 'switching', agents: ['sara', 'lab'] },
      { ...base, disk: 'omar-example-com', state: 'paused', why: 'the host came down to its reserve' },
    ];
    render(<Conversions list={list} names={{ 'sara-example-com': 'sara@example.com' }} />);
    expect(screen.getByText('Agents pool')).toBeTruthy();
    expect(screen.getByText('sara@example.com')).toBeTruthy();
    const bars = screen.getAllByRole('progressbar');
    expect(bars.map((b) => b.getAttribute('aria-valuenow'))).toEqual(['42', '100']);
    expect(screen.getByText('ext4 → btrfs · Copying 42% · 11 of 27 GB · ~6 min left')).toBeTruthy();
    expect(screen.getByText('ext4 → btrfs · Paused: the host came down to its reserve')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull(); // only an admin retries
  });
});
